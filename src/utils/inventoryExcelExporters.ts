import * as XLSX from 'xlsx';
import type { CFSLedgerEntry, InventoryMovementRecord } from '../types/index.ts';
import { logAppActivity } from './activityLogger.ts';
import {
  formatPairedShippingBillsForDoc,
  parseShippingBillPairs,
  serializeShippingBillPairs
} from './containerPlanHelpers.ts';
import { getDispatchedContainers } from './dispatchedContainersStore.ts';
import {
  type CFSMonth,
  formatToDDMMYYYY,
  getEntryInvoiceMonth,
  resolveEarliestPalletTruckingSummary
} from './inventoryStore.ts';
import { parseFlexibleDate } from './dateUtils.ts';

function normalizeExcelDate(raw?: string): string {
  const s = String(raw || '').trim();
  if (!s || s === '-' || s === '—') return '';
  const d = parseFlexibleDate(s);
  if (!d) return s;
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function sanitizeCartingSlipNo(rawSlip?: string, shippingBillNo?: string): string {
  const s = String(rawSlip || '').trim();
  if (!s) return '';
  if (/^SB\.?\s*NO/i.test(s)) return '';
  const sbNorm = String(shippingBillNo || '').replace(/\s+/g, '');
  if (sbNorm && s.replace(/\s+/g, '') === sbNorm) return '';
  // Guard against comma-separated 7-digit SB lists accidentally copied into cartingSlipNo
  if (/^\d{7}(\s*,\s*\d{7})+$/.test(s)) return '';
  return s;
}
export interface MasterReportRow {
  entryId: string;
  srNo: number;
  customInvoiceNo: string;
  invoiceDate: string;
  customer: string;
  pod: string;
  invoicedPallets: number;
  invoicedBatteries: number;
  truckReportingDate: string;
  cartingInDate: string;
  vehicleNo: string;
  cartingSlipNo: string;
  actualReceivedPallets: number;
  actualReceivedBatteries: number;
  shortfallPallets: number;
  shortfallBatteries: number;
  stuffedPallets: number;
  stuffedBatteries: number;
  stuffingDate: string;
  containerNo: string;
  sealNo: string;
  shippingBillNo: string;
  shippingBillDate: string;
  balancePallets: number;
  balanceBatteries: number;
  daysInCFS: number;
  remarks: string;
}

/**
 * Single source of truth for the 26-column Unified Master Report.
 * Shared by both the Monthly Live on-screen table and exportCFSMasterReportXlsx
 * so UI values and downloaded Excel files always stay 100% in sync.
 */
export function buildMasterReportRows(entries: CFSLedgerEntry[]): MasterReportRow[] {
  // Build per-container Seal & SB lookup from DispatchedContainerRecord so legacy entries recover exact per-container values
  const dispatchedByCont = new Map<string, ReturnType<typeof getDispatchedContainers>[number]>();
  getDispatchedContainers().forEach((rec) => {
    const k = (rec.containerNumber || '').trim().toUpperCase();
    if (k) dispatchedByCont.set(k, rec);
  });

  const resolveEntryExportMeta = (e: CFSLedgerEntry) => {
    const isActuallyDispatched =
      (e.actualStuffedPallets || 0) > 0 ||
      (e.pallets || []).some((p) => p.status === 'STUFFED_DISPATCHED');

    if (!isActuallyDispatched) {
      return {
        effectiveStuffingDate: '',
        effectiveContainerNo: '',
        effectiveSealNo: '',
        cleanSbNo: '',
        cleanSbDate: ''
      };
    }

    const palletContainers = Array.from(
      new Set(
        (e.pallets || [])
          .filter((p) => p.status === 'STUFFED_DISPATCHED')
          .map((p) => (p.containerNo || '').trim().toUpperCase())
          .filter(Boolean)
      )
    );
    const effectiveContainerNo = palletContainers.length > 0 ? palletContainers.join(', ') : (e.containerNo || '');
    const matchedContKeys = effectiveContainerNo
      .split(/[,;/]+/)
      .map((c) => c.trim().toUpperCase())
      .filter(Boolean);
    const matchedDispatches = matchedContKeys
      .map((k) => dispatchedByCont.get(k))
      .filter((r): r is NonNullable<typeof r> => Boolean(r));

    const sealFromDispatches = Array.from(
      new Set(matchedDispatches.map((d) => (d.sealNumber || '').trim()).filter(Boolean))
    ).join(', ');
    const effectiveSealNo = sealFromDispatches || e.sealNo || '';

    const sbPairsFromDispatches: Array<{ number: string; date: string }> = [];
    const seenSb = new Set<string>();
    const invUpper = (e.customInvoiceNo || '').trim().toUpperCase();

    matchedDispatches.forEach((d) => {
      const pairs = parseShippingBillPairs(d.shippingBillNumbers, d.shippingBillDate, d.shippingBillEntries)
        .filter((p) => p.number.trim());
      const taggedForThisInv = pairs.filter((p) => p.invoiceNo && p.invoiceNo.trim().toUpperCase() === invUpper);
      const dInvoices = (d.invoiceNumbers || []).map((i) => i.trim().toUpperCase()).filter(Boolean);
      const invIdx = invUpper ? dInvoices.indexOf(invUpper) : -1;

      if (taggedForThisInv.length > 0) {
        taggedForThisInv.forEach((p) => {
          const num = p.number.trim();
          if (num && !seenSb.has(num)) {
            seenSb.add(num);
            sbPairsFromDispatches.push({ number: num, date: p.date.trim() });
          }
        });
      } else if (invIdx >= 0 && dInvoices.length > 1 && pairs.length === dInvoices.length) {
        const p = pairs[invIdx];
        const num = p.number.trim();
        if (num && !seenSb.has(num)) {
          seenSb.add(num);
          sbPairsFromDispatches.push({ number: num, date: p.date.trim() });
        }
      } else {
        pairs.forEach((p) => {
          const num = p.number.trim();
          if (num && !seenSb.has(num)) {
            seenSb.add(num);
            sbPairsFromDispatches.push({ number: num, date: p.date.trim() });
          }
        });
      }
    });

    let fallbackPairs = parseShippingBillPairs(e.shippingBillNo, e.shippingBillDate).filter((p) =>
      p.number.trim()
    );
    if (sbPairsFromDispatches.length === 0 && fallbackPairs.length > 1 && invUpper) {
      const rawSbKey = (e.shippingBillNo || '').trim();
      const siblingInvs = Array.from(
        new Set(
          entries
            .filter((other) => (other.shippingBillNo || '').trim() === rawSbKey)
            .map((other) => (other.customInvoiceNo || '').trim().toUpperCase())
            .filter(Boolean)
        )
      );
      const sibIdx = siblingInvs.indexOf(invUpper);
      if (sibIdx >= 0 && siblingInvs.length === fallbackPairs.length) {
        fallbackPairs = [fallbackPairs[sibIdx]];
      }
    }

    const cleanSb =
      sbPairsFromDispatches.length > 0
        ? serializeShippingBillPairs(sbPairsFromDispatches)
        : serializeShippingBillPairs(fallbackPairs);

    const formattedSbDates = (cleanSb.shippingBillDate || e.shippingBillDate || '')
      .split(/\s*,\s*/)
      .map((dt) => normalizeExcelDate(dt))
      .filter(Boolean)
      .join(', ');

    return {
      effectiveStuffingDate: normalizeExcelDate(e.stuffingDate || ''),
      effectiveContainerNo,
      effectiveSealNo,
      cleanSbNo: cleanSb.shippingBillNumbers || e.shippingBillNo || '',
      cleanSbDate: formattedSbDates
    };
  };

  return entries.map((e, idx) => {
    const invoiceDate = normalizeExcelDate(e.invoiceDate || (e.createdAt ? formatToDDMMYYYY(new Date(e.createdAt)) : ''));
    const firstTruck = resolveEarliestPalletTruckingSummary(e.pallets);
    const effectiveCartingDate = normalizeExcelDate(firstTruck.cartingInDate || e.cartingInDate || '');
    const truckDate = normalizeExcelDate(firstTruck.truckReportingDate || e.truckReportingDate || e.lastPltRecdDate || effectiveCartingDate || '');
    const effectiveVehicleNo = firstTruck.vehicleNo || e.vehicleNo || '';
    const rawSlipNo = firstTruck.cartingSlipNo || e.cartingSlipNo || e.gateInStatus || '';
    const slipNo = sanitizeCartingSlipNo(rawSlipNo, e.shippingBillNo);
    const { effectiveStuffingDate, effectiveContainerNo, effectiveSealNo, cleanSbNo, cleanSbDate } = resolveEntryExportMeta(e);
    const hasArrived = (e.actualReceivedPallets || 0) > 0 || (e.actualStuffedPallets || 0) > 0;
    const exportDaysInCfs = hasArrived ? (e.daysInCFS || 0) : 0;
    const isFullyShipped =
      (e.actualStuffedPallets || 0) > 0 &&
      (e.balancePallets || 0) === 0 &&
      (e.balanceBatteries || 0) === 0;
    const baseRemarks =
      e.remarks === 'Carting In-Progress' && isFullyShipped
        ? ((e.shortfallPallets || 0) > 0 || (e.shortfallBatteries || 0) > 0 ? 'FACTORY SHORTFALL' : 'DONE')
        : e.remarks;
    const combinedRemarks = [baseRemarks, e.unloadingRemarks].filter(Boolean).join(' | ');

    const invoicedPallets = e.invoicedPallets || 0;
    const invoicedBatteries = e.invoicedBatteries || 0;
    const actualReceivedPallets = e.actualReceivedPallets || 0;
    const actualReceivedBatteries = e.actualReceivedBatteries || 0;
    const stuffedPallets = e.actualStuffedPallets || 0;
    const stuffedBatteries = e.actualStuffedBatteries || 0;

    return {
      entryId: e.id,
      srNo: idx + 1,
      customInvoiceNo: e.customInvoiceNo || '',
      invoiceDate,
      customer: e.customer || '',
      pod: e.pod || '',
      invoicedPallets,
      invoicedBatteries,
      truckReportingDate: truckDate,
      cartingInDate: effectiveCartingDate,
      vehicleNo: effectiveVehicleNo,
      cartingSlipNo: slipNo,
      actualReceivedPallets,
      actualReceivedBatteries,
      shortfallPallets: invoicedPallets - actualReceivedPallets,
      shortfallBatteries: invoicedBatteries - actualReceivedBatteries,
      stuffedPallets,
      stuffedBatteries,
      stuffingDate: effectiveStuffingDate,
      containerNo: effectiveContainerNo,
      sealNo: effectiveSealNo,
      shippingBillNo: cleanSbNo,
      shippingBillDate: cleanSbDate,
      balancePallets: actualReceivedPallets - stuffedPallets,
      balanceBatteries: actualReceivedBatteries - stuffedBatteries,
      daysInCFS: exportDaysInCfs,
      remarks: combinedRemarks
    };
  });
}

/**
 * 1-Click Multi-Tab Unified 26-Column Master Report Export (.xlsx)
 * Consolidates CFS Stock and Carting into a single master sheet with zero row loss.
 * Includes Grouped 2-Row Headers and Live Excel Formulas (=F3-L3, =G3-M3, =+L3-P3, =+M3-Q3)
 */
export function exportCFSMasterReportXlsx(entries: CFSLedgerEntry[], targetMonth: CFSMonth = 'ALL'): void {
  const wb = XLSX.utils.book_new();

  const monthsToExport: string[] = targetMonth === 'ALL'
    ? Array.from(new Set(entries.map((e) => getEntryInvoiceMonth(e) || 'OCT'))).filter(Boolean)
    : [targetMonth];

  if (monthsToExport.length === 0) {
    monthsToExport.push('OCT');
  }

  // Helper to build a sheet for a given set of rows using shared buildMasterReportRows
  const buildSheetForRows = (rows: CFSLedgerEntry[]) => {
    const wsData: any[][] = [];

    // Row 1: Merged Group Headers (26 Columns)
    wsData.push([
      'Shipment Identity', '', '', '', '', // 1-5 (A-E)
      'EIL Invoiced Qty', '',             // 6-7 (F-G)
      'Gate-In & Carting Details', '', '', '', '', '', // 8-13 (H-M)
      'Factory Shortfall', '',            // 14-15 (N-O)
      'Dispatch & Stuffing', '', '', '', '', '', '', // 16-22 (P-V)
      'Live Balance & Ageing', '', '', '' // 23-26 (W-Z)
    ]);

    // Row 2: Detailed 26 Columns
    wsData.push([
      'Sr. No.',                      // 1 (A)
      'Custom Invoice No.',           // 2 (B)
      'Invoice Date',                 // 3 (C)
      'Customer / Buyer',             // 4 (D)
      'Destination / POD',            // 5 (E)
      'Invoiced Pallets',             // 6 (F)
      'Invoiced Batteries',           // 7 (G)
      'Truck Reporting Date',         // 8 (H)
      'Carting In Date',              // 9 (I)
      'Vehicle / Truck No.',          // 10 (J)
      'Carting Slip / Gate Pass No.', // 11 (K)
      'Actual Received Pallets',      // 12 (L)
      'Actual Received Batteries',    // 13 (M)
      'Shortfall Pallets',            // 14 (N = F - L)
      'Shortfall Batteries',          // 15 (O = G - M)
      'Stuffed Pallets',              // 16 (P)
      'Stuffed Batteries',            // 17 (Q)
      'Stuffing Date',                // 18 (R)
      'Container No.',                // 19 (S)
      'Seal No.',                     // 20 (T)
      'Shipping Bill No.',            // 21 (U)
      'SB Date',                      // 22 (V)
      'Balance Pallets',              // 23 (W = L - P)
      'Balance Batteries',            // 24 (X = M - Q)
      'Days in CFS',                  // 25 (Y)
      'Remarks'                       // 26 (Z)
    ]);

    // Row 3+: Data Rows with Live Formulas (Every unique row is preserved intact)
    buildMasterReportRows(rows).forEach((rowData, idx) => {
      const r = idx + 3; // 1-based Excel row number
      wsData.push([
        rowData.srNo,                                  // 1: Sr. No.
        rowData.customInvoiceNo,                       // 2: Custom Invoice No.
        rowData.invoiceDate,                           // 3: Invoice Date
        rowData.customer,                              // 4: Customer / Buyer
        rowData.pod,                                   // 5: Destination / POD
        rowData.invoicedPallets,                       // 6: Invoiced Pallets
        rowData.invoicedBatteries,                     // 7: Invoiced Batteries
        rowData.truckReportingDate,                    // 8: Truck Reporting Date
        rowData.cartingInDate,                         // 9: Carting In Date
        rowData.vehicleNo,                             // 10: Vehicle / Truck No.
        rowData.cartingSlipNo,                         // 11: Carting Slip / Gate Pass No.
        rowData.actualReceivedPallets,                 // 12: Actual Received Pallets
        rowData.actualReceivedBatteries,               // 13: Actual Received Batteries
        { f: `F${r}-L${r}` },                          // 14: Shortfall Pallets formula
        { f: `G${r}-M${r}` },                          // 15: Shortfall Batteries formula
        rowData.stuffedPallets,                        // 16: Stuffed Pallets
        rowData.stuffedBatteries,                      // 17: Stuffed Batteries
        rowData.stuffingDate,                          // 18: Stuffing Date
        rowData.containerNo,                           // 19: Container No.
        rowData.sealNo,                                // 20: Seal No.
        rowData.shippingBillNo,                        // 21: Shipping Bill No.
        rowData.shippingBillDate,                      // 22: SB Date
        { f: `+L${r}-P${r}` },                         // 23: Balance Pallets formula
        { f: `+M${r}-Q${r}` },                         // 24: Balance Batteries formula
        rowData.daysInCFS,                             // 25: Days in CFS
        rowData.remarks                                // 26: Remarks
      ]);
    });

    const ws = XLSX.utils.aoa_to_sheet(wsData);

    // Apply header merges (26 columns)
    ws['!merges'] = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: 4 } },  // 1-5: Shipment Identity (A-E)
      { s: { r: 0, c: 5 }, e: { r: 0, c: 6 } },  // 6-7: EIL Invoiced Qty (F-G)
      { s: { r: 0, c: 7 }, e: { r: 0, c: 12 } }, // 8-13: Gate-In & Carting Details (H-M)
      { s: { r: 0, c: 13 }, e: { r: 0, c: 14 } },// 14-15: Factory Shortfall (N-O)
      { s: { r: 0, c: 15 }, e: { r: 0, c: 21 } },// 16-22: Dispatch & Stuffing (P-V)
      { s: { r: 0, c: 22 }, e: { r: 0, c: 25 } } // 23-26: Live Balance & Ageing (W-Z)
    ];

    // Set 26 column widths
    ws['!cols'] = [
      { wch: 8 },  // 1: Sr. No.
      { wch: 20 }, // 2: Custom Invoice No.
      { wch: 14 }, // 3: Invoice Date
      { wch: 26 }, // 4: Customer / Buyer
      { wch: 16 }, // 5: Destination / POD
      { wch: 14 }, // 6: Invoiced Pallets
      { wch: 16 }, // 7: Invoiced Batteries
      { wch: 16 }, // 8: Truck Reporting Date
      { wch: 16 }, // 9: Carting In Date
      { wch: 18 }, // 10: Vehicle / Truck No.
      { wch: 22 }, // 11: Carting Slip / Gate Pass No.
      { wch: 16 }, // 12: Actual Received Pallets
      { wch: 16 }, // 13: Actual Received Batteries
      { wch: 15 }, // 14: Shortfall Pallets
      { wch: 15 }, // 15: Shortfall Batteries
      { wch: 14 }, // 16: Stuffed Pallets
      { wch: 16 }, // 17: Stuffed Batteries
      { wch: 14 }, // 18: Stuffing Date
      { wch: 16 }, // 19: Container No.
      { wch: 14 }, // 20: Seal No.
      { wch: 18 }, // 21: Shipping Bill No.
      { wch: 14 }, // 22: SB Date
      { wch: 15 }, // 23: Balance Pallets
      { wch: 16 }, // 24: Balance Batteries
      { wch: 12 }, // 25: Days in CFS
      { wch: 24 }  // 26: Remarks
    ];

    return ws;
  };

  // If ALL selected, prepend Master All sheet
  if (targetMonth === 'ALL') {
    const masterWs = buildSheetForRows(entries);
    XLSX.utils.book_append_sheet(wb, masterWs, 'MASTER REPORT ALL');
  }

  // Add individual month sheets
  monthsToExport.forEach((month) => {
    const monthRows = entries.filter((e) => getEntryInvoiceMonth(e).toUpperCase() === month.toUpperCase());
    const sheetTitle = `CFS ${month}`;
    const ws = buildSheetForRows(monthRows.length > 0 ? monthRows : entries);
    XLSX.utils.book_append_sheet(wb, ws, sheetTitle.slice(0, 31));
  });

  const timestamp = formatToDDMMYYYY(new Date()).replace(/\./g, '-');
  const fileName = `CFS_Unified_Master_Report_${targetMonth}_${timestamp}.xlsx`;
  XLSX.writeFile(wb, fileName);
  logAppActivity({
    category: 'EXPORT',
    action: 'Exported Master Report (.xlsx)',
    summary: `Exported Unified Master CFS Report (${targetMonth})`,
    details: { fileName, targetMonth, totalEntries: entries.length }
  });
}

