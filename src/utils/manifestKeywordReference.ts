// Ekdant Logistics - Global Semantic Keyword Reference & Cascading Fallback Engine
// Pure generic semantic mappings across standard IMO DG Declaration and Ocean Bill of Lading formats

import {
  CONTAINER_SPECS,
  type ExtractedShipmentJSON,
  type FormatDocumentType,
  type ExtractedPallet,
  type ContainerAllocation
} from '../types/index.ts';
import { COMPANY_DEFAULTS } from '../config/companyDefaults.ts';

export interface KeywordRule {
  id: string;
  description: string;
  keywords: string[];
  excludeKeywords?: string[];
  resolver: (shipment: ExtractedShipmentJSON, docType?: FormatDocumentType) => string;
}

/**
 * Standard IMDG Code UN Regulatory Dictionary
 * Provides universal regulatory defaults for common multimodal dangerous goods.
 */
export interface ImdgUnDefinition {
  properShippingName: string;
  imoClass: string;
  packingGroup: string;
  emsNumber: string;
  segregationGroup: string;
}

export const IMDG_UN_LOOKUP: Record<string, ImdgUnDefinition> = {
  '2794': {
    properShippingName: 'BATTERIES, WET, FILLED WITH ACID',
    imoClass: '8',
    packingGroup: 'III',
    emsNumber: 'F-A, S-B',
    segregationGroup: 'SGG1 - Acids'
  },
  '2795': {
    properShippingName: 'BATTERIES, WET, FILLED WITH ALKALI',
    imoClass: '8',
    packingGroup: 'III',
    emsNumber: 'F-A, S-B',
    segregationGroup: 'SGG18 - Alkalis'
  },
  '2800': {
    properShippingName: 'BATTERIES, WET, NON-SPILLABLE',
    imoClass: '8',
    packingGroup: 'III',
    emsNumber: 'F-A, S-B',
    segregationGroup: 'SGG1 - Acids'
  },
  '3090': {
    properShippingName: 'LITHIUM METAL BATTERIES',
    imoClass: '9',
    packingGroup: 'II',
    emsNumber: 'F-A, S-I',
    segregationGroup: ''
  },
  '3091': {
    properShippingName: 'LITHIUM METAL BATTERIES CONTAINED IN EQUIPMENT',
    imoClass: '9',
    packingGroup: 'II',
    emsNumber: 'F-A, S-I',
    segregationGroup: ''
  },
  '3480': {
    properShippingName: 'LITHIUM ION BATTERIES',
    imoClass: '9',
    packingGroup: 'II',
    emsNumber: 'F-A, S-I',
    segregationGroup: ''
  },
  '3481': {
    properShippingName: 'LITHIUM ION BATTERIES CONTAINED IN EQUIPMENT',
    imoClass: '9',
    packingGroup: 'II',
    emsNumber: 'F-A, S-I',
    segregationGroup: ''
  }
};

/**
 * Synthesizes pallet identifier ranges from pallet entries, grouped deterministically by sourceFile
 * (in order of appearance) and prefix pattern.
 * Within each per-file/prefix group, collapses the first and last pallet into "FIRST TO LAST"
 * (or single "FIRST" if count === 1).
 * E.g.
 * 4533..4546 in File 1 => "4533 TO 4546"
 * 4956..4963 in File 2 => "4956 TO 4963"
 * 4964 in File 3 => "4964"
 * TAL/1703/2026..TAL/1705/2026 in File 4 => "TAL/1703/2026 TO TAL/1705/2026"
 */
export function synthesizePalletRanges(pallets: ExtractedPallet[]): string[] {
  if (!pallets || pallets.length === 0) return [];

  // Group pallets per Packing List / Invoice first (falling back to sourceFile) while preserving appearance order
  const packingListGroups: Map<string, ExtractedPallet[]> = new Map();
  pallets.forEach((p) => {
    const invKey = (p.invoiceNumber || '').trim().toUpperCase();
    const fileKey = (p.sourceFile || '').trim();
    const groupKey = invKey
      ? `INV:${invKey}`
      : fileKey && fileKey !== 'CFS_WAREHOUSE'
        ? `FILE:${fileKey}`
        : '__UNGROUPED__';
    if (!packingListGroups.has(groupKey)) {
      packingListGroups.set(groupKey, []);
    }
    packingListGroups.get(groupKey)!.push(p);
  });

  const isCalendarDate = (id: string): boolean =>
    /^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(id) ||
    /^\d{4}[./-]\d{1,2}[./-]\d{1,2}$/.test(id);

  const extractPrefixAndNum = (id: string): { prefix: string; num: number | null; suffix: string } => {
    const trimmed = (id || '').trim();
    if (!trimmed || isCalendarDate(trimmed)) {
      return { prefix: trimmed, num: null, suffix: '' };
    }
    // 1. Slash/hyphen middle counter (e.g. TAL/1703/2026 -> prefix 'TAL/', num 1703, suffix '/2026')
    const midMatch = trimmed.match(/^([A-Za-z0-9_-]*[A-Za-z][A-Za-z0-9_-]*[/-])(\d+)([/-]\d{2,4})$/);
    if (midMatch) {
      return { prefix: midMatch[1], num: parseInt(midMatch[2], 10), suffix: midMatch[3] };
    }
    // 2. Trailing integer (e.g. 4533, P-01, PLT-12, TAL/2026/01)
    const endMatch = trimmed.match(/^([A-Za-z0-9_/-]*?)(\d+)$/);
    if (endMatch) {
      return { prefix: endMatch[1], num: parseInt(endMatch[2], 10), suffix: '' };
    }
    return { prefix: trimmed, num: null, suffix: '' };
  };

  const allRanges: string[] = [];

  for (const group of packingListGroups.values()) {
    const seriesBuckets: Map<string, Array<{ id: string; num: number }>> = new Map();

    for (const p of group) {
      const id = (p.palletNumber || '').trim();
      const info = extractPrefixAndNum(id);
      if (info.num === null) continue;
      const key = `${info.prefix}__${info.suffix}`;
      if (!seriesBuckets.has(key)) {
        seriesBuckets.set(key, []);
      }
      seriesBuckets.get(key)!.push({ id, num: info.num });
    }

    for (const entries of seriesBuckets.values()) {
      entries.sort((a, b) => a.num - b.num);
      let runStart = entries[0];
      let runEnd = entries[0];

      for (let i = 1; i < entries.length; i++) {
        const curr = entries[i];
        if (curr.num <= runEnd.num + 1) {
          runEnd = curr;
        } else {
          allRanges.push(runStart.id === runEnd.id ? runStart.id : `${runStart.id} TO ${runEnd.id}`);
          runStart = curr;
          runEnd = curr;
        }
      }
      allRanges.push(runStart.id === runEnd.id ? runStart.id : `${runStart.id} TO ${runEnd.id}`);
    }
  }

  return allRanges;
}

/**
 * Returns today's date formatted as DD.MM.YYYY for DG declaration defaults.
 */
export function getTodayDgFormattedDate(): string {
  const now = new Date();
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const yyyy = now.getFullYear();
  return `${dd}.${mm}.${yyyy}`;
}

/**
 * Combines two delimited strings (e.g. model codes or brands) using " / " while preserving order and removing duplicates.
 */
export function joinDistinctSlashValues(a?: string, b?: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [a, b]) {
    if (!raw) continue;
    for (const part of raw.split(/\s*\/\s*/)) {
      const clean = part.trim();
      const key = clean.toUpperCase();
      if (clean && !seen.has(key)) {
        seen.add(key);
        out.push(clean);
      }
    }
  }
  return out.join(' / ');
}

/**
 * Merges duplicate rows sharing the same Pallet Number within the same invoice
 * (e.g. mixed-SKU pallets with continuation row No. of Pallets = 000):
 * - Sums `boxCount` (Qty/Pallet) and `netWeightKg`
 * - Keeps the first non-zero row's `grossWeightKg` (avoids double-counting combined pallet gross)
 * - Joins distinct `modelCode` and `brand` values with " / "
 * - Preserves all other metadata from the primary (first) row so only 1 physical pallet entry lands in inventory.
 */
