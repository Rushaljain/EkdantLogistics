// Aqua Total Logistics — Row-Level Postgres Sync & Live Realtime Auto-Sync Engine
// Gives Saved Container Plans & Dispatched Containers true multi-PC row-level upserts
// and live WebSocket updates, while transparently falling back to JSON-blob cloud sync
// until Migration 007 is executed in Supabase SQL Editor.

import { isSupabaseConfigured, supabase } from './supabaseClient.ts';
import {
  hydrateCollectionFromCloud,
  pushCollectionToCloud,
  readDeletedTombstones
} from './cloudJsonSync.ts';
import { safeWriteLocalStorageWithRetention } from './retentionPolicy.ts';

export interface PostgresTableSyncConfig<T extends { id: string }> {
  table: string;
  channelName: string;
  itemsStorageKey: string;
  deletedStorageKey: string;
  legacyRemotePath: string;
  eventName: string;
  maxLocalItems: number;
  getTimestamp: (item: T) => string;
  isActiveForRetention?: (item: T) => boolean;
  buildRowColumns: (item: T) => Record<string, unknown>;
}

const missingTablesCache = new Set<string>();
const lastTableSignatures = new Map<string, string>();

function isMissingTableError(err: any): boolean {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    err?.code === 'PGRST205' ||
    err?.code === '42P01' ||
    msg.includes('could not find the table') ||
    msg.includes('does not exist')
  );
}