/**
 * 1-Click Multi-Tab .xlsx Export matching CFS STOCK REPORT 2026-2027 (2).xlsx
 * Includes Grouped 2-Row Headers and Live Excel Formulas (=C3-E3, =D3-F3, =+E3-J3, =+F3-K3, =T3-I3)
 */
export function exportCFSStockReportXlsx(entries: CFSLedgerEntry[], targetMonth: CFSMonth = 'ALL'): void {
  const wb = XLSX.utils.book_new();

  const monthsToExport: string[] = targetMonth === 'ALL'
    ? Array.from(new Set(entries.map((e) => getEntryInvoiceMonth(e) || 'OCT'))).filter(Boolean)
    : [targetMonth];

  if (monthsToExport.length === 0) {
    monthsToExport.push('OCT');
  }

  // Build per-container Seal & SB lookup from DispatchedContainerRecord so legacy entries recover exact per-container values
  const dispatchedByCont = new Map<string, ReturnType<typeof getDispatchedContainers>[number]>();
  getDispatchedContainers().forEach((rec) => {
    const k = (rec.containerNumber || '').trim().toUpperCase();
    if (k) dispatchedByCont.set(k, rec);
  });

  const resolveEntryExportMeta = (e: CFSLedgerEntry) => {
    const isActuallyDispatched =
      (e.actualStuffedPallets || 0) > 0 ||
      (e.pallets || []).some((p) => p.status === 'STUFFED_DISPATCHED');

    if (!isActuallyDispatched) {
      return {
        effectiveStuffingDate: '',
        effectiveContainerNo: '',
        effectiveSealNo: '',
        cleanSbNo: '',
        cleanSbDate: '',
        sbSummary: ''
      };
    }

    const palletContainers = Array.from(
      new Set(
        (e.pallets || [])
          .filter((p) => p.status === 'STUFFED_DISPATCHED')
          .map((p) => (p.containerNo || '').trim().toUpperCase())
          .filter(Boolean)
      )
    );
    const effectiveContainerNo = palletContainers.length > 0 ? palletContainers.join(', ') : (e.containerNo || '');
    const matchedContKeys = effectiveContainerNo
      .split(/[,;/]+/)
      .map((c) => c.trim().toUpperCase())
      .filter(Boolean);
    const matchedDispatches = matchedContKeys
      .map((k) => dispatchedByCont.get(k))
      .filter((r): r is NonNullable<typeof r> => Boolean(r));

    const sealFromDispatches = Array.from(
      new Set(matchedDispatches.map((d) => (d.sealNumber || '').trim()).filter(Boolean))
    ).join(', ');
    const effectiveSealNo = sealFromDispatches || e.sealNo || '';

    const sbPairsFromDispatches: Array<{ number: string; date: string }> = [];
    const seenSb = new Set<string>();
    const invUpper = (e.customInvoiceNo || '').trim().toUpperCase();

    matchedDispatches.forEach((d) => {
      const pairs = parseShippingBillPairs(d.shippingBillNumbers, d.shippingBillDate, d.shippingBillEntries)
        .filter((p) => p.number.trim());
      const taggedForThisInv = pairs.filter((p) => p.invoiceNo && p.invoiceNo.trim().toUpperCase() === invUpper);
      const dInvoices = (d.invoiceNumbers || []).map((i) => i.trim().toUpperCase()).filter(Boolean);
      const invIdx = invUpper ? dInvoices.indexOf(invUpper) : -1;

      if (taggedForThisInv.length > 0) {
        taggedForThisInv.forEach((p) => {
          const num = p.number.trim();
          if (num && !seenSb.has(num)) {
            seenSb.add(num);
            sbPairsFromDispatches.push({ number: num, date: p.date.trim() });
          }
        });
      } else if (invIdx >= 0 && dInvoices.length > 1 && pairs.length === dInvoices.length) {
        const p = pairs[invIdx];
        const num = p.number.trim();
        if (num && !seenSb.has(num)) {
          seenSb.add(num);
          sbPairsFromDispatches.push({ number: num, date: p.date.trim() });
        }
      } else {
        pairs.forEach((p) => {
          const num = p.number.trim();
          if (num && !seenSb.has(num)) {
            seenSb.add(num);
            sbPairsFromDispatches.push({ number: num, date: p.date.trim() });
          }
        });
      }
    });

    let fallbackPairs = parseShippingBillPairs(e.shippingBillNo, e.shippingBillDate).filter((p) =>
      p.number.trim()
    );
    if (sbPairsFromDispatches.length === 0 && fallbackPairs.length > 1 && invUpper) {
      const rawSbKey = (e.shippingBillNo || '').trim();
      const siblingInvs = Array.from(
        new Set(
          entries
            .filter((other) => (other.shippingBillNo || '').trim() === rawSbKey)
            .map((other) => (other.customInvoiceNo || '').trim().toUpperCase())
            .filter(Boolean)
        )
      );
      const sibIdx = siblingInvs.indexOf(invUpper);
      if (sibIdx >= 0 && siblingInvs.length === fallbackPairs.length) {
        fallbackPairs = [fallbackPairs[sibIdx]];
      }
    }

    const cleanSb =
      sbPairsFromDispatches.length > 0
        ? serializeShippingBillPairs(sbPairsFromDispatches)
        : serializeShippingBillPairs(fallbackPairs);

    const sbSummary =
      formatPairedShippingBillsForDoc(
        cleanSb.shippingBillNumbers || e.shippingBillNo,
        cleanSb.shippingBillDate || e.shippingBillDate
      ) || [e.shippingBillNo, e.shippingBillDate].filter(Boolean).join(' / ');

    const formattedSbDates = (cleanSb.shippingBillDate || e.shippingBillDate || '')
      .split(/\s*,\s*/)
      .map((dt) => normalizeExcelDate(dt))
      .filter(Boolean)
      .join(', ');

    return {
      effectiveStuffingDate: normalizeExcelDate(e.stuffingDate || ''),
      effectiveContainerNo,
      effectiveSealNo,
      cleanSbNo: cleanSb.shippingBillNumbers || e.shippingBillNo || '',
      cleanSbDate: formattedSbDates,
      sbSummary
    };
  };

  // Helper to build a sheet for a given set of rows
  const buildSheetForRows = (rows: CFSLedgerEntry[]) => {
    const wsData: any[][] = [];

    // Row 1: Merged Group Headers (Matching Client Specification)
    wsData.push([
      '', // Col A (Customer)
      '', // Col B (Custom Invoice No)
      'As received from EIL-', // Col C-D
      '',
      'Actual Received from', // Col E-F
      '',
      'Short fall', // Col G-H
      '',
      '', // Col I (Carting in Date)
      'Actual Stuffed Qty', // Col J-K
      '',
      'Balance Qty', // Col L-M
      '',
      '', // Col N (Shipping Bill No)
      '', // Col O (Date)
      '', // Col P (Container No)
      '', // Col Q (Seal No)
      '', // Col R (Stuffing Date)
      '', // Col S (Pick-up Date)
      '', // Col T (Gate-in Date)
      '', // Col U (No of Days in CFS)
      '' // Col V (Remark)
    ]);

    // Row 2: Detailed 22 Columns (Matching Client Specification)
    wsData.push([
      'Customer', // 1
      'Custom Invoice No', // 2
      'No of Pallets', // 3 (C)
      'No of Batteries', // 4 (D)
      'No of Pallets', // 5 (E)
      'No of Batteries', // 6 (F)
      'No of Pallets', // 7 (G = C - E)
      'No of Batteries', // 8 (H = D - F)
      'Carting in Date', // 9 (I)
      'No of Pallets', // 10 (J)
      'No of Batteries', // 11 (K)
      'No of Pallets', // 12 (L = E - J)
      'No of Batteries', // 13 (M = F - K)
      'Shipping Bill No', // 14 (N)
      'Date', // 15 (O)
      'Container No', // 16 (P)
      'Seal No', // 17 (Q)
      'Stuffing Date', // 18 (R)
      'Pick-up Date', // 19 (S)
      'Gate-in Date', // 20 (T)
      'No of Days in CFS', // 21 (U = T - I)
      'Remark' // 22 (V)
    ]);

    // Row 3+: Data Rows with Live Formulas
    rows.forEach((e, idx) => {
      const r = idx + 3; // 1-based Excel row number
      const { effectiveContainerNo, effectiveSealNo, cleanSbNo, cleanSbDate } = resolveEntryExportMeta(e);
      wsData.push([
        e.customer || '',
        e.customInvoiceNo || '',
        e.invoicedPallets || 0,
        e.invoicedBatteries || 0,
        e.actualReceivedPallets || 0,
        e.actualReceivedBatteries || 0,
        { f: `C${r}-E${r}` }, // Shortfall pallets formula
        { f: `D${r}-F${r}` }, // Shortfall batteries formula
        e.cartingInDate || '',
        e.actualStuffedPallets || 0,
        e.actualStuffedBatteries || 0,
        { f: `+E${r}-J${r}` }, // Balance pallets formula
        { f: `+F${r}-K${r}` }, // Balance batteries formula
        cleanSbNo,
        cleanSbDate,
        effectiveContainerNo,
        effectiveSealNo,
        e.stuffingDate || '',
        e.pickupDate || '',
        e.portGateInDate || '',
        e.portGateInDate ? { f: `T${r}-I${r}` } : (e.daysInCFS || 0), // Days in CFS
        e.remarks || ''
      ]);
    });

    const ws = XLSX.utils.aoa_to_sheet(wsData);

    // Apply header merges
    ws['!merges'] = [
      { s: { r: 0, c: 2 }, e: { r: 0, c: 3 } }, // As received from EIL-Export
      { s: { r: 0, c: 4 }, e: { r: 0, c: 5 } }, // Actual Received from Factory
      { s: { r: 0, c: 6 }, e: { r: 0, c: 7 } }, // Short fall
      { s: { r: 0, c: 9 }, e: { r: 0, c: 10 } }, // Actual Stuffed Qty
      { s: { r: 0, c: 11 }, e: { r: 0, c: 12 } } // Balance Qty
    ];

    // Set column widths
    ws['!cols'] = [
      { wch: 18 }, // Customer
      { wch: 18 }, // Custom Invoice No
      { wch: 12 }, // Inv Plt
      { wch: 14 }, // Inv Bat
      { wch: 12 }, // Rec Plt
      { wch: 14 }, // Rec Bat
      { wch: 12 }, // Short Plt
      { wch: 14 }, // Short Bat
      { wch: 14 }, // Carting Date
      { wch: 12 }, // Stf Plt
      { wch: 14 }, // Stf Bat
      { wch: 12 }, // Bal Plt
      { wch: 14 }, // Bal Bat
      { wch: 16 }, // SB No
      { wch: 12 }, // SB Date
      { wch: 16 }, // Cont No
      { wch: 14 }, // Seal No
      { wch: 14 }, // Stuffing Date
      { wch: 14 }, // Pickup Date
      { wch: 14 }, // Gate-in Date
      { wch: 16 }, // Days in CFS
      { wch: 22 } // Remarks
    ];

    return ws;
  };

  // Add individual month sheets
  monthsToExport.forEach((month) => {
    const monthRows = entries.filter((e) => getEntryInvoiceMonth(e).toUpperCase() === month.toUpperCase());
    const sheetTitle = `CFS STOCK ${month}`;
    const ws = buildSheetForRows(monthRows.length > 0 ? monthRows : entries);
    XLSX.utils.book_append_sheet(wb, ws, sheetTitle.slice(0, 31));
  });

  // If ALL selected, also prepend master ALL sheet
  if (targetMonth === 'ALL') {
    const masterWs = buildSheetForRows(entries);
    XLSX.utils.book_append_sheet(wb, masterWs, 'CFS STOCK MASTER');
  }

  const filename = `CFS_STOCK_REPORT_${targetMonth}_${Date.now()}.xlsx`;
  XLSX.writeFile(wb, filename);
}

