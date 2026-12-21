import * as XLSX from 'xlsx';
import type { CFSLedgerEntry } from '../types/index.ts';
import { formatToDDMMYYYY, type CFSMonth } from './inventoryStore.ts';
import { logAppActivity } from './activityLogger.ts';

export const CFS_RENT_FREE_DAYS = 7;
export const CFS_RENT_SLAB1_DAYS = 30;
export const CFS_RENT_RATE_SLAB1 = 30;
export const CFS_RENT_RATE_SLAB2 = 60;
export const CFS_CARTING_RATE_PER_PALLET = 300;

export interface CfsRentGroupRow {
  cartingInDate: string;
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
}

export interface CfsRentInvoiceReport {
  entry: CFSLedgerEntry;
  containerLabel: string;
  sailingDate: string;
  isApprox: boolean;
  rows: CfsRentGroupRow[];
  totalPallets: number;
  totalCfsRent: number;
  totalCartingCharges: number;
  grandTotal: number;
}

/**
 * Parses DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, or YYYY-MM-DD into a local midnight Date.
 */
export function parseCfsRentDate(dateStr?: string): Date | null {
  const s = String(dateStr || '').trim();
  if (!s || /^[-—]+$/.test(s) || /^(n\/a|null|undefined|false)$/i.test(s)) return null;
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
  const iso = new Date(s);
  if (isNaN(iso.getTime())) return null;
  return new Date(iso.getFullYear(), iso.getMonth(), iso.getDate());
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
 * Inclusive calendar days between cartingInDate (A) and sailingDate (B): (B - A) + 1.
 */
export function computeInclusiveDaysInCfs(cartingInDate?: string, sailingDate?: string): number {
  const start = parseCfsRentDate(cartingInDate);
  const end = parseCfsRentDate(sailingDate);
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
 */
export function computeCfsRentRow(
  palletCount: number,
  cartingInDate: string,
  sailingDate: string,
  isApprox: boolean
): CfsRentGroupRow {
  const daysInCfs = computeInclusiveDaysInCfs(cartingInDate, sailingDate);
  const chargeableDays = Math.max(0, daysInCfs - CFS_RENT_FREE_DAYS);
  const slab1Days = Math.min(chargeableDays, CFS_RENT_SLAB1_DAYS);
  const slab2Days = Math.max(0, chargeableDays - CFS_RENT_SLAB1_DAYS);
  const rentSlab1 = Number((palletCount * slab1Days * CFS_RENT_RATE_SLAB1).toFixed(2));
  const rentSlab2 = Number((palletCount * slab2Days * CFS_RENT_RATE_SLAB2).toFixed(2));
  const cfsRent = Number((rentSlab1 + rentSlab2).toFixed(2));
  const cartingCharges = Number((palletCount * CFS_CARTING_RATE_PER_PALLET).toFixed(2));
  const totalCharges = Number((cfsRent + cartingCharges).toFixed(2));

  return {
    cartingInDate: formatDateDashDDMMYYYY(cartingInDate) || cartingInDate,
    sailingDate: formatDateDashDDMMYYYY(sailingDate) || sailingDate,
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
    totalCharges
  };
}

function getContainerCountLabel(entry: CFSLedgerEntry, totalPallets: number): string {
  const uniqueConts = new Set<string>();
  if (entry.containerNo && entry.containerNo.trim()) uniqueConts.add(entry.containerNo.trim().toUpperCase());
  (entry.pallets || []).forEach((p) => {
    if (p.containerNo && p.containerNo.trim()) uniqueConts.add(p.containerNo.trim().toUpperCase());
  });
  const count = uniqueConts.size > 0 ? uniqueConts.size : Math.max(1, Math.ceil(totalPallets / 34));
  return `${count}X20`;
}

/**
 * Groups an invoice's received/landed pallets strictly by Carting In Date
 * and computes CFS Rent & Carting Charges for each date group.
 */
export function buildCfsRentReportForEntry(
  entry: CFSLedgerEntry,
  todayStr?: string
): CfsRentInvoiceReport {
  const today = todayStr || formatToDDMMYYYY(new Date());
  const manualSailing = (entry.sailingDate || '').trim();
  const isApprox = !manualSailing;
  const effectiveSailingDate = manualSailing || today;

  const fallbackCartDate =
    (entry.cartingInDate && entry.cartingInDate !== '-' && entry.cartingInDate !== '—' ? entry.cartingInDate : '') ||
    (entry.truckReportingDate && entry.truckReportingDate !== '-' && entry.truckReportingDate !== '—' ? entry.truckReportingDate : '') ||
    entry.invoiceDate ||
    today;

  const countByDateKey = new Map<string, { displayDate: string; ts: number; pallets: number }>();

  const landedPallets = (entry.pallets || []).filter(
    (p) => p.status !== 'PENDING_GATE_IN' && p.receiptStatus !== 'NOT_RECEIVED'
  );

  if (landedPallets.length > 0) {
    landedPallets.forEach((p) => {
      let rawDate = (p.cartingInDate || '').trim();
      if (!rawDate && p.partialReceipts && p.partialReceipts.length > 0) {
        rawDate = (p.partialReceipts[0].cartingDate || p.partialReceipts[0].arrivalDate || '').trim();
      }
      if (!rawDate) rawDate = fallbackCartDate;

      const parsed = parseCfsRentDate(rawDate);
      const displayDate = formatDateDashDDMMYYYY(rawDate) || rawDate;
      const key = displayDate || 'UNKNOWN';
      const ts = parsed ? parsed.getTime() : Number.MAX_SAFE_INTEGER;

      const existing = countByDateKey.get(key);
      if (existing) {
        existing.pallets += 1;
      } else {
        countByDateKey.set(key, { displayDate, ts, pallets: 1 });
      }
    });
  } else {
    const fallbackPallets = entry.actualReceivedPallets ?? entry.invoicedPallets ?? 0;
    if (fallbackPallets > 0) {
      const parsed = parseCfsRentDate(fallbackCartDate);
      const displayDate = formatDateDashDDMMYYYY(fallbackCartDate) || fallbackCartDate;
      countByDateKey.set(displayDate || 'UNKNOWN', {
        displayDate,
        ts: parsed ? parsed.getTime() : Number.MAX_SAFE_INTEGER,
        pallets: fallbackPallets
      });
    }
  }

  const sortedGroups = Array.from(countByDateKey.values()).sort((a, b) => a.ts - b.ts);
  const rows = sortedGroups.map((g) =>
    computeCfsRentRow(g.pallets, g.displayDate, effectiveSailingDate, isApprox)
  );

  const totalPallets = rows.reduce((s, r) => s + r.palletCount, 0);
  const totalCfsRent = Number(rows.reduce((s, r) => s + r.cfsRent, 0).toFixed(2));
  const totalCartingCharges = Number(rows.reduce((s, r) => s + r.cartingCharges, 0).toFixed(2));
  const grandTotal = Number(rows.reduce((s, r) => s + r.totalCharges, 0).toFixed(2));

  return {
    entry,
    containerLabel: getContainerCountLabel(entry, totalPallets),
    sailingDate: formatDateDashDDMMYYYY(effectiveSailingDate) || effectiveSailingDate,
    isApprox,
    rows,
    totalPallets,
    totalCfsRent,
    totalCartingCharges,
    grandTotal
  };
}

/**
 * Exports CFS Rent & Carting Charges MIS Report to Excel (.xlsx) matching the client format.
 */
export function exportCfsRentsExcel(
  reports: CfsRentInvoiceReport[],
  selectedMonth: CFSMonth
): void {
  const wb = XLSX.utils.book_new();
  const wsData: any[][] = [];
  const merges: XLSX.Range[] = [];

  reports.forEach((rep, repIdx) => {
    if (repIdx > 0) {
      wsData.push([]);
    }

    const row1Idx = wsData.length;
    const customerLabel = [rep.entry.customer, rep.entry.pod].filter(Boolean).join(', ');
    wsData.push([
      `INVOICE NO.${rep.entry.customInvoiceNo}`,
      '', '',
      rep.sailingDate,
      `MIS REPORT-CFS RENT & CARTING CHARGES${rep.isApprox ? ' (APPROX)' : ''}`,
      '', '', '',
      rep.containerLabel
    ]);
    const row2Idx = wsData.length;
    wsData.push([
      `Client : ${customerLabel}`,
      '', '', '', '', '', '', '', ''
    ]);
    merges.push({ s: { r: row1Idx, c: 0 }, e: { r: row1Idx, c: 2 } });
    merges.push({ s: { r: row2Idx, c: 0 }, e: { r: row2Idx, c: 2 } });
    merges.push({ s: { r: row1Idx, c: 3 }, e: { r: row2Idx, c: 3 } });
    merges.push({ s: { r: row1Idx, c: 4 }, e: { r: row2Idx, c: 7 } });
    merges.push({ s: { r: row1Idx, c: 8 }, e: { r: row2Idx, c: 8 } });

    wsData.push([
      'No of Pallets',
      'Carting Date',
      'Sailing Date',
      'Total Days',
      'Chargeable Days',
      'Rent for upto 30 days',
      'Rent for 30 days above',
      'Carting Charges',
      'Total CFS Rent and Carting'
    ]);

    const firstDataRowExcel = wsData.length + 1; // 1-based Excel row
    rep.rows.forEach((row) => {
      const r = wsData.length + 1;
      wsData.push([
        row.palletCount,
        row.cartingInDate,
        row.sailingDate,
        row.daysInCfs,
        { f: `MAX(0,D${r}-7)` },
        { f: `A${r}*MIN(E${r},30)*30` },
        { f: `A${r}*MAX(0,E${r}-30)*60` },
        { f: `300*A${r}` },
        { f: `F${r}+G${r}+H${r}` }
      ]);
    });
    const lastDataRowExcel = wsData.length;

    if (rep.rows.length > 0) {
      wsData.push([
        '', '', '', '', '', '', '',
        'Total',
        { f: `SUM(I${firstDataRowExcel}:I${lastDataRowExcel})` }
      ]);
    }
  });

  const ws = XLSX.utils.aoa_to_sheet(wsData);
  ws['!merges'] = merges;
  ws['!cols'] = [
    { wch: 14 },
    { wch: 15 },
    { wch: 15 },
    { wch: 13 },
    { wch: 17 },
    { wch: 20 },
    { wch: 22 },
    { wch: 16 },
    { wch: 24 }
  ];

  const sheetName = selectedMonth === 'ALL' ? 'CFS_Rents_ALL' : `CFS_Rents_${selectedMonth}`;
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  const stamp = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, `Aqua_Total_CFS_Rent_Report_${selectedMonth}_${stamp}.xlsx`);
  logAppActivity({
    category: 'EXPORT',
    action: 'Exported CFS Rents Excel',
    summary: `Downloaded CFS Rent & Carting MIS Report (${selectedMonth}, ${reports.length} invoice(s))`,
    details: { month: selectedMonth, invoices: reports.length }
  });
}