function readLocalList<T extends { id: string }>(storageKey: string): T[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function writeLocalList<T extends { id: string }>(
  config: PostgresTableSyncConfig<T>,
  items: T[]
): void {
  if (typeof window === 'undefined') return;
  const sorted = [...items]
    .sort((a, b) => (config.getTimestamp(b) || '').localeCompare(config.getTimestamp(a) || ''))
    .slice(0, config.maxLocalItems);

  safeWriteLocalStorageWithRetention(config.itemsStorageKey, sorted, {
    isActive: config.isActiveForRetention || (() => false),
    getDate: config.getTimestamp
  });
  window.dispatchEvent(new Event(config.eventName));
}

/**
 * Row-level upsert to Postgres. Falls back to legacy JSON-blob Storage sync
 * if Migration 007 hasn't been executed yet in Supabase.
 */
export async function upsertItemToPostgresOrFallback<T extends { id: string }>(
  config: PostgresTableSyncConfig<T>,
  item: T,
  localListSnapshot: T[]
): Promise<void> {
  if (!isSupabaseConfigured() || !supabase) return;

  if (!missingTablesCache.has(config.table)) {
    try {
      const row = {
        id: item.id,
        ...config.buildRowColumns(item),
        updated_at: config.getTimestamp(item) || new Date().toISOString(),
        payload: item
      };
      const { error } = await supabase.from(config.table).upsert(row, { onConflict: 'id' });
      if (!error) return;
      if (isMissingTableError(error)) {
        missingTablesCache.add(config.table);
      } else {
        console.warn(`[postgresTableSync:${config.table}] upsert error:`, error.message);
        return;
      }
    } catch (err) {
      console.warn(`[postgresTableSync:${config.table}] upsert exception:`, err);
      return;
    }
  }

  await pushCollectionToCloud({
    remotePath: config.legacyRemotePath,
    localItems: localListSnapshot,
    deletedStorageKey: config.deletedStorageKey,
    maxItems: config.maxLocalItems,
    getTimestamp: config.getTimestamp
  });
}

/**
 * Row-level delete in Postgres. Falls back to legacy JSON-blob Storage sync
 * if Migration 007 hasn't been executed yet.
 */
export async function deleteItemFromPostgresOrFallback<T extends { id: string }>(
  config: PostgresTableSyncConfig<T>,
  id: string,
  localListSnapshot: T[]
): Promise<void> {
  if (!isSupabaseConfigured() || !supabase) return;

  if (!missingTablesCache.has(config.table)) {
    try {
      const { error } = await supabase.from(config.table).delete().eq('id', id);
      if (!error) return;
      if (isMissingTableError(error)) {
        missingTablesCache.add(config.table);
      } else {
        console.warn(`[postgresTableSync:${config.table}] delete error:`, error.message);
        return;
      }
    } catch (err) {
      console.warn(`[postgresTableSync:${config.table}] delete exception:`, err);
      return;
    }
  }

  await pushCollectionToCloud({
    remotePath: config.legacyRemotePath,
    localItems: localListSnapshot,
    deletedStorageKey: config.deletedStorageKey,
    maxItems: config.maxLocalItems,
    getTimestamp: config.getTimestamp
  });
}

/**
 * Hydrates rows from Postgres, merges by updatedAt with local cache, and performs
 * a safe one-time auto-migration of any existing local/Storage records into Postgres.
 */
export async function hydrateItemsFromPostgresOrFallback<T extends { id: string }>(
  config: PostgresTableSyncConfig<T>,
  options: { silent?: boolean } = {}
): Promise<T[]> {
  const silent = Boolean(options.silent);
  const localItems = readLocalList<T>(config.itemsStorageKey);
  if (!isSupabaseConfigured() || !supabase || typeof window === 'undefined') {
    return localItems;
  }

  if (!missingTablesCache.has(config.table)) {
    try {
      // Lightweight ~100-byte signature probe on silent checks so unchanged tables
      // skip downloading full JSON payloads (including shipmentSnapshot) entirely.
      const prevSig = lastTableSignatures.get(config.table);
      if (silent && prevSig) {
        const probe = await supabase
          .from(config.table)
          .select('updated_at', { count: 'exact' })
          .order('updated_at', { ascending: false })
          .limit(1);
        if (!probe.error) {
          const probeSig = `${probe.count ?? 0}|${probe.data?.[0]?.updated_at || ''}`;
          if (probeSig === prevSig) {
            return localItems;
          }
        }
      }

      const { data, error } = await supabase
        .from(config.table)
        .select('id, updated_at, payload')
        .order('updated_at', { ascending: false })
        .limit(Math.max(config.maxLocalItems, 250));

      if (!error && Array.isArray(data)) {
        lastTableSignatures.set(config.table, `${data.length}|${data[0]?.updated_at || ''}`);
        const deletedMap = readDeletedTombstones(config.deletedStorageKey);
        const byId = new Map<string, T>();
        const remoteIds = new Set<string>();
        const remoteTimestamps = new Map<string, string>();

        for (const row of data) {
          const item = row?.payload as T | undefined;
          if (!item?.id) continue;
          const ts = config.getTimestamp(item) || String(row.updated_at || '');
          const delIso = deletedMap[item.id];
          if (delIso && delIso >= ts) continue;
          remoteIds.add(item.id);
          remoteTimestamps.set(item.id, ts);
          byId.set(item.id, item);
        }

        // One-time auto-migration: merge newer/missing local records up to Postgres
        const toPush: T[] = [];
        for (const local of localItems) {
          if (!local?.id) continue;
          const localTs = config.getTimestamp(local) || '';
          const delIso = deletedMap[local.id];
          if (delIso && delIso >= localTs) continue;

          if (!remoteIds.has(local.id)) {
            byId.set(local.id, local);
            toPush.push(local);
          } else {
            const remoteTs = remoteTimestamps.get(local.id) || '';
            if (localTs > remoteTs) {
              byId.set(local.id, local);
              toPush.push(local);
            }
          }
        }

        const merged = Array.from(byId.values())
          .sort((a, b) => (config.getTimestamp(b) || '').localeCompare(config.getTimestamp(a) || ''))
          .slice(0, config.maxLocalItems);

        if (JSON.stringify(merged) !== JSON.stringify(localItems)) {
          writeLocalList(config, merged);
        }

        if (toPush.length > 0) {
          const rows = toPush.map((item) => ({
            id: item.id,
            ...config.buildRowColumns(item),
            updated_at: config.getTimestamp(item) || new Date().toISOString(),
            payload: item
          }));
          await supabase.from(config.table).upsert(rows, { onConflict: 'id' });
        }

        return merged;
      }

      if (error && isMissingTableError(error)) {
        missingTablesCache.add(config.table);
      } else if (error) {
        console.warn(`[postgresTableSync:${config.table}] hydrate error:`, error.message);
        return localItems;
      }
    } catch (err) {
      console.warn(`[postgresTableSync:${config.table}] hydrate exception:`, err);
      return localItems;
    }
  }

  const fallbackMerged = await hydrateCollectionFromCloud<T>({
    remotePath: config.legacyRemotePath,
    itemsStorageKey: config.itemsStorageKey,
    deletedStorageKey: config.deletedStorageKey,
    eventName: config.eventName,
    maxItems: config.maxLocalItems,
    getTimestamp: config.getTimestamp
  });
  return fallbackMerged || localItems;
}

/**
 * Live multi-PC Realtime subscription (WebSocket INSERT/UPDATE/DELETE) plus
 * throttled focus, online, and visibilitychange catch-up hydration.
 */
export function createPostgresRealtimeSubscriber<T extends { id: string }>(
  config: PostgresTableSyncConfig<T>
): () => () => void {
  let refCount = 0;
  let channel: any = null;
  let removeListeners: (() => void) | null = null;
  let lastCatchUpMs = 0;

  return () => {
    if (typeof window === 'undefined') return () => {};
    refCount += 1;

    if (refCount === 1) {
      const handleStorage = (ev: StorageEvent) => {
        if (ev.key === config.itemsStorageKey) {
          window.dispatchEvent(new Event(config.eventName));
        }
      };

      const triggerCatchUp = () => {
        const now = Date.now();
        if (now - lastCatchUpMs < 3000) return;
        lastCatchUpMs = now;
        void hydrateItemsFromPostgresOrFallback(config, { silent: true });
      };

      const handleVisibility = () => {
        if (document.visibilityState === 'visible') {
          triggerCatchUp();
        }
      };

      window.addEventListener('storage', handleStorage);
      window.addEventListener('focus', triggerCatchUp);
      window.addEventListener('online', triggerCatchUp);
      document.addEventListener('visibilitychange', handleVisibility);

      removeListeners = () => {
        window.removeEventListener('storage', handleStorage);
        window.removeEventListener('focus', triggerCatchUp);
        window.removeEventListener('online', triggerCatchUp);
        document.removeEventListener('visibilitychange', handleVisibility);
      };

      if (supabase && isSupabaseConfigured()) {
        channel = supabase
          .channel(config.channelName)
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: config.table },
            (payload) => {
              const evt = payload?.eventType;
              const current = readLocalList<T>(config.itemsStorageKey);

              if (evt === 'DELETE') {
                const deletedId = (payload?.old as any)?.id;
                if (!deletedId) return;
                const next = current.filter((x) => x.id !== deletedId);
                if (next.length !== current.length) {
                  writeLocalList(config, next);
                }
                return;
              }

              const incoming = (payload?.new as any)?.payload as T | undefined;
              if (!incoming?.id) return;
              const existingIdx = current.findIndex((x) => x.id === incoming.id);
              const next =
                existingIdx >= 0
                  ? current.map((x, i) => (i === existingIdx ? incoming : x))
                  : [incoming, ...current];
              writeLocalList(config, next);
            }
          )
          .subscribe();

        lastCatchUpMs = Date.now();
        void hydrateItemsFromPostgresOrFallback(config);
      }
    }

    return () => {
      refCount = Math.max(0, refCount - 1);
      if (refCount === 0) {
        if (channel && supabase) {
          void supabase.removeChannel(channel);
          channel = null;
        }
        if (removeListeners) {
          removeListeners();
          removeListeners = null;
        }
      }
    };
  };
}
