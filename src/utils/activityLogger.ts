// Ekdant Logistics - Global Audit & User Activity Log Engine
// Persists timestamped actions across Warehouse, Dispatch, Docs Vault, Exports & Auth
// in localStorage and synchronizes across PCs via Supabase (`cfs_activity_logs`).

import { isSupabaseConfigured, supabase } from './supabaseClient.ts';

export const ACTIVITY_LOGS_STORAGE_KEY = 'ekdant_app_activity_logs_v1';
const ACTIVITY_TABLE = 'cfs_activity_logs';
const MAX_LOCAL_ACTIVITY_LOGS = 1000;

export type ActivityCategory =
  | 'AUTH'
  | 'WAREHOUSE'
  | 'DISPATCH'
  | 'VAULT'
  | 'EXPORT'
  | 'SYSTEM';

export interface AppActivityLogRecord {
  id: string;
  timestamp: string;
  userId: string;
  username: string;
  category: ActivityCategory;
  action: string;
  summary: string;
  invoiceNo?: string;
  containerNo?: string;
  customer?: string;
  details?: Record<string, string | number | boolean>;
  cloudSyncedAt?: string;
}

export interface LogAppActivityInput {
  category: ActivityCategory;
  action: string;
  summary: string;
  invoiceNo?: string;
  containerNo?: string;
  customer?: string;
  details?: Record<string, string | number | boolean | undefined>;
  userId?: string;
  username?: string;
}

function readActiveActorFromSession(): { userId: string; username: string; ghost?: boolean } {
  if (typeof window === 'undefined') {
    return { userId: 'system', username: 'Logistics Operator' };
  }
  try {
    const raw = window.localStorage.getItem('ekdant_auth_session_v1');
    if (!raw) return { userId: 'system', username: 'Logistics Operator' };
    const parsed = JSON.parse(raw) as { userId?: string; displayName?: string; username?: string; ghost?: boolean } | null;
    if (parsed?.userId) {
      return {
        userId: parsed.userId,
        username: parsed.displayName || parsed.username || parsed.userId,
        ghost: Boolean(parsed.ghost)
      };
    }
  } catch {
    // non-fatal
  }
  return { userId: 'system', username: 'Logistics Operator' };
}

function dispatchActivityUpdatedEvent(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('ekdant-activity-logs-updated'));
}

const GHOST_USER_IDENTIFIERS = new Set(['rushal', 'rushal@ekdant.internal']);

export function isGhostActor(identifier?: string | null): boolean {
  const clean = (identifier || '').trim().toLowerCase();
  return Boolean(clean && GHOST_USER_IDENTIFIERS.has(clean));
}

export function getAppActivityLogs(): AppActivityLogRecord[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(ACTIVITY_LOGS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as AppActivityLogRecord[];
    return Array.isArray(parsed)
      ? parsed
          .filter((r) => !isGhostActor(r?.userId) && !isGhostActor(r?.username))
          .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''))
      : [];
  } catch {
    return [];
  }
}

function saveAppActivityLogs(records: AppActivityLogRecord[], notify = true): void {
  if (typeof window === 'undefined') return;
  try {
    const sorted = [...records]
      .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''))
      .slice(0, MAX_LOCAL_ACTIVITY_LOGS);
    window.localStorage.setItem(ACTIVITY_LOGS_STORAGE_KEY, JSON.stringify(sorted));
    if (notify) dispatchActivityUpdatedEvent();
  } catch (err) {
    console.warn('[ActivityLogger] Failed writing activity logs:', err);
  }
}

function isMissingActivityTableError(err: any): boolean {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    err?.code === 'PGRST205' ||
    err?.code === '42P01' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    msg.includes('404')
  );
}

function cleanDetailsMap(
  raw?: Record<string, string | number | boolean | undefined>
): Record<string, string | number | boolean> | undefined {
  if (!raw) return undefined;
  const cleaned: Record<string, string | number | boolean> = {};
  Object.entries(raw).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') {
      cleaned[k] = v;
    }
  });
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export async function syncActivityLogToCloud(entry: AppActivityLogRecord): Promise<boolean> {
  if (!supabase || !isSupabaseConfigured()) return false;
  try {
    const syncedIso = new Date().toISOString();
    const syncedRecord: AppActivityLogRecord = { ...entry, cloudSyncedAt: syncedIso };
    const { error } = await supabase.from(ACTIVITY_TABLE).upsert({
      id: entry.id,
      username: entry.username,
      category: entry.category,
      action: entry.action,
      payload: syncedRecord,
      created_at: entry.timestamp
    });
    if (error) {
      if (!isMissingActivityTableError(error)) {
        console.warn('[ActivityLogger] Cloud upsert failed:', error.message);
      }
      return false;
    }

    const updated = getAppActivityLogs().map((r) => (r.id === entry.id ? { ...r, cloudSyncedAt: syncedIso } : r));
    saveAppActivityLogs(updated, false);
    return true;
  } catch {
    return false;
  }
}

