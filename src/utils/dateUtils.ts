/**
 * Shared date parsing & ISO conversion utilities across Warehouse, Inward,
 * CFS Rents, and DateInput components.
 */

export function parseFlexibleDate(dateStr?: string | null): Date | null {
  const s = String(dateStr || '').trim();
  if (!s || /^[-—]+$/.test(s) || /^(n\/a|null|undefined|false)$/i.test(s)) {
    return null;
  }
  const parts = s.split(/[./-]/);
  if (parts.length === 3) {
    if (parts[0].length === 4) {
      const yr = parseInt(parts[0], 10);
      const mo = parseInt(parts[1], 10);
      const dy = parseInt(parts[2], 10);
      if (yr >= 2000 && yr <= 2100 && mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
        const d = new Date(yr, mo - 1, dy);
        return isNaN(d.getTime()) ? null : d;
      }
    } else if (parts[2].length === 4 || parts[2].length === 2) {
      const dy = parseInt(parts[0], 10);
      const mo = parseInt(parts[1], 10);
      const yr = parts[2].length === 2 ? 2000 + parseInt(parts[2], 10) : parseInt(parts[2], 10);
      if (yr >= 2000 && yr <= 2100 && mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
        const d = new Date(yr, mo - 1, dy);
        return isNaN(d.getTime()) ? null : d;
      }
    }
  }
  // Reject bare numeric strings like "1123" that JS Date() parses as ancient years (e.g. 1123 AD)
  if (/^\d+$/.test(s)) return null;
  const iso = new Date(s);
  if (isNaN(iso.getTime()) || iso.getFullYear() < 2000 || iso.getFullYear() > 2100) return null;
  return new Date(iso.getFullYear(), iso.getMonth(), iso.getDate());
}

export function parseDateToTimestamp(dateStr?: string | null): number | null {
  const d = parseFlexibleDate(dateStr);
  return d ? d.getTime() : null;
}

export function parseDateToIso(str?: string | null): string {
  if (!str) return '';
  const trimmed = str.trim();
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

  const parsed = parseFlexibleDate(trimmed);
  if (!parsed) return '';
  const y = parsed.getFullYear();
  const m = String(parsed.getMonth() + 1).padStart(2, '0');
  const d = String(parsed.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function extractDateFromDgPlaceDate(placeAndDateStr?: string | null): string {
  const raw = (placeAndDateStr || '').trim();
  if (!raw) return '';
  const match = raw.match(/\b(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/);
  if (!match) return '';
  const parsed = parseFlexibleDate(match[1]);
  if (!parsed) return '';
  const dd = String(parsed.getDate()).padStart(2, '0');
  const mm = String(parsed.getMonth() + 1).padStart(2, '0');
  const yyyy = parsed.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}
