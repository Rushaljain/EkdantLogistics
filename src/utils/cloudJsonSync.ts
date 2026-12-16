// Aqua Total Logistics - Shared Multi-PC Cloud JSON Sync Helper
// Synchronizes workspace collections (Saved Container Plans, Dispatched Containers)
// across all authenticated PCs using the existing `ekdant-docs` Supabase Storage bucket.

import { isSupabaseConfigured, supabase } from './supabaseClient.ts';

const SYNC_BUCKET = 'ekdant-docs';
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface CloudSyncEnvelope<T> {
  items: T[];
  deleted: Record<string, string>;
}

const safeParseJson = <T>(raw: string | null, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

export function readDeletedTombstones(storageKey: string): Record<string, string> {
  if (typeof window === 'undefined') return {};
  const map = safeParseJson<Record<string, string>>(window.localStorage.getItem(storageKey), {});
  if (!map || typeof map !== 'object') return {};
  const cutoff = Date.now() - TOMBSTONE_TTL_MS;
  const pruned: Record<string, string> = {};
  for (const [id, iso] of Object.entries(map)) {
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms) && ms >= cutoff) {
      pruned[id] = iso;
    }
  }
  return pruned;
}

export function writeDeletedTombstones(storageKey: string, map: Record<string, string>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(map));
  } catch {
    // non-fatal
  }
}

export function mergeCloudCollections<T extends { id: string }>(
  localItems: T[],
  remoteItems: T[],
  localDeleted: Record<string, string>,
  remoteDeleted: Record<string, string>,
  maxItems: number,
  getTimestamp: (item: T) => string
): CloudSyncEnvelope<T> {
  const mergedDeleted: Record<string, string> = { ...remoteDeleted };
  for (const [id, iso] of Object.entries(localDeleted)) {
    if (!mergedDeleted[id] || iso > mergedDeleted[id]) {
      mergedDeleted[id] = iso;
    }
  }

  const byId = new Map<string, T>();
  const absorb = (item: T) => {
    if (!item || !item.id) return;
    const itemTs = getTimestamp(item) || '';
    const delTs = mergedDeleted[item.id];
    if (delTs && delTs >= itemTs) return;

    const existing = byId.get(item.id);
    if (!existing || itemTs > (getTimestamp(existing) || '')) {
      byId.set(item.id, item);
    }
  };

  remoteItems.forEach(absorb);
  localItems.forEach(absorb);

  const sorted = Array.from(byId.values())
    .sort((a, b) => (getTimestamp(b) || '').localeCompare(getTimestamp(a) || ''))
    .slice(0, maxItems);

  return { items: sorted, deleted: mergedDeleted };
}

async function downloadEnvelope<T>(path: string): Promise<CloudSyncEnvelope<T> | null> {
  if (!isSupabaseConfigured() || !supabase) return null;
  try {
    const { data, error } = await supabase.storage.from(SYNC_BUCKET).download(path);
    if (error || !data) return null;
    const text = await data.text();
    const parsed = safeParseJson<Partial<CloudSyncEnvelope<T>>>(text, {});
    return {
      items: Array.isArray(parsed.items) ? parsed.items : [],
      deleted: parsed.deleted && typeof parsed.deleted === 'object' ? parsed.deleted : {}
    };
  } catch {
    return null;
  }
}

async function uploadEnvelope<T>(path: string, envelope: CloudSyncEnvelope<T>): Promise<void> {
  if (!isSupabaseConfigured() || !supabase) return;
  try {
    const blob = new Blob([JSON.stringify(envelope)], { type: 'application/json' });
    await supabase.storage.from(SYNC_BUCKET).upload(path, blob, {
      upsert: true,
      contentType: 'application/json',
      cacheControl: '0'
    });
  } catch (err) {
    console.warn(`[cloudJsonSync] Upload failed for ${path}:`, err);
  }
}

export async function pushCollectionToCloud<T extends { id: string }>(options: {
  remotePath: string;
  localItems: T[];
  deletedStorageKey: string;
  maxItems: number;
  getTimestamp: (item: T) => string;
}): Promise<void> {
  if (!isSupabaseConfigured() || !supabase) return;
  const localDeleted = readDeletedTombstones(options.deletedStorageKey);
  const remote = await downloadEnvelope<T>(options.remotePath);
  const merged = mergeCloudCollections(
    options.localItems,
    remote?.items || [],
    localDeleted,
    remote?.deleted || {},
    options.maxItems,
    options.getTimestamp
  );
  await uploadEnvelope(options.remotePath, merged);
}

export async function hydrateCollectionFromCloud<T extends { id: string }>(options: {
  remotePath: string;
  itemsStorageKey: string;
  deletedStorageKey: string;
  eventName: string;
  maxItems: number;
  getTimestamp: (item: T) => string;
}): Promise<T[] | null> {
  if (!isSupabaseConfigured() || !supabase || typeof window === 'undefined') return null;

  const localItems = safeParseJson<T[]>(window.localStorage.getItem(options.itemsStorageKey), []);
  const localDeleted = readDeletedTombstones(options.deletedStorageKey);
  const remote = await downloadEnvelope<T>(options.remotePath);

  if (!remote) {
    if (localItems.length > 0 || Object.keys(localDeleted).length > 0) {
      await uploadEnvelope(options.remotePath, { items: localItems, deleted: localDeleted });
    }
    return Array.isArray(localItems) ? localItems : [];
  }

  const merged = mergeCloudCollections(
    Array.isArray(localItems) ? localItems : [],
    remote.items,
    localDeleted,
    remote.deleted,
    options.maxItems,
    options.getTimestamp
  );

  const prevJson = JSON.stringify(localItems);
  const nextJson = JSON.stringify(merged.items);
  if (prevJson !== nextJson) {
    try {
      window.localStorage.setItem(options.itemsStorageKey, nextJson);
      window.dispatchEvent(new Event(options.eventName));
    } catch {
      // non-fatal
    }
  }
  writeDeletedTombstones(options.deletedStorageKey, merged.deleted);

  if (JSON.stringify(remote.items) !== nextJson || JSON.stringify(remote.deleted) !== JSON.stringify(merged.deleted)) {
    await uploadEnvelope(options.remotePath, merged);
  }

  return merged.items;
}
