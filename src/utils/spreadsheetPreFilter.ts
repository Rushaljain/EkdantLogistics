// Ekdant Logistics - Spreadsheet Pre-Filter & Generic Coordinate Grid Formatter
// Converts non-empty workbook sheets into coordinate grids, preserves merged-cell span metadata,
// and extracts deterministic per-pallet unit quantity hints when packing tables include group subtotals.

import * as XLSX from 'xlsx';
import { mergeDuplicatePalletsWithinInvoice, joinDistinctSlashValues } from './manifestKeywordReference.ts';

export interface SheetPalletQtyHint {
  palletNumber: string;
  modelCode?: string;
  unitQty: number;
  mergedGroupQty?: number;
}

export interface FilteredSheet {
  sheetName: string;
  cleanGridText: string;
  rowCount: number;
  colCount: number;
  isKept: boolean;
  decisionReason: string;
  palletQtyHints?: SheetPalletQtyHint[];
}

export interface PreFilterResult {
  fileName: string;
  sheets: FilteredSheet[];
  combinedText: string;
  keptSheets: string[];
  ignoredSheets: string[];
  filterLog: string[];
  extractedReferences?: string[];
}

/**
 * Extracts generic alphanumeric reference tokens from filename (e.g. sequence of 4+ alphanumeric chars)
 */
function extractFilenameTokens(fileName: string): string[] {
  const base = fileName.replace(/\.[^/.]+$/, '');
  // Prioritize strict alphanumeric invoice/reference codes (must contain both letters and >=3 digits, e.g. CHW000165B, TAL000172A)
  const codeMatches = (base.match(/[A-Za-z]{2,8}\d{3,}[A-Za-z0-9]*/g) || [])
    .map((t) => t.toUpperCase());
  if (codeMatches.length > 0) {
    return Array.from(new Set(codeMatches));
  }

  const tokens = base.match(/[A-Za-z0-9]{4,}/g) || [];
  return tokens
    .map((t) => t.toUpperCase())
    .filter((t) => !/^(COPY|DRAFT|FINAL|FILE|DOC|XLSX?|CSV)$/i.test(t));
}

/**
 * Converts a 0-indexed column number into Excel column letters (0 -> A, 1 -> B, 26 -> AA)
 */
function colIndexToLetters(colIndex: number): string {
  let temp = colIndex;
  let letter = '';
  while (temp >= 0) {
    letter = String.fromCharCode((temp % 26) + 65) + letter;
    temp = Math.floor(temp / 26) - 1;
  }
  return letter;
}

interface ExtractedRowCells {
  origRowIdx: number;
  cells: Array<{ colIdx: number; val: string; mergeRows: number }>;
}