export function mergeDuplicatePalletsWithinInvoice<T extends ExtractedPallet>(
  pallets: T[],
  fallbackInvoiceNumber?: string
): T[] {
  if (!Array.isArray(pallets) || pallets.length <= 1) return pallets;

  const normInv = (v?: string) => (v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const normPlt = (v?: string) => (v || '').trim().replace(/^#/, '').toUpperCase();

  const merged: T[] = [];
  const indexByKey = new Map<string, number>();

  for (const p of pallets) {
    const pKey = normPlt(p.palletNumber);
    if (!pKey || pKey === 'NULL') {
      merged.push(p);
      continue;
    }
    const iKey = normInv(p.invoiceNumber || fallbackInvoiceNumber);
    const key = `${iKey}::${pKey}`;
    const existingIdx = indexByKey.get(key);
    if (existingIdx === undefined) {
      indexByKey.set(key, merged.length);
      merged.push({ ...p });
      continue;
    }

    const existing = merged[existingIdx];
    const combinedNet = Number(((existing.netWeightKg || 0) + (p.netWeightKg || 0)).toFixed(3));
    const keptGross = (existing.grossWeightKg || 0) > 0
      ? existing.grossWeightKg
      : (p.grossWeightKg || 0);

    merged[existingIdx] = {
      ...existing,
      boxCount: (existing.boxCount || 0) + (p.boxCount || 0),
      netWeightKg: combinedNet,
      grossWeightKg: keptGross,
      modelCode: joinDistinctSlashValues(existing.modelCode, p.modelCode),
      brand: joinDistinctSlashValues(existing.brand, p.brand) || existing.brand || p.brand,
      invoiceNumber: existing.invoiceNumber || p.invoiceNumber,
      sourceFile: existing.sourceFile || p.sourceFile
    };
  }

  return merged;
}

/**
 * Converts a non-negative integer into uppercase English words (e.g. 5 -> "FIVE", 34 -> "THIRTY-FOUR").
 */
export function formatIntegerToWordsUpper(num: number): string {
  const n = Math.floor(Math.abs(Number(num) || 0));
  if (n === 0) return 'ZERO';

  const ones = [
    '', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE',
    'TEN', 'ELEVEN', 'TWELVE', 'THIRTEEN', 'FOURTEEN', 'FIFTEEN', 'SIXTEEN',
    'SEVENTEEN', 'EIGHTEEN', 'NINETEEN'
  ];
  const tens = ['', '', 'TWENTY', 'THIRTY', 'FORTY', 'FIFTY', 'SIXTY', 'SEVENTY', 'EIGHTY', 'NINETY'];

  const belowThousand = (v: number): string => {
    if (v === 0) return '';
    if (v < 20) return ones[v];
    if (v < 100) {
      const t = Math.floor(v / 10);
      const r = v % 10;
      return r > 0 ? `${tens[t]}-${ones[r]}` : tens[t];
    }
    const h = Math.floor(v / 100);
    const rem = v % 100;
    return rem > 0 ? `${ones[h]} HUNDRED ${belowThousand(rem)}` : `${ones[h]} HUNDRED`;
  };

  if (n < 1000) return belowThousand(n);
  const thousands = Math.floor(n / 1000);
  const rem = n % 1000;
  return rem > 0
    ? `${belowThousand(thousands)} THOUSAND ${belowThousand(rem)}`
    : `${belowThousand(thousands)} THOUSAND`;
}

/**
 * Strips any legacy "PALLET NOS:" prefixes/lines and stale cross-invoice range lines,
 * ensures `includeConsigneeName` (when provided for BL formats) is present without duplicating,
 * and appends clean per-packing-list pallet ranges (one range per line, without "PALLET NOS:").
 */
export function normalizeShippingMarksWithPalletRanges(
  rawMarks: string,
  pallets?: ExtractedPallet[],
  includeConsigneeName?: string
): string {
  const cleanConsignee = (includeConsigneeName || '').trim();
  const normalizedConsignee = cleanConsignee.replace(/\s+/g, ' ').toLowerCase();
  const palletIdSet = new Set(
    (pallets || [])
      .map((p) => (p.palletNumber || '').trim().toUpperCase())
      .filter(Boolean)
  );
  const hasPallets = (pallets || []).length > 0;
  const synthesizedRanges = hasPallets ? synthesizePalletRanges(pallets!) : [];

  const isStandalonePalletRangeLine = (trimmedLine: string): boolean => {
    if (!trimmedLine) return false;
    if (/^PALLET\s*NOS?:?\b/i.test(trimmedLine)) return true;
    if (/^total\s+\d+\s+(?:pallets?|plts?|boxes?|pkgs?|packages?|units?)\b/i.test(trimmedLine)) return true;
    if (!hasPallets) return false;
    if (/^[A-Z0-9_/-]*\d+[A-Z0-9_/-]*\s*(?:-|–|TO)\s*[A-Z0-9_/-]*\d+[A-Z0-9_/-]*$/i.test(trimmedLine)) {
      return true;
    }
    const parts = trimmedLine.split(',').map((s) => s.trim()).filter(Boolean);
    if (
      parts.length > 0 &&
      parts.every(
        (part) =>
          /^[A-Z0-9_/-]*\d+[A-Z0-9_/-]*\s*(?:-|–|TO)\s*[A-Z0-9_/-]*\d+[A-Z0-9_/-]*$/i.test(part) ||
          palletIdSet.has(part.toUpperCase())
      )
    ) {
      return true;
    }
    return false;
  };

  const preJoinedMarks = (rawMarks || '').replace(/([A-Z0-9_/-]*\d+[A-Z0-9_/-]*)\s*[-–]\s*\r?\n\s*([A-Z0-9_/-]*\d+[A-Z0-9_/-]*)/gi, '$1 - $2');
  const baseLines = preJoinedMarks
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*PALLET\s*NOS?:\s*/i, '').trim())
    .filter((line) => {
      if (!line) return false;
      if (hasPallets && /^[A-Z0-9_/-]*\d+[A-Z0-9_/-]*\s*[-–]\s*$/i.test(line)) return false;
      if (isStandalonePalletRangeLine(line)) return false;
      return true;
    });

  const meaningfulBaseLines =
    cleanConsignee || synthesizedRanges.length > 0
      ? baseLines.filter((l) => !/^(?:N\/?M|NIL|NONE|NO\s*MARKS?)$/i.test(l))
      : baseLines;

  // Prefer extracted invoice Marks & Nos header (e.g. "EINT/ OMAN") when present.
  // Fall back to Consignee Name only if no explicit buyer/port mark header exists.
  const isCountOrRangeOnlyLine = (line: string): boolean => {
    const trimmed = line.trim();
    if (!trimmed) return true;
    if (/^total\s+\d+\s+(?:pallets?|plts?|boxes?|pkgs?|packages?|units?)\b/i.test(trimmed)) return true;
    if (/^[A-Z0-9_/-]*\d+[A-Z0-9_/-]*\s*(?:-|–|TO)\s*[A-Z0-9_/-]*\d+[A-Z0-9_/-]*$/i.test(trimmed)) return true;
    return false;
  };
  const hasExtractedMarkHeader = meaningfulBaseLines.some((line) => !isCountOrRangeOnlyLine(line));

  const hasConsigneeAlready =
    Boolean(normalizedConsignee) &&
    meaningfulBaseLines.some((line) => line.replace(/\s+/g, ' ').toLowerCase().includes(normalizedConsignee));

  const shouldPrependConsigneeFallback =
    Boolean(cleanConsignee) && !hasConsigneeAlready && !hasExtractedMarkHeader;

  const combined = [
    ...(shouldPrependConsigneeFallback ? [cleanConsignee] : []),
    ...meaningfulBaseLines,
    ...synthesizedRanges
  ];
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const line of combined) {
    const key = line
      .trim()
      .toUpperCase()
      .replace(/\s*(?:-|–|TO)\s*/g, ' TO ');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(line.trim());
  }
  return deduped.join('\n');
}

/**
 * Aggregates all distinct product brands from shipment.brandName and pallet rows,
 * splitting delimited brand lists cleanly and filtering placeholder/sub-brand noise.
 */
export function resolveShipmentBrandsLabel(
  shipment: Pick<ExtractedShipmentJSON, 'brandName' | 'pallets'>
): string {
  const candidates: string[] = [];
  if (shipment.brandName && shipment.brandName.trim()) {
    candidates.push(...shipment.brandName.split(/[,;\r\n]+|\s+\/\s+/));
  }
  (shipment.pallets || []).forEach((p) => {
    if (p.brand && p.brand.trim()) {
      candidates.push(...p.brand.split(/[,;\r\n]+|\s+\/\s+/));
    }
  });

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of candidates) {
    const clean = raw.trim();
    if (!clean || /^(?:N\/?A|NIL|NONE|-|—)$/i.test(clean)) continue;
    if (/dynex|matrix|\bmax\b/i.test(clean)) continue;
    const key = clean.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(clean);
  }
  return unique.join(', ');
}

