import ExcelJS from 'exceljs';
import type { CFSLedgerEntry } from '../types/index.ts';
import { formatToDDMMYYYY, type CFSMonth } from './inventoryStore.ts';
import { logAppActivity } from './activityLogger.ts';
import { parseFlexibleDate } from './dateUtils.ts';

export const parseCfsRentDate = parseFlexibleDate;

export const CFS_RENT_FREE_DAYS = 7;
export const CFS_RENT_SLAB1_DAYS = 30;
export const CFS_RENT_RATE_SLAB1 = 30;
export const CFS_RENT_RATE_SLAB2 = 60;
export const CFS_CARTING_RATE_PER_PALLET = 300;

export type CfsRentGroupingMode = 'dispatch' | 'customer_monthly';

export interface CfsRentGroupRow {
  entryId: string;
  invoiceNo: string;
  cartingInDate: string;
  stuffingDate: string;
  /** @deprecated Alias kept for backward compatibility; mirrors stuffingDate */
  sailingDate: string;
  isApprox: boolean;
  palletCount: number;
  daysInCfs: number;
  chargeableDays: number;
  rateSlab1: number;
  rateSlab2: number;
  rentSlab1: number;
  rentSlab2: number;
  cfsRent: number;
  cartingCharges: number;
  totalCharges: number;
  containerNo: string;
}

export interface CfsRentInvoiceReport {
  groupKey: string;
  entry: CFSLedgerEntry;
  entryIds: string[];
  customer: string;
  pod: string;
  atlsInvoiceNo: string;
  containerLabel: string;
  stuffingDate: string;
  /** @deprecated Alias kept for backward compatibility; mirrors stuffingDate */
  sailingDate: string;
  isStuffingConfirmed: boolean;
  isApprox: boolean;
  rows: CfsRentGroupRow[];
  totalPallets: number;
  totalCfsRent: number;
  totalCartingCharges: number;
  grandTotal: number;
}

/**
 * Formats any valid date string as DD-MM-YYYY (matching MIS Excel format) or returns trimmed input.
 */
