import { describe, it, expect } from 'vitest';
import { parseFlexibleDate, parseDateToTimestamp, parseDateToIso, extractDateFromDgPlaceDate } from '../dateUtils.ts';
import { safeDiffDays } from '../inventoryStore.ts';

describe('dateUtils & safeDiffDays', () => {
  it('parses DD/MM/YYYY, DD.MM.YYYY, and YYYY-MM-DD consistently', () => {
    const d1 = parseFlexibleDate('04/12/2026');
    const d2 = parseFlexibleDate('04.12.2026');
    const d3 = parseFlexibleDate('2026-12-04');
    expect(d1?.getFullYear()).toBe(2026);
    expect(d1?.getMonth()).toBe(11);
    expect(d1?.getDate()).toBe(4);
    expect(d2?.getTime()).toBe(d1?.getTime());
    expect(d3?.getTime()).toBe(d1?.getTime());
  });

  it('rejects placeholders and bare numbers', () => {
    expect(parseFlexibleDate('')).toBeNull();
    expect(parseFlexibleDate('---')).toBeNull();
    expect(parseFlexibleDate('N/A')).toBeNull();
    expect(parseFlexibleDate('1123')).toBeNull();
    expect(parseDateToTimestamp('null')).toBeNull();
  });

  it('converts flexible dates to ISO YYYY-MM-DD', () => {
    expect(parseDateToIso('23/12/2026')).toBe('2026-12-23');
    expect(parseDateToIso('23.12.2026')).toBe('2026-12-23');
    expect(parseDateToIso('2026-12-23')).toBe('2026-12-23');
  });

  it('computes non-negative safeDiffDays and falls back to today when endDate is invalid', () => {
    expect(safeDiffDays('01/12/2026', '10/12/2026')).toBe(9);
    expect(safeDiffDays('10/12/2026', '01/12/2026')).toBeGreaterThanOrEqual(0);
    expect(safeDiffDays('', '10/12/2026')).toBe(0);
    expect(safeDiffDays('01/12/2026', 'N/A')).toBeGreaterThanOrEqual(0);
  });

  it('extracts DD/MM/YYYY stuffing date from DG Place and Date strings', () => {
    expect(extractDateFromDgPlaceDate('Mumbai, India / 27.10.2026')).toBe('27/10/2026');
    expect(extractDateFromDgPlaceDate('24/12/2026')).toBe('24/12/2026');
    expect(extractDateFromDgPlaceDate('')).toBe('');
  });
});
