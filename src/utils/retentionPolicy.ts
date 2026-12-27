// Aqua Total Logistics — 180-Day Local Cache Retention Policy
// Protects browser localStorage (~5 MB limit) after 1+ year of heavy usage while keeping
// 100% of active/pending/shortfall records cached locally and all history safe in Supabase.

import { parseFlexibleDate } from './dateUtils.ts';

export const LOCAL_RETENTION_DAYS = 180;
const SOFT_LOCAL_BYTES_THRESHOLD = 2.5 * 1024 * 1024; // ~2.5 MB soft cap per collection
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function isWithinRetentionWindow(
  dateStr?: string | null,
  retentionDays = LOCAL_RETENTION_DAYS,
  nowMs = Date.now()
): boolean {
  if (!dateStr || !String(dateStr).trim()) return true; // Keep undated entries safely
  const raw = String(dateStr).trim();
  const parsed = parseFlexibleDate(raw) || new Date(raw);
  if (!parsed || Number.isNaN(parsed.getTime())) return true;
  const cutoffMs = nowMs - retentionDays * MS_PER_DAY;
  return parsed.getTime() >= cutoffMs;
}

export interface RetentionFilterResult<T> {
  kept: T[];
  trimmedCount: number;
}

/**
 * Retains ALL active records (isActive === true) plus closed records within retentionDays.
 * Never deletes from Supabase — strictly manages browser localStorage cache size.
 */
export function filterForLocalCache<T>(
  items: T[],
  options: {
    isActive: (item: T) => boolean;
    getDate: (item: T) => string | undefined;
    retentionDays?: number;
    nowMs?: number;
  }
): RetentionFilterResult<T> {
  const days = options.retentionDays ?? LOCAL_RETENTION_DAYS;
  const nowMs = options.nowMs ?? Date.now();
  const kept: T[] = [];
  let trimmedCount = 0;

  for (const item of items) {
    if (options.isActive(item) || isWithinRetentionWindow(options.getDate(item), days, nowMs)) {
      kept.push(item);
    } else {
      trimmedCount += 1;
    }
  }

  return { kept, trimmedCount };
}

/**
 * Writes a JSON collection to localStorage safely.
 * Only trims closed records older than LOCAL_RETENTION_DAYS when exceeding the soft
 * 2.5 MB threshold OR if the browser throws QuotaExceededError.
 */
export function safeWriteLocalStorageWithRetention<T>(
  storageKey: string,
  items: T[],
  options: {
    isActive: (item: T) => boolean;
    getDate: (item: T) => string | undefined;
    retentionDays?: number;
    softBytesThreshold?: number;
  }
): { written: boolean; trimmedCount: number } {
  if (typeof window === 'undefined') return { written: false, trimmedCount: 0 };

  const threshold = options.softBytesThreshold ?? SOFT_LOCAL_BYTES_THRESHOLD;
  const fullJson = JSON.stringify(items);

  if (fullJson.length <= threshold) {
    try {
      window.localStorage.setItem(storageKey, fullJson);
      return { written: true, trimmedCount: 0 };
    } catch {
      // Fall through to retention-based compaction on QuotaExceededError
    }
  }

  const { kept, trimmedCount } = filterForLocalCache(items, {
    isActive: options.isActive,
    getDate: options.getDate,
    retentionDays: options.retentionDays
  });

  try {
    window.localStorage.setItem(storageKey, JSON.stringify(kept));
    return { written: true, trimmedCount };
  } catch {
    // Last-resort safeguard: keep only active records locally (full history remains in Supabase)
    const activeOnly = items.filter(options.isActive);
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(activeOnly));
      return { written: true, trimmedCount: items.length - activeOnly.length };
    } catch {
      return { written: false, trimmedCount: 0 };
    }
  }
}