export function logAppActivity(input: LogAppActivityInput): AppActivityLogRecord {
  const actor = readActiveActorFromSession();
  const effectiveUserId = input.userId || actor.userId;
  const effectiveUsername = input.username || actor.username;
  const nowIso = new Date().toISOString();
  const record: AppActivityLogRecord = {
    id: `actlog_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: nowIso,
    userId: effectiveUserId,
    username: effectiveUsername,
    category: input.category,
    action: input.action,
    summary: input.summary,
    invoiceNo: input.invoiceNo?.trim() || undefined,
    containerNo: input.containerNo?.trim() || undefined,
    customer: input.customer?.trim() || undefined,
    details: cleanDetailsMap(input.details)
  };

  // Ghost view accounts (e.g. Rushal) do not leave audit/activity log footprints
  if (actor.ghost || isGhostActor(effectiveUserId) || isGhostActor(effectiveUsername)) {
    return record;
  }

  const existing = getAppActivityLogs();
  saveAppActivityLogs([record, ...existing], true);
  void syncActivityLogToCloud(record);
  return record;
}

let activeActivityHydrationPromise: Promise<AppActivityLogRecord[]> | null = null;

let lastActivityCloudSignature = '';

export async function hydrateActivityLogsFromSupabase(
  options: { silent?: boolean } = {}
): Promise<AppActivityLogRecord[]> {
  const silent = Boolean(options.silent);
  const localLogs = getAppActivityLogs();
  if (!supabase || !isSupabaseConfigured()) return localLogs;

  if (activeActivityHydrationPromise) return activeActivityHydrationPromise;

  activeActivityHydrationPromise = (async () => {
    try {
      if (silent && lastActivityCloudSignature) {
        const probe = await supabase
          .from(ACTIVITY_TABLE)
          .select('created_at', { count: 'exact' })
          .order('created_at', { ascending: false })
          .limit(1);
        if (!probe.error) {
          const probeSig = `${probe.count ?? 0}|${probe.data?.[0]?.created_at || ''}`;
          if (probeSig === lastActivityCloudSignature) {
            return getAppActivityLogs();
          }
        }
      }

      const { data, error } = await supabase
        .from(ACTIVITY_TABLE)
        .select('*')
        .order('created_at', { ascending: false })
        .limit(500);

      if (error) {
        if (!isMissingActivityTableError(error)) {
          console.warn('[ActivityLogger] Cloud fetch error:', error.message);
        }
        return getAppActivityLogs();
      }

      if (Array.isArray(data)) {
        lastActivityCloudSignature = `${data.length}|${data[0]?.created_at || ''}`;
      }

      const byId = new Map<string, AppActivityLogRecord>();
      getAppActivityLogs().forEach((r) => byId.set(r.id, r));

      let changed = false;
      const unsynced: AppActivityLogRecord[] = [];
      getAppActivityLogs().forEach((r) => {
        if (!r.cloudSyncedAt) unsynced.push(r);
      });

      if (Array.isArray(data)) {
        data.forEach((row: any) => {
          const payload = row?.payload as AppActivityLogRecord | undefined;
          if (!payload?.id || isGhostActor(payload.userId) || isGhostActor(payload.username)) return;
          if (!byId.has(payload.id)) {
            byId.set(payload.id, {
              ...payload,
              cloudSyncedAt: payload.cloudSyncedAt || row.created_at || new Date().toISOString()
            });
            changed = true;
          }
        });
      }

      if (changed) {
        saveAppActivityLogs(Array.from(byId.values()), true);
      }

      if (unsynced.length > 0) {
        await Promise.allSettled(unsynced.slice(0, 50).map((r) => syncActivityLogToCloud(r)));
      }

      return getAppActivityLogs();
    } catch {
      return getAppActivityLogs();
    } finally {
      activeActivityHydrationPromise = null;
    }
  })();

  return activeActivityHydrationPromise;
}

let activeActivityRealtimeRefs = 0;
let activityRealtimeChannel: any = null;
let removeActivityWindowListeners: (() => void) | null = null;
let lastActivityCatchUpAtMs = 0;

export function subscribeActivityLogsRealtime(): () => void {
  if (typeof window === 'undefined') return () => {};
  activeActivityRealtimeRefs += 1;

  if (activeActivityRealtimeRefs === 1) {
    const handleStorage = (ev: StorageEvent) => {
      if (ev.key === ACTIVITY_LOGS_STORAGE_KEY) {
        dispatchActivityUpdatedEvent();
      }
    };
    window.addEventListener('storage', handleStorage);

    const triggerCatchUp = () => {
      const now = Date.now();
      if (now - lastActivityCatchUpAtMs < 3000) return;
      lastActivityCatchUpAtMs = now;
      void hydrateActivityLogsFromSupabase({ silent: true });
    };

    window.addEventListener('focus', triggerCatchUp);
    window.addEventListener('online', triggerCatchUp);

    removeActivityWindowListeners = () => {
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('focus', triggerCatchUp);
      window.removeEventListener('online', triggerCatchUp);
    };

    if (supabase && isSupabaseConfigured()) {
      activityRealtimeChannel = supabase
        .channel('ekdant-activity-logs-live-sync')
        .on(
          'postgres_changes',
          { event: 'INSERT', schema: 'public', table: ACTIVITY_TABLE },
          (payload) => {
            const row = payload?.new as any;
            const rec = row?.payload as AppActivityLogRecord | undefined;
            if (!rec?.id || isGhostActor(rec.userId) || isGhostActor(rec.username)) return;
            const current = getAppActivityLogs();
            if (current.some((x) => x.id === rec.id)) return;
            saveAppActivityLogs([{ ...rec, cloudSyncedAt: rec.cloudSyncedAt || row.created_at }, ...current], true);
          }
        )
        .subscribe();

      lastActivityCatchUpAtMs = Date.now();
      void hydrateActivityLogsFromSupabase();
    }
  }

  return () => {
    activeActivityRealtimeRefs = Math.max(0, activeActivityRealtimeRefs - 1);
    if (activeActivityRealtimeRefs === 0) {
      if (activityRealtimeChannel && supabase) {
        void supabase.removeChannel(activityRealtimeChannel);
        activityRealtimeChannel = null;
      }
      if (removeActivityWindowListeners) {
        removeActivityWindowListeners();
        removeActivityWindowListeners = null;
      }
    }
  };
}