/**
 * Cleans the technical / commodity description for DG and BL documents:
 * - Strips "AUTOMOTIVE"
 * - Strips commercial marketing & brand lines (e.g. "BRAND NEW CAR BATTERY", "BRAND NAME : DYNEX MATRIX / DYNEX MAX")
 * - Strips redundant parenthetical duplicates (e.g. "(LEAD ACID STORAGE BATTERIES)")
 * - Deduplicates repeated lines and falls back cleanly to 'LEAD ACID STORAGE BATTERIES'
 */
export function cleanTechnicalName(desc?: string): string {
  if (!desc || !desc.trim()) return 'LEAD ACID STORAGE BATTERIES';

  const cleanedLines = desc
    .split(/\r?\n/)
    .map((rawLine) => {
      let line = rawLine.trim();
      if (!line) return '';
      line = line
        .replace(/\bBRAND\s*NAME\s*[:-].*?(?=\s*\[HSN:|$)/gi, '')
        .replace(/\bBRAND\s*[:-]\s*(?:DYNEX|MATRIX|MAX)[^\r\n]*/gi, '')
        .replace(/\bBRAND\s+NEW\s+CAR\s+BATTER(?:Y|IES)\b/gi, '')
        .replace(/\bCAR\s+BATTER(?:Y|IES)\b/gi, '')
        .replace(/\bDYNEX(?:\s+(?:MATRIX|MAX))?(?:\s*\/\s*DYNEX\s+MAX)?\b/gi, '')
        .replace(/\bAUTOMOTIVE\b/gi, '')
        .replace(/\(\s*LEAD\s+ACID\s+STORAGE\s+BATTERIES\s*\)/gi, '')
        .replace(/\[HSN:\s*[^\]]*\]/gi, '')
        .replace(/\(\s*\)/g, '')
        .replace(/\s{2,}/g, ' ')
        .replace(/^[\s,/-]+|[\s,/-]+$/g, '')
        .trim();
      if (!line) return '';
      if (/^(?:brand\s*new|brand\s*name|dynex|matrix|max\b|car\s*batter)/i.test(line)) {
        return '';
      }
      return line;
    })
    .filter(Boolean);

  const seen = new Set<string>();
  const uniqueLines: string[] = [];
  for (const line of cleanedLines) {
    const key = line.toUpperCase();
    if (!seen.has(key)) {
      seen.add(key);
      uniqueLines.push(line);
    }
  }

  const result = uniqueLines.join(' ').replace(/\s{2,}/g, ' ').trim();
  if (!result || /^(?:NA|N\/A|NIL|NONE|-)$/i.test(result)) {
    return 'LEAD ACID STORAGE BATTERIES';
  }
  return result;
}

/**
 * Canonical 15-line DG Box 14 description shared uniformly across ALL DG formats.
 * Guarantees no "AUTOMOTIVE", no commercial brand/marketing text, no shipping marks,
 * and zero repeated sections/lines.
 */
/**
 * Migrates legacy/stale declarant or emergency contact strings (e.g. SUJOY)
 * to the active Export Manager while preserving any custom operator name.
 */
export function sanitizeLegacyDeclarant(rawVal?: string, fallback = 'MR. AMIT PAL EXPORT MANAGER'): string {
  const val = (rawVal || '').trim();
  if (!val) return fallback;
  if (/sujoy/i.test(val)) {
    return val
      .replace(/MR\.?\s*SUJOY(?:\s+(?:EXPORT\s+MANAGER|MANAGER\s*-?\s*EXPORTS?))?/gi, fallback)
      .replace(/SUJOY/gi, COMPANY_DEFAULTS.emergencyContactName);
  }
  return val;
}

/**
 * Migrates legacy/stale emergency contact numbers (e.g. 9830*) to the active contact number.
 */
export function sanitizeLegacyEmergencyPhone(rawVal?: string): string {
  const val = (rawVal || '').trim();
  if (!val || /9830/i.test(val)) {
    return COMPANY_DEFAULTS.emergencyContactPhone;
  }
  return val;
}

/**
 * Normalizes legacy/stale UN numbers (e.g. 2627) to UN 2794 for wet lead-acid battery cargo.
 */
export function sanitizeLegacyUnNumber(
  rawVal?: string,
  properShippingName?: string,
  productDescription?: string
): string {
  const cleaned = (rawVal || '').replace(/^(?:UN\s*(?:NO\.?)?\s*[:.-]?\s*)+/i, '').trim();
  const digits = cleaned.replace(/\D/g, '');
  const isBatteryCargo = /batter|acid/i.test(`${properShippingName || ''} ${productDescription || ''}`);
  if (!cleaned || (digits === '2627' && (isBatteryCargo || !properShippingName)) || digits === COMPANY_DEFAULTS.unNumber) {
    return COMPANY_DEFAULTS.unNumber;
  }
  return cleaned;
}