export function formatDateDashDDMMYYYY(dateStr?: string): string {
  const d = parseCfsRentDate(dateStr);
  if (!d) return (dateStr || '').trim();
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}-${mm}-${yyyy}`;
}

/**
 * Inclusive calendar days between cartingInDate (A) and stuffingDate (B): (B - A) + 1.
 */
export function computeInclusiveDaysInCfs(cartingInDate?: string, stuffingDate?: string): number {
  const start = parseCfsRentDate(cartingInDate);
  const end = parseCfsRentDate(stuffingDate);
  if (!start || !end) return 0;
  const diffDays = Math.round((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
  return Math.max(0, diffDays + 1);
}

/**
 * Computes slabbed CFS rent:
 * - 7 days free
 * - Up to 30 chargeable days @ Rs.30/pallet/day
 * - Above 30 chargeable days (31st day onwards) @ Rs.60/pallet/day
 * - Carting charges = 300 * noOfPallets
 * - Chargeable days never display negative (clamped at 0)
 */
export function computeCfsRentRow(
  palletCount: number,
  cartingInDate: string,
  stuffingDate: string,
  isApprox: boolean,
  options: {
    entryId?: string;
    invoiceNo?: string;
    containerNo?: string;
  } = {}
): CfsRentGroupRow {
  const daysInCfs = computeInclusiveDaysInCfs(cartingInDate, stuffingDate);
  const chargeableDays = Math.max(0, daysInCfs - CFS_RENT_FREE_DAYS);
  const slab1Days = Math.min(chargeableDays, CFS_RENT_SLAB1_DAYS);
  const slab2Days = Math.max(0, chargeableDays - CFS_RENT_SLAB1_DAYS);
  const rentSlab1 = Number((palletCount * slab1Days * CFS_RENT_RATE_SLAB1).toFixed(2));
  const rentSlab2 = Number((palletCount * slab2Days * CFS_RENT_RATE_SLAB2).toFixed(2));
  const cfsRent = Number((rentSlab1 + rentSlab2).toFixed(2));
  const cartingCharges = Number((palletCount * CFS_CARTING_RATE_PER_PALLET).toFixed(2));
  const totalCharges = Number((cfsRent + cartingCharges).toFixed(2));
  const formattedStuffing = formatDateDashDDMMYYYY(stuffingDate) || stuffingDate;

  return {
    entryId: options.entryId || '',
    invoiceNo: options.invoiceNo || '',
    cartingInDate: formatDateDashDDMMYYYY(cartingInDate) || cartingInDate,
    stuffingDate: formattedStuffing,
    sailingDate: formattedStuffing,
    isApprox,
    palletCount,
    daysInCfs,
    chargeableDays,
    rateSlab1: CFS_RENT_RATE_SLAB1,
    rateSlab2: CFS_RENT_RATE_SLAB2,
    rentSlab1,
    rentSlab2,
    cfsRent,
    cartingCharges,
    totalCharges,
    containerNo: (options.containerNo || '').trim().toUpperCase()
  };
}

function getContainerCountLabelFromContainers(containers: Iterable<string>, totalPallets: number): string {
  const uniqueConts = new Set<string>();
  for (const c of containers) {
    const clean = (c || '').trim().toUpperCase();
    if (clean) uniqueConts.add(clean);
  }
  const count = uniqueConts.size > 0 ? uniqueConts.size : Math.max(1, Math.ceil(totalPallets / 34));
  return `${count}X20`;
}

interface InternalPalletRentUnit {
  entry: CFSLedgerEntry;
  invoiceNo: string;
  customer: string;
  pod: string;
  cartingInDate: string;
  stuffingDateRaw: string;
  isStuffingConfirmed: boolean;
  containerNo: string;
  palletCount: number;
}

function collectLandedRentUnits(entry: CFSLedgerEntry, today: string): InternalPalletRentUnit[] {
  const invoiceNo = (entry.customInvoiceNo || '').trim();
  const customer = (entry.customer || 'UNKNOWN CUSTOMER').trim();
  const pod = (entry.pod || '').trim();

  const entryManualStuffing = (entry.stuffingDate || entry.sailingDate || '').trim();

  const fallbackCartDate =
    (entry.cartingInDate && entry.cartingInDate !== '-' && entry.cartingInDate !== '—' ? entry.cartingInDate : '') ||
    (entry.truckReportingDate && entry.truckReportingDate !== '-' && entry.truckReportingDate !== '—' ? entry.truckReportingDate : '') ||
    entry.invoiceDate ||
    today;

  const landedPallets = (entry.pallets || []).filter(
    (p) => p.status !== 'PENDING_GATE_IN' && p.receiptStatus !== 'NOT_RECEIVED'
  );

  if (landedPallets.length > 0) {
    return landedPallets.map((p) => {
      let rawCartDate = (p.cartingInDate || '').trim();
      if (!rawCartDate && p.partialReceipts && p.partialReceipts.length > 0) {
        rawCartDate = (p.partialReceipts[0].cartingDate || p.partialReceipts[0].arrivalDate || '').trim();
      }
      if (!rawCartDate) rawCartDate = fallbackCartDate;

      const rawPalletStuffing = (p.stuffedDate || '').trim();
      const confirmedStuffing = rawPalletStuffing || entryManualStuffing;
      const containerNo = (p.containerNo || entry.containerNo || '').trim().toUpperCase();

      return {
        entry,
        invoiceNo,
        customer,
        pod,
        cartingInDate: rawCartDate,
        stuffingDateRaw: confirmedStuffing || today,
        isStuffingConfirmed: Boolean(confirmedStuffing),
        containerNo,
        palletCount: 1
      };
    });
  }

  const fallbackPallets = entry.actualReceivedPallets ?? entry.invoicedPallets ?? 0;
  if (fallbackPallets <= 0) return [];

  return [
    {
      entry,
      invoiceNo,
      customer,
      pod,
      cartingInDate: fallbackCartDate,
      stuffingDateRaw: entryManualStuffing || today,
      isStuffingConfirmed: Boolean(entryManualStuffing),
      containerNo: (entry.containerNo || '').trim().toUpperCase(),
      palletCount: fallbackPallets
    }
  ];
}

function buildReportFromUnits(
  groupKey: string,
  units: InternalPalletRentUnit[],
  today: string,
  overrideStuffingDate?: string,
  atlsInvoiceNoOverride?: string
): CfsRentInvoiceReport {
  const firstEntry = units[0].entry;
  const customer = units[0].customer;
  const pods = Array.from(new Set(units.map((u) => u.pod).filter(Boolean)));
  const pod = pods.join(' / ');
  const entryIds = Array.from(new Set(units.map((u) => u.entry.id)));

  // Determine group-level stuffing date
  const trimmedOverride = (overrideStuffingDate || '').trim();
  const confirmedDates = units.filter((u) => u.isStuffingConfirmed).map((u) => formatDateDashDDMMYYYY(u.stuffingDateRaw));
  const groupStuffingRaw = trimmedOverride || confirmedDates[0] || today;
  const isStuffingConfirmed = Boolean(trimmedOverride || confirmedDates.length > 0);
  const isApprox = !isStuffingConfirmed;

  // Group rows strictly by Invoice No. + Carting In Date + Container No.
  const bucketMap = new Map<
    string,
    {
      entryId: string;
      invoiceNo: string;
      cartingDisplay: string;
      cartingTs: number;
      stuffingDisplay: string;
      isRowApprox: boolean;
      containerNo: string;
      pallets: number;
    }
  >();

  for (const u of units) {
    const cartDisplay = formatDateDashDDMMYYYY(u.cartingInDate) || u.cartingInDate;
    const cartParsed = parseCfsRentDate(u.cartingInDate);
    const cartTs = cartParsed ? cartParsed.getTime() : Number.MAX_SAFE_INTEGER;

    const effectiveRowStuffing = trimmedOverride || (u.isStuffingConfirmed ? u.stuffingDateRaw : today);
    const stuffingDisplay = formatDateDashDDMMYYYY(effectiveRowStuffing) || effectiveRowStuffing;
    const isRowApprox = !trimmedOverride && !u.isStuffingConfirmed;

    const bucketKey = `${u.invoiceNo}||${cartDisplay}||${u.containerNo}||${stuffingDisplay}`;
    const existing = bucketMap.get(bucketKey);
    if (existing) {
      existing.pallets += u.palletCount;
    } else {
      bucketMap.set(bucketKey, {
        entryId: u.entry.id,
        invoiceNo: u.invoiceNo,
        cartingDisplay: cartDisplay,
        cartingTs: cartTs,
        stuffingDisplay,
        isRowApprox,
        containerNo: u.containerNo,
        pallets: u.palletCount
      });
    }
  }

  const sortedBuckets = Array.from(bucketMap.values()).sort((a, b) => {
    if (a.cartingTs !== b.cartingTs) return a.cartingTs - b.cartingTs;
    const invCmp = a.invoiceNo.localeCompare(b.invoiceNo);
    if (invCmp !== 0) return invCmp;
    return a.containerNo.localeCompare(b.containerNo);
  });

  const rows = sortedBuckets.map((b) =>
    computeCfsRentRow(b.pallets, b.cartingDisplay, b.stuffingDisplay, b.isRowApprox, {
      entryId: b.entryId,
      invoiceNo: b.invoiceNo,
      containerNo: b.containerNo
    })
  );

  const totalPallets = rows.reduce((s, r) => s + r.palletCount, 0);
  const totalCfsRent = Number(rows.reduce((s, r) => s + r.cfsRent, 0).toFixed(2));
  const totalCartingCharges = Number(rows.reduce((s, r) => s + r.cartingCharges, 0).toFixed(2));
  const grandTotal = Number(rows.reduce((s, r) => s + r.totalCharges, 0).toFixed(2));
  const formattedGroupStuffing = formatDateDashDDMMYYYY(groupStuffingRaw) || groupStuffingRaw;

  const atlsInvoiceNo =
    atlsInvoiceNoOverride !== undefined
      ? atlsInvoiceNoOverride
      : ((firstEntry as any).atlsInvoiceNo || '');

  return {
    groupKey,
    entry: firstEntry,
    entryIds,
    customer,
    pod,
    atlsInvoiceNo,
    containerLabel: getContainerCountLabelFromContainers(
      rows.map((r) => r.containerNo),
      totalPallets
    ),
    stuffingDate: formattedGroupStuffing,
    sailingDate: formattedGroupStuffing,
    isStuffingConfirmed,
    isApprox,
    rows,
    totalPallets,
    totalCfsRent,
    totalCartingCharges,
    grandTotal
  };
}

/**
 * Builds CFS Rent reports grouped either:
 * - 'dispatch': Clubs invoices for each customer per dispatch (same Customer + Stuffing Date), with pending/unstuffed invoices shown individually.
 * - 'customer_monthly': Clubs all dispatches/invoices for each customer in the selected month into one combined customer table.
 */
export function buildCfsRentReports(
  entries: CFSLedgerEntry[],
  options: {
    mode?: CfsRentGroupingMode;
    todayStr?: string;
    stuffingOverrides?: Record<string, string>;
    atlsOverrides?: Record<string, string>;
  } = {}
): CfsRentInvoiceReport[] {
  const mode = options.mode || 'dispatch';
  const today = options.todayStr || formatToDDMMYYYY(new Date());

  const groupedUnits = new Map<string, InternalPalletRentUnit[]>();

  for (const entry of entries) {
    const units = collectLandedRentUnits(entry, today);
    for (const u of units) {
      const custKey = u.customer.toUpperCase();
      let groupKey: string;
      if (mode === 'customer_monthly') {
        groupKey = `monthly::${custKey}`;
      } else {
        if (u.isStuffingConfirmed) {
          const stuffKey = formatDateDashDDMMYYYY(u.stuffingDateRaw) || u.stuffingDateRaw;
          groupKey = `dispatch::${custKey}::${stuffKey}`;
        } else {
          groupKey = `pending::${custKey}::${u.invoiceNo || entry.id}`;
        }
      }

      const list = groupedUnits.get(groupKey);
      if (list) {
        list.push(u);
      } else {
        groupedUnits.set(groupKey, [u]);
      }
    }
  }

  const reports: CfsRentInvoiceReport[] = [];
  groupedUnits.forEach((units, groupKey) => {
    const stuffingOverride = options.stuffingOverrides?.[groupKey];
    const atlsOverride = options.atlsOverrides?.[groupKey];
    const rep = buildReportFromUnits(groupKey, units, today, stuffingOverride, atlsOverride);
    if (rep.rows.length > 0) {
      reports.push(rep);
    }
  });

  return reports.sort((a, b) => {
    const custCmp = a.customer.localeCompare(b.customer);
    if (custCmp !== 0) return custCmp;
    return a.groupKey.localeCompare(b.groupKey);
  });
}

/**
 * Single-entry convenience wrapper (used by existing callers/tests).
 */
export function buildCfsRentReportForEntry(
  entry: CFSLedgerEntry,
  todayStr?: string
): CfsRentInvoiceReport {
  const today = todayStr || formatToDDMMYYYY(new Date());
  const units = collectLandedRentUnits(entry, today);
  if (units.length === 0) {
    const formattedToday = formatDateDashDDMMYYYY(today) || today;
    return {
      groupKey: `entry::${entry.id || entry.customInvoiceNo}`,
      entry,
      entryIds: [entry.id],
      customer: entry.customer || '',
      pod: entry.pod || '',
      atlsInvoiceNo: '',
      containerLabel: '1X20',
      stuffingDate: formattedToday,
      sailingDate: formattedToday,
      isStuffingConfirmed: false,
      isApprox: true,
      rows: [],
      totalPallets: 0,
      totalCfsRent: 0,
      totalCartingCharges: 0,
      grandTotal: 0
    };
  }
  return buildReportFromUnits(`entry::${entry.id || entry.customInvoiceNo}`, units, today);
}

/**
 * Exports CFS Rent & Carting Charges MIS Report to Excel (.xlsx) with crisp table borders,
 * wrapped headers, number formatting (#,##0.00), and live formulas matching the client format.
 */
export async function exportCfsRentsExcel(
  reports: CfsRentInvoiceReport[],
  selectedMonth: CFSMonth,
  fileNameLabel?: string
): Promise<void> {
  const wb = new ExcelJS.Workbook();
  const sheetName = selectedMonth === 'ALL' ? 'CFS_Rents_ALL' : `CFS_Rents_${selectedMonth}`;
  const ws = wb.addWorksheet(sheetName);

  const thinBorder: Partial<ExcelJS.Borders> = {
    top: { style: 'thin', color: { argb: 'FF000000' } },
    left: { style: 'thin', color: { argb: 'FF000000' } },
    bottom: { style: 'thin', color: { argb: 'FF000000' } },
    right: { style: 'thin', color: { argb: 'FF000000' } }
  };

  ws.columns = [
    { width: 15 }, // A: Invoice No.
    { width: 15 }, // B: No of Pallets (F)
    { width: 16 }, // C: Carting in Date (A)
    { width: 16 }, // D: Stuffing Date (B)
    { width: 26 }, // E: No.of Days in CFS - 7 free days
    { width: 16 }, // F: Chargeable Days
    { width: 15 }, // G: Rate for 30Days
    { width: 20 }, // H: Rate for Above 30Days
    { width: 16 }, // I: CFS Rent
    { width: 22 }, // J: Carting Charges (300 x Pallets)
    { width: 24 }, // K: Total CFS Rent and carting
    { width: 16 }  // L: CONTAINER NO
  ];

  reports.forEach((rep, repIdx) => {
    if (repIdx > 0) {
      ws.addRow([]);
    }

    const atlsPart = (rep.atlsInvoiceNo || '').trim();
    const podPart = rep.pod ? ` - ${rep.pod}` : '';
    const bannerTitle = `MIS REPORT-CFS RENT & CARTING CHARGES- INVOICE NO.ATLS/${atlsPart}${podPart}${rep.isApprox ? ' (APPROX)' : ''}`;

    const bannerRow = ws.addRow([bannerTitle, '', '', '', '', '', '', '', '', '', rep.containerLabel, '']);
    const r1 = bannerRow.number;
    ws.mergeCells(r1, 1, r1, 10);
    for (let c = 1; c <= 12; c++) {
      const cell = bannerRow.getCell(c);
      cell.border = thinBorder;
      cell.font = { name: 'Calibri', size: 10, bold: true };
      cell.alignment = { vertical: 'middle', horizontal: c === 11 ? 'center' : 'left' };
    }
    bannerRow.height = 20;

    const clientRow = ws.addRow([`Client : ${rep.customer}${rep.pod ? `, ${rep.pod}` : ''}`]);
    const r2 = clientRow.number;
    ws.mergeCells(r2, 1, r2, 12);
    for (let c = 1; c <= 12; c++) {
      const cell = clientRow.getCell(c);
      cell.border = thinBorder;
      cell.font = { name: 'Calibri', size: 10, bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
    }
    clientRow.height = 19;

    const headerRow = ws.addRow([
      'Invoice No.',
      'No of Pallets (F)',
      'Carting in Date (A)',
      'Stuffing Date (B)',
      'No.of Days in CFS - 7 free days (D=B-A-7)',
      'Chargeable Days',
      'Rate for 30Days',
      'Rate for Above 30Days',
      'CFS Rent',
      'Carting Charges (300 x Pallets)',
      'Total CFS Rent and carting',
      'CONTAINER NO'
    ]);
    headerRow.height = 28;
    for (let c = 1; c <= 12; c++) {
      const cell = headerRow.getCell(c);
      cell.border = thinBorder;
      cell.font = { name: 'Calibri', size: 10, bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    }

    const firstDataRowExcel = headerRow.number + 1;
    rep.rows.forEach((row) => {
      const dataRow = ws.addRow([
        row.invoiceNo,
        row.palletCount,
        row.cartingInDate,
        row.stuffingDate,
        row.daysInCfs,
        null,
        row.rateSlab1,
        row.rateSlab2,
        null,
        null,
        null,
        row.containerNo
      ]);
      const r = dataRow.number;
      dataRow.getCell(6).value = { formula: `MAX(0,E${r}-7)` };
      dataRow.getCell(9).value = { formula: `B${r}*(MIN(F${r},30)*G${r}+MAX(0,F${r}-30)*H${r})` };
      dataRow.getCell(10).value = { formula: `300*B${r}` };
      dataRow.getCell(11).value = { formula: `I${r}+J${r}` };

      dataRow.height = 18;
      for (let c = 1; c <= 12; c++) {
        const cell = dataRow.getCell(c);
        cell.border = thinBorder;
        cell.font = { name: 'Calibri', size: 10, bold: c === 9 };
        if (c === 1 || c === 12) {
          cell.alignment = { vertical: 'middle', horizontal: 'left' };
        } else if (c >= 2 && c <= 4) {
          cell.alignment = { vertical: 'middle', horizontal: 'center' };
        } else {
          cell.alignment = { vertical: 'middle', horizontal: 'right' };
        }
        if (c >= 9 && c <= 11) {
          cell.numFmt = '#,##0.00';
        }
      }
    });
    const lastDataRowExcel = ws.rowCount;

    if (rep.rows.length > 0) {
      const totalRow = ws.addRow([
        '', '', '', '', '', '', '', 'Total',
        { formula: `SUM(I${firstDataRowExcel}:I${lastDataRowExcel})` },
        { formula: `SUM(J${firstDataRowExcel}:J${lastDataRowExcel})` },
        { formula: `SUM(K${firstDataRowExcel}:K${lastDataRowExcel})` },
        ''
      ]);
      totalRow.height = 19;
      totalRow.getCell(8).font = { name: 'Calibri', size: 10, bold: true };
      totalRow.getCell(8).alignment = { vertical: 'middle', horizontal: 'right' };
      for (let c = 9; c <= 11; c++) {
        const cell = totalRow.getCell(c);
        cell.border = thinBorder;
        cell.font = { name: 'Calibri', size: 10, bold: true };
        cell.alignment = { vertical: 'middle', horizontal: 'right' };
        cell.numFmt = '#,##0.00';
      }
    }
  });

  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  });
  const stamp = new Date().toISOString().slice(0, 10);
  const safeLabel = fileNameLabel ? `${fileNameLabel.replace(/[^a-zA-Z0-9_-]/g, '_')}_` : '';
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Aqua_Total_CFS_Rent_${safeLabel}${selectedMonth}_${stamp}.xlsx`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  logAppActivity({
    category: 'EXPORT',
    action: 'Exported CFS Rents Excel',
    summary: `Downloaded CFS Rent & Carting MIS Report (${selectedMonth}, ${reports.length} table(s))`,
    details: { month: selectedMonth, tables: reports.length }
  });
}