/**
 * 1-Click 17-Column .xlsx Export matching CFS CARTING REPORT OCT  2026 (1).xlsx
 */
export function exportCFSCartingReportXlsx(entries: CFSLedgerEntry[]): void {
  const wb = XLSX.utils.book_new();

  const wsData: any[][] = [];

  // Title / Blank Row 1
  wsData.push([]);

  // Row 2: Exact 17 Columns from Reference Sheet
  wsData.push([
    'INVOICE NO.', // 1 (A)
    'CONSIGNEE', // 2 (B)
    '', // 3
    '', // 4
    '', // 5
    'POD', // 6 (F)
    'GROSS WEIGHT', // 7 (G)
    'TOTAL BATTERIES', // 8 (H)
    'Total Pallet Quantity', // 9 (I)
    'Received pallets', // 10 (J)
    'pending plt qty', // 11 (K)
    'STATUS', // 12 (L)
    'CARTING DATE ', // 13 (M)
    'VEHICLE NO.', // 14 (N)
    'LAST PLT RECD', // 15 (O)
    'DATE', // 16 (P)
    'VEHICLE NO' // 17 (Q)
  ]);

  // Row 3+: Data Rows
  entries.forEach((e) => {
    wsData.push([
      e.customInvoiceNo || '',
      e.customer || '',
      '',
      '',
      '',
      e.pod || '',
      e.invoicedGrossWeightKg || 0,
      e.invoicedBatteries || 0,
      e.invoicedPallets || 0,
      e.actualReceivedPallets || 0,
      e.shortfallPallets || 0,
      e.gateInStatus || '1',
      e.cartingInDate || '',
      e.vehicleNo || '',
      e.lastPltRecdDate || '',
      e.secondVehicleDate || '',
      e.secondVehicleNo || ''
    ]);
  });

  const ws = XLSX.utils.aoa_to_sheet(wsData);

  ws['!cols'] = [
    { wch: 16 }, // Invoice
    { wch: 18 }, // Consignee
    { wch: 4 },
    { wch: 4 },
    { wch: 4 },
    { wch: 14 }, // POD
    { wch: 14 }, // Gross Wt
    { wch: 16 }, // Total Bat
    { wch: 18 }, // Total Plt
    { wch: 16 }, // Rec Plt
    { wch: 16 }, // Pending Plt
    { wch: 10 }, // Status
    { wch: 14 }, // Carting Date
    { wch: 16 }, // Vehicle No
    { wch: 14 }, // Last Plt Recd
    { wch: 14 }, // Date
    { wch: 16 } // Vehicle No 2
  ];

  XLSX.utils.book_append_sheet(wb, ws, 'CFS CARTING REPORT');

  const filename = `CFS_CARTING_REPORT_${Date.now()}.xlsx`;
  XLSX.writeFile(wb, filename);
}


