import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  LOCAL_RETENTION_DAYS,
  filterForLocalCache,
  isWithinRetentionWindow,
  safeWriteLocalStorageWithRetention
} from '../retentionPolicy.ts';

describe('retentionPolicy (180-day local cache tiering)', () => {
  const fixedNow = new Date('2026-12-27T00:00:00.000Z').getTime();

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        }
      }
    });
  });

  it('keeps undated and <=180-day records while identifying >180-day closed records', () => {
    expect(LOCAL_RETENTION_DAYS).toBe(180);
    expect(isWithinRetentionWindow('', 180, fixedNow)).toBe(true);
    expect(isWithinRetentionWindow('01/11/2026', 180, fixedNow)).toBe(true);
    expect(isWithinRetentionWindow('2026-08-01T00:00:00.000Z', 180, fixedNow)).toBe(true);
    expect(isWithinRetentionWindow('01/05/2026', 180, fixedNow)).toBe(false);
    expect(isWithinRetentionWindow('2025-12-01T00:00:00.000Z', 180, fixedNow)).toBe(false);
  });

  it('filterForLocalCache always keeps active records even if older than 180 days', () => {
    const rows = [
      { id: 'old-active', active: true, date: '01/01/2025' },
      { id: 'old-closed', active: false, date: '01/01/2026' },
      { id: 'recent-closed', active: false, date: '15/11/2026' }
    ];

    const res = filterForLocalCache(rows, {
      isActive: (r) => r.active,
      getDate: (r) => r.date,
      retentionDays: 180,
      nowMs: fixedNow
    });

    expect(res.kept.map((r) => r.id)).toEqual(['old-active', 'recent-closed']);
    expect(res.trimmedCount).toBe(1);
  });

  it('safeWriteLocalStorageWithRetention compacts closed >180-day rows when exceeding soft threshold', () => {
    const oldClosed = { id: 'old-closed', active: false, date: '01/01/2025', pad: 'x'.repeat(200) };
    const oldActive = { id: 'old-active', active: true, date: '01/01/2025', pad: 'x'.repeat(200) };
    const recent = { id: 'recent', active: false, date: '20/12/2026', pad: 'x'.repeat(200) };

    const out = safeWriteLocalStorageWithRetention('test_key', [oldClosed, oldActive, recent], {
      isActive: (r) => r.active,
      getDate: (r) => r.date,
      retentionDays: 180,
      softBytesThreshold: 100
    });

    expect(out.written).toBe(true);
    expect(out.trimmedCount).toBe(1);
    const saved = JSON.parse(window.localStorage.getItem('test_key') || '[]');
    expect(saved.map((r: any) => r.id)).toEqual(['old-active', 'recent']);
  });
});