export function buildStandardDgCargoDescription(shipment: ExtractedShipmentJSON): string {
  const unNo = sanitizeLegacyUnNumber(shipment.unNumber, shipment.properShippingName, shipment.productDescription);
  const unDigits = unNo.replace(/\D/g, '');
  const imdg = IMDG_UN_LOOKUP[unDigits] || IMDG_UN_LOOKUP[COMPANY_DEFAULTS.unNumber];
  const psn = (shipment.properShippingName || imdg?.properShippingName || COMPANY_DEFAULTS.properShippingName).trim();
  const rawTech = (shipment.productDescription || '').trim();
  const techName = cleanTechnicalName(rawTech && rawTech.toLowerCase() !== psn.toLowerCase() ? rawTech : '');
  const imoClass = (shipment.imoClass || imdg?.imoClass || COMPANY_DEFAULTS.imoClass).trim();
  const rawEms = (shipment.emsNumber || imdg?.emsNumber || COMPANY_DEFAULTS.emsNumber).trim();
  const cleanEms = rawEms ? rawEms.replace(/,/g, '-').replace(/\s+/g, '') : 'F-A-S-B';

  let unPkg = (shipment.unPackingCode || COMPANY_DEFAULTS.unPackingCode).trim();
  if (unPkg.includes('19700007')) {
    unPkg = unPkg.replace('19700007', '19700134');
  }

  const livePalletCount = shipment.pallets && shipment.pallets.length > 0 ? shipment.pallets.length : 0;
  const liveBoxCount = shipment.pallets && shipment.pallets.length > 0
    ? shipment.pallets.reduce((s, p) => s + (p.boxCount || 0), 0)
    : 0;
  const outerCount = livePalletCount || shipment.totalPallets || shipment.outerPackagingCount || 0;
  const innerCount = liveBoxCount || shipment.totalBoxes || shipment.innerPackageCount || shipment.totalPackages || 0;
  const emergencyContactPhone = sanitizeLegacyEmergencyPhone(shipment.emergencyContactPhone);
  const emergencyContactName = sanitizeLegacyDeclarant(shipment.emergencyContactName, COMPANY_DEFAULTS.emergencyContactName);

  const lines: string[] = [
    `PROPER SHIPPING NAME(PSN): ${psn}`,
    `TECHNICAL NAME: ${techName}`,
    `CLASS: ${imoClass}`,
    'SUB CLASS: NA',
    `UN NO: ${unNo}`,
    `EMS: ${cleanEms}`,
    `MARINE POLLUTANT : ${shipment.marinePollutant ? 'YES' : 'NA'}`,
    `UN PACKING CODE: ${unPkg || COMPANY_DEFAULTS.unPackingCode}`,
    'PG (Packaging Group) : N.A',
    `OUTER: ${outerCount} PALLETS`,
    `INNER: ${innerCount} CORRUGATED BOXES`,
    '*FLASH POINT: N.A',
    '*LTD QTY: N.A',
    `EMERGENCY CONTACT NO. & NAME: ${emergencyContactName}`,
    `MOB :${emergencyContactPhone}`
  ];

  const seen = new Set<string>();
  return lines
    .filter((line) => {
      const key = line.trim().toUpperCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join('\n');
}

/**
 * Ensures stale cached overrides in DG Box 14 cannot re-introduce banned commercial lines,
 * legacy "COMMODITY / DESCRIPTION:" blocks, "AUTOMOTIVE", or shipping marks.
 */
export function sanitizeDgCargoOverride(rawVal: string | undefined, fallbackCleanBlock: string): string {
  const val = (rawVal || '').trim();
  if (!val) return fallbackCleanBlock;
  if (
    /COMMODITY\s*\/\s*DESCRIPTION|DG\s*CLASSIFICATION|SEPARATION\s*\/\s*SEGREGATION|\bAUTOMOTIVE\b|BRAND\s*NEW\s*CAR\s*BATTERY|BRAND\s*NAME\s*:|\bDYNEX\b|\(\s*LEAD\s+ACID\s+STORAGE\s+BATTERIES\s*\)/i.test(
      val
    )
  ) {
    return fallbackCleanBlock;
  }
  const isPalletRangeLine = (trimmed: string): boolean => {
    if (/^PALLET\s*NOS?:?\b/i.test(trimmed)) return true;
    if (/^[A-Z0-9_/-]*\d+[A-Z0-9_/-]*\s+(?:TO|-)\s+[A-Z0-9_/-]*\d+[A-Z0-9_/-]*$/i.test(trimmed)) return true;
    const commaParts = trimmed.split(',').map((p) => p.trim()).filter(Boolean);
    if (
      commaParts.length >= 2 &&
      commaParts.every((p) => /^[A-Z0-9_/-]*\d+[A-Z0-9_/-]*(?:\s+(?:TO|-)\s+[A-Z0-9_/-]*\d+[A-Z0-9_/-]*)?$/i.test(p))
    ) {
      return true;
    }
    return false;
  };

  const seen = new Set<string>();
  return val
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => {
      if (!l) return false;
      if (isPalletRangeLine(l)) return false;
      const k = l.toUpperCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .join('\n');
}

/**
 * Deterministic Sequential Bin-Packing for 20' GP Containers
 * Hard constraints:
 * - Maximum 34 Pallets per 20' GP container (from CONTAINER_SPECS['20GP'])
 * - Maximum 25,000 kg cargo gross payload per 20' GP container
 * - Default Tare Weight: 2,150 kg per container
 * Automatically closes the current container and spawns the next (Container 2, Container 3, ...)
 * whenever adding a pallet would exceed either maxPallets or maxPayloadKg.
 */
export function autoAllocate20GPContainers(
  pallets: ExtractedPallet[],
  existingContainers?: ContainerAllocation[],
  rawContainerNumber?: string,
  rawSealNumber?: string
): ContainerAllocation[] {
  const gpSpecs = CONTAINER_SPECS['20GP'];
  const maxPallets = gpSpecs.maxPallets;
  const maxPayloadKg = gpSpecs.maxPayloadKg;
  const defaultTareKg = gpSpecs.tareWeightKg;
  const rawConts = (rawContainerNumber || '')
    .split(/[,/]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const rawSeals = (rawSealNumber || '')
    .split(/[,/]/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (!pallets || pallets.length === 0) {
    const existing = existingContainers?.[0];
    return [
      {
        id: 'container-1',
        label: 'Container 1',
        containerNumber: existing?.containerNumber || rawConts[0] || '',
        sealNumber: existing?.sealNumber || rawSeals[0] || '',
        containerType: '20GP',
        tareWeightKg: existing?.tareWeightKg || defaultTareKg,
        bookingNumber: existing?.bookingNumber,
        palletIndices: [],
        maxPayloadKg,
        maxPallets,
        pallets: [],
        assignedPalletIds: [],
        totalGrossWeightKg: 0,
        totalNetWeightKg: 0,
        totalPackages: 0,
        totalPallets: 0,
        isOverweight: false,
        isOverCapacity: false,
        hasDangerousGoods: false
      }
    ];
  }

  const resolveInvoiceGroupKey = (p: ExtractedPallet): string => {
    const directInv = (p.invoiceNumber || '').trim().toUpperCase();
    if (directInv) return directInv;
    const sf = (p.sourceFile || '').trim().toUpperCase();
    return sf || '__DEFAULT_GROUP__';
  };

  const buildContainerAlloc = (
    cIdx: number,
    indices: number[],
    existing?: ContainerAllocation
  ): ContainerAllocation => {
    const cPallets = indices.map((idx) => pallets[idx]).filter(Boolean);
    const gross = Number(cPallets.reduce((s, cp) => s + (cp.grossWeightKg || 0), 0).toFixed(3));
    const net = Number(cPallets.reduce((s, cp) => s + (cp.netWeightKg || 0), 0).toFixed(3));
    const boxes = cPallets.reduce((s, cp) => s + (cp.boxCount || 0), 0);

    return {
      id: existing?.id || `container-${cIdx + 1}`,
      label: existing?.label || `Container ${cIdx + 1}`,
      containerNumber: existing?.containerNumber || rawConts[cIdx] || '',
      sealNumber: existing?.sealNumber || rawSeals[cIdx] || '',
      containerType: '20GP',
      tareWeightKg: existing?.tareWeightKg || defaultTareKg,
      bookingNumber: existing?.bookingNumber,
      palletIndices: indices,
      maxPayloadKg,
      maxPallets,
      pallets: cPallets as any,
      assignedPalletIds: cPallets.map((cp) => cp.palletNumber),
      totalGrossWeightKg: gross,
      totalNetWeightKg: net,
      totalPackages: boxes,
      totalPallets: cPallets.length,
      isOverweight: gross > maxPayloadKg,
      isOverCapacity: cPallets.length > maxPallets,
      hasDangerousGoods: false
    };
  };

  // Group pallet indices by invoiceNumber so all pallets of the same invoice stay in one container whenever <= 25,000 kg & <= 34 pallets
  const invoiceGroups: Array<{ key: string; indices: number[]; totalGross: number }> = [];
  const groupIdxByKey = new Map<string, number>();

  for (let i = 0; i < pallets.length; i++) {
    const key = resolveInvoiceGroupKey(pallets[i]);
    let gIdx = groupIdxByKey.get(key);
    if (gIdx === undefined) {
      gIdx = invoiceGroups.length;
      groupIdxByKey.set(key, gIdx);
      invoiceGroups.push({ key, indices: [], totalGross: 0 });
    }
    invoiceGroups[gIdx].indices.push(i);
    invoiceGroups[gIdx].totalGross += pallets[i].grossWeightKg || 0;
  }

  const bins: Array<{ indices: number[]; grossKg: number }> = [];

  for (const grp of invoiceGroups) {
    const grpFitsSingleContainer = grp.indices.length <= maxPallets && grp.totalGross <= maxPayloadKg;

    if (grpFitsSingleContainer) {
      // Try placing the entire invoice intact into the first existing container with enough capacity
      const existingBin = bins.find(
        (b) => b.indices.length + grp.indices.length <= maxPallets && b.grossKg + grp.totalGross <= maxPayloadKg
      );
      if (existingBin) {
        existingBin.indices.push(...grp.indices);
        existingBin.grossKg += grp.totalGross;
      } else {
        // Spawn a dedicated new container so all pallets of this invoice stay together
        bins.push({
          indices: [...grp.indices],
          grossKg: grp.totalGross
        });
      }
      continue;
    }

    // Invoice itself exceeds 34 pallets or 25,000 kg -> start a fresh container (or reuse one if empty) and pack pallet-by-pallet strictly within caps
    let activeBin = bins.find((b) => b.indices.length === 0);
    if (!activeBin) {
      activeBin = { indices: [], grossKg: 0 };
      bins.push(activeBin);
    }

    for (const pIdx of grp.indices) {
      const pGross = pallets[pIdx].grossWeightKg || 0;
      const fitsActive =
        activeBin.indices.length === 0 ||
        (activeBin.indices.length + 1 <= maxPallets && activeBin.grossKg + pGross <= maxPayloadKg);

      if (!fitsActive) {
        // Check if another already-open bin can absorb this pallet cleanly before opening another container
        const fallbackBin = bins.find(
          (b) => b.indices.length + 1 <= maxPallets && b.grossKg + pGross <= maxPayloadKg
        );
        if (fallbackBin) {
          fallbackBin.indices.push(pIdx);
          fallbackBin.grossKg += pGross;
          continue;
        }
        activeBin = { indices: [], grossKg: 0 };
        bins.push(activeBin);
      }

      activeBin.indices.push(pIdx);
      activeBin.grossKg += pGross;
    }
  }

  if (bins.length === 0) {
    return [buildContainerAlloc(0, [], existingContainers?.[0])];
  }

  return bins.map((b, cIdx) => buildContainerAlloc(cIdx, b.indices, existingContainers?.[cIdx]));
}

/**
 * Deterministically normalizes and enriches shipment state:
 * 1. OCR / typo sanitization across corporate names and declarant
 * 2. Boilerplate stripping from marks and description
 * 3. Regulatory IMDG UN enrichment (Proper Shipping Name, EMS, Segregation)
 * 4. Pallet range synthesis appended to shippingMarks
 * 5. Routing and declaration fallback cascades
 */
export function normalizeShipmentState(raw: ExtractedShipmentJSON): ExtractedShipmentJSON {
  const clean: ExtractedShipmentJSON = { ...raw };

  // 1. OCR / Header Typo & Whitespace Sanitization
  const sanitizeSuffix = (name: string): string => {
    if (!name) return '';
    return name
      .replace(/\bLIMITESD\b/gi, 'LIMITED')
      .replace(/\bPVTD\b/gi, 'PVT')
      .trim();
  };

  clean.shipperName = sanitizeSuffix(clean.shipperName);
  clean.consigneeName = sanitizeSuffix(clean.consigneeName);
  clean.notifyPartyName = sanitizeSuffix(clean.notifyPartyName);
  clean.dgDeclarantName = sanitizeSuffix(clean.dgDeclarantName);

  // Strip empty form boilerplate lines (e.g. "Brand :", "B/L NO :", "B/L Date :")
  const stripBoilerplate = (text: string): string => {
    if (!text) return '';
    return text
      .split('\n')
      .filter(line => !/^(brand|b\/l\s*no|b\/l\s*date|invoice\s*no|date)\s*:\s*$/i.test(line.trim()))
      .join('\n')
      .trim();
  };

  clean.shippingMarks = stripBoilerplate(clean.shippingMarks);
  const strippedDesc = stripBoilerplate(clean.productDescription);
  clean.productDescription = strippedDesc ? cleanTechnicalName(strippedDesc) : '';

  // 2. Standard IMDG Code UN-Number Regulatory Enrichment & Prefix Sanitization
  if (clean.unNumber && clean.unNumber.trim()) {
    const sanitized = sanitizeLegacyUnNumber(clean.unNumber, clean.properShippingName, clean.productDescription);
    const unDigits = sanitized.replace(/\D/g, '');
    clean.unNumber = unDigits.length === 4 ? unDigits : sanitized;
    if (clean.dgDeclarantName && /sujoy/i.test(clean.dgDeclarantName)) {
      clean.dgDeclarantName = sanitizeLegacyDeclarant(clean.dgDeclarantName);
    }
    if (clean.emergencyContactName && /sujoy/i.test(clean.emergencyContactName)) {
      clean.emergencyContactName = sanitizeLegacyDeclarant(clean.emergencyContactName, 'MR. AMIT PAL');
    }
    const imdgRef = IMDG_UN_LOOKUP[clean.unNumber] || IMDG_UN_LOOKUP[unDigits];

    if (imdgRef) {
      // If properShippingName is empty, or equals/contains the commercial productDescription,
      // override with official IMDG PSN and keep commercial description in productDescription
      const currentPsn = (clean.properShippingName || '').trim();
      const currentDesc = (clean.productDescription || '').trim();

      const isPsnCommercial =
        !currentPsn ||
        (currentDesc && currentPsn.toLowerCase().includes(currentDesc.toLowerCase())) ||
        (currentDesc && currentDesc.toLowerCase().includes(currentPsn.toLowerCase())) ||
        currentPsn.toLowerCase() !== imdgRef.properShippingName.toLowerCase();

      if (isPsnCommercial) {
        clean.properShippingName = imdgRef.properShippingName;
      }
      if (!clean.imoClass || clean.imoClass.trim() === '') {
        clean.imoClass = imdgRef.imoClass;
      }
      if (!clean.packingGroup || clean.packingGroup.trim() === '') {
        clean.packingGroup = imdgRef.packingGroup;
      }
      if (!clean.emsNumber || clean.emsNumber.trim() === '') {
        clean.emsNumber = imdgRef.emsNumber;
      }
      if (!clean.segregationGroup || clean.segregationGroup.trim() === '') {
        clean.segregationGroup = imdgRef.segregationGroup;
      }
      clean.isDangerousGoods = true;
    }
  }

  // 3. Guarantee shipment.pallets Hydration & Fallback Synthesis
  let primaryBrand = (clean.brandName || '').trim();
  if (!primaryBrand) {
    const marksAndDesc = `${clean.shippingMarks || ''}\n${clean.productDescription || ''}`;
    const brandMatch = marksAndDesc.match(/BRAND\s*[:.-]?\s*([A-Za-z0-9\s_-]+?)(?=\n|;|\/|\[|\(|$)/i);
    if (brandMatch && brandMatch[1].trim()) {
      primaryBrand = brandMatch[1].trim();
      clean.brandName = primaryBrand;
    }
  }

  if (!clean.pallets || clean.pallets.length === 0) {
    const marksAndDesc = `${clean.shippingMarks || ''}\n${clean.productDescription || ''}`;
    const synthesizedIds: string[] = [];

    // Parse pallet ranges in shippingMarks/productDescription: e.g. "5644 - 5655", "P-01 TO P-22", "PLT-1 - 12"
    const rangeMatch = marksAndDesc.match(/(?:PALLET(?:S|\s*NOS?\.?)?[:.\s]*)?([A-Z0-9_-]*\d+)\s*(?:-|TO|\.\.\.)\s*([A-Z0-9_-]*\d+)/i);
    if (rangeMatch) {
      const startStr = rangeMatch[1].trim();
      const endStr = rangeMatch[2].trim();
      const startDigitsMatch = startStr.match(/\d+$/);
      const endDigitsMatch = endStr.match(/\d+$/);

      if (startDigitsMatch && endDigitsMatch) {
        const prefix = startStr.slice(0, startDigitsMatch.index);
        const startNum = parseInt(startDigitsMatch[0], 10);
        const endNum = parseInt(endDigitsMatch[0], 10);
        const padLen = startDigitsMatch[0].length;

        if (endNum >= startNum && endNum - startNum + 1 <= 100) {
          for (let n = startNum; n <= endNum; n++) {
            synthesizedIds.push(`${prefix}${n.toString().padStart(padLen, '0')}`);
          }
        }
      }
    }

    // Fallback if no valid range parsed: check totalPallets or outerPackagingCount
    const countFallback = clean.totalPallets || clean.outerPackagingCount || 0;
    if (synthesizedIds.length === 0 && countFallback > 0 && countFallback <= 100) {
      for (let i = 1; i <= countFallback; i++) {
        synthesizedIds.push(`PLT-${i.toString().padStart(2, '0')}`);
      }
    }

    if (synthesizedIds.length > 0) {
      const palletCount = synthesizedIds.length;
      const totalBoxes = clean.totalBoxes || clean.totalPackages || clean.innerPackageCount || 0;
      const totalGross = clean.grossWeightKg || 0;
      const totalNet = clean.netWeightKg || 0;
      const baseBoxes = palletCount > 0 ? Math.floor(totalBoxes / palletCount) : 0;
      const remainderBoxes = palletCount > 0 ? totalBoxes % palletCount : 0;
      const baseGross = palletCount > 0 ? Number((totalGross / palletCount).toFixed(2)) : 0;
      const baseNet = palletCount > 0 ? Number((totalNet / palletCount).toFixed(2)) : 0;

      const model = clean.productDescription ? clean.productDescription.split('\n')[0].slice(0, 30).trim() : (clean.brandName || '');

      clean.pallets = synthesizedIds.map((pId, idx) => ({
        palletNumber: pId,
        modelCode: model,
        brand: primaryBrand || undefined,
        invoiceNumber: (clean.invoiceNumbers && clean.invoiceNumbers.length === 1) ? clean.invoiceNumbers[0] : undefined,
        boxCount: baseBoxes + (idx < remainderBoxes ? 1 : 0),
        grossWeightKg: baseGross,
        netWeightKg: baseNet,
        sourceFile: 'Synthesized from Shipment Manifest'
      }));

      if (!clean.totalPallets || clean.totalPallets === 0) {
        clean.totalPallets = palletCount;
      }
      if (!clean.outerPackagingCount || clean.outerPackagingCount === 0) {
        clean.outerPackagingCount = palletCount;
      }
    }
  }

  // Row-level fallback hydration for brand and source invoice on all pallets
  if (clean.pallets && clean.pallets.length > 0) {
    clean.pallets = clean.pallets.map((p) => {
      let pBrand = (p.brand || '').trim();
      if (!pBrand && primaryBrand) {
        pBrand = primaryBrand;
      }

      let pInv = (p.invoiceNumber || '').trim();
      if (!pInv) {
        if (clean.invoiceNumbers && clean.invoiceNumbers.length === 1) {
          pInv = clean.invoiceNumbers[0];
        } else if (clean.invoiceNumbers && clean.invoiceNumbers.length > 1 && p.sourceFile) {
          const matchingInv = clean.invoiceNumbers.find(inv =>
            p.sourceFile.toLowerCase().includes(inv.toLowerCase())
          );
          if (matchingInv) {
            pInv = matchingInv;
          }
        }
      }

      return {
        ...p,
        brand: pBrand || undefined,
        invoiceNumber: pInv || undefined
      };
    });
  }

  // 4. Deterministic Pallet Range Synthesis into shippingMarks (per packing list, without "PALLET NOS:")
  if (clean.pallets && clean.pallets.length > 0) {
    clean.shippingMarks = normalizeShippingMarksWithPalletRanges(clean.shippingMarks || '', clean.pallets);
  }

  // 5. Strict 20' GP Hard-Lock & Deterministic Multi-Container Auto-Split Engine
  clean.containerType = '20GP';
  if (!clean.tareWeightKg || clean.tareWeightKg === 0) {
    clean.tareWeightKg = 2150;
  }

  // Deterministically allocate pallets across 20' GP containers (Max 22 Pallets / 25,000 kg)
  clean.containers = autoAllocate20GPContainers(
    clean.pallets || [],
    clean.containers,
    clean.containerNumber,
    clean.sealNumber
  );

  // Synchronize containerNumber & sealNumber across all allocated containers
  if (clean.containers.length > 1) {
    const validConts = clean.containers.map((c) => c.containerNumber.trim()).filter(Boolean);
    if (validConts.length > 0) {
      clean.containerNumber = validConts.join(', ');
    }
    const validSeals = clean.containers.map((c) => c.sealNumber.trim()).filter(Boolean);
    if (validSeals.length > 0) {
      clean.sealNumber = validSeals.join(', ');
    }
  }

  // 4. Routing, declarant, and declaration date fallbacks
  if (!clean.placeOfReceipt || clean.placeOfReceipt.trim() === '') {
    clean.placeOfReceipt = clean.portOfLoading || '';
  }
  if (!clean.placeOfDelivery || clean.placeOfDelivery.trim() === '') {
    clean.placeOfDelivery = clean.finalDestination || clean.portOfDischarge || '';
  }
  if (!clean.dgDeclarantName || clean.dgDeclarantName.trim() === '' || clean.dgDeclarantName === clean.shipperName || /exide/i.test(clean.dgDeclarantName)) {
    clean.dgDeclarantName = 'MR. AMIT PAL EXPORT MANAGER';
  }
  if (!clean.dgDeclarationPlaceAndDate || clean.dgDeclarationPlaceAndDate.trim() === '' || /nhava\s*sh?eva/i.test(clean.dgDeclarationPlaceAndDate)) {
    clean.dgDeclarationPlaceAndDate = `Mumbai, India / ${getTodayDgFormattedDate()}`;
  } else {
    clean.dgDeclarationPlaceAndDate = clean.dgDeclarationPlaceAndDate.replace(/nhava\s*sh?eva(,\s*india)?/gi, 'Mumbai, India');
  }

  // Commercial & Terms defaults
  if (!clean.freightTerms || clean.freightTerms.trim() === '') {
    clean.freightTerms = 'FREIGHT PREPAID';
  }
  if (!clean.movementType || clean.movementType.trim() === '') {
    clean.movementType = 'FCL/FCL';
  }
  if (!clean.freeTimeClause || clean.freeTimeClause.trim() === '') {
    clean.freeTimeClause = '14 DAYS DETENTION FREE AT DESTINATION';
  }

  return clean;
}

/**
 * Assembles a comprehensive multimodal DG cargo description block from ExtractedShipmentJSON.
 */
export function buildCombinedDgCargoBlock(
  shipment: ExtractedShipmentJSON,
  _includeMarks: boolean = false
): string {
  return buildStandardDgCargoDescription(shipment);
}

/**
 * Builds the official 1-page IMO Box 14 DG Cargo Description block.
 * Unified across all DG formats without commercial marketing text, shipping marks, or repetition.
 */
export function buildImoBox14CargoBlock(shipment: ExtractedShipmentJSON): string {
  return buildStandardDgCargoDescription(shipment);
}

/**
 * Universal keyword rules array. Evaluated in order of precedence.
 */
export const KEYWORD_RULES: KeywordRule[] = [
  // 1. Verified Gross Mass / Total Gross Mass including Tare (Strict Invariant: must evaluate before gross weight)
  {
    id: 'verified_gross_mass',
    description: 'Strict VGM / Total Gross Mass including Tare',
    keywords: [
      'incl. tare',
      'incl tare',
      'including tare',
      'verified gross mass',
      'vgm',
      'total gross (incl',
      'total weight incl',
      'total_gross_incl_tare',
      'total_weight_incl_tare'
    ],
    resolver: (shipment) => {
      // Strict VGM Invariant: NEVER compute or populate if either weight <= 0
      if (shipment.grossWeightKg > 0 && shipment.tareWeightKg > 0) {
        return String(Number((shipment.grossWeightKg + shipment.tareWeightKg).toFixed(2)));
      }
      return '';
    }
  },

  // 2. Shipper Party Block (with Name, Address, IEC, and ON BEHALF OF)
  {
    id: 'shipper_party',
    description: 'Shipper / Consignor / Exporter / Sender Party Details',
    keywords: ['shipper', 'consignor', 'exporter', 'sender'],
    excludeKeywords: ['reference', "shipper's ref", 'export ref', 'declaration', 'signature'],
    resolver: (shipment) => {
      const parts: string[] = [];
      if (shipment.shipperName && shipment.shipperName.trim()) {
        parts.push(shipment.shipperName.trim());
      }
      if (shipment.shipperAddress && shipment.shipperAddress.trim()) {
        const addr = shipment.shipperAddress.trim();
        if (!shipment.shipperName || !addr.toLowerCase().startsWith(shipment.shipperName.trim().toLowerCase())) {
          parts.push(addr);
        } else {
          parts.length = 0;
          parts.push(addr);
        }
      }
      if (shipment.shipperIec && shipment.shipperIec.trim()) {
        parts.push(`IEC: ${shipment.shipperIec.trim()}`);
      }
      if (shipment.onBehalfOf && shipment.onBehalfOf.trim()) {
        parts.push(`ON BEHALF OF:\n${shipment.onBehalfOf.trim()}`);
      }
      return parts.join('\n');
    }
  },

  // 3. Consignee Party Block
  {
    id: 'consignee_party',
    description: 'Consignee Name and Address Details',
    keywords: ['consignee'],
    excludeKeywords: ['intermediate consignee'],
    resolver: (shipment) => {
      if (shipment.consigneeName && shipment.consigneeAddress) {
        const addr = shipment.consigneeAddress.trim();
        const name = shipment.consigneeName.trim();
        if (!addr.toLowerCase().startsWith(name.toLowerCase())) {
          return `${name}\n${addr}`;
        }
        return addr;
      }
      return (shipment.consigneeAddress || shipment.consigneeName || '').trim();
    }
  },

  // 4. Notify Party Block
  {
    id: 'notify_party',
    description: 'Notify Party / Intermediate Consignee Details',
    keywords: ['notify party', 'notify address', 'intermediate consignee', 'notify'],
    resolver: (shipment) => {
      if (shipment.notifyPartyName && shipment.notifyPartyAddress) {
        const addr = shipment.notifyPartyAddress.trim();
        const name = shipment.notifyPartyName.trim();
        if (!addr.toLowerCase().startsWith(name.toLowerCase())) {
          return `${name}\n${addr}`;
        }
        return addr;
      }
      return (shipment.notifyPartyAddress || shipment.notifyPartyName || '').trim();
    }
  },

  // 5. Shipper Reference & Commercial Invoice References (Box 4)
  {
    id: 'shipper_reference_and_invoices',
    description: "Shipper's Reference and Commercial Invoice Numbers",
    keywords: ["shipper's ref", 'shipper reference', 'export reference', 'export ref', 'shipper_ref'],
    resolver: (shipment) => {
      const invStr = shipment.invoiceNumbers && shipment.invoiceNumbers.length > 0
        ? shipment.invoiceNumbers.join(', ')
        : '';
      const refStr = shipment.shipperReference ? shipment.shipperReference.trim() : '';

      if (refStr && invStr) {
        if (!refStr.toLowerCase().includes(invStr.toLowerCase())) {
          return `${refStr}\nINV: ${invStr}`;
        }
        return refStr;
      }
      if (invStr) return `INV: ${invStr}`;
      return refStr;
    }
  },

  // 6. Transport Document / Booking Number / B/L Number
  {
    id: 'transport_document_and_booking',
    description: 'Transport Document / Carrier Booking / Bill of Lading Number',
    keywords: [
      'transport document',
      'transport doc',
      'booking no',
      'booking number',
      'bill of lading',
      'b/l no',
      'bol no',
      'document no',
      'bl_booking_no',
      'bl_document_no',
      'box_2_transport_doc_no'
    ],
    excludeKeywords: ['container', 'seal', 'declaration'],
    resolver: (shipment) => {
      if (shipment.bookingNumber && shipment.bookingNumber.trim()) {
        return shipment.bookingNumber.trim();
      }
      // Fallback 1: Commercial invoice numbers joined
      if (shipment.invoiceNumbers && shipment.invoiceNumbers.length > 0) {
        return shipment.invoiceNumbers.join(', ');
      }
      // Fallback 2: Shipper reference
      if (shipment.shipperReference && shipment.shipperReference.trim()) {
        return shipment.shipperReference.trim();
      }
      return '';
    }
  },

  // 7. Page of Page (Box 3)
  {
    id: 'page_of_page',
    description: 'Document Page Index (Box 3)',
    keywords: ['page of page', 'page_of_page', 'box_3_page', '3 page of page', 'page of', 'page no', 'page number'],
    resolver: () => {
      return '1 OF 1';
    }
  },

  // 8. Box 14 / Combined DG Cargo Description Block
  {
    id: 'combined_dg_cargo',
    description: 'Combined DG Marks, Packages, Commodity, and Hazard Classification',
    keywords: [
      'box_14_cargo',
      'box14',
      'combined_cargo',
      'number and kind of packages; description of goods',
      'shipping marks *number'
    ],
    resolver: (shipment) => {
      return buildCombinedDgCargoBlock(shipment, true);
    }
  },

  // 8. Cargo Description / Proper Shipping Name with IMDG Defaults, Brand & HSN Fallbacks
  {
    id: 'cargo_description_proper_shipping_name',
    description: 'Cargo Description / Proper Shipping Name with Brand and HSN Fallbacks',
    keywords: [
      'proper shipping name',
      'cargo description',
      'description of goods',
      'commodity',
      'nature of goods',
      'goods description',
      'bl_cargo_description'
    ],
    excludeKeywords: ['marks', 'package count', 'total number of packages', 'tare', 'gross', 'net', 'vgm'],
    resolver: (shipment, docType) => {
      const unDigits = (shipment.unNumber || '').replace(/\D/g, '');
      const imdgRef = IMDG_UN_LOOKUP[unDigits];

      // If document is DG, strictly prefer the official IMDG Proper Shipping Name
      if (docType === 'DG' && imdgRef) {
        return imdgRef.properShippingName;
      }

      // Primary: properShippingName
      if (shipment.properShippingName && shipment.properShippingName.trim()) {
        return shipment.properShippingName.trim();
      }
      if (imdgRef) {
        return imdgRef.properShippingName;
      }
      // Fallback 1: cleaned productDescription
      if (shipment.productDescription && shipment.productDescription.trim()) {
        return cleanTechnicalName(shipment.productDescription);
      }
      // Fallback 2: brandName + hsnCode
      const brandHsnParts: string[] = [];
      if (shipment.brandName && shipment.brandName.trim()) {
        brandHsnParts.push(shipment.brandName.trim());
      }
      if (shipment.hsnCode && shipment.hsnCode.trim()) {
        brandHsnParts.push(`HSN: ${shipment.hsnCode.trim()}`);
      }
      if (brandHsnParts.length > 0) {
        return brandHsnParts.join(' | ');
      }
      return '';
    }
  },

  // 9. Numeric Package Count
  {
    id: 'package_count',
    description: 'Total Number of Packages / Package Count',
    keywords: [
      'total number of packages',
      'package count',
      'no of packages',
      'no. of packages',
      'number of packages',
      'total packages'
    ],
    excludeKeywords: ['kind of packages', 'description of goods'],
    resolver: (shipment) => {
      if (shipment.totalPallets > 0) {
        return String(shipment.totalPallets);
      }
      if (shipment.outerPackagingCount > 0) {
        return String(shipment.outerPackagingCount);
      }
      if (shipment.totalBoxes > 0) {
        return String(shipment.totalBoxes);
      }
      if (shipment.innerPackageCount > 0) {
        return String(shipment.innerPackageCount);
      }
      return '';
    }
  },

  // 10. Shipping Marks & Numbers / Packages
  {
    id: 'marks_and_numbers_packages',
    description: 'Shipping Marks, Numbers, and Packages',
    keywords: [
      'shipping marks',
      'marks & nos',
      'marks and numbers',
      'marks & numbers',
      'marks/nos',
      'package description',
      'packages',
      'number and kind of packages',
      'bl_packages_and_marks',
      'bl_shipping_marks'
    ],
    excludeKeywords: ['tare', 'gross weight', 'net weight', 'vgm', 'proper shipping name'],
    resolver: (shipment) => {
      const marks = normalizeShippingMarksWithPalletRanges(
        shipment.shippingMarks || '',
        shipment.pallets,
        shipment.consigneeName
      );

      if (marks) {
        return marks;
      }

      // Fallback: productDescription + packaging counts (outerPackagingCount + outerPackagingType)
      const pkgParts: string[] = [];
      if (shipment.outerPackagingCount > 0) {
        pkgParts.push(`${shipment.outerPackagingCount} ${shipment.outerPackagingType || 'PALLETS'}`);
      }
      if (shipment.innerPackageCount > 0) {
        pkgParts.push(`${shipment.innerPackageCount} ${shipment.innerPackageType || 'BOXES'}`);
      }
      const pkgStr = pkgParts.join(' / ');
      const descStr = shipment.productDescription || shipment.properShippingName || '';
      if (pkgStr && descStr) {
        return `${pkgStr} - ${descStr}`;
      }
      return pkgStr || descStr;
    }
  },

  // 11. Container & Seal Numbers
  {
    id: 'container_and_seal',
    description: 'Container Number and Seal Number Combined',
    keywords: ['container identification', 'container no', 'container number', 'seal no', 'seal number', 'container_seal'],
    excludeKeywords: ['tare', 'type', 'certificate', 'packing certificate'],
    resolver: (shipment) => {
      if (shipment.containerNumber && shipment.sealNumber) {
        return `${shipment.containerNumber} / SEAL: ${shipment.sealNumber}`;
      }
      return shipment.containerNumber || '';
    }
  },

  // 12. Container Type & Size
  {
    id: 'container_type',
    description: 'Container Type / Size',
    keywords: ['container type', 'container size', 'size & type', 'size and type'],
    resolver: (shipment) => {
      return shipment.containerType || '20GP';
    }
  },

  // 13. Container Tare Weight (kg)
  {
    id: 'tare_weight',
    description: 'Container Tare Mass (kg)',
    keywords: ['tare weight', 'tare mass', 'tare (kg)', 'container tare'],
    resolver: (shipment) => {
      if (shipment.tareWeightKg > 0) {
        return String(shipment.tareWeightKg);
      }
      return '';
    }
  },

  // 14. Gross Mass / Gross Weight (kg)
  {
    id: 'gross_weight',
    description: 'Gross Mass (kg)',
    keywords: ['gross mass', 'gross weight', 'total gross', 'gross (kg)', 'gross mass (kg)', 'box_16_gross'],
    excludeKeywords: ['incl', 'tare', 'vgm'],
    resolver: (shipment) => {
      if (shipment.grossWeightKg > 0) {
        return String(shipment.grossWeightKg);
      }
      return '';
    }
  },

  // 15. Net Mass / Net Weight (kg)
  {
    id: 'net_weight',
    description: 'Net Mass (kg)',
    keywords: ['net mass', 'net weight', 'total net', 'net (kg)', 'net mass (kg)', 'box_17_net'],
    resolver: (shipment) => {
      if (shipment.netWeightKg > 0) {
        return String(shipment.netWeightKg);
      }
      return '';
    }
  },

  // 16. Volume / Measurement / Cube (CBM)
  {
    id: 'volume_measurement',
    description: 'Measurement / Volume / Cube (m³ / CBM)',
    keywords: ['cube (m', 'measurement (cbm)', 'volume (cbm)', 'cbm', 'box_18_cube'],
    resolver: (shipment) => {
      if (shipment.volumeCbm > 0) {
        return String(shipment.volumeCbm);
      }
      return '';
    }
  },

  // 17. Vessel and Voyage
  {
    id: 'vessel_and_voyage',
    description: 'Ocean Vessel Name and Voyage Number',
    keywords: ['vessel and voyage', 'vessel & voyage', 'ocean vessel', 'vessel name', 'voyage no', 'voyage number', 'vessel_voyage'],
    resolver: (shipment) => {
      if (shipment.vesselName && shipment.voyageNumber) {
        return `${shipment.vesselName} / ${shipment.voyageNumber}`;
      }
      return shipment.vesselName || '';
    }
  },

  // 18. Port of Discharge (POD)
  {
    id: 'port_of_discharge',
    description: 'Port of Discharge (with fallbacks to finalDestination / placeOfDelivery)',
    keywords: ['port of discharge', 'discharge port', 'pod', 'port_of_discharge'],
    resolver: (shipment) => {
      return (
        shipment.portOfDischarge ||
        shipment.finalDestination ||
        shipment.placeOfDelivery ||
        shipment.portOfDischargeDg ||
        ''
      );
    }
  },

  // 19. Final Destination / Place of Delivery
  {
    id: 'final_destination',
    description: 'Final Destination or Place of Delivery (with fallbacks)',
    keywords: ['final destination', 'destination', 'place of delivery'],
    excludeKeywords: ['port of discharge'],
    resolver: (shipment) => {
      return (
        shipment.finalDestination ||
        shipment.portOfDischarge ||
        shipment.placeOfDelivery ||
        ''
      );
    }
  },

  // 20. Port of Loading (POL)
  {
    id: 'port_of_loading',
    description: 'Port of Loading or Place of Receipt',
    keywords: ['port of loading', 'loading port', 'pol', 'port_of_loading', 'place of receipt'],
    resolver: (shipment) => {
      return shipment.portOfLoading || shipment.placeOfReceipt || '';
    }
  },

  // 21. Carrier / Shipping Line
  {
    id: 'carrier',
    description: 'Ocean Carrier Name',
    keywords: ['carrier (name', 'carrier name', 'shipping line', 'ocean carrier'],
    resolver: (shipment) => {
      return shipment.carrierName || '';
    }
  },

  // 22. Pre-Carriage By
  {
    id: 'pre_carriage',
    description: 'Pre-Carriage By Details',
    keywords: ['pre-carriage by', 'pre carriage by', 'pre-carriage'],
    resolver: (shipment) => {
      return shipment.preCarriageBy || '';
    }
  },

  // 23. Shipping Bill Numbers
  {
    id: 'shipping_bill',
    description: 'Shipping Bill Number(s) and Date',
    keywords: ['shipping bill', 'sb no', 'customs bill'],
    resolver: (shipment) => {
      return shipment.shippingBillNumbers || '';
    }
  },

  // 24. HSN / Tariff Classification Code
  {
    id: 'hsn_code',
    description: 'HSN / Tariff Classification Code',
    keywords: ['hsn', 'tariff code', 'commodity code', 'schedule b'],
    resolver: (shipment) => {
      return shipment.hsnCode || '';
    }
  },

  // 25. Emergency Response Contact
  {
    id: 'emergency_contact',
    description: '24-Hour Emergency Response Contact Name & Telephone',
    keywords: ['emergency response', 'emergency contact', '24-hour emergency', 'emergency telephone'],
    resolver: (shipment) => {
      const parts = [shipment.emergencyContactName, shipment.emergencyContactPhone].filter(Boolean);
      return parts.join(' - ');
    }
  },

  // 26. DG Declarant / Packing Certificate
  {
    id: 'dg_declarant',
    description: 'Container / Vehicle Packing Certificate (Name/Status of Declarant)',
    keywords: [
      'name/status of declarant',
      'name / status of declarant',
      'packing certificate',
      'declarant',
      'signatory',
      'name and status of declarant',
      'status of declarant'
    ],
    excludeKeywords: ['signature of declarant', 'driver', 'signature on behalf'],
    resolver: (shipment) => {
      const parts = [shipment.dgDeclarantName, shipment.dgDeclarantStatus].filter(Boolean);
      if (parts.length > 0 && !/exide/i.test(parts[0])) {
        return parts.join(' - ');
      }
      return 'MR. AMIT PAL EXPORT MANAGER';
    }
  },

  // 27. Shipper Declaration Place & Date
  {
    id: 'shipper_declaration',
    description: "Shipper's Declaration Place and Date",
    keywords: [
      'place and date',
      'place & date',
      'date and place',
      "shipper's declaration (place and date)",
      "shipper's declaration",
      'shipper declaration',
      'place and date of declaration',
      'declaration place'
    ],
    excludeKeywords: ['driver', 'carrier'],
    resolver: (shipment) => {
      let placeDate = (shipment.dgDeclarationPlaceAndDate && shipment.dgDeclarationPlaceAndDate.trim()) || '';
      if (!placeDate || /nhava\s*sh?eva/i.test(placeDate)) {
        placeDate = `Mumbai, India / ${getTodayDgFormattedDate()}`;
      }
      return placeDate.replace(/nhava\s*sh?eva(,\s*india)?/gi, 'Mumbai, India');
    }
  },

  // 28. Commercial Freight Terms
  {
    id: 'freight_terms',
    description: 'Freight Payment Terms (Prepaid / Collect)',
    keywords: ['freight payable', 'freight terms', 'freight prepaid', 'freight collect', 'freight:'],
    resolver: (shipment) => {
      if (shipment.freightTerms && shipment.freightTerms.trim()) {
        return shipment.freightTerms.trim();
      }
      const inc = (shipment.incoterm || '').toUpperCase().trim();
      if (/^(CFR|CIF|CPT|CIP|DAP|DPU|DDP)/.test(inc)) {
        return 'FREIGHT PREPAID';
      }
      if (/^(FOB|EXW|FCA|FAS)/.test(inc)) {
        return 'FREIGHT COLLECT';
      }
      return '';
    }
  },

  // 29. Movement Type
  {
    id: 'movement_type',
    description: 'Cargo Movement Type (e.g. FCL/FCL, CY/CY)',
    keywords: ['movement type', 'movement:', 'fcl/fcl', 'cy/cy', 'cfs/cfs'],
    resolver: (shipment) => {
      if (shipment.movementType && shipment.movementType.trim()) {
        return shipment.movementType.trim();
      }
      if (shipment.containerType || shipment.totalPallets > 0 || shipment.outerPackagingCount > 0) {
        return 'FCL/FCL';
      }
      return '';
    }
  },

  // 30. Free Time Clause
  {
    id: 'free_time',
    description: 'Free Time & Detention Clause',
    keywords: ['free time', 'detention clause', 'demurrage'],
    resolver: (shipment) => {
      return shipment.freeTimeClause || '14 DAYS DETENTION FREE AT DESTINATION';
    }
  }
];

/**
 * Resolves a field's value by scanning against the global keyword reference dictionary.
 * Cascades through semantic rules and returns the matched string, or "" if no rule matched.
 */
export function resolveFieldValueByKeywords(
  labelInTemplate: string,
  fieldId: string,
  shipment: ExtractedShipmentJSON,
  docType?: FormatDocumentType
): string {
  const labelLower = (labelInTemplate || '').toLowerCase().trim();
  const idLower = (fieldId || '').toLowerCase().trim();
  const combined = `${labelLower} ${idLower}`;

  for (const rule of KEYWORD_RULES) {
    // Check exclusions first to avoid false positives
    if (rule.excludeKeywords && rule.excludeKeywords.some(ex => combined.includes(ex))) {
      continue;
    }

    // Check if any keyword matches label or fieldId
    const isMatch = rule.keywords.some(kw => combined.includes(kw));
    if (isMatch) {
      const resolved = rule.resolver(shipment, docType);
      if (resolved && resolved.trim() !== '' && resolved.trim() !== '0' && resolved.trim() !== '---') {
        return resolved.trim();
      }
    }
  }

  return '';
}