function parseNumericCell(val: string): number {
  const clean = val.replace(/,/g, '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(clean)) return 0;
  const n = Number(clean);
  return Number.isFinite(n) ? n : 0;
}

function normPalletId(val: string): string {
  return val.trim().replace(/^#/, '').toUpperCase();
}

/**
 * Deterministically inspects a packing-list grid (with vertical merge spans) and identifies
 * per-pallet unit quantities separately from vertically merged group subtotal columns
 * (e.g., "Qty/Pallet Nos." merged over multiple pallet rows vs "Total Qty" per row).
 */
function extractPalletQtyHintsFromRows(rows: ExtractedRowCells[]): SheetPalletQtyHint[] {
  if (rows.length < 2) return [];

  const getCell = (row: ExtractedRowCells, colIdx: number) =>
    row.cells.find((c) => c.colIdx === colIdx);

  // Locate packing-list header row(s) containing a Pallet No column + quantity/weight column
  let headerStartIdx = -1;
  let headerSpanRows = 1;
  let palletCol = -1;
  let modelCol = -1;
  const qtyCols: number[] = [];

  for (let i = 0; i < rows.length; i++) {
    const colText = new Map<number, string>();
    rows[i].cells.forEach((c) => colText.set(c.colIdx, c.val));

    // Some Excel workbooks wrap multi-line column headers across two adjacent rows
    const twoRowText = new Map<number, string>(colText);
    if (i + 1 < rows.length) {
      rows[i + 1].cells.forEach((c) => {
        const prev = twoRowText.get(c.colIdx) || '';
        twoRowText.set(c.colIdx, prev ? `${prev} ${c.val}` : c.val);
      });
    }

    const tryDetectHeaders = (headerMap: Map<number, string>): { pCol: number; mCol: number; qCols: number[] } | null => {
      let pCol = -1;
      let mCol = -1;
      const qCols: number[] = [];

      headerMap.forEach((rawLabel, cIdx) => {
        const label = rawLabel.replace(/\s+/g, ' ').trim();
        if (!label) return;
        const lower = label.toLowerCase();

        // Pallet identifier column (exclude "No. of Pallets", "Qty/Pallet Nos.", weight/pallet)
        if (
          pCol === -1 &&
          (/\bpallet\s*(?:no|nos|number|#)\b/i.test(lower) || /\bplt\.?\s*(?:no|nos|#)\b/i.test(lower)) &&
          !/no\.?\s*of\s*pallets|qty|wt|weight|kgs/i.test(lower)
        ) {
          pCol = cIdx;
          return;
        }

        if (mCol === -1 && /\b(?:type|model|item|code|sku|description)\b/i.test(lower)) {
          mCol = cIdx;
        }

        // Quantity columns (exclude weight/pallet-count/serial columns)
        if (
          /\b(?:qty|quantity|pcs|units|boxes|cartons)\b/i.test(lower) &&
          !/no\.?\s*of\s*(?:pallets|pkgs|packages)|wt|weight|kgs|cbm|net|gross/i.test(lower)
        ) {
          qCols.push(cIdx);
        }
      });

      return pCol !== -1 && qCols.length > 0 ? { pCol, mCol, qCols } : null;
    };

    const singleHit = tryDetectHeaders(colText);
    const doubleHit = !singleHit && i + 1 < rows.length ? tryDetectHeaders(twoRowText) : null;
    const hit = singleHit || doubleHit;
    if (hit) {
      headerStartIdx = i;
      headerSpanRows = singleHit ? 1 : 2;
      palletCol = hit.pCol;
      modelCol = hit.mCol;
      qtyCols.push(...hit.qCols);
      break;
    }
  }

  if (headerStartIdx === -1 || palletCol === -1 || qtyCols.length === 0) {
    return [];
  }

  // Collect candidate pallet data rows below the header
  const dataRows: Array<{
    row: ExtractedRowCells;
    palletNo: string;
    modelCode?: string;
  }> = [];

  for (let i = headerStartIdx + headerSpanRows; i < rows.length; i++) {
    const r = rows[i];
    const rowJoined = r.cells.map((c) => c.val).join(' ').toUpperCase();
    if (/^\s*(?:GRAND\s*)?TOTAL\b|\bSUB\s*TOTAL\b/.test(rowJoined) && !getCell(r, palletCol)) {
      break;
    }

    const pCell = getCell(r, palletCol);
    if (!pCell) continue;
    const pVal = pCell.val.trim();
    if (!pVal || /^(?:total|sub\s*total|sr\.?\s*no|pallet\s*nos?)$/i.test(pVal)) continue;
    // Skip column header repetitions or long prose notes
    if (pVal.length > 24 || /\s{2,}/.test(pVal) || !/[A-Z0-9]/i.test(pVal)) continue;
    // Require numeric content in at least one other cell on the pallet row
    const hasNumericSibling = r.cells.some((c) => c.colIdx !== palletCol && parseNumericCell(c.val) > 0);
    if (!hasNumericSibling) continue;

    const mCell = modelCol !== -1 ? getCell(r, modelCol) : undefined;
    dataRows.push({
      row: r,
      palletNo: normPalletId(pVal),
      modelCode: mCell?.val.trim() || undefined
    });
  }

  if (dataRows.length === 0) return [];

  // Rank each candidate quantity column to separate per-pallet quantities from merged group totals
  interface QtyColStats {
    colIdx: number;
    filledCount: number;
    mergedCount: number;
    score: number;
  }

  const colStats: QtyColStats[] = qtyCols.map((colIdx) => {
    let filledCount = 0;
    let mergedCount = 0;
    dataRows.forEach(({ row }) => {
      const cell = getCell(row, colIdx);
      const q = cell ? parseNumericCell(cell.val) : 0;
      if (q > 0) {
        filledCount += 1;
        if ((cell?.mergeRows || 1) > 1) {
          mergedCount += 1;
        }
      }
    });

    const coverage = filledCount / dataRows.length;
    const unmergedRatio = filledCount > 0 ? (filledCount - mergedCount) / filledCount : 0;
    // Strongly reward unmerged columns that cover every pallet row
    const score = coverage * 100 + unmergedRatio * 50 - mergedCount * 20;
    return { colIdx, filledCount, mergedCount, score };
  });

  colStats.sort((a, b) => b.score - a.score);
  const primaryQtyCol = colStats[0];
  if (!primaryQtyCol || primaryQtyCol.filledCount === 0) return [];

  // Only emit hints when a secondary merged or sparse group subtotal column exists alongside the per-row column
  const mergedQtyCols = colStats.filter(
    (s) => s.colIdx !== primaryQtyCol.colIdx && (s.mergedCount > 0 || s.filledCount < dataRows.length)
  );
  if (mergedQtyCols.length === 0) {
    return [];
  }

  // Track last active vertically merged group value per secondary column over its merge span
  const activeGroupValues = new Map<number, { value: number; remainingRows: number }>();

  const rawHintsList = dataRows
    .map(({ row, palletNo, modelCode }) => {
      const unitCell = getCell(row, primaryQtyCol.colIdx);
      const unitQty = unitCell ? parseNumericCell(unitCell.val) : 0;

      let mergedGroupQty: number | undefined;
      for (const sec of mergedQtyCols) {
        const secCell = getCell(row, sec.colIdx);
        const secVal = secCell ? parseNumericCell(secCell.val) : 0;
        if (secVal > 0 && (secCell?.mergeRows || 1) > 1) {
          activeGroupValues.set(sec.colIdx, {
            value: secVal,
            remainingRows: (secCell?.mergeRows || 1) - 1
          });
          if (mergedGroupQty === undefined && secVal !== unitQty) {
            mergedGroupQty = secVal;
          }
        } else {
          const prevActive = activeGroupValues.get(sec.colIdx);
          if (prevActive && prevActive.remainingRows > 0) {
            activeGroupValues.set(sec.colIdx, {
              value: prevActive.value,
              remainingRows: prevActive.remainingRows - 1
            });
          } else if (secVal > 0 && secVal !== unitQty && mergedGroupQty === undefined) {
            mergedGroupQty = secVal;
          }
        }
      }

      return {
        palletNumber: palletNo,
        modelCode,
        unitQty,
        mergedGroupQty
      };
    })
    .filter((h) => h.unitQty > 0);

  // Merge duplicate pallet rows sharing the same palletNumber (e.g. mixed-SKU 001 + 000 rows)
  const mergedMap = new Map<string, SheetPalletQtyHint>();
  const mergedList: SheetPalletQtyHint[] = [];
  for (const h of rawHintsList) {
    const key = h.palletNumber.trim().replace(/^#/, '').toUpperCase();
    const prev = mergedMap.get(key);
    if (prev === undefined) {
      const clone: SheetPalletQtyHint = { ...h };
      mergedMap.set(key, clone);
      mergedList.push(clone);
    } else {
      prev.unitQty += h.unitQty;
      prev.modelCode = joinDistinctSlashValues(prev.modelCode, h.modelCode);
    }
  }
  return mergedList;
}

/**
 * Pre-filters an uploaded workbook:
 * Converts non-empty sheets into generic coordinate grids (Row X | [Col A]: val | [Col B]: val),
 * annotates vertically merged group cells, and extracts per-pallet unit quantity hints.
 */
export function preFilterWorkbook(buffer: ArrayBuffer, fileName: string): PreFilterResult {
  const wb = XLSX.read(buffer, { type: 'array' });
  const filenameTokens = extractFilenameTokens(fileName);

  const sheets: FilteredSheet[] = [];
  const keptSheets: string[] = [];
  const ignoredSheets: string[] = [];
  const filterLog: string[] = [];

  interface SheetData {
    name: string;
    rows: ExtractedRowCells[];
    colCount: number;
    textSample: string;
    hasTokenMatch: boolean;
  }

  const sheetDataList: SheetData[] = [];

  for (const sheetName of wb.SheetNames) {
    const sheet = wb.Sheets[sheetName];
    if (!sheet || !sheet['!ref']) {
      continue;
    }

    const range = XLSX.utils.decode_range(sheet['!ref']);
    const verticalMergeSpan = new Map<string, number>();
    for (const m of sheet['!merges'] || []) {
      const span = m.e.r - m.s.r + 1;
      if (span > 1) {
        verticalMergeSpan.set(`${m.s.r}:${m.s.c}`, span);
      }
    }

    const extractedRows: ExtractedRowCells[] = [];
    let maxCol = 0;

    for (let r = range.s.r; r <= range.e.r; r++) {
      const cells: Array<{ colIdx: number; val: string; mergeRows: number }> = [];
      for (let c = 0; c <= range.e.c; c++) {
        const addr = XLSX.utils.encode_cell({ r, c });
        const cellObj = sheet[addr] as XLSX.CellObject | undefined;
        const formatted = cellObj ? XLSX.utils.format_cell(cellObj) : '';
        const rawVal = formatted !== '' ? formatted : cellObj?.v !== undefined && cellObj?.v !== null ? String(cellObj.v) : '';
        const val = rawVal.trim();
        if (val !== '') {
          const mergeRows = verticalMergeSpan.get(`${r}:${c}`) || 1;
          cells.push({ colIdx: c, val, mergeRows });
          if (c + 1 > maxCol) maxCol = c + 1;
        }
      }
      if (cells.length > 0) {
        extractedRows.push({ origRowIdx: r, cells });
      }
    }

    if (extractedRows.length === 0) {
      continue;
    }

    const textSample = extractedRows
      .slice(0, 40)
      .map((r) => r.cells.map((c) => c.val).join(' '))
      .join(' ')
      .toUpperCase();
    const hasTokenMatch = filenameTokens.some((tok) => textSample.includes(tok) || sheetName.toUpperCase().includes(tok));

    sheetDataList.push({
      name: sheetName,
      rows: extractedRows,
      colCount: maxCol,
      textSample,
      hasTokenMatch
    });
  }

  const anyMatch = sheetDataList.some((s) => s.hasTokenMatch);

  for (const sd of sheetDataList) {
    let isKept = true;
    let decisionReason = '';

    if (sheetDataList.length === 1) {
      isKept = true;
      decisionReason = 'Sole populated sheet in workbook';
    } else if (sd.rows.length < 2) {
      isKept = false;
      decisionReason = 'Excluded empty or single-cell dummy sheet';
    } else if (anyMatch) {
      if (sd.hasTokenMatch) {
        isKept = true;
        decisionReason = 'Sheet matches filename reference token';
      } else {
        isKept = false;
        decisionReason = 'Excluded sheet that does not match uploaded filename reference token';
      }
    } else {
      isKept = true;
      decisionReason = 'Populated data sheet';
    }

    let cleanGridText = '';
    let palletQtyHints: SheetPalletQtyHint[] | undefined;

    if (isKept) {
      const gridLines: string[] = [];
      gridLines.push(`--- SHEET: ${sd.name} (${sd.rows.length} rows) ---`);

      sd.rows.forEach((row, displayIdx) => {
        const cellParts = row.cells.map((cell) => {
          const colLetter = colIndexToLetters(cell.colIdx);
          const colTag =
            cell.mergeRows > 1 ? `[${colLetter} (MERGED_${cell.mergeRows}_ROWS_GROUP_SUBTOTAL)]` : `[${colLetter}]`;
          return `${colTag}: ${cell.val}`;
        });
        if (cellParts.length > 0) {
          gridLines.push(`Row ${displayIdx + 1} | ${cellParts.join(' | ')}`);
        }
      });

      cleanGridText = gridLines.join('\n');
      palletQtyHints = extractPalletQtyHintsFromRows(sd.rows);
      keptSheets.push(sd.name);
    } else {
      ignoredSheets.push(sd.name);
    }

    sheets.push({
      sheetName: sd.name,
      cleanGridText,
      rowCount: sd.rows.length,
      colCount: sd.colCount,
      isKept,
      decisionReason,
      palletQtyHints
    });
  }

  if (keptSheets.length > 0) {
    filterLog.push(`Kept active sheets: ${keptSheets.join(', ')}`);
  }
  if (ignoredSheets.length > 0) {
    filterLog.push(`Excluded unreferenced tabs: ${ignoredSheets.join(', ')}`);
  }

  const extractedReferences: string[] = [];
  const refRegex =
    /(?:buyer'?s?\s*order\s*(?:no\.?|ref\.?)|exporter'?s?\s*ref\.?|other\s*reference\(?s?\)?|purchase\s*order\s*no\.?)\s*[:\-\s]\s*([A-Za-z0-9_\-()/]{3,30})/gi;

  for (const s of sheets.filter((sh) => sh.isKept)) {
    let m: RegExpExecArray | null;
    while ((m = refRegex.exec(s.cleanGridText)) !== null) {
      const val = m[1].trim();
      if (val && !extractedReferences.includes(val) && !/^(DATE|NIL|NA|NO|NONE)$/i.test(val)) {
        extractedReferences.push(val);
      }
    }
  }

  const combinedText = sheets
    .filter((s) => s.isKept)
    .map((s) => `=== FILE: ${fileName} | SHEET: ${s.sheetName} ===\n${s.cleanGridText}`)
    .join('\n\n');

  return {
    fileName,
    sheets,
    combinedText,
    keptSheets,
    ignoredSheets,
    filterLog,
    extractedReferences
  };
}

export interface DeterministicSpreadsheetInvoice {
  invoiceNumbers: string[];
  invoiceDates: string[];
  shipperName: string;
  shipperAddress: string;
  shipperIec: string;
  shipperGstin: string;
  shipperPan: string;
  onBehalfOf: string;
  consigneeName: string;
  consigneeAddress: string;
  notifyPartyName: string;
  notifyPartyAddress: string;
  portOfLoading: string;
  portOfDischarge: string;
  incoterm: string;
  brandName: string;
  hsnCode: string;
  productDescription: string;
  properShippingName: string;
  unNumber: string;
  imoClass: string;
  shippingMarks: string;
  shipperReference: string;
  currency: string;
  totalInvoiceValue: number;
  grossWeightKg: number;
  netWeightKg: number;
  pallets: Array<{
    palletNumber: string;
    modelCode: string;
    brand: string;
    invoiceNumber: string;
    boxCount: number;
    netWeightKg: number;
    grossWeightKg: number;
    sourceFile: string;
  }>;
}

/**
 * Attempts a zero-AI deterministic extraction on clean, single-invoice Excel workbooks
 * containing both Commercial Invoice header metadata and a complete Pallet Packing List.
 * Returns null immediately if any required field or weight total is ambiguous so AI handles it.
 */
export function tryExtractDeterministicSpreadsheetInvoice(
  fr: PreFilterResult
): DeterministicSpreadsheetInvoice | null {
  const activeSheets = fr.sheets.filter((s) => s.isKept && s.cleanGridText);
  if (activeSheets.length === 0) return null;

  const parseGridLines = (text: string): Array<Array<{ col: string; val: string; merged: boolean }>> =>
    text
      .split('\n')
      .filter((line) => line.startsWith('Row '))
      .map((line) => {
        const cells: Array<{ col: string; val: string; merged: boolean }> = [];
        const cellRegex = /\[([A-Z]+)(?:\s*\((MERGED_[^)]+)\))?\]:\s*([^|]*?)(?=\s*\|\s*\[|$)/g;
        let m: RegExpExecArray | null;
        while ((m = cellRegex.exec(line)) !== null) {
          cells.push({ col: m[1], val: m[3].trim(), merged: Boolean(m[2]) });
        }
        return cells;
      });

  const allText = activeSheets.map((s) => s.cleanGridText).join('\n');

  // Ensure workbook represents at most 1 distinct commercial invoice
  const invSet = new Set<string>();
  const invDates: string[] = [];
  const invRegex = /\b([A-Z]{2,6}\d{4,}[A-Z0-9]*)\s+(?:DTD|DT|DATED)\s*[:.]?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/gi;
  let invM: RegExpExecArray | null;
  while ((invM = invRegex.exec(allText)) !== null) {
    const code = invM[1].toUpperCase();
    const charBefore = invM.index > 0 ? allText[invM.index - 1] : ' ';
    if (charBefore === '/') continue;
    invSet.add(code);
    if (!invDates.includes(invM[2])) invDates.push(invM[2]);
  }
  if (invSet.size !== 1) return null;
  const invoiceNo = Array.from(invSet)[0];

  const invSheet = activeSheets.find((s) => /\b(?:CUSTOM|COMMERCIAL|TAX|EXPORT)\s+INVOICE\b/i.test(s.cleanGridText));
  const pkgSheet = activeSheets.find(
    (s) =>
      /\bPACKING\s+LIST\b/i.test(s.cleanGridText) ||
      (/\bPALLET\s*NOS?\b/i.test(s.cleanGridText) && /\b(?:NT|NET)\.?\s*(?:WT|WEIGHT)\b/i.test(s.cleanGridText))
  );
  if (!invSheet || !pkgSheet) return null;

  const invRows = parseGridLines(invSheet.cleanGridText);
  let shipperName = '';
  let shipperAddress = '';
  let consigneeName = '';
  let consigneeAddress = '';
  let notifyPartyName = '';
  let notifyPartyAddress = '';
  let portOfLoading = '';
  let portOfDischarge = '';
  let incoterm = '';
  let brandName = '';
  let hsnCode = '';
  let productDescription = '';
  let grossWeightKg = 0;
  let netWeightKg = 0;
  let currency = '';
  let totalInvoiceValue = 0;
  const descLines: string[] = [];

  const readRightNumeric = (row: Array<{ col: string; val: string; merged: boolean }>, cellIdx: number): number => {
    const rightCell = row.slice(cellIdx + 1).find((c) => /^[\d,.]+$/.test(c.val));
    const fallbackCell = rightCell || row.find((c, i) => i !== cellIdx && /^[\d,.]+$/.test(c.val));
    const parsed = fallbackCell ? parseFloat(fallbackCell.val.replace(/,/g, '')) : 0;
    return Number.isFinite(parsed) ? parsed : 0;
  };

  for (let r = 0; r < invRows.length; r++) {
    const row = invRows[r];
    const nextRow = invRows[r + 1] || [];
    for (let cIdx = 0; cIdx < row.length; cIdx++) {
      const cell = row[cIdx];
      if (/^Exporter\b/i.test(cell.val) && !shipperName) {
        const s = nextRow.find((c) => c.col === cell.col) || nextRow[0];
        if (s) {
          shipperName = s.val;
          const lines: string[] = [];
          for (let ar = r + 2; ar < Math.min(r + 8, invRows.length); ar++) {
            const ac = invRows[ar].find((c) => c.col === s.col);
            if (!ac || !ac.val || /^(?:Consignee|Buyer|Exporter|IEC|GSTIN|Invoice)/i.test(ac.val)) break;
            lines.push(ac.val);
          }
          shipperAddress = lines.join('\n');
        }
      }
      if (/^Consignee\b/i.test(cell.val) && !consigneeName) {
        const s = nextRow.find((c) => c.col === cell.col) || nextRow[0];
        if (s) {
          consigneeName = s.val;
          const lines: string[] = [];
          for (let ar = r + 2; ar < Math.min(r + 8, invRows.length); ar++) {
            const ac = invRows[ar].find((c) => c.col === s.col);
            if (!ac || !ac.val || /^(?:Notify\s*Party|Pre-?Carriage|Vessel|Port\s+of)/i.test(ac.val)) break;
            lines.push(ac.val);
          }
          consigneeAddress = lines.join('\n');
        }
      }
      if (/^Notify\s*Party\b/i.test(cell.val) && !notifyPartyName) {
        const s = nextRow.find((c) => c.col === cell.col) || nextRow[0];
        if (s) {
          notifyPartyName = s.val;
          const lines: string[] = [];
          for (let ar = r + 2; ar < Math.min(r + 7, invRows.length); ar++) {
            const ac = invRows[ar].find((c) => c.col === s.col);
            if (!ac || !ac.val || /^(?:Pre-?Carriage|Vessel|Port\s+of|Country)/i.test(ac.val)) break;
            lines.push(ac.val);
          }
          notifyPartyAddress = lines.join('\n');
        }
      }
      if (/Port of Loading/i.test(cell.val) && !portOfLoading) {
        const s = nextRow.find((c) => c.col === cell.col);
        if (s) portOfLoading = s.val;
      }
      if (/Port of Discharge/i.test(cell.val) && !portOfDischarge) {
        const s = nextRow.find((c) => c.col === cell.col);
        if (s) portOfDischarge = s.val;
      }
      if (/Terms\s+of\s+Delivery/i.test(cell.val) && !incoterm) {
        const s = nextRow.find((c) => c.col === cell.col) || row.find((c) => c.col !== cell.col && /\b(?:CFR|CIF|FOB|EXW|FCA)\b/i.test(c.val));
        if (s) incoterm = s.val;
      }
      if (/GROSS\s+WEIGHT/i.test(cell.val)) {
        const val = readRightNumeric(row, cIdx);
        if (val > grossWeightKg) grossWeightKg = val;
      }
      if (/NET\s+WEIGHT/i.test(cell.val)) {
        const val = readRightNumeric(row, cIdx);
        if (val > netWeightKg) netWeightKg = val;
      }
      if (/\bTOTAL\s+(?:CFR|CIF|FOB|EXW|INVOICE)?\s*(?:AMOUNT|VALUE)\b/i.test(cell.val)) {
        const val = readRightNumeric(row, cIdx);
        if (val > 0) totalInvoiceValue = val;
      }
    }
  }

  const hsnMatch = allText.match(/\bH\.?S\.?\s*(?:CODE)?\s*(?:NO\.?)?[:.\-\s]*(\d{6,10})\b/i);
  if (hsnMatch) hsnCode = hsnMatch[1];

  const brandMatch = allText.match(/\bBRAND\s*[:-]\s*([A-Z0-9 &_-]{2,30})/i);
  if (brandMatch) brandName = brandMatch[1].trim();

  const currMatch = allText.match(/\b(USD|EUR|INR|GBP|SGD)\b/i);
  if (currMatch) currency = currMatch[1].toUpperCase();

  for (const row of invRows) {
    const joined = row.map((c) => c.val).join(' ');
    if (/\b(?:LEAD ACID|STORAGE BATTERIES|BATTERIES,\s*WET)\b/i.test(joined) && !descLines.includes(joined.trim())) {
      descLines.push(joined.trim());
    }
  }
  productDescription = descLines[0] || '';

  const iecMatch = allText.match(/\bIEC\s*(?:NO\.?|CODE)?\s*[:.\-\s]*([A-Z0-9]{8,15})\b/i);
  const gstMatch = allText.match(/\bGSTIN\s*(?:NO\.?)?\s*[:.\-\s]*([A-Z0-9]{15})\b/i);
  const panMatch = allText.match(/\bPAN\s*(?:NO\.?)?\s*[:.\-\s]*([A-Z]{5}\d{4}[A-Z])\b/i);
  const unMatch = allText.match(/\bUN\s*(?:NO\.?)?\s*[:.\-\s]*(\d{4})\b/i);
  const imoMatch = allText.match(/\b(?:IMO|IMCO)\s*(?:CLASS)?\s*[:.\-\s]*(\d(?:\.\d)?)\b/i);

  // Extract individual pallet rows deterministically from Packing List sheet
  const pkgRows = parseGridLines(pkgSheet.cleanGridText);
  let hdrIdx = -1;
  let pCol = '';
  let mCol = '';
  let qCol = '';
  let nCol = '';
  let gCol = '';

  const detectPkgCols = (colMap: Map<string, { val: string; merged: boolean }>) => {
    let tp = '';
    let tm = '';
    let tq = '';
    let tqMerged = true;
    let tn = '';
    let tg = '';
    colMap.forEach(({ val: lbl, merged }, col) => {
      if (!tp && (/\bpallet\s*(?:no|nos|number|#)\b/i.test(lbl) || /\bplt\.?\s*(?:no|nos|#)\b/i.test(lbl)) && !/qty|wt|weight|kgs/i.test(lbl)) tp = col;
      else if (!tm && /\b(?:type|model|item|code|sku|description)\b/i.test(lbl)) tm = col;
      else if (/\b(?:qty|quantity|pcs|units|boxes)\b/i.test(lbl) && !/wt|weight|kgs|cbm|net|gross/i.test(lbl)) {
        // Prefer explicit unmerged per-row Qty column (e.g. "Total Qty") over merged group columns (e.g. "Qty/Pallet")
        const isTotalQty = /\btotal\s*qty\b/i.test(lbl);
        if (!tq || (tqMerged && !merged) || isTotalQty) {
          tq = col;
          tqMerged = merged;
        }
      } else if (!tn && /\b(?:net|nt)\b.*\b(?:wt|weight|kgs?)\b/i.test(lbl)) tn = col;
      else if (!tg && /\b(?:gross|gr)\b.*\b(?:wt|weight|kgs?)\b/i.test(lbl)) tg = col;
    });
    return tp && tq && tn && tg ? { tp, tm, tq, tn, tg } : null;
  };

  for (let i = 0; i < pkgRows.length; i++) {
    const singleMap = new Map<string, { val: string; merged: boolean }>();
    pkgRows[i].forEach((c) => singleMap.set(c.col, { val: c.val, merged: c.merged }));
    let hit = detectPkgCols(singleMap);
    let span = 1;
    if (!hit && i + 1 < pkgRows.length) {
      const twoMap = new Map(singleMap);
      pkgRows[i + 1].forEach((c) => {
        const prev = twoMap.get(c.col);
        twoMap.set(c.col, { val: `${prev?.val || ''} ${c.val}`.trim(), merged: Boolean(prev?.merged || c.merged) });
      });
      hit = detectPkgCols(twoMap);
      span = 2;
    }
    if (hit) {
      hdrIdx = i + span - 1;
      pCol = hit.tp;
      mCol = hit.tm;
      qCol = hit.tq;
      nCol = hit.tn;
      gCol = hit.tg;
      break;
    }
  }

  if (hdrIdx === -1) return null;

  const seenRawPalletNums = new Set<string>();
  const rawPallets: DeterministicSpreadsheetInvoice['pallets'] = [];
  for (let i = hdrIdx + 1; i < pkgRows.length; i++) {
    const row = pkgRows[i];
    const rowText = row.map((c) => c.val).join(' ').toUpperCase();
    if (/^\s*(?:GRAND\s*)?TOTAL\b/.test(rowText)) break;
    const pCell = row.find((c) => c.col === pCol);
    if (!pCell) continue;
    const pNum = pCell.val.trim().replace(/^#/, '');
    if (!pNum || /^(?:pallet|plt|sr\.?\s*no|total|sub\s*total)/i.test(pNum) || pNum.length > 24) continue;
    const qVal = parseNumericCell(row.find((c) => c.col === qCol)?.val || '');
    const nVal = parseNumericCell(row.find((c) => c.col === nCol)?.val || '');
    const gVal = parseNumericCell(row.find((c) => c.col === gCol)?.val || '');
    const pNorm = pNum.toUpperCase();
    if (qVal <= 0 || nVal <= 0 || (gVal <= 0 && !seenRawPalletNums.has(pNorm))) return null;
    seenRawPalletNums.add(pNorm);

    rawPallets.push({
      palletNumber: pNum,
      modelCode: mCol ? (row.find((c) => c.col === mCol)?.val || '').trim() : '',
      brand: brandName,
      invoiceNumber: invoiceNo,
      boxCount: qVal,
      netWeightKg: nVal,
      grossWeightKg: gVal,
      sourceFile: fr.fileName
    });
  }

  const pallets = mergeDuplicatePalletsWithinInvoice(rawPallets, invoiceNo);
  if (pallets.some((p) => p.boxCount <= 0 || p.netWeightKg <= 0 || p.grossWeightKg <= 0)) {
    return null;
  }

  // Strictly bail to Gemini unless ALL essential invoice + verified pallet totals match cleanly
  if (
    !shipperName ||
    !consigneeName ||
    !consigneeAddress ||
    !productDescription ||
    !hsnCode ||
    pallets.length === 0 ||
    grossWeightKg <= 0 ||
    netWeightKg <= 0
  ) {
    return null;
  }

  const sumNet = pallets.reduce((s, p) => s + p.netWeightKg, 0);
  const sumGross = pallets.reduce((s, p) => s + p.grossWeightKg, 0);
  if (Math.abs(sumNet - netWeightKg) > 1.5 || Math.abs(sumGross - grossWeightKg) > 1.5) {
    return null;
  }

  return {
    invoiceNumbers: [invoiceNo],
    invoiceDates: invDates,
    shipperName,
    shipperAddress,
    shipperIec: iecMatch ? iecMatch[1].toUpperCase() : '',
    shipperGstin: gstMatch ? gstMatch[1].toUpperCase() : '',
    shipperPan: panMatch ? panMatch[1].toUpperCase() : '',
    onBehalfOf: '',
    consigneeName,
    consigneeAddress,
    notifyPartyName,
    notifyPartyAddress,
    portOfLoading,
    portOfDischarge,
    incoterm,
    brandName,
    hsnCode,
    productDescription,
    properShippingName: /\bBATTERIES,\s*WET/i.test(productDescription) ? 'BATTERIES, WET, FILLED WITH ACID' : '',
    unNumber: unMatch ? unMatch[1] : '',
    imoClass: imoMatch ? imoMatch[1] : '',
    shippingMarks: '',
    shipperReference: (fr.extractedReferences || []).join(', '),
    currency,
    totalInvoiceValue,
    grossWeightKg,
    netWeightKg,
    pallets
  };
}
