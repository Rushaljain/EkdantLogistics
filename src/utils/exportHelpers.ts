import type { MappedManifestField } from '../types/index.ts';
import { getTodayDgFormattedDate } from './manifestKeywordReference.ts';
import { COMPANY_DEFAULTS } from '../config/companyDefaults.ts';

export interface ManifestExportOptions {
  includePalletAnnex?: boolean;
}

/**
 * Builds a clean, single or multi-line party block (Name + Address + Extra IDs)
 * with zero duplicate lines or repeated company names.
 */
export function buildCleanPartyBlock(
  name?: string,
  address?: string,
  extraLines: (string | undefined | null)[] = []
): string {
  const parts: string[] = [];
  const cleanName = (name || '').trim();
  if (cleanName) {
    parts.push(cleanName);
  }

  if (address && address.trim()) {
    const rawLines = address.split('\n').map((l) => l.trim()).filter(Boolean);
    for (const l of rawLines) {
      if (cleanName && l.toLowerCase() === cleanName.toLowerCase()) continue;
      if (!parts.some((p) => p.toLowerCase() === l.toLowerCase())) {
        parts.push(l);
      }
    }
  }

  for (const extra of extraLines) {
    if (extra && extra.trim()) {
      const trimmed = extra.trim();
      if (!parts.some((p) => p.toLowerCase() === trimmed.toLowerCase())) {
        parts.push(trimmed);
      }
    }
  }

  return parts.join('\n');
}

/**
 * Escapes characters for HTML output
 */
export function escapeHtml(str: string): string {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Normalizes DG Place and Date to Mumbai, India (replacing Nhava Sheva/Seva)
 */
export function normalizeDgPlaceDate(val?: string): string {
  if (!val || !val.trim() || val.trim() === '---') {
    return `${COMPANY_DEFAULTS.placeOfDeclarationCity} / ${getTodayDgFormattedDate()}`;
  }
  let cleaned = val.replace(/nhava\s*sh?eva(,\s*india)?/gi, COMPANY_DEFAULTS.placeOfDeclarationCity);
  cleaned = cleaned.replace(/jnpt(,\s*india)?/gi, COMPANY_DEFAULTS.placeOfDeclarationCity);
  cleaned = cleaned.replace(/Mumbai,\s*India,\s*India/gi, COMPANY_DEFAULTS.placeOfDeclarationCity);
  return cleaned;
}

/**
 * Escapes characters for XML in OpenXML .docx
 */
export function escapeXml(str: string): string {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Helper to lookup mapped field value by fieldId or label fragment
 */
export function findFieldValue(
  fields: MappedManifestField[],
  fieldIdPredicate: (id: string, label: string) => boolean
): string {
  const match = fields.find(f => fieldIdPredicate(f.fieldId.toLowerCase(), f.labelInTemplate.toLowerCase()));
  return match && match.value ? match.value : '';
}

export function formatWeightWithKgs(rawVal: string, fallbackNum?: number): string {
  if (rawVal && rawVal.trim()) {
    const trimmed = rawVal.trim();
    if (/\b(?:kgs?|kilograms?)\b/i.test(trimmed)) {
      return trimmed;
    }
    const num = parseFloat(trimmed.replace(/,/g, ''));
    if (!isNaN(num) && num > 0) {
      return `${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} KGS`;
    }
    return `${trimmed} KGS`;
  }
  if (fallbackNum !== undefined && fallbackNum > 0) {
    return `${fallbackNum.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} KGS`;
  }
  return '';
}

export function parseCleanShipperBlock(rawText: string, fallbackName: string) {
  const lines = rawText.split('\n').map((l) => l.trim()).filter(Boolean);
  const onBehalfIdx = lines.findIndex((l) => /^(ON BEHALF OF|FOR AND ON BEHALF OF|\(ON BEHALF OF\))/i.test(l));

  const primaryLines = onBehalfIdx >= 0 ? lines.slice(0, onBehalfIdx) : lines;
  const onBehalfLines = onBehalfIdx >= 0 ? lines.slice(onBehalfIdx) : [];

  const normalizedFallback = fallbackName.trim().toLowerCase();
  const uniquePrimary: string[] = [];
  for (const l of primaryLines) {
    if (!uniquePrimary.some((existing) => existing.toLowerCase() === l.toLowerCase())) {
      uniquePrimary.push(l);
    }
  }

  let name = fallbackName.trim();
  let addrLines = uniquePrimary;
  if (uniquePrimary.length > 0) {
    const firstLine = uniquePrimary[0];
    const isCompany = /LIMITED|LTD|INDUSTRIES|CORP|INC|COMPANY|CO\b/i.test(firstLine);
    if (!name || isCompany || firstLine.toLowerCase() === normalizedFallback) {
      name = firstLine;
      addrLines = uniquePrimary.slice(1);
    }
  }

  addrLines = addrLines.filter((l) => l.toLowerCase() !== name.toLowerCase());

  const addr1 = addrLines[0] || '';
  const addr2 = addrLines[1] || '';
  const addr3 = addrLines.length > 2 ? addrLines.slice(2).join(', ') : '';

  const compactBlock = [name, addr1, addr2, addr3].filter(Boolean).join('\n');
  const onBehalfText = onBehalfLines.join('\n');

  return {
    name,
    addr1,
    addr2,
    addr3,
    compactBlock,
    onBehalfText
  };
}

export function parseCleanConsigneeBlock(rawText: string, fallbackName: string) {
  const lines = rawText.split('\n').map((l) => l.trim()).filter(Boolean);
  const normalizedFallback = fallbackName.trim().toLowerCase();
  const uniqueLines: string[] = [];
  for (const l of lines) {
    if (!uniqueLines.some((existing) => existing.toLowerCase() === l.toLowerCase())) {
      uniqueLines.push(l);
    }
  }

  let name = fallbackName.trim();
  let addrLines = uniqueLines;
  if (uniqueLines.length > 0) {
    const firstLine = uniqueLines[0];
    const isCompany = /LIMITED|LTD|COMPANY|CORP|INC|CO\b/i.test(firstLine);
    if (!name || isCompany || firstLine.toLowerCase() === normalizedFallback) {
      name = firstLine;
      addrLines = uniqueLines.slice(1);
    }
  }

  addrLines = addrLines.filter((l) => l.toLowerCase() !== name.toLowerCase());

  const addr1 = addrLines[0] || '';
  const addr2 = addrLines[1] || '';
  const addr3 = addrLines.length > 2 ? addrLines.slice(2).join(', ') : '';

  const compactBlock = [name, addr1, addr2, addr3].filter(Boolean).join('\n');

  return {
    name,
    addr1,
    addr2,
    addr3,
    compactBlock
  };
}