export function exportCFSMovementLogsXlsx(records: InventoryMovementRecord[]): void {
  const rows = records.map((r) => {
    const cleanSb = serializeShippingBillPairs(parseShippingBillPairs(r.shippingBillNo, r.shippingBillDate));
    return {
      'Received Date': r.receivedDate || r.movementDate || '-',
      'Dispatched Date': r.dispatchedDate || '-',
      'Status': r.status === 'DISPATCHED' ? 'Dispatched' : r.status === 'PARTIAL_DISPATCHED' ? 'Partial Dispatched' : 'In Stock',
      'Customer / Consignee': r.customer,
      'Custom Invoice No.': r.customInvoiceNo,
      'Model / Description': r.modelDescription,
      'Pallets': r.pallets,
      'Units': r.batteries,
      'Gross Weight (kg)': r.grossWeightKg || 0,
      'Container No.': r.containerNo || '-',
      'Seal No.': r.sealNo || '-',
      'Shipping Bill No.': cleanSb.shippingBillNumbers || r.shippingBillNo || '-',
      'SB Date': cleanSb.shippingBillDate || r.shippingBillDate || '-',
      'Vehicle / Haulier': r.vehicleNo || '-',
      'Remaining Balance (Plt)': r.remainingBalancePallets,
      'Remaining Balance (Units)': r.remainingBalanceBatteries,
      'Remarks': r.remarks || ''
    };
  });

  const ws = XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [
    { wch: 15 },
    { wch: 15 },
    { wch: 16 },
    { wch: 28 },
    { wch: 18 },
    { wch: 25 },
    { wch: 10 },
    { wch: 12 },
    { wch: 16 },
    { wch: 16 },
    { wch: 14 },
    { wch: 16 },
    { wch: 14 },
    { wch: 16 },
    { wch: 22 },
    { wch: 24 },
    { wch: 22 }
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Movement Logs');
  const today = formatToDDMMYYYY(new Date()).replace(/\./g, '-');
  const fileName = `CFS_Inventory_Logs_${today}.xlsx`;
  XLSX.writeFile(wb, fileName);
  logAppActivity({
    category: 'EXPORT',
    action: 'Exported Inventory Logs (.xlsx)',
    summary: `Downloaded CFS Inventory Movement Logs spreadsheet`,
    details: { fileName, rows: records.length }
  });
}
