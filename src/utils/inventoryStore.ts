// Ekdant Logistics - CHA Warehouse Inventory, Carting Gate-In & Monthly Stock Ledger Engine
// 1:1 Alignment with Client's CFS Stock Report (22 Columns) & CFS Carting Report (17 Columns)

import * as XLSX from 'xlsx';
import type {
  CFSLedgerEntry,
  CustomerStockAlert,
  CustomerStockSummary,
  ExtractedShipmentJSON,
  InventoryMovementRecord,
  InventoryMovementStatus,
  InvoiceNoteEntry,
  PalletItem,
  PalletStockUnit,
  PalletRowReceiptStatus,
  PartialReceiptLog,
  ReceiptMode,
  ShortfallMode,
  ShortfallRecord,
  ShortFillLink,
  LinkedShortFill,
  MergedTransfer,
  TrashBinItem,
  FloorStockItem,
  FinalInvoicePalletRow,
  FinalInvoiceSnapshot,
  FinalInvoiceComparisonRow,
  FinalInvoiceComparisonSummary
} from '../types/index.ts';
import { CONTAINER_SPECS, createEmptyShipmentJSON } from '../types/index.ts';
import {
  synthesizePalletRanges,
  cleanTechnicalName,
  resolveShipmentBrandsLabel
} from './manifestKeywordReference.ts';
import { supabase, isSupabaseConfigured } from './supabaseClient.ts';
import { getCurrentOperatorName, recordUserActivity } from './authStore.ts';
import { logAppActivity } from './activityLogger.ts';

/**
 * Preserves exact decimal weight precision with 0.00 kg drift
 */
export function toExactWeight(val?: number | null): number {
  if (val === undefined || val === null || isNaN(val)) return 0;
  return Number(val.toFixed(3));
}

/**
 * Scales a pallet's Net and Gross weights proportionally when its unit count changes,
 * preserving the fixed wooden pallet tare weight (Gross - Net).
 */
export function scalePalletWeightsKeepingTare(
  origGrossKg: number | undefined,
  origNetKg: number | undefined,
  origUnits: number,
  newUnits: number
): { grossWeightKg: number; netWeightKg: number } {
  const g = toExactWeight(origGrossKg || 0);
  const n = toExactWeight(origNetKg || 0);
  if (origUnits <= 0 || newUnits <= 0) {
    return { grossWeightKg: 0, netWeightKg: 0 };
  }
  if (newUnits === origUnits) {
    return { grossWeightKg: g, netWeightKg: n };
  }
  const ratio = newUnits / origUnits;
  if (n > 0) {
    const tareKg = g > n ? toExactWeight(g - n) : 0;
    const scaledNet = toExactWeight(n * ratio);
    const scaledGross = toExactWeight(scaledNet + tareKg);
    return { grossWeightKg: scaledGross, netWeightKg: scaledNet };
  }
  return {
    grossWeightKg: toExactWeight(g * ratio),
    netWeightKg: 0
  };
}

export const CFS_LEDGER_STORAGE_KEY = 'ekdant_cha_cfs_ledger_v1';
export const CFS_MOVEMENT_LOGS_STORAGE_KEY = 'ekdant_cha_cfs_movement_logs_v1';
export const LEGACY_CFS_MOVEMENT_LOGS_KEY = 'ekdant_cha_movement_logs_v1';
export const CFS_TRASH_BIN_STORAGE_KEY = 'ekdant_cha_cfs_trash_bin_v1';

// =========================================================================
// Sprint 7: Supabase Cloud Persistence & Cache Synchronization Engine
// =========================================================================

export type CloudSyncStatus = 'synced' | 'syncing' | 'local' | 'error';

let currentCloudSyncStatus: CloudSyncStatus = isSupabaseConfigured() ? 'synced' : 'local';
const syncListeners = new Set<(status: CloudSyncStatus) => void>();

export function getCloudSyncStatus(): CloudSyncStatus {
  return currentCloudSyncStatus;
}

export function subscribeToSyncStatus(listener: (status: CloudSyncStatus) => void): () => void {
  syncListeners.add(listener);
  listener(currentCloudSyncStatus);
  return () => {
    syncListeners.delete(listener);
  };
}

function updateSyncStatus(status: CloudSyncStatus): void {
  currentCloudSyncStatus = status;
  syncListeners.forEach((l) => {
    try {
      l(status);
    } catch (e) {
      console.warn('[SyncStatus] Listener callback failed:', e);
    }
  });
}

// Track in-flight cloud mutations so Realtime / hydration never resurrects or prunes active local ops
const inFlightUpsertLedgerIds = new Set<string>();
const inFlightDeleteLedgerIds = new Set<string>();
const inFlightUpsertLogIds = new Set<string>();
const inFlightDeleteLogIds = new Set<string>();

function markLedgerEntryCloudSyncedQuietly(id: string, expectedVersion: string | undefined, syncedIso: string): void {
  if (typeof window === 'undefined') return;
  try {
    const raw = window.localStorage.getItem(CFS_LEDGER_STORAGE_KEY);
    if (!raw) return;
    const list = JSON.parse(raw) as CFSLedgerEntry[];
    if (!Array.isArray(list)) return;
    let touched = false;
    const next = list.map((e) => {
      if (e.id !== id) return e;
      const currentVersion = e.updatedAt || e.createdAt || '';
      if (expectedVersion && currentVersion && currentVersion !== expectedVersion) {
        return e;
      }
      touched = true;
      return { ...e, cloudSyncedAt: syncedIso };
    });
    if (touched) {
      window.localStorage.setItem(CFS_LEDGER_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // non-fatal cache stamp
  }
}

function markMovementLogCloudSyncedQuietly(logId: string, syncedIso: string): void {
  if (typeof window === 'undefined') return;
  try {
    const raw = window.localStorage.getItem(CFS_MOVEMENT_LOGS_STORAGE_KEY) || window.localStorage.getItem(LEGACY_CFS_MOVEMENT_LOGS_KEY);
    if (!raw) return;
    const list = JSON.parse(raw) as InventoryMovementRecord[];
    if (!Array.isArray(list)) return;
    let touched = false;
    const next = list.map((l) => {
      if (l.id !== logId) return l;
      touched = true;
      return { ...l, cloudSyncedAt: syncedIso };
    });
    if (touched) {
      const json = JSON.stringify(next);
      window.localStorage.setItem(CFS_MOVEMENT_LOGS_STORAGE_KEY, json);
      window.localStorage.setItem(LEGACY_CFS_MOVEMENT_LOGS_KEY, json);
    }
  } catch {
    // non-fatal cache stamp
  }
}

// Cloud write-through mutation helpers
export async function syncEntryToCloud(entry: CFSLedgerEntry): Promise<void> {
  if (!supabase || !isSupabaseConfigured()) return;
  inFlightUpsertLedgerIds.add(entry.id);
  try {
    updateSyncStatus('syncing');
    const syncedIso = new Date().toISOString();
    const payloadWithSync: CFSLedgerEntry = { ...entry, cloudSyncedAt: syncedIso };
    const { error } = await supabase.from('cfs_inventory_ledger').upsert({
      id: entry.id,
      custom_invoice_no: entry.customInvoiceNo || '',
      consignee_name: entry.customer || '',
      status: entry.remarks || 'IN_WAREHOUSE',
      payload: payloadWithSync,
      updated_at: syncedIso
    });
    if (error) {
      console.warn('[Supabase] Failed to upsert ledger entry:', error.message);
      updateSyncStatus('error');
    } else {
      markLedgerEntryCloudSyncedQuietly(entry.id, entry.updatedAt || entry.createdAt, syncedIso);
      updateSyncStatus('synced');
    }
  } catch (err) {
    console.warn('[Supabase] Error syncing ledger entry:', err);
    updateSyncStatus('error');
  } finally {
    inFlightUpsertLedgerIds.delete(entry.id);
  }
}

export async function deleteEntryFromCloud(id: string): Promise<void> {
  if (!supabase || !isSupabaseConfigured()) return;
  inFlightDeleteLedgerIds.add(id);
  try {
    updateSyncStatus('syncing');
    const { error } = await supabase.from('cfs_inventory_ledger').delete().eq('id', id);
    if (error) {
      console.warn('[Supabase] Failed to delete ledger entry:', error.message);
      updateSyncStatus('error');
    } else {
      updateSyncStatus('synced');
    }
  } catch (err) {
    console.warn('[Supabase] Error deleting ledger entry:', err);
    updateSyncStatus('error');
  } finally {
    inFlightDeleteLedgerIds.delete(id);
  }
}

export async function syncMovementLogToCloud(log: InventoryMovementRecord): Promise<void> {
  if (!supabase || !isSupabaseConfigured()) return;
  inFlightUpsertLogIds.add(log.id);
  try {
    updateSyncStatus('syncing');
    const syncedIso = new Date().toISOString();
    const payloadWithSync: InventoryMovementRecord = { ...log, cloudSyncedAt: syncedIso };
    const { error } = await supabase.from('cfs_movement_logs').upsert({
      id: log.id,
      ledger_id: log.sourceLedgerId || null,
      direction: log.direction || 'STOCK_IN',
      customer_name: log.customer || '',
      payload: payloadWithSync,
      created_at: log.createdAt || syncedIso
    });
    if (error) {
      console.warn('[Supabase] Failed to upsert movement log:', error.message);
      updateSyncStatus('error');
    } else {
      markMovementLogCloudSyncedQuietly(log.id, syncedIso);
      updateSyncStatus('synced');
    }
  } catch (err) {
    console.warn('[Supabase] Error syncing movement log:', err);
    updateSyncStatus('error');
  } finally {
    inFlightUpsertLogIds.delete(log.id);
  }
}

export async function deleteMovementLogFromCloud(logId: string): Promise<void> {
  if (!supabase || !isSupabaseConfigured()) return;
  inFlightDeleteLogIds.add(logId);
  try {
    updateSyncStatus('syncing');
    const { error } = await supabase.from('cfs_movement_logs').delete().eq('id', logId);
    if (error) {
      console.warn('[Supabase] Failed to delete movement log:', error.message);
      updateSyncStatus('error');
    } else {
      updateSyncStatus('synced');
    }
  } catch (err) {
    console.warn('[Supabase] Error deleting movement log:', err);
    updateSyncStatus('error');
  } finally {
    inFlightDeleteLogIds.delete(logId);
  }
}

// Month names list (Indian financial year cycle APR to MAR)
export const CFS_MONTHS = [
  'ALL',
  'APR',
  'MAY',
  'JUNE',
  'JULY',
  'AUG',
  'SEP',
  'OCT',
  'NOV',
  'DEC',
  'JAN',
  'FEB',
  'MAR'
] as const;

export type CFSMonth = (typeof CFS_MONTHS)[number];

/**
 * Returns formatted date string DD-MM-YYYY or empty string
 */
export function formatToDDMMYYYY(dateInput?: string | Date | number | null): string {
  if (!dateInput) return '';
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) {
    // If already string like "26.10.2026" or "2026-10-26"
    return String(dateInput).trim();
  }
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = d.getFullYear();
  return `${day}.${month}.${year}`;
}

/**
 * Derives financial year month string (e.g. 'OCT') from a date
 */
export function getMonthFromDate(dateInput?: string | Date | null): string {
  if (!dateInput) {
    const now = new Date();
    const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUNE', 'JULY', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    return months[now.getMonth()];
  }
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) {
    const s = String(dateInput).toUpperCase();
    for (const m of CFS_MONTHS) {
      if (m !== 'ALL' && s.includes(m)) return m;
    }
    return 'OCT';
  }
  const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUNE', 'JULY', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  return months[d.getMonth()];
}

/**
 * Safe day difference calculation avoiding negative serial-date bugs
 * Accurately parses DD.MM.YYYY, YYYY-MM-DD, or ISO date strings
 */
export interface PalletTruckingSummary {
  cartingInDate: string;
  truckReportingDate: string;
  vehicleNo: string;
  cartingSlipNo: string;
  remarks: string;
}

function parseSortableDateTs(dateStr?: string): number | null {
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
        if (!isNaN(d.getTime())) return d.getTime();
      }
    } else if (parts[2].length === 4 || parts[2].length === 2) {
      const dy = parseInt(parts[0], 10);
      const mo = parseInt(parts[1], 10);
      const yr = parts[2].length === 2 ? 2000 + parseInt(parts[2], 10) : parseInt(parts[2], 10);
      if (yr >= 2000 && yr <= 2100 && mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
        const d = new Date(yr, mo - 1, dy);
        if (!isNaN(d.getTime())) return d.getTime();
      }
    }
  }
  const iso = new Date(s);
  return isNaN(iso.getTime()) ? null : iso.getTime();
}

/**
 * Resolves the earliest carting start date and corresponding first-truck details
 * across a shipment's pallets (preserving row order on date ties).
 */
export function resolveEarliestPalletTruckingSummary(pallets?: PalletStockUnit[]): PalletTruckingSummary {
  const empty: PalletTruckingSummary = {
    cartingInDate: '',
    truckReportingDate: '',
    vehicleNo: '',
    cartingSlipNo: '',
    remarks: ''
  };
  if (!pallets || pallets.length === 0) return empty;

  let bestTs: number | null = null;
  let bestSummary: PalletTruckingSummary | null = null;
  let firstNonEmptyTruck: PalletTruckingSummary | null = null;

  for (const p of pallets) {
    const pCartDate = String(p.cartingInDate || '').trim();
    const pTruckDate = String(p.truckReportingDate || '').trim();
    const pVeh = String(p.vehicleNo || '').trim().toUpperCase();
    const pSlip = String(p.cartingSlipNo || '').trim();
    const pRem = String(p.remarks || '').trim();

    if (!firstNonEmptyTruck && (pCartDate || pTruckDate || pVeh || pSlip || pRem)) {
      firstNonEmptyTruck = {
        cartingInDate: pCartDate,
        truckReportingDate: pTruckDate,
        vehicleNo: pVeh,
        cartingSlipNo: pSlip,
        remarks: pRem
      };
    }

    // Check direct cartingInDate, or earliest partialReceipt arrivalDate
    let candidateDate = pCartDate;
    let candidateTs = parseSortableDateTs(candidateDate);
    let candidateVeh = pVeh;

    if (p.partialReceipts && p.partialReceipts.length > 0) {
      for (const pr of p.partialReceipts) {
        const prDate = String(pr.cartingDate || pr.arrivalDate || '').trim();
        const prTs = parseSortableDateTs(prDate);
        if (prTs !== null && (candidateTs === null || prTs < candidateTs)) {
          candidateTs = prTs;
          candidateDate = prDate;
          if (!candidateVeh && pr.vehicleNo) {
            candidateVeh = pr.vehicleNo.trim().toUpperCase();
          }
        }
      }
    }

    if (candidateTs !== null && (bestTs === null || candidateTs < bestTs)) {
      bestTs = candidateTs;
      bestSummary = {
        cartingInDate: candidateDate,
        truckReportingDate: pTruckDate,
        vehicleNo: candidateVeh || pVeh,
        cartingSlipNo: pSlip,
        remarks: pRem
      };
    }
  }

  return bestSummary || firstNonEmptyTruck || empty;
}

export function hasMissingPalletNumbers(entry: CFSLedgerEntry): boolean {
  if (!entry.pallets || entry.pallets.length === 0) return false;
  return entry.pallets.some((p) => {
    const val = String(p.palletNumber ?? '').trim().toUpperCase();
    return !val || val === 'NULL';
  });
}

export function safeDiffDays(startDateStr?: string, endDateStr?: string): number {
  if (!startDateStr || !startDateStr.trim()) return 0;

  function parseDateSafe(s: string): Date | null {
    const trimmed = s.trim();
    if (!trimmed || /^[-—]+$/.test(trimmed) || /^(n\/a|null|undefined|false)$/i.test(trimmed)) {
      return null;
    }
    const parts = trimmed.split(/[./-]/);
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        // YYYY-MM-DD
        const yr = parseInt(parts[0], 10);
        const mo = parseInt(parts[1], 10);
        const dy = parseInt(parts[2], 10);
        if (yr < 2000 || yr > 2100 || mo < 1 || mo > 12 || dy < 1 || dy > 31) return null;
        const d = new Date(yr, mo - 1, dy);
        return isNaN(d.getTime()) ? null : d;
      } else if (parts[2].length === 4 || parts[2].length === 2) {
        // DD.MM.YYYY or DD/MM/YYYY
        const yr = parts[2].length === 2 ? 2000 + parseInt(parts[2], 10) : parseInt(parts[2], 10);
        const mo = parseInt(parts[1], 10);
        const dy = parseInt(parts[0], 10);
        if (yr < 2000 || yr > 2100 || mo < 1 || mo > 12 || dy < 1 || dy > 31) return null;
        const d = new Date(yr, mo - 1, dy);
        return isNaN(d.getTime()) ? null : d;
      }
    }
    // Reject bare numeric strings like "1123" that JS Date() parses as ancient years (e.g. 1123 AD)
    if (/^\d+$/.test(trimmed)) return null;
    const d = new Date(trimmed);
    if (isNaN(d.getTime()) || d.getFullYear() < 2000 || d.getFullYear() > 2100) return null;
    return d;
  }

  const start = parseDateSafe(startDateStr);
  if (!start) return 0;

  const parsedEnd = endDateStr && endDateStr.trim() ? parseDateSafe(endDateStr) : null;
  const end = parsedEnd && parsedEnd.getTime() >= start.getTime() ? parsedEnd : new Date();

  const diffMs = end.getTime() - start.getTime();
  if (diffMs < 0) return 0;
  return Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
}

/**
 * Automatically calculates derived columns:
 * - shortfallPallets = Math.max(0, invoicedPallets - actualReceivedPallets)
 * - shortfallBatteries = Math.max(0, invoicedBatteries - actualReceivedBatteries)
 * - balancePallets = Math.max(0, actualReceivedPallets - actualStuffedPallets)
 * - balanceBatteries = Math.max(0, actualReceivedBatteries - actualStuffedBatteries)
 * - daysInCFS (safe non-negative day difference)
 * - remarks
 */
export function cleanInvoiceNumber(inv?: string): string {
  if (!inv) return '';
  return inv.trim().replace(/^#+/, '').toUpperCase();
}

export function cleanPalletNumber(plt?: string | number): string {
  if (plt === undefined || plt === null) return '';
  return String(plt).trim().replace(/^PLT\s*#?/i, '').replace(/^#/, '');
}

export function recomputeCFSDerivedFields(entry: CFSLedgerEntry): CFSLedgerEntry {
  let invPallets = Number(entry.invoicedPallets) || 0;
  let invBatteries = Number(entry.invoicedBatteries) || 0;
  let recPallets = Number(entry.actualReceivedPallets) || 0;
  let recBatteries = Number(entry.actualReceivedBatteries) || 0;
  const stfPallets = Number(entry.actualStuffedPallets) || 0;
  const stfBatteries = Number(entry.actualStuffedBatteries) || 0;

  // Strict physical reconciliation when pallet breakdown exists
  let computedPendingBat = Number(entry.pendingInwardBatteries) || 0;
  let hasUnarrivedPendingPallets = false;
  let derivedBalancePallets: number | null = null;
  let derivedBalanceBatteries: number | null = null;
  let derivedActualGrossKg: number | null = null;
  let derivedActualNetKg: number | null = null;

  let normalizedPallets = entry.pallets;
  if (normalizedPallets && normalizedPallets.length > 0) {
    const refMap = new Map<string, { qty: number; gross: number }>();
    (entry.sourceShipmentJson?.pallets || []).forEach((cp) => {
      const k = cleanPalletNumber(cp.palletNumber).toUpperCase();
      if (k && cp.grossWeightKg > 0) refMap.set(k, { qty: cp.boxCount || 0, gross: toExactWeight(cp.grossWeightKg) });
    });
    (entry.finalInvoice?.pallets || []).forEach((fp) => {
      const k = cleanPalletNumber(fp.palletNumber).toUpperCase();
      if (k && fp.grossWeightKg > 0) refMap.set(k, { qty: fp.quantity || 0, gross: toExactWeight(fp.grossWeightKg) });
    });
    normalizedPallets = normalizedPallets.map((p) => {
      const recBat = p.receivedBatteries || 0;
      const invBat = p.invoicedBatteries || 0;
      if (p.receiptStatus === 'SHORTFALL' && recBat > 0 && recBat < invBat) {
        const refPlt = refMap.get(cleanPalletNumber(p.palletNumber).toUpperCase());
        const matchesRefPallet = Boolean(
          refPlt &&
          refPlt.qty === invBat &&
          refPlt.gross > 0 &&
          Math.abs(toExactWeight(p.grossWeightKg) - refPlt.gross) < 0.01
        );
        const matchesInvoicedPallet = Boolean(
          (p.invoicedGrossWeightKg || 0) > 0 &&
          Math.abs(toExactWeight(p.grossWeightKg) - toExactWeight(p.invoicedGrossWeightKg!)) < 0.01
        );
        const matchesSinglePalletEntry = Boolean(
          normalizedPallets!.length === 1 &&
          (entry.invoicedGrossWeightKg || 0) > 0 &&
          Math.abs(toExactWeight(p.grossWeightKg) - toExactWeight(entry.invoicedGrossWeightKg)) < 0.01
        );
        if (matchesRefPallet || matchesInvoicedPallet || matchesSinglePalletEntry) {
          const scaled = scalePalletWeightsKeepingTare(p.grossWeightKg, p.netWeightKg, invBat, recBat);
          return {
            ...p,
            grossWeightKg: scaled.grossWeightKg,
            netWeightKg: scaled.netWeightKg
          };
        }
      }
      return p;
    });
  }

  if (normalizedPallets && normalizedPallets.length > 0) {
    const warehousePallets = normalizedPallets.filter(
      (p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0
    );
    const dispatchedPallets = normalizedPallets.filter((p) => p.status === 'STUFFED_DISPATCHED');
    const pendingGateInPallets = normalizedPallets.filter(
      (p) => p.status === 'PENDING_GATE_IN' && p.receiptStatus !== 'SHORTFALL'
    );
    const palletPendingSum = normalizedPallets.reduce((s, p) => {
      if (p.receiptStatus === 'SHORTFALL') return s;
      if ((p.pendingUnits || 0) > 0) return s + (p.pendingUnits || 0);
      if (p.status === 'PENDING_GATE_IN' && (p.receivedBatteries || 0) === 0) {
        return s + (p.invoicedBatteries || 0);
      }
      return s;
    }, 0);
    computedPendingBat = palletPendingSum;
    hasUnarrivedPendingPallets = pendingGateInPallets.length > 0 || palletPendingSum > 0;

    if (invPallets > normalizedPallets.length && (entry.shortfalls || []).length === 0) {
      invPallets = normalizedPallets.filter((p) => !(p.isFloorStock && p.status === 'IN_WAREHOUSE')).length || normalizedPallets.length;
    }

    // Total physically received across BOTH floor (IN_WAREHOUSE) and already-dispatched (STUFFED_DISPATCHED)
    if (
      hasUnarrivedPendingPallets ||
      entry.inwardStatus === 'PENDING_INWARD' ||
      warehousePallets.length > 0 ||
      dispatchedPallets.length > 0
    ) {
      const arrivedOriginalPallets = normalizedPallets.filter(
        (p) =>
          ((p.status === 'IN_WAREHOUSE' && !p.isFloorStock) || p.status === 'STUFFED_DISPATCHED') &&
          (p.receivedBatteries || 0) > 0
      );
      const arrivedFloorFallback = arrivedOriginalPallets.length === 0 ? warehousePallets : arrivedOriginalPallets;
      recPallets = arrivedFloorFallback.length;
      recBatteries =
        warehousePallets.reduce((s, p) => s + (p.receivedBatteries || 0), 0) +
        dispatchedPallets.reduce((s, p) => s + (p.receivedBatteries || 0), 0);

      derivedBalancePallets = warehousePallets.length;
      derivedBalanceBatteries = warehousePallets.reduce((s, p) => s + (p.receivedBatteries || 0), 0);

      const activeGrossSum = toExactWeight(
        warehousePallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0) +
        dispatchedPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0)
      );
      const activeNetSum = toExactWeight(
        warehousePallets.reduce((s, p) => s + (p.netWeightKg || 0), 0) +
        dispatchedPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0)
      );
      if (activeGrossSum > 0) derivedActualGrossKg = activeGrossSum;
      if (activeNetSum > 0) derivedActualNetKg = activeNetSum;
    }
  }

  let shortfallPallets = 0;
  let shortfallBatteries = 0;

  if (entry.shortfalls && entry.shortfalls.length > 0) {
    const remUnits = entry.shortfalls.reduce(
      (sum, sf) => sum + (sf.status !== 'CLEARED' && sf.status !== 'FULFILLED' ? (sf.remainingShortfallUnits ?? sf.shortfallUnits) : 0),
      0
    );
    const remPlts = entry.shortfalls.filter((sf) => sf.mode === 'PALLET' && sf.status !== 'CLEARED' && sf.status !== 'FULFILLED' && (sf.remainingShortfallUnits ?? sf.shortfallUnits) > 0).length;
    shortfallBatteries = remUnits;
    shortfallPallets = remPlts;
  } else {
    const isPendingCarting =
      entry.inwardStatus === 'PENDING_INWARD' ||
      computedPendingBat > 0 ||
      hasUnarrivedPendingPallets;

    if (!isPendingCarting) {
      shortfallPallets = Math.max(0, invPallets - recPallets);
      shortfallBatteries = Math.max(0, invBatteries - recBatteries);
    }
  }

  const balancePallets = derivedBalancePallets !== null
    ? derivedBalancePallets
    : (stfPallets > 0 && recPallets <= stfPallets ? 0 : Math.max(0, recPallets - stfPallets));
  const balanceBatteries = derivedBalanceBatteries !== null
    ? derivedBalanceBatteries
    : (balancePallets === 0 && stfPallets > 0 ? 0 : Math.max(0, recBatteries - stfBatteries));

  const isFullyDispatched =
    balancePallets === 0 &&
    balanceBatteries === 0 &&
    stfPallets > 0 &&
    !hasUnarrivedPendingPallets &&
    entry.inwardStatus !== 'PENDING_INWARD';

  const pickCleanDate = (d?: string | null): string => {
    const s = String(d || '').trim();
    if (!s || s === '-' || s === '—' || /^(n\/a|null|undefined|false)$/i.test(s)) return '';
    return s;
  };
  const earliestPalletTrucking = resolveEarliestPalletTruckingSummary(entry.pallets);
  const ageingStartDate =
    pickCleanDate(earliestPalletTrucking.cartingInDate) ||
    pickCleanDate(entry.cartingInDate) ||
    pickCleanDate(earliestPalletTrucking.truckReportingDate) ||
    pickCleanDate(entry.truckReportingDate) ||
    pickCleanDate(entry.lastPltRecdDate) ||
    (entry.createdAt ? formatToDDMMYYYY(new Date(entry.createdAt)) : '');
  // Only freeze Ageing at portGateInDate once cargo is actually dispatched; while stock remains in warehouse, count up to today
  const ageingEndDate = isFullyDispatched ? pickCleanDate(entry.portGateInDate) : undefined;
  const daysInCFS = safeDiffDays(ageingStartDate, ageingEndDate);

  let remarks = entry.remarks || '';
  if (
    !remarks ||
    remarks === 'DONE' ||
    remarks === 'PARTIAL / BALANCE IN CFS' ||
    remarks === 'PARTIAL / PENDING GATE-IN' ||
    remarks === 'FACTORY SHORTFALL' ||
    remarks === 'IN CFS - READY' ||
    remarks === 'PENDING GATE-IN'
  ) {
    if (isFullyDispatched && shortfallPallets === 0) {
      remarks = 'DONE';
    } else if (balancePallets === 0 && stfPallets > 0 && hasUnarrivedPendingPallets) {
      remarks = 'PARTIAL / PENDING GATE-IN';
    } else if (balancePallets > 0 && stfPallets > 0) {
      remarks = 'PARTIAL / BALANCE IN CFS';
    } else if (shortfallPallets > 0 || shortfallBatteries > 0) {
      remarks = 'FACTORY SHORTFALL';
    } else if (balancePallets > 0 && stfPallets === 0) {
      remarks = 'IN CFS - READY';
    } else {
      remarks = 'PENDING GATE-IN';
    }
  }

  return {
    ...entry,
    invoicedPallets: invPallets,
    invoicedBatteries: invBatteries,
    invoicedGrossWeightKg: toExactWeight(entry.invoicedGrossWeightKg),
    invoicedNetWeightKg: entry.invoicedNetWeightKg !== undefined ? toExactWeight(entry.invoicedNetWeightKg) : undefined,
    actualGrossWeightKg: derivedActualGrossKg !== null ? derivedActualGrossKg : (entry.actualGrossWeightKg !== undefined ? toExactWeight(entry.actualGrossWeightKg) : undefined),
    actualNetWeightKg: derivedActualNetKg !== null ? derivedActualNetKg : (entry.actualNetWeightKg !== undefined ? toExactWeight(entry.actualNetWeightKg) : undefined),
    actualReceivedPallets: recPallets,
    actualReceivedBatteries: recBatteries,
    shortfallPallets,
    shortfallBatteries,
    actualStuffedPallets: stfPallets,
    actualStuffedBatteries: stfBatteries,
    balancePallets,
    balanceBatteries,
    daysInCFS,
    remarks,
    receiptMode: entry.receiptMode || 'RECEIVED_FULL',
    shortfalls: entry.shortfalls || [],
    shortFillLinks: entry.shortFillLinks || [],
    dgCreated: Boolean(entry.dgCreated),
    blCreated: Boolean(entry.blCreated),
    pallets: normalizedPallets
  };
}

/**
 * Reads all deleted CFS Ledger entries from localStorage Trash Bin
 */
export function getCFSTrashBinEntries(): TrashBinItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(CFS_TRASH_BIN_STORAGE_KEY);
    if (!raw) return [];
    return JSON.parse(raw);
  } catch (err) {
    console.warn('[CFSTrashBin] Failed to read from localStorage:', err);
    return [];
  }
}

/**
 * Saves deleted CFS Ledger entries to localStorage Trash Bin
 */
export function saveCFSTrashBinEntries(items: TrashBinItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CFS_TRASH_BIN_STORAGE_KEY, JSON.stringify(items));
  } catch (err) {
    console.warn('[CFSTrashBin] Failed to save to localStorage:', err);
  }
}

/**
 * Self-healing validator: Scans active entries for shortfall fulfillments linked to
 * inward entries that no longer exist in the ledger. Reverts those ghost fulfillments
 * back to OPEN/PARTIAL_FILL shortfall status so inventory remains 100% accurate.
 */
export function reconcileShortfallsWithActiveInwards(entries: CFSLedgerEntry[]): {
  reconciled: CFSLedgerEntry[];
  changed: boolean;
} {
  const activeIds = new Set(entries.map((e) => e.id));
  const activeInvoices = new Set(
    entries
      .map((e) => (e.customInvoiceNo || '').trim().toUpperCase())
      .filter(Boolean)
  );

  let hasChanges = false;

  const reconciled = entries.map((entry) => {
    if (!entry.shortfalls || entry.shortfalls.length === 0) {
      return entry;
    }

    let entryChanged = false;
    let totalUnitsRestored = 0;
    let totalPalletsRestored = 0;

    const healedShortfalls = entry.shortfalls.map((sf) => {
      if (!sf.linkedShortFills || sf.linkedShortFills.length === 0) {
        return sf;
      }

      const validLinks: LinkedShortFill[] = [];
      const deadLinks: LinkedShortFill[] = [];

      sf.linkedShortFills.forEach((lsf) => {
        const linkIdExists = lsf.shortFillLedgerId && activeIds.has(lsf.shortFillLedgerId);
        const linkInvExists =
          lsf.shortFillInvoiceNo &&
          activeInvoices.has(lsf.shortFillInvoiceNo.trim().toUpperCase());

        if (linkIdExists || linkInvExists) {
          validLinks.push(lsf);
        } else {
          deadLinks.push(lsf);
        }
      });

      if (deadLinks.length === 0) {
        return sf;
      }

      entryChanged = true;
      hasChanges = true;

      const deadUnits = deadLinks.reduce((sum, d) => sum + (d.unitsFilled || 0), 0);
      totalUnitsRestored += deadUnits;

      const newRemaining = Math.min(sf.shortfallUnits, (sf.remainingShortfallUnits || 0) + deadUnits);
      const wasCleared = sf.status === 'CLEARED' || sf.status === 'FULFILLED';
      if (sf.mode === 'PALLET' && wasCleared && newRemaining > 0) {
        totalPalletsRestored += 1;
      }

      const newStatus =
        newRemaining === 0
          ? 'CLEARED'
          : newRemaining < sf.shortfallUnits
          ? 'PARTIAL_FILL'
          : 'OPEN';

      return {
        ...sf,
        remainingShortfallUnits: newRemaining,
        status: newStatus as 'OPEN' | 'PARTIAL_FILL' | 'CLEARED' | 'FULFILLED',
        clearedDate: newStatus === 'CLEARED' ? sf.clearedDate : undefined,
        clearedMonth: newStatus === 'CLEARED' ? sf.clearedMonth : undefined,
        fulfilledDate: undefined,
        fulfilledMonth: undefined,
        fulfilledContainerNo: undefined,
        linkedShortFills: validLinks
      };
    });

    if (!entryChanged) {
      return entry;
    }

    const newShortfallBatteries = healedShortfalls.reduce(
      (sum, sf) => sum + sf.remainingShortfallUnits,
      0
    );
    const newShortfallPallets = healedShortfalls.filter(
      (sf) => sf.mode === 'PALLET' && sf.status !== 'CLEARED' && sf.status !== 'FULFILLED'
    ).length;

    const newRecdBatteries = Math.max(0, (entry.actualReceivedBatteries || 0) - totalUnitsRestored);
    const newRecdPallets = Math.max(0, (entry.actualReceivedPallets || 0) - totalPalletsRestored);
    const newBalBatteries = Math.max(0, (entry.balanceBatteries || 0) - totalUnitsRestored);
    const newBalPallets = Math.max(0, (entry.balancePallets || 0) - totalPalletsRestored);

    return recomputeCFSDerivedFields({
      ...entry,
      actualReceivedBatteries: newRecdBatteries,
      actualReceivedPallets: newRecdPallets,
      balanceBatteries: newBalBatteries,
      balancePallets: newBalPallets,
      shortfalls: healedShortfalls,
      shortfallBatteries: newShortfallBatteries,
      shortfallPallets: newShortfallPallets,
      receiptMode: newShortfallBatteries > 0 ? 'SHORT_FALL' : entry.receiptMode,
      updatedAt: new Date().toISOString()
    });
  });

  // Forward Reconciliation & Dynamic Multi-Fill Synchronization:
  // Traverses all active shortFillLinks across all inward entries and dynamically reconciles
  // them against the target shortfall invoices, updating remainingShortfallUnits and clearing completed shortfalls.
  entries.forEach((supplierEntry) => {
    (supplierEntry.shortFillLinks || []).forEach((link) => {
      const targetClean = cleanInvoiceNumber(link.priorShortfallInvoiceNo);
      if (!targetClean) return;

      const targetIndex = reconciled.findIndex(
        (e) => (link.priorShortfallLedgerId && e.id === link.priorShortfallLedgerId) ||
               cleanInvoiceNumber(e.customInvoiceNo) === targetClean
      );
      if (targetIndex === -1) return;

      const targetEntry = reconciled[targetIndex];
      const sfiPalletClean = cleanPalletNumber(link.palletNumber);
      const supplierInvClean = cleanInvoiceNumber(supplierEntry.customInvoiceNo);
      let sfs = targetEntry.shortfalls ? [...targetEntry.shortfalls] : [];

      if (sfs.length === 0 && (targetEntry.shortfallBatteries || 0) > 0) {
        sfs.push({
          id: `sf-${targetEntry.customInvoiceNo}-${link.palletNumber || '1'}-${targetEntry.id}`,
          mode: (targetEntry.shortfallPallets || 0) > 0 ? 'PALLET' : 'UNITS',
          palletNumber: link.palletNumber || '1',
          billedUnits: targetEntry.shortfallBatteries || link.unitsFilled,
          shortfallUnits: targetEntry.shortfallBatteries || link.unitsFilled,
          remainingShortfallUnits: targetEntry.shortfallBatteries || link.unitsFilled,
          status: 'OPEN',
          openedDate: targetEntry.invoiceDate || targetEntry.cartingInDate || '',
          openedMonth: targetEntry.month || '',
          linkedShortFills: []
        });
      }

      let sfChanged = false;
      const openSfs = sfs.filter(
        (s) => s.status !== 'CLEARED' && s.status !== 'FULFILLED' && (s.remainingShortfallUnits ?? s.shortfallUnits) > 0
      );
      const singleOpen = openSfs.length === 1 ? openSfs[0] : null;

      sfs = sfs.map((sf) => {
        const sfPalletClean = cleanPalletNumber(sf.palletNumber);
        const match = !link.palletNumber || sfPalletClean === sfiPalletClean || (singleOpen && sf.id === singleOpen.id);
        if (!match) return sf;

        const existingLink = (sf.linkedShortFills || []).find((lsf) => {
          const idMatch = (lsf.shortFillLedgerId && lsf.shortFillLedgerId === supplierEntry.id) ||
                          (supplierInvClean && cleanInvoiceNumber(lsf.shortFillInvoiceNo) === supplierInvClean);
          if (!idMatch) return false;
          const unitsMatch = lsf.unitsFilled === link.unitsFilled;
          const palletMatch = !link.palletNumber || cleanPalletNumber(lsf.palletNumber || sf.palletNumber) === sfiPalletClean;
          return unitsMatch && palletMatch;
        });

        if (!existingLink) {
          sfChanged = true;
          hasChanges = true;
          const remUnits = sf.remainingShortfallUnits ?? sf.shortfallUnits;
          const fillAmt = Math.min(link.unitsFilled, remUnits);
          const newRemaining = Math.max(0, remUnits - fillAmt);
          const isCleared = newRemaining === 0;

          const lsf: LinkedShortFill = {
            shortFillInvoiceNo: supplierEntry.customInvoiceNo,
            shortFillLedgerId: supplierEntry.id,
            palletNumber: sf.palletNumber,
            arrivedPalletNumber: link.arrivedPalletNumber,
            unitsFilled: fillAmt,
            grossWeightKg: link.grossWeightKg,
            netWeightKg: link.netWeightKg,
            filledDate: link.filledDate || link.date || supplierEntry.invoiceDate || supplierEntry.cartingInDate || '',
            filledMonth: supplierEntry.month || ''
          };

          return {
            ...sf,
            remainingShortfallUnits: newRemaining,
            status: isCleared ? 'CLEARED' : 'PARTIAL_FILL',
            clearedDate: isCleared ? (supplierEntry.invoiceDate || '') : sf.clearedDate,
            clearedMonth: isCleared ? (supplierEntry.month || '') : sf.clearedMonth,
            linkedShortFills: [...(sf.linkedShortFills || []), lsf]
          };
        } else if (sf.status !== 'CLEARED' && sf.status !== 'FULFILLED' && (sf.remainingShortfallUnits ?? sf.shortfallUnits) <= 0) {
          sfChanged = true;
          hasChanges = true;
          return {
            ...sf,
            remainingShortfallUnits: 0,
            status: 'CLEARED'
          };
        }
        return sf;
      });

      if (sfChanged) {
        const isDispatched = Boolean(
          (targetEntry.actualStuffedPallets || 0) > 0 ||
          (targetEntry.pallets && targetEntry.pallets.length > 0 && targetEntry.pallets.every((p) => p.status === 'STUFFED_DISPATCHED')) ||
          (targetEntry.balancePallets === 0 && (targetEntry.actualStuffedBatteries || 0) > 0)
        );
        const newRemUnits = sfs.reduce(
          (sum, sf) => sum + (sf.status !== 'CLEARED' && sf.status !== 'FULFILLED' ? (sf.remainingShortfallUnits ?? sf.shortfallUnits) : 0),
          0
        );
        const newRemPlts = sfs.filter(
          (sf) => sf.mode === 'PALLET' && sf.status !== 'CLEARED' && sf.status !== 'FULFILLED' && (sf.remainingShortfallUnits ?? sf.shortfallUnits) > 0
        ).length;

        reconciled[targetIndex] = recomputeCFSDerivedFields({
          ...targetEntry,
          shortfalls: sfs,
          shortfallBatteries: newRemUnits,
          shortfallPallets: newRemPlts,
          balancePallets: isDispatched ? 0 : targetEntry.balancePallets,
          balanceBatteries: isDispatched ? 0 : targetEntry.balanceBatteries,
          updatedAt: new Date().toISOString()
        });
      }
    });
  });

  // Backward Reconciliation & Supplier ShortFillLinks Synchronization:
  // Traverses all linkedShortFills across all target shortfall entries and ensures the supplying
  // inward entry's shortFillLinks contains every single fulfilled part (so no partial fill is lost or hidden).
  reconciled.forEach((targetEntry) => {
    (targetEntry.shortfalls || []).forEach((sf) => {
      (sf.linkedShortFills || []).forEach((lsf) => {
        const supplierClean = cleanInvoiceNumber(lsf.shortFillInvoiceNo);
        if (!supplierClean && !lsf.shortFillLedgerId) return;

        const supplierIndex = reconciled.findIndex(
          (e) => (lsf.shortFillLedgerId && e.id === lsf.shortFillLedgerId) ||
                 (supplierClean && cleanInvoiceNumber(e.customInvoiceNo) === supplierClean)
        );
        if (supplierIndex === -1) return;

        const supplier = reconciled[supplierIndex];
        const targetClean = cleanInvoiceNumber(targetEntry.customInvoiceNo);
        const lsfPalletClean = cleanPalletNumber(lsf.palletNumber || sf.palletNumber);

        const currentLinks: ShortFillLink[] = supplier.shortFillLinks ? [...supplier.shortFillLinks] : [];
        const linkMatch = currentLinks.some(
          (link) =>
            cleanInvoiceNumber(link.priorShortfallInvoiceNo) === targetClean &&
            cleanPalletNumber(link.palletNumber) === lsfPalletClean &&
            link.unitsFilled === lsf.unitsFilled &&
            (!link.date || !lsf.filledDate || link.date === lsf.filledDate)
        );

        if (!linkMatch) {
          hasChanges = true;
          const isTargetDispatched = Boolean(
            lsf.dispatched ||
            (targetEntry.actualStuffedPallets || 0) > 0 ||
            (targetEntry.pallets && targetEntry.pallets.every((p) => p.status === 'STUFFED_DISPATCHED')) ||
            (targetEntry.balancePallets === 0 && (targetEntry.actualStuffedBatteries || 0) > 0)
          );

          currentLinks.push({
            priorShortfallInvoiceNo: targetEntry.customInvoiceNo,
            priorShortfallLedgerId: targetEntry.id,
            palletNumber: lsf.palletNumber || sf.palletNumber,
            arrivedPalletNumber: lsf.arrivedPalletNumber,
            unitsFilled: lsf.unitsFilled,
            date: lsf.filledDate || supplier.invoiceDate || '',
            filledDate: lsf.filledDate || supplier.invoiceDate || '',
            dispatched: isTargetDispatched
          });

          reconciled[supplierIndex] = {
            ...supplier,
            shortFillLinks: currentLinks
          };
        }
      });
    });
  });

  return { reconciled, changed: hasChanges };
}

/**
 * Returns all shortfill allocations supplied by an inward entry.
 * Combines direct shortFillLinks on the entry with all linkedShortFills found
 * across any other entries in the active ledger that reference this inward entry,
 * ensuring no multi-part or historical fulfillment is ever missed.
 */
export function getSuppliedShortFillsForInvoice(
  entry: CFSLedgerEntry,
  allEntries?: CFSLedgerEntry[]
): ShortFillLink[] {
  const result: ShortFillLink[] = [];
  const addedKeys = new Set<string>();

  // 1. Direct shortFillLinks on this entry
  (entry.shortFillLinks || []).forEach((link) => {
    const key = `${cleanInvoiceNumber(link.priorShortfallInvoiceNo)}_${cleanPalletNumber(link.palletNumber)}_${link.unitsFilled}_${link.date || link.filledDate || ''}`;
    if (!addedKeys.has(key)) {
      addedKeys.add(key);
      result.push(link);
    }
  });

  // 2. Shortfalls across allEntries referencing this entry
  if (allEntries && allEntries.length > 0) {
    const supplierClean = cleanInvoiceNumber(entry.customInvoiceNo);
    allEntries.forEach((targetEntry) => {
      if (targetEntry.id === entry.id) return;
      const targetClean = cleanInvoiceNumber(targetEntry.customInvoiceNo);
      (targetEntry.shortfalls || []).forEach((sf) => {
        (sf.linkedShortFills || []).forEach((lsf) => {
          const isMatch =
            (lsf.shortFillLedgerId && lsf.shortFillLedgerId === entry.id) ||
            (supplierClean && cleanInvoiceNumber(lsf.shortFillInvoiceNo) === supplierClean);

          if (isMatch) {
            const key = `${targetClean}_${cleanPalletNumber(lsf.palletNumber || sf.palletNumber)}_${lsf.unitsFilled}_${lsf.filledDate || ''}`;
            if (!addedKeys.has(key)) {
              addedKeys.add(key);
              const isTargetDispatched = Boolean(
                lsf.dispatched ||
                (targetEntry.actualStuffedPallets || 0) > 0 ||
                (targetEntry.pallets && targetEntry.pallets.every((p) => p.status === 'STUFFED_DISPATCHED')) ||
                (targetEntry.balancePallets === 0 && (targetEntry.actualStuffedBatteries || 0) > 0)
              );
              result.push({
                priorShortfallInvoiceNo: targetEntry.customInvoiceNo,
                priorShortfallLedgerId: targetEntry.id,
                palletNumber: lsf.palletNumber || sf.palletNumber,
                arrivedPalletNumber: lsf.arrivedPalletNumber,
                unitsFilled: lsf.unitsFilled,
                dispatched: isTargetDispatched,
                date: lsf.filledDate || entry.invoiceDate || '',
                filledDate: lsf.filledDate || entry.invoiceDate || ''
              });
            }
          }
        });
      });
    });
  }

  return result;
}

/**
 * Cascading Rollback: When shortfill inward entries are deleted, locates the prior
 * shortfall invoices that were fulfilled by those entries, rolls back the fulfilled
 * quantities, clears the linked records, and restores the shortfall to OPEN status.
 */
export function rollbackShortfillsFromDeletedEntries(
  entriesBeingDeleted: CFSLedgerEntry[],
  activeEntries: CFSLedgerEntry[]
): CFSLedgerEntry[] {
  let updatedEntries = [...activeEntries];

  entriesBeingDeleted.forEach((deletedEntry) => {
    const directLinks = deletedEntry.shortFillLinks || [];
    const deletedInvoiceNo = (deletedEntry.customInvoiceNo || '').trim().toUpperCase();
    const deletedId = deletedEntry.id;

    updatedEntries = updatedEntries.map((entry) => {
      const hasMatchingLink = (entry.shortfalls || []).some((sf) =>
        (sf.linkedShortFills || []).some(
          (lsf) =>
            lsf.shortFillLedgerId === deletedId ||
            (deletedInvoiceNo && lsf.shortFillInvoiceNo.trim().toUpperCase() === deletedInvoiceNo)
        )
      );

      const hasDirectLink = directLinks.some(
        (dl) =>
          (dl.priorShortfallLedgerId && dl.priorShortfallLedgerId === entry.id) ||
          (dl.priorShortfallInvoiceNo &&
            dl.priorShortfallInvoiceNo.trim().toUpperCase() ===
              (entry.customInvoiceNo || '').trim().toUpperCase())
      );

      if (!hasMatchingLink && !hasDirectLink) {
        return entry;
      }

      let totalUnitsReverted = 0;
      let totalPalletsReverted = 0;

      const updatedShortfalls = (entry.shortfalls || []).map((sf) => {
        const removedLinks: LinkedShortFill[] = [];
        const keptLinks: LinkedShortFill[] = [];

        (sf.linkedShortFills || []).forEach((lsf) => {
          const isFromDeleted =
            lsf.shortFillLedgerId === deletedId ||
            (deletedInvoiceNo &&
              lsf.shortFillInvoiceNo.trim().toUpperCase() === deletedInvoiceNo);

          if (isFromDeleted) {
            removedLinks.push(lsf);
          } else {
            keptLinks.push(lsf);
          }
        });

        if (removedLinks.length === 0) {
          return sf;
        }

        const unitsLost = removedLinks.reduce((sum, l) => sum + (l.unitsFilled || 0), 0);
        totalUnitsReverted += unitsLost;

        const newRemaining = Math.min(sf.shortfallUnits, (sf.remainingShortfallUnits || 0) + unitsLost);
        const wasCleared = sf.status === 'CLEARED' || sf.status === 'FULFILLED';
        if (sf.mode === 'PALLET' && wasCleared && newRemaining > 0) {
          totalPalletsReverted += 1;
        }

        const newStatus =
          newRemaining === 0
            ? 'CLEARED'
            : newRemaining < sf.shortfallUnits
            ? 'PARTIAL_FILL'
            : 'OPEN';

        return {
          ...sf,
          remainingShortfallUnits: newRemaining,
          status: newStatus as 'OPEN' | 'PARTIAL_FILL' | 'CLEARED' | 'FULFILLED',
          clearedDate: newStatus === 'CLEARED' ? sf.clearedDate : undefined,
          clearedMonth: newStatus === 'CLEARED' ? sf.clearedMonth : undefined,
          fulfilledDate: undefined,
          fulfilledMonth: undefined,
          fulfilledContainerNo: undefined,
          linkedShortFills: keptLinks
        };
      });

      if ((entry.shortfalls || []).length === 0 && hasDirectLink) {
        const matchingLinks = directLinks.filter(
          (dl) =>
            (dl.priorShortfallLedgerId && dl.priorShortfallLedgerId === entry.id) ||
            (dl.priorShortfallInvoiceNo &&
              dl.priorShortfallInvoiceNo.trim().toUpperCase() ===
                (entry.customInvoiceNo || '').trim().toUpperCase())
        );
        matchingLinks.forEach((ml) => {
          totalUnitsReverted += ml.unitsFilled || 0;
          if (ml.palletNumber) totalPalletsReverted += 1;
        });
      }

      const newShortfallBatteries = updatedShortfalls.length > 0
        ? updatedShortfalls.reduce((sum, sf) => sum + sf.remainingShortfallUnits, 0)
        : (entry.shortfallBatteries || 0) + totalUnitsReverted;

      const newShortfallPallets = updatedShortfalls.length > 0
        ? updatedShortfalls.filter(
            (sf) => sf.mode === 'PALLET' && sf.status !== 'CLEARED' && sf.status !== 'FULFILLED'
          ).length
        : (entry.shortfallPallets || 0) + totalPalletsReverted;

      const newRecdBatteries = Math.max(0, (entry.actualReceivedBatteries || 0) - totalUnitsReverted);
      const newRecdPallets = Math.max(0, (entry.actualReceivedPallets || 0) - totalPalletsReverted);
      const newBalBatteries = Math.max(0, (entry.balanceBatteries || 0) - totalUnitsReverted);
      const newBalPallets = Math.max(0, (entry.balancePallets || 0) - totalPalletsReverted);

      const updated = recomputeCFSDerivedFields({
        ...entry,
        actualReceivedBatteries: newRecdBatteries,
        actualReceivedPallets: newRecdPallets,
        balanceBatteries: newBalBatteries,
        balancePallets: newBalPallets,
        shortfalls: updatedShortfalls,
        shortfallBatteries: newShortfallBatteries,
        shortfallPallets: newShortfallPallets,
        receiptMode: newShortfallBatteries > 0 ? 'SHORT_FALL' : entry.receiptMode,
        updatedAt: new Date().toISOString()
      });

      syncEntryToCloud(updated);
      return updated;
    });
  });

  return updatedEntries;
}

/**
 * Reads all CFS Ledger entries from localStorage with automated self-healing
 */
export function getCFSLedgerEntries(): CFSLedgerEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(CFS_LEDGER_STORAGE_KEY);
    if (!raw) return [];
    const parsed: CFSLedgerEntry[] = JSON.parse(raw);
    let valuesHealed = false;
    const recomputed = parsed.map((e) => {
      const rec = recomputeCFSDerivedFields(e);
      if (
        rec.invoicedPallets !== e.invoicedPallets ||
        rec.actualReceivedPallets !== e.actualReceivedPallets ||
        rec.balancePallets !== e.balancePallets ||
        rec.balanceBatteries !== e.balanceBatteries ||
        rec.daysInCFS !== e.daysInCFS
      ) {
        valuesHealed = true;
      }
      return rec;
    });

    if (valuesHealed) {
      saveCFSLedgerEntries(recomputed);
    }

    // Self-healing check: automatically detect and restore orphaned shortfalls
    const { reconciled, changed } = reconcileShortfallsWithActiveInwards(recomputed);
    if (changed) {
      console.info('[CFSLedger] Self-healed orphaned shortfall records');
      saveCFSLedgerEntries(reconciled);
      return reconciled;
    }

    return recomputed;
  } catch (err) {
    console.warn('[CFSLedger] Failed to read from localStorage:', err);
    return [];
  }
}

/**
 * Persists all CFS Ledger entries to localStorage
 */
export function saveCFSLedgerEntries(entries: CFSLedgerEntry[]): void {
  if (typeof window === 'undefined') return;
  try {
    const cleaned = entries.map((e) => recomputeCFSDerivedFields(e));
    window.localStorage.setItem(CFS_LEDGER_STORAGE_KEY, JSON.stringify(cleaned));
    window.dispatchEvent(new CustomEvent('cfs_ledger_updated'));
  } catch (err) {
    console.warn('[CFSLedger] Failed to save to localStorage:', err);
  }
}

/**
 * Adds or updates a single entry in the ledger
 */
export function addOrUpdateCFSEntry(entry: CFSLedgerEntry): CFSLedgerEntry {
  const existing = getCFSLedgerEntries();
  const recomputed = recomputeCFSDerivedFields(entry);
  const index = existing.findIndex((e) => e.id === recomputed.id || (e.customInvoiceNo && e.customInvoiceNo.trim() === recomputed.customInvoiceNo.trim()));

  let updatedList: CFSLedgerEntry[];
  if (index >= 0) {
    updatedList = [...existing];
    updatedList[index] = { ...existing[index], ...recomputed };
  } else {
    updatedList = [recomputed, ...existing];
  }
  saveCFSLedgerEntries(updatedList);
  syncEntryToCloud(recomputed);
  return recomputed;
}

/**
 * Updates per-invoice user-tracked notes & audit trail cleanly without altering physical quantities.
 */
function mergeInvoiceNotesLists(
  a?: InvoiceNoteEntry[],
  b?: InvoiceNoteEntry[]
): InvoiceNoteEntry[] {
  const byId = new Map<string, InvoiceNoteEntry>();
  const absorb = (n: InvoiceNoteEntry) => {
    if (!n || !n.id) return;
    const prev = byId.get(n.id);
    if (!prev) {
      byId.set(n.id, n);
      return;
    }
    const prevTs = prev.updatedAt || prev.createdAt || '';
    const nextTs = n.updatedAt || n.createdAt || '';
    if (nextTs >= prevTs) {
      byId.set(n.id, n);
    }
  };
  (a || []).forEach(absorb);
  (b || []).forEach(absorb);
  return Array.from(byId.values()).sort((x, y) =>
    (y.createdAt || '').localeCompare(x.createdAt || '')
  );
}

export function updateLedgerEntryInvoiceNotes(
  entryId: string,
  notes: InvoiceNoteEntry[]
): CFSLedgerEntry[] {
  const existing = getCFSLedgerEntries();
  const nowIso = new Date().toISOString();
  let updatedTarget: CFSLedgerEntry | null = null;
  const next = existing.map((e) => {
    if (e.id !== entryId) return e;
    updatedTarget = recomputeCFSDerivedFields({
      ...e,
      invoiceNotes: notes,
      updatedAt: nowIso
    });
    return updatedTarget;
  });
  if (updatedTarget) {
    saveCFSLedgerEntries(next);
    dispatchLedgerSyncEvents();
    syncEntryToCloud(updatedTarget);
  }
  return next;
}

/**
 * Deletes an entry by ID with soft-delete to Recycle Bin and cascading rollback of shortfills
 */
export function deleteCFSEntry(id: string, reason?: string): void {
  const existing = getCFSLedgerEntries();
  const entryToDelete = existing.find((e) => e.id === id);
  if (!entryToDelete) return;

  // 1. Move to Recycle Bin
  const trashItems = getCFSTrashBinEntries();
  const newTrashItem: TrashBinItem = {
    id: entryToDelete.id,
    deletedAt: new Date().toISOString(),
    deletedReason: reason || 'Deleted from warehouse inventory',
    entry: entryToDelete
  };
  saveCFSTrashBinEntries([newTrashItem, ...trashItems.filter((t) => t.id !== id)].slice(0, 100));

  // 2. Cascade rollback on any prior shortfalls fulfilled by this inward
  const remaining = existing.filter((e) => e.id !== id);
  const updatedRemaining = rollbackShortfillsFromDeletedEntries([entryToDelete], remaining);

  // 3. Save active ledger
  saveCFSLedgerEntries(updatedRemaining);
  deleteEntryFromCloud(id);
  recordUserActivity('Deleted Inward', `${entryToDelete.customInvoiceNo || id}`);
  logAppActivity({
    category: 'WAREHOUSE',
    action: 'Deleted Inward (Recycle Bin)',
    summary: `Moved invoice ${entryToDelete.customInvoiceNo || id} to Recycle Bin`,
    invoiceNo: entryToDelete.customInvoiceNo,
    customer: entryToDelete.customer,
    details: {
      pallets: entryToDelete.actualReceivedPallets || entryToDelete.invoicedPallets || 0,
      units: entryToDelete.actualReceivedBatteries || entryToDelete.invoicedBatteries || 0,
      reason: reason || 'Deleted from warehouse inventory'
    }
  });
}

/**
 * Deletes multiple entries by IDs with soft-delete to Recycle Bin and cascading rollback
 */
export function deleteCFSEntries(ids: string[], reason?: string): void {
  const idSet = new Set(ids);
  const existing = getCFSLedgerEntries();
  const entriesToDelete = existing.filter((e) => idSet.has(e.id));
  if (entriesToDelete.length === 0) return;

  // 1. Move to Recycle Bin
  const trashItems = getCFSTrashBinEntries();
  const now = new Date().toISOString();
  const newTrashItems: TrashBinItem[] = entriesToDelete.map((entry) => ({
    id: entry.id,
    deletedAt: now,
    deletedReason: reason || 'Batch deleted from warehouse inventory',
    entry
  }));
  saveCFSTrashBinEntries([...newTrashItems, ...trashItems.filter((t) => !idSet.has(t.id))].slice(0, 100));

  // 2. Cascade rollback
  const remaining = existing.filter((e) => !idSet.has(e.id));
  const updatedRemaining = rollbackShortfillsFromDeletedEntries(entriesToDelete, remaining);

  // 3. Save active ledger
  saveCFSLedgerEntries(updatedRemaining);
  ids.forEach((id) => deleteEntryFromCloud(id));
  logAppActivity({
    category: 'WAREHOUSE',
    action: 'Batch Deleted Inwards',
    summary: `Moved ${entriesToDelete.length} inward entry(ies) to Recycle Bin`,
    invoiceNo: entriesToDelete.map((e) => e.customInvoiceNo).filter(Boolean).join(', '),
    details: { count: entriesToDelete.length, reason: reason || 'Batch deleted from warehouse inventory' }
  });
}

/**
 * Restores a deleted entry from the Recycle Bin and re-applies shortfill fulfillment
 */
export function restoreDeletedCFSEntry(id: string): CFSLedgerEntry | null {
  const trashItems = getCFSTrashBinEntries();
  const target = trashItems.find((t) => t.id === id);
  if (!target) return null;

  // 1. Remove from trash
  const updatedTrash = trashItems.filter((t) => t.id !== id);
  saveCFSTrashBinEntries(updatedTrash);

  // 2. Add back to active entries
  const activeEntries = getCFSLedgerEntries();
  const entryToRestore = target.entry;

  // 3. If this inward was a shortfill, re-apply the shortfill reconciliation to the target shortfall invoice
  if (entryToRestore.shortFillLinks && entryToRestore.shortFillLinks.length > 0) {
    const today = new Date().toLocaleDateString('en-GB').replace(/\//g, '.');
    entryToRestore.shortFillLinks.forEach((link) => {
      const priorIdx = activeEntries.findIndex(
        (e) =>
          (link.priorShortfallLedgerId && e.id === link.priorShortfallLedgerId) ||
          (link.priorShortfallInvoiceNo &&
            e.customInvoiceNo.trim().toUpperCase() === link.priorShortfallInvoiceNo.trim().toUpperCase())
      );

      if (priorIdx !== -1) {
        const prior = activeEntries[priorIdx];
        let unitsToAllocate = link.unitsFilled;
        let palletsAllocated = 0;

        const updatedShortfalls = (prior.shortfalls || []).map((sf) => {
          if (unitsToAllocate <= 0 || sf.status === 'CLEARED' || sf.status === 'FULFILLED') return sf;
          const matchPallet = !link.palletNumber || String(sf.palletNumber).trim() === String(link.palletNumber).trim();
          if (!matchPallet) return sf;

          const fillAmt = Math.min(unitsToAllocate, sf.remainingShortfallUnits);
          unitsToAllocate -= fillAmt;
          const newRemaining = Math.max(0, sf.remainingShortfallUnits - fillAmt);
          const isCleared = newRemaining === 0;
          if (sf.mode === 'PALLET' && isCleared) palletsAllocated += 1;

          const lsf: LinkedShortFill = {
            shortFillInvoiceNo: entryToRestore.customInvoiceNo,
            shortFillLedgerId: entryToRestore.id,
            palletNumber: sf.palletNumber,
            arrivedPalletNumber: link.arrivedPalletNumber,
            unitsFilled: fillAmt,
            filledDate: today,
            filledMonth: entryToRestore.month
          };

          return {
            ...sf,
            remainingShortfallUnits: newRemaining,
            status: isCleared ? ('CLEARED' as const) : ('PARTIAL_FILL' as const),
            clearedDate: isCleared ? today : sf.clearedDate,
            clearedMonth: isCleared ? entryToRestore.month : sf.clearedMonth,
            linkedShortFills: [...(sf.linkedShortFills || []), lsf]
          };
        });

        const remainingBatteries = updatedShortfalls.reduce((sum, sf) => sum + sf.remainingShortfallUnits, 0);
        const remainingPallets = updatedShortfalls.filter(
          (sf) => sf.mode === 'PALLET' && sf.status !== 'CLEARED' && sf.status !== 'FULFILLED'
        ).length;

        activeEntries[priorIdx] = recomputeCFSDerivedFields({
          ...prior,
          actualReceivedPallets: (prior.actualReceivedPallets || 0) + palletsAllocated,
          actualReceivedBatteries: (prior.actualReceivedBatteries || 0) + link.unitsFilled,
          balancePallets: (prior.balancePallets || 0) + palletsAllocated,
          balanceBatteries: (prior.balanceBatteries || 0) + link.unitsFilled,
          shortfalls: updatedShortfalls,
          shortfallBatteries: remainingBatteries,
          shortfallPallets: remainingPallets,
          updatedAt: new Date().toISOString()
        });
      }
    });
  }

  activeEntries.push(entryToRestore);
  saveCFSLedgerEntries(activeEntries);
  syncEntryToCloud(entryToRestore);
  logAppActivity({
    category: 'WAREHOUSE',
    action: 'Restored From Recycle Bin',
    summary: `Restored invoice ${entryToRestore.customInvoiceNo || id} back to active inventory`,
    invoiceNo: entryToRestore.customInvoiceNo,
    customer: entryToRestore.customer,
    details: {
      pallets: entryToRestore.actualReceivedPallets || entryToRestore.invoicedPallets || 0,
      units: entryToRestore.actualReceivedBatteries || entryToRestore.invoicedBatteries || 0
    }
  });

  return entryToRestore;
}

/**
 * Permanently removes an entry from the Recycle Bin
 */
export function permanentlyDeleteCFSEntry(id: string): void {
  const trashItems = getCFSTrashBinEntries();
  const target = trashItems.find((t) => t.id === id);
  saveCFSTrashBinEntries(trashItems.filter((t) => t.id !== id));
  logAppActivity({
    category: 'WAREHOUSE',
    action: 'Permanently Deleted Inward',
    summary: `Permanently removed ${target?.entry?.customInvoiceNo || id} from Recycle Bin`,
    invoiceNo: target?.entry?.customInvoiceNo,
    customer: target?.entry?.customer
  });
}

/**
 * Clears all entries from the Recycle Bin
 */
export function emptyCFSTrashBin(): void {
  const count = getCFSTrashBinEntries().length;
  saveCFSTrashBinEntries([]);
  logAppActivity({
    category: 'WAREHOUSE',
    action: 'Emptied Recycle Bin',
    summary: `Permanently cleared ${count} item(s) from Recycle Bin`,
    details: { clearedCount: count }
  });
}

/**
 * Deletes a specific pallet from an entry and updates the entry's counts
 */
export function deletePalletFromCFSEntry(entryId: string, palletId: string): CFSLedgerEntry | null {
  const existing = getCFSLedgerEntries();
  const entryIndex = existing.findIndex((e) => e.id === entryId);
  if (entryIndex === -1) return null;

  const entry = existing[entryIndex];
  const targetPallet = (entry.pallets || []).find((p) => p.id === palletId);
  const updatedPallets = (entry.pallets || []).filter((p) => p.id !== palletId);

  const removedUnits = targetPallet?.receivedBatteries || targetPallet?.invoicedBatteries || 0;
  const removedGrossKg = targetPallet?.grossWeightKg || 0;
  const removedNetKg = targetPallet?.netWeightKg || 0;

  const updatedEntry: CFSLedgerEntry = {
    ...entry,
    pallets: updatedPallets,
    invoicedPallets: Math.max(0, (entry.invoicedPallets || 0) - 1),
    actualReceivedPallets: Math.max(0, (entry.actualReceivedPallets || 0) - 1),
    invoicedBatteries: Math.max(0, (entry.invoicedBatteries || 0) - removedUnits),
    actualReceivedBatteries: Math.max(0, (entry.actualReceivedBatteries || 0) - removedUnits),
    invoicedGrossWeightKg: Math.max(0, toExactWeight((entry.invoicedGrossWeightKg || 0) - removedGrossKg)),
    invoicedNetWeightKg: entry.invoicedNetWeightKg !== undefined ? Math.max(0, toExactWeight(entry.invoicedNetWeightKg - removedNetKg)) : undefined,
    actualGrossWeightKg: entry.actualGrossWeightKg !== undefined ? Math.max(0, toExactWeight(entry.actualGrossWeightKg - removedGrossKg)) : undefined,
    actualNetWeightKg: entry.actualNetWeightKg !== undefined ? Math.max(0, toExactWeight(entry.actualNetWeightKg - removedNetKg)) : undefined,
    updatedAt: new Date().toISOString()
  };

  const recomputed = recomputeCFSDerivedFields(updatedEntry);
  existing[entryIndex] = recomputed;
  saveCFSLedgerEntries(existing);
  syncEntryToCloud(recomputed);
  return recomputed;
}

/**
 * Deletes multiple pallets across entries
 */
export function deletePalletsFromCFS(palletIds: string[]): void {
  const palletIdSet = new Set(palletIds);
  const existing = getCFSLedgerEntries();

  const updatedList = existing.map((entry) => {
    const hasPalletsToRemove = (entry.pallets || []).some((p) => palletIdSet.has(p.id));
    if (!hasPalletsToRemove) return entry;

    let removedPalletsCount = 0;
    let removedUnits = 0;
    let removedGrossKg = 0;
    let removedNetKg = 0;

    const remainingPallets = (entry.pallets || []).filter((p) => {
      if (palletIdSet.has(p.id)) {
        removedPalletsCount++;
        removedUnits += p.receivedBatteries || p.invoicedBatteries || 0;
        removedGrossKg += p.grossWeightKg || 0;
        removedNetKg += p.netWeightKg || 0;
        return false;
      }
      return true;
    });

    const updatedEntry: CFSLedgerEntry = {
      ...entry,
      pallets: remainingPallets,
      invoicedPallets: Math.max(0, (entry.invoicedPallets || 0) - removedPalletsCount),
      actualReceivedPallets: Math.max(0, (entry.actualReceivedPallets || 0) - removedPalletsCount),
      invoicedBatteries: Math.max(0, (entry.invoicedBatteries || 0) - removedUnits),
      actualReceivedBatteries: Math.max(0, (entry.actualReceivedBatteries || 0) - removedUnits),
      invoicedGrossWeightKg: Math.max(0, toExactWeight((entry.invoicedGrossWeightKg || 0) - removedGrossKg)),
      invoicedNetWeightKg: entry.invoicedNetWeightKg !== undefined ? Math.max(0, toExactWeight(entry.invoicedNetWeightKg - removedNetKg)) : undefined,
      actualGrossWeightKg: entry.actualGrossWeightKg !== undefined ? Math.max(0, toExactWeight(entry.actualGrossWeightKg - removedGrossKg)) : undefined,
      actualNetWeightKg: entry.actualNetWeightKg !== undefined ? Math.max(0, toExactWeight(entry.actualNetWeightKg - removedNetKg)) : undefined,
      updatedAt: new Date().toISOString()
    };

    return recomputeCFSDerivedFields(updatedEntry);
  });

  saveCFSLedgerEntries(updatedList);
  updatedList.forEach((e) => syncEntryToCloud(e));
}

/**
 * Auto-populates CFS Ledger entries from an extracted shipment JSON (Zero Manual Entry).
 * Splits multi-invoice shipments into invoice-level ledger rows while preserving pallet units.
 */
export function ingestShipmentToLedger(shipment: ExtractedShipmentJSON): CFSLedgerEntry[] {
  if (!shipment) return [];

  const customer = (shipment.consigneeName || 'Consignee').split('\n')[0].trim();
  const exporter = (shipment.shipperName || 'Shipper').split('\n')[0].trim();
  const pod = shipment.portOfDischarge || shipment.placeOfDelivery || '';
  const now = new Date();
  const todayFormatted = formatToDDMMYYYY(now);
  const currentMonth = getMonthFromDate(now);

  const pallets = shipment.pallets || [];

  // Group pallets by invoiceNumber if available, or bundle all under primary invoice
  const invoiceGroups = new Map<string, PalletItem[]>();

  if (pallets.length > 0) {
    pallets.forEach((p) => {
      const inv = p.invoiceNumber?.trim() || shipment.invoiceNumbers?.[0]?.trim() || 'INVOICE-1';
      if (!invoiceGroups.has(inv)) {
        invoiceGroups.set(inv, []);
      }
      invoiceGroups.get(inv)!.push(p);
    });
  } else if (shipment.invoiceNumbers && shipment.invoiceNumbers.length > 0) {
    shipment.invoiceNumbers.forEach((inv) => {
      invoiceGroups.set(inv.trim(), []);
    });
  } else {
    invoiceGroups.set(shipment.invoiceNumbers?.[0]?.trim() || 'INVOICE-1', []);
  }

  const existingEntries = getCFSLedgerEntries();
  const newlyCreated: CFSLedgerEntry[] = [];

  invoiceGroups.forEach((groupPallets, invoiceNo) => {
    const existing = existingEntries.find((e) => e.customInvoiceNo.trim().toUpperCase() === invoiceNo.trim().toUpperCase());

    const invoicedPallets = groupPallets.length > 0 ? groupPallets.length : (shipment.totalPallets || 1);
    const invoicedBatteries = groupPallets.length > 0
      ? groupPallets.reduce((sum, p) => sum + (p.boxCount || 0), 0)
      : (shipment.totalBoxes || 0);
    const invoicedGrossKg = groupPallets.length > 0
      ? toExactWeight(groupPallets.reduce((sum, p) => sum + (p.grossWeightKg || 0), 0))
      : toExactWeight(shipment.grossWeightKg || 0);
    const invoicedNetKg = groupPallets.length > 0
      ? toExactWeight(groupPallets.reduce((sum, p) => sum + (p.netWeightKg || 0), 0))
      : toExactWeight(shipment.netWeightKg || 0);

    const palletUnits: PalletStockUnit[] = groupPallets.map((p, idx) => ({
      id: `plt-${invoiceNo}-${p.palletNumber || idx + 1}-${Date.now()}`,
      palletNumber: p.palletNumber || idx + 1,
      model: p.modelCode || 'STANDARD',
      brand: p.brand || shipment.brandName || '',
      invoicedBatteries: p.boxCount || 0,
      receivedBatteries: p.boxCount || 0, // Defaults to 100% received on upload
      remainingUnits: p.boxCount || 0,
      netWeightKg: toExactWeight(p.netWeightKg || 0),
      grossWeightKg: toExactWeight(p.grossWeightKg || 0),
      status: 'IN_WAREHOUSE' as const,
      invoiceNumber: invoiceNo
    }));

    if (existing) {
      // Idempotent re-upload protection: preserve confirmed physical gate-in, truck, and dispatch progress
      const preservedPallets = palletUnits.map((newUnit) => {
        const found = (existing.pallets || []).find(
          (ep) => String(ep.palletNumber).trim() === String(newUnit.palletNumber).trim()
        );
        if (found) {
          return {
            ...newUnit,
            receivedBatteries: found.receivedBatteries !== undefined ? found.receivedBatteries : newUnit.receivedBatteries,
            status: found.status || newUnit.status,
            containerNo: found.containerNo || newUnit.containerNo,
            stuffedDate: found.stuffedDate || newUnit.stuffedDate
          };
        }
        return newUnit;
      });

      const merged: CFSLedgerEntry = recomputeCFSDerivedFields({
        ...existing,
        customer: existing.customer || customer,
        exporterShipper: existing.exporterShipper || exporter,
        pod: existing.pod || pod,
        invoicedPallets: existing.invoicedPallets || invoicedPallets,
        invoicedBatteries: existing.invoicedBatteries || invoicedBatteries,
        invoicedGrossWeightKg: existing.invoicedGrossWeightKg || invoicedGrossKg,
        actualReceivedPallets: existing.actualReceivedPallets !== undefined ? existing.actualReceivedPallets : invoicedPallets,
        actualReceivedBatteries: existing.actualReceivedBatteries !== undefined ? existing.actualReceivedBatteries : invoicedBatteries,
        actualStuffedPallets: existing.actualStuffedPallets || 0,
        actualStuffedBatteries: existing.actualStuffedBatteries || 0,
        cartingInDate: existing.cartingInDate || todayFormatted,
        vehicleNo: existing.vehicleNo || '',
        lastPltRecdDate: existing.lastPltRecdDate || todayFormatted,
        secondVehicleDate: existing.secondVehicleDate || '',
        secondVehicleNo: existing.secondVehicleNo || '',
        shippingBillNo: existing.shippingBillNo || shipment.shippingBillNumbers || '',
        shippingBillDate: existing.shippingBillDate || '',
        containerNo: existing.containerNo || shipment.containerNumber || '',
        sealNo: existing.sealNo || shipment.sealNumber || '',
        stuffingDate: existing.stuffingDate || '',
        pickupDate: existing.pickupDate || '',
        portGateInDate: existing.portGateInDate || '',
        pallets: preservedPallets.length > 0 ? preservedPallets : (existing.pallets || []),
        sourceShipmentJson: shipment
      });
      newlyCreated.push(merged);
    } else {
      const entry: CFSLedgerEntry = recomputeCFSDerivedFields({
        id: `cfs-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        createdAt: now.toISOString(),
        month: currentMonth,
        customer,
        exporterShipper: exporter,
        customInvoiceNo: invoiceNo,
        pod,
        invoicedPallets,
        invoicedBatteries,
        invoicedGrossWeightKg: invoicedGrossKg,
        invoicedNetWeightKg: invoicedNetKg,
        actualGrossWeightKg: invoicedGrossKg,
        actualNetWeightKg: invoicedNetKg,
        actualReceivedPallets: invoicedPallets, // Defaults to 100% received on upload
        actualReceivedBatteries: invoicedBatteries,
        shortfallPallets: 0,
        shortfallBatteries: 0,
        receiptMode: 'RECEIVED_FULL',
        shortfalls: [],
        shortFillLinks: [],
        dgCreated: false,
        blCreated: false,
        cartingInDate: todayFormatted,
        vehicleNo: '',
        lastPltRecdDate: todayFormatted,
        secondVehicleDate: '',
        secondVehicleNo: '',
        gateInStatus: '1',
        actualStuffedPallets: 0,
        actualStuffedBatteries: 0,
        balancePallets: invoicedPallets,
        balanceBatteries: invoicedBatteries,
        shippingBillNo: shipment.shippingBillNumbers || '',
        shippingBillDate: '',
        containerNo: shipment.containerNumber || '',
        sealNo: shipment.sealNumber || '',
        stuffingDate: '',
        pickupDate: '',
        portGateInDate: '',
        daysInCFS: 0,
        remarks: 'IN CFS - READY',
        pallets: palletUnits,
        sourceShipmentJson: shipment
      });
      newlyCreated.push(entry);
    }
  });

  // Save all to localStorage
  newlyCreated.forEach((e) => addOrUpdateCFSEntry(e));
  return newlyCreated;
}

/**
 * Confirms 100% Gate-In for a specific ledger entry in 1-click
 */
export function confirmFullGateIn(entryId: string): CFSLedgerEntry | null {
  const existing = getCFSLedgerEntries();
  const entry = existing.find((e) => e.id === entryId);
  if (!entry) return null;

  const today = formatToDDMMYYYY(new Date());
  const srcPltMap = new Map<string, { grossWeightKg: number; netWeightKg: number }>();
  (entry.sourceShipmentJson?.pallets || []).forEach((sp) => {
    const k = cleanPalletNumber(sp.palletNumber).toUpperCase();
    if (k && (sp.grossWeightKg || 0) > 0) {
      srcPltMap.set(k, {
        grossWeightKg: toExactWeight(sp.grossWeightKg),
        netWeightKg: toExactWeight(sp.netWeightKg || 0)
      });
    }
  });
  const updatedPallets = (entry.pallets || []).map((p) => {
    const src = srcPltMap.get(cleanPalletNumber(p.palletNumber).toUpperCase());
    const restoredGross = p.grossWeightKg > 0 ? p.grossWeightKg : (p.invoicedGrossWeightKg || src?.grossWeightKg || p.grossWeightKg);
    const restoredNet = p.netWeightKg > 0 ? p.netWeightKg : (p.invoicedNetWeightKg || src?.netWeightKg || p.netWeightKg);
    return {
      ...p,
      receivedBatteries: p.invoicedBatteries,
      grossWeightKg: toExactWeight(restoredGross),
      netWeightKg: toExactWeight(restoredNet),
      status: 'IN_WAREHOUSE' as const
    };
  });

  const updated = recomputeCFSDerivedFields({
    ...entry,
    actualReceivedPallets: entry.invoicedPallets,
    actualReceivedBatteries: entry.invoicedBatteries,
    shortfallPallets: 0,
    shortfallBatteries: 0,
    lastPltRecdDate: today,
    pallets: updatedPallets
  });

  addOrUpdateCFSEntry(updated);
  logAppActivity({
    category: 'WAREHOUSE',
    action: 'Confirmed Full Gate-In',
    summary: `Confirmed 100% gate-in for invoice ${updated.customInvoiceNo}`,
    invoiceNo: updated.customInvoiceNo,
    customer: updated.customer,
    details: { pallets: updated.actualReceivedPallets, units: updated.actualReceivedBatteries }
  });
  return updated;
}

/**
 * Updates an individual pallet's received battery quantity in the warehouse
 */
export function updatePalletReceivedQuantity(entryId: string, palletId: string, receivedQty: number): CFSLedgerEntry | null {
  const existing = getCFSLedgerEntries();
  const entry = existing.find((e) => e.id === entryId);
  if (!entry) return null;

  const validQty = Math.max(0, Number(receivedQty) || 0);
  const updatedPallets = (entry.pallets || []).map((p) => {
    if (p.id === palletId) {
      const refGross = p.grossWeightKg > 0 ? p.grossWeightKg : (p.invoicedGrossWeightKg || 0);
      const refNet = p.netWeightKg > 0 ? p.netWeightKg : (p.invoicedNetWeightKg || 0);
      const baseUnits = (p.grossWeightKg > 0 ? p.receivedBatteries : p.invoicedBatteries) || p.invoicedBatteries || p.receivedBatteries || 0;
      const scaled = baseUnits > 0 && baseUnits !== validQty
        ? scalePalletWeightsKeepingTare(refGross, refNet, baseUnits, validQty)
        : { grossWeightKg: toExactWeight(refGross), netWeightKg: toExactWeight(refNet) };
      return {
        ...p,
        receivedBatteries: validQty,
        remainingUnits: validQty,
        grossWeightKg: scaled.grossWeightKg,
        netWeightKg: scaled.netWeightKg,
        status: validQty > 0 ? ('IN_WAREHOUSE' as const) : ('PENDING_GATE_IN' as const)
      };
    }
    return p;
  });

  const totalRecBatteries = updatedPallets.reduce((sum, p) => sum + (p.receivedBatteries || 0), 0);
  const totalRecPallets = updatedPallets.filter((p) => (p.receivedBatteries || 0) > 0).length;

  const today = formatToDDMMYYYY(new Date());
  const updated = recomputeCFSDerivedFields({
    ...entry,
    actualReceivedPallets: totalRecPallets,
    actualReceivedBatteries: totalRecBatteries,
    lastPltRecdDate: totalRecPallets === entry.invoicedPallets ? today : entry.lastPltRecdDate,
    pallets: updatedPallets
  });

  addOrUpdateCFSEntry(updated);
  logAppActivity({
    category: 'WAREHOUSE',
    action: 'Updated Pallet Receipt Qty',
    summary: `Updated received quantity for invoice ${updated.customInvoiceNo}`,
    invoiceNo: updated.customInvoiceNo,
    customer: updated.customer,
    details: { pallets: updated.actualReceivedPallets, units: updated.actualReceivedBatteries }
  });
  return updated;
}

/**
 * Container Stuffing & Stock-Out Dispatch Execution:
 * Marks selected pallets as STUFFED_DISPATCHED, deducts from Balance Qty,
 * increments Actual Stuffed Qty, and stamps Container, Seal, Shipping Bill details.
 */
export function confirmStuffingDispatch(
  selectedPalletIds: string[],
  dispatchDetails: {
    containerNo: string;
    sealNo: string;
    shippingBillNo?: string;
    shippingBillDate?: string;
    stuffingDate?: string;
    pickupDate?: string;
    portGateInDate?: string;
    vehicleNo?: string;
  },
  palletUnitMap?: Record<string, number>
): { updatedEntries: CFSLedgerEntry[]; stuffedCount: number } {
  if (selectedPalletIds.length === 0) return { updatedEntries: [], stuffedCount: 0 };

  const existing = getCFSLedgerEntries();
  const selectedSet = new Set(selectedPalletIds);
  const affectedEntries: CFSLedgerEntry[] = [];
  let totalStuffedCount = 0;
  let totalStuffedBatteriesCount = 0;
  const dispatchedInvoicesList: string[] = [];
  const dispatchedCustomersList: string[] = [];

  const today = formatToDDMMYYYY(new Date());

  const updatedEntries = existing.map((entry) => {
    const entryHasPallets = (entry.pallets || []).some((p) => selectedSet.has(p.id));
    if (!entryHasPallets) return entry;

    let newlyStuffedPallets = 0;
    let newlyStuffedBatteries = 0;

    const updatedPallets: PalletStockUnit[] = [];

    (entry.pallets || []).forEach((p, pIdx) => {
      if (selectedSet.has(p.id) && p.status === 'IN_WAREHOUSE' && (p.receivedBatteries ?? 0) > 0) {
        const availableUnits = p.receivedBatteries ?? 0;
        const requestedUnits = palletUnitMap?.[p.id] ?? p.allocatedUnits ?? availableUnits;
        const unitsToDispatch = Math.min(availableUnits, Math.max(0, requestedUnits));
        const isFullDispatch = unitsToDispatch >= availableUnits;

        if (isFullDispatch) {
          newlyStuffedPallets += 1;
          newlyStuffedBatteries += availableUnits;
          updatedPallets.push({
            ...p,
            status: 'STUFFED_DISPATCHED' as const,
            containerNo: dispatchDetails.containerNo,
            stuffedDate: dispatchDetails.stuffingDate || today,
            allocatedUnits: undefined
          });
        } else {
          // Partial unit dispatch:
          // 1. Mark dispatched slice as STUFFED_DISPATCHED (pendingUnits stays once on remaining floor row)
          const ratioDispatched = availableUnits > 0 ? unitsToDispatch / availableUnits : 1;
          const ratioRemaining = availableUnits > 0 ? (availableUnits - unitsToDispatch) / availableUnits : 0;
          const remainingUnits = availableUnits - unitsToDispatch;

          newlyStuffedPallets += 1;
          newlyStuffedBatteries += unitsToDispatch;

          updatedPallets.push({
            ...p,
            receivedBatteries: unitsToDispatch,
            invoicedBatteries: unitsToDispatch,
            pendingUnits: 0,
            grossWeightKg: toExactWeight((p.grossWeightKg || 0) * ratioDispatched),
            netWeightKg: p.netWeightKg !== undefined ? toExactWeight(p.netWeightKg * ratioDispatched) : 0,
            status: 'STUFFED_DISPATCHED' as const,
            containerNo: dispatchDetails.containerNo,
            stuffedDate: dispatchDetails.stuffingDate || today,
            allocatedUnits: undefined
          });

          // 2. Spawn remaining units into Floor Stock
          updatedPallets.push({
            ...p,
            id: `${p.id}_floor_${Date.now()}_${pIdx}`,
            palletNumber: p.palletNumber,
            parentPalletNumber: p.palletNumber,
            isFloorStock: true,
            receivedBatteries: remainingUnits,
            invoicedBatteries: remainingUnits,
            pendingUnits: p.pendingUnits || 0,
            grossWeightKg: toExactWeight((p.grossWeightKg || 0) * ratioRemaining),
            netWeightKg: p.netWeightKg !== undefined ? toExactWeight(p.netWeightKg * ratioRemaining) : 0,
            status: 'IN_WAREHOUSE' as const,
            allocatedUnits: undefined
          });
        }
      } else {
        updatedPallets.push(p);
      }
    });

    totalStuffedCount += newlyStuffedPallets > 0 ? newlyStuffedPallets : 1;

    const updated = recomputeCFSDerivedFields({
      ...entry,
      updatedAt: new Date().toISOString(),
      dispatchedAt: new Date().toISOString(),
      actualStuffedPallets: (entry.actualStuffedPallets || 0) + newlyStuffedPallets,
      actualStuffedBatteries: (entry.actualStuffedBatteries || 0) + newlyStuffedBatteries,
      containerNo: dispatchDetails.containerNo || entry.containerNo,
      sealNo: dispatchDetails.sealNo || entry.sealNo,
      shippingBillNo: dispatchDetails.shippingBillNo || entry.shippingBillNo,
      shippingBillDate: dispatchDetails.shippingBillDate || entry.shippingBillDate,
      stuffingDate: dispatchDetails.stuffingDate || entry.stuffingDate || today,
      pickupDate: dispatchDetails.pickupDate || entry.pickupDate,
      portGateInDate: dispatchDetails.portGateInDate || entry.portGateInDate,
      pallets: updatedPallets
    });

    if (newlyStuffedPallets > 0 || newlyStuffedBatteries > 0) {
      totalStuffedBatteriesCount += newlyStuffedBatteries;
      if (entry.customInvoiceNo && !dispatchedInvoicesList.includes(entry.customInvoiceNo)) {
        dispatchedInvoicesList.push(entry.customInvoiceNo);
      }
      if (entry.customer && !dispatchedCustomersList.includes(entry.customer)) {
        dispatchedCustomersList.push(entry.customer);
      }

      const grossKg = toExactWeight(
        updatedPallets
          .filter((p) => p.status === 'STUFFED_DISPATCHED' && p.containerNo === dispatchDetails.containerNo)
          .reduce((s, p) => s + (p.grossWeightKg || 0), 0)
      );

      recordMovementLog({
        sourceLedgerId: entry.id,
        receivedDate: entry.cartingInDate || entry.truckReportingDate || entry.lastPltRecdDate || today,
        dispatchedDate: dispatchDetails.stuffingDate || today,
        status: updated.balancePallets === 0 ? 'DISPATCHED' : 'PARTIAL_DISPATCHED',
        movementDate: dispatchDetails.stuffingDate || today,
        direction: 'STOCK_OUT',
        customer: entry.customer,
        customInvoiceNo: entry.customInvoiceNo,
        modelDescription: (entry.pallets || []).map((p) => p.model).filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ') || '-',
        pallets: newlyStuffedPallets,
        batteries: newlyStuffedBatteries,
        grossWeightKg: grossKg,
        containerNo: dispatchDetails.containerNo,
        sealNo: dispatchDetails.sealNo,
        shippingBillNo: dispatchDetails.shippingBillNo || entry.shippingBillNo,
        shippingBillDate: dispatchDetails.shippingBillDate || entry.shippingBillDate,
        vehicleNo: dispatchDetails.vehicleNo || entry.vehicleNo,
        remainingBalancePallets: updated.balancePallets,
        remainingBalanceBatteries: updated.balanceBatteries,
        remarks: (() => {
          const isUnitMode = Boolean(palletUnitMap && Object.keys(palletUnitMap).length > 0);
          const hasFloorStockSpawned = updatedPallets.some((p) => p.isFloorStock && p.status === 'IN_WAREHOUSE');
          if (isUnitMode || hasFloorStockSpawned) {
            return `Units Mode Dispatch: ${newlyStuffedBatteries} units loaded into Cont: ${dispatchDetails.containerNo} (balance loose in Floor Stock)`;
          }
          return updated.balancePallets === 0 ? 'Full Dispatch (Stock-Out)' : 'PARTIAL / BALANCE IN CFS';
        })()
      }, { suppressAppActivity: true });
    }

    affectedEntries.push(updated);
    return updated;
  });

  // Closed-loop shortfall lifecycle fulfillment:
  // If any newly dispatched entry arrived as a SHORT_FILL, mark the corresponding prior shortfall as FULFILLED
  affectedEntries.forEach((entry) => {
    if (entry.shortFillLinks && entry.shortFillLinks.length > 0) {
      entry.shortFillLinks.forEach((link) => {
        const priorIdx = updatedEntries.findIndex(
          (e) => (link.priorShortfallLedgerId && e.id === link.priorShortfallLedgerId) ||
                 (e.customInvoiceNo && e.customInvoiceNo.trim().toUpperCase() === link.priorShortfallInvoiceNo.trim().toUpperCase())
        );

        if (priorIdx !== -1) {
          const prior = updatedEntries[priorIdx];
          const updatedShortfalls = (prior.shortfalls || []).map((sf) => {
            const matchesPallet = !link.palletNumber || String(sf.palletNumber).trim() === String(link.palletNumber).trim();
            if (matchesPallet) {
              const updatedLinks = (sf.linkedShortFills || []).map((lsf) => {
                if (lsf.shortFillInvoiceNo.trim().toUpperCase() === entry.customInvoiceNo.trim().toUpperCase()) {
                  return {
                    ...lsf,
                    dispatched: true,
                    dispatchedDate: dispatchDetails.stuffingDate || today,
                    dispatchContainerNo: dispatchDetails.containerNo
                  };
                }
                return lsf;
              });

              return {
                ...sf,
                status: 'FULFILLED' as const,
                fulfilledDate: dispatchDetails.stuffingDate || today,
                fulfilledMonth: entry.month || today,
                fulfilledContainerNo: dispatchDetails.containerNo,
                linkedShortFills: updatedLinks
              };
            }
            return sf;
          });

          const priorUpdated = {
            ...prior,
            shortfalls: updatedShortfalls,
            updatedAt: new Date().toISOString()
          };
          updatedEntries[priorIdx] = priorUpdated;
          if (!affectedEntries.some((e) => e.id === priorUpdated.id)) {
            affectedEntries.push(priorUpdated);
          }
        }
      });
    }
  });

  saveCFSLedgerEntries(updatedEntries);
  affectedEntries.forEach((e) => syncEntryToCloud(e));
  logConsolidatedDispatchActivity(
    dispatchedInvoicesList,
    dispatchedCustomersList,
    totalStuffedCount,
    totalStuffedBatteriesCount,
    dispatchDetails
  );
  return { updatedEntries: affectedEntries, stuffedCount: totalStuffedCount };
}

/**
 * Floor Stock & Loose Units Query:
 * Extracts all loose / residual units that spawned from partial dispatches
 * or split pallets that remain IN_WAREHOUSE.
 */
export function getFloorStockItems(customEntries?: CFSLedgerEntry[]): FloorStockItem[] {
  const entries = customEntries || getCFSLedgerEntries();
  const items: FloorStockItem[] = [];

  entries.forEach((e) => {
    (e.pallets || []).forEach((p) => {
      const isLoose = Boolean(p.isFloorStock) || (p.status === 'IN_WAREHOUSE' && p.parentPalletNumber !== undefined);
      if (isLoose && p.status !== 'STUFFED_DISPATCHED') {
        const looseUnits = p.receivedBatteries || p.invoicedBatteries || 0;
        if (looseUnits > 0) {
          items.push({
            id: p.id,
            entryId: e.id,
            invoiceNo: e.customInvoiceNo,
            invoiceDate: e.invoiceDate || formatToDDMMYYYY(e.createdAt),
            customer: e.customer || 'Consignee',
            pod: e.pod || '',
            palletNumber: p.palletNumber,
            parentPalletNumber: p.parentPalletNumber,
            model: p.model,
            brand: p.brand || '',
            looseUnits,
            invoicedUnits: p.invoicedBatteries || looseUnits,
            grossWeightKg: p.grossWeightKg || 0,
            netWeightKg: p.netWeightKg || 0,
            landedDate: e.cartingInDate || e.truckReportingDate || e.invoiceDate || formatToDDMMYYYY(e.createdAt),
            isFloorStock: true,
            pallet: p
          });
        }
      }
    });
  });

  return items;
}

/**
 * Live Two-Way Stage-2 Field Sync:
 * Synchronizes Shipping Bill No, Shipping Bill Date, Container No, and Seal No
 * edited in the Workspace into matching CFS Ledger rows.
 */
export function syncStage2FieldsToLedger(shipment: ExtractedShipmentJSON): void {
  if (!shipment) return;
  const existing = getCFSLedgerEntries();
  if (existing.length === 0) return;

  const invoiceSet = new Set((shipment.invoiceNumbers || []).map((i) => i.trim().toUpperCase()));
  const containerNo = shipment.containerNumber?.trim() || '';
  const sealNo = shipment.sealNumber?.trim() || '';
  const shippingBillNo = shipment.shippingBillNumbers?.trim() || '';
  const shippingBillDate = shipment.shippingBillDate?.trim() || shipment.invoiceDates?.[0]?.trim() || '';
  const stuffingDate = shipment.stuffingDate?.trim() || '';
  const portGateInDate = shipment.portGateInDate?.trim() || '';
  const vehicleNo = shipment.dispatchVehicleNo?.trim() || '';

  let hasChanged = false;

  const updatedEntries = existing.map((entry) => {
    const matchesInvoice = invoiceSet.has(entry.customInvoiceNo.trim().toUpperCase());
    const matchesContainer = Boolean(containerNo && entry.containerNo && entry.containerNo.trim().toUpperCase() === containerNo.toUpperCase());

    if (matchesInvoice || matchesContainer) {
      hasChanged = true;
      return recomputeCFSDerivedFields({
        ...entry,
        shippingBillNo: shippingBillNo || entry.shippingBillNo,
        shippingBillDate: shippingBillDate || entry.shippingBillDate,
        stuffingDate: stuffingDate || entry.stuffingDate,
        portGateInDate: portGateInDate || entry.portGateInDate,
        vehicleNo: vehicleNo || entry.vehicleNo,
        containerNo: containerNo || entry.containerNo,
        sealNo: sealNo || entry.sealNo
      });
    }
    return entry;
  });

  if (hasChanged) {
    saveCFSLedgerEntries(updatedEntries);
    updatedEntries.forEach((entry) => {
      const matchesInvoice = invoiceSet.has(entry.customInvoiceNo.trim().toUpperCase());
      const matchesContainer = Boolean(containerNo && entry.containerNo && entry.containerNo.trim().toUpperCase() === containerNo.toUpperCase());
      if (matchesInvoice || matchesContainer) {
        syncEntryToCloud(entry);
      }
    });
  }
}

/**
 * Computes live operational warnings grouped by Customer (Consignee):
 * - STOCK-OUT / DEPLETED (Crimson): Balance pallets === 0
 * - FACTORY SHORTFALL (Rose/Red): Shortfall pallets > 0 or shortfall batteries > 0
 * - LOW-STOCK / PARTIAL CONTAINER (Amber): Balance pallets 1 to 21 (< 1 x 20' GP load)
 * - OK (Emerald): Balance pallets >= 22 with zero shortfall
 */
export function getCustomerStockSummaries(entries: CFSLedgerEntry[]): CustomerStockSummary[] {
  const map = new Map<string, CFSLedgerEntry[]>();

  entries.forEach((e) => {
    const cust = e.customer?.trim() || 'UNKNOWN';
    if (!map.has(cust)) {
      map.set(cust, []);
    }
    map.get(cust)!.push(e);
  });

  const summaries: CustomerStockSummary[] = [];

  map.forEach((customerEntries, customer) => {
    const totalInvoicedPallets = customerEntries.reduce((s, e) => s + (e.invoicedPallets || 0), 0);
    const totalReceivedPallets = customerEntries.reduce((s, e) => s + (e.actualReceivedPallets || 0), 0);
    const totalShortfallPallets = customerEntries.reduce((s, e) => s + (e.shortfallPallets || 0), 0);
    const totalShortfallBatteries = customerEntries.reduce((s, e) => s + (e.shortfallBatteries || 0), 0);
    const totalStuffedPallets = customerEntries.reduce((s, e) => s + (e.actualStuffedPallets || 0), 0);
    const totalBalancePallets = customerEntries.reduce((s, e) => s + (e.balancePallets || 0), 0);
    const totalBalanceBatteries = customerEntries.reduce((s, e) => s + (e.balanceBatteries || 0), 0);
    const totalBalanceGrossWeightKg = customerEntries.reduce((s, e) => {
      // Sum actual floor pallets if available
      const floorPallets = (e.pallets || []).filter((p) => p.status === 'IN_WAREHOUSE');
      if (floorPallets.length > 0) {
        return s + floorPallets.reduce((ps, p) => ps + (p.grossWeightKg || 0), 0);
      }
      const weightBase = e.actualGrossWeightKg || e.invoicedGrossWeightKg || 0;
      const ratio = e.invoicedPallets > 0 ? (e.balancePallets || 0) / e.invoicedPallets : 0;
      return s + weightBase * ratio;
    }, 0);

    const gpSpecs = CONTAINER_SPECS['20GP'];
    const required20GPContainers = Math.max(
      Math.ceil(totalBalancePallets / gpSpecs.maxPallets),
      Math.ceil(totalBalanceGrossWeightKg / gpSpecs.maxPayloadKg)
    );

    let alertType: CustomerStockAlert = 'OK';
    let alertMessage = 'Stock healthy (Ready for 20\' GP dispatch)';

    if (totalBalancePallets === 0) {
      alertType = 'STOCK_OUT';
      alertMessage = 'CFS floor inventory depleted (0 pallets available)';
    } else if (totalShortfallPallets > 0 || totalShortfallBatteries > 0) {
      alertType = 'FACTORY_SHORTFALL';
      alertMessage = `Factory shortfall: ${totalShortfallPallets} pallets (${totalShortfallBatteries} batteries) pending receipt`;
    } else if (totalBalancePallets < gpSpecs.maxPallets) {
      alertType = 'LOW_STOCK';
      alertMessage = `Low stock: ${totalBalancePallets}/${gpSpecs.maxPallets} pallets (Partial container; cannot fill full 20' GP)`;
    }

    summaries.push({
      customer,
      totalInvoicedPallets,
      totalReceivedPallets,
      totalShortfallPallets,
      totalShortfallBatteries,
      totalStuffedPallets,
      totalBalancePallets,
      totalBalanceBatteries,
      totalBalanceGrossWeightKg: toExactWeight(totalBalanceGrossWeightKg),
      required20GPContainers,
      alertType,
      alertMessage
    });
  });

  return summaries;
}

/**
 * Builds a unified ExtractedShipmentJSON from selected warehouse stock pallets,
 * runs autoAllocate20GPContainers, and prepares clean truth JSON for DG/BL generation.
 */
export function buildShipmentFromStockPallets(
  selectedPallets: PalletStockUnit[],
  customerName: string,
  destinationPort?: string,
  exporterShipper?: string,
  palletUnitMap?: Record<string, number>
): ExtractedShipmentJSON {
  // Never build shipment cargo from 0-unit Not Received / Pending Gate-In pallets
  const dispatchablePallets = selectedPallets.filter(
    (p) => p.status !== 'PENDING_GATE_IN' && p.status !== 'STUFFED_DISPATCHED' && (p.receivedBatteries ?? p.invoicedBatteries ?? 0) > 0
  );

  const selectedPalletUnits: Record<string, number> = {};
  dispatchablePallets.forEach((p) => {
    const custom = palletUnitMap?.[p.id];
    if (custom !== undefined && custom > 0) {
      selectedPalletUnits[p.id] = custom;
    } else if (p.allocatedUnits !== undefined && p.allocatedUnits > 0) {
      selectedPalletUnits[p.id] = p.allocatedUnits;
    }
  });

  const palletItems: PalletItem[] = dispatchablePallets.map((p, idx) => {
    const fullUnits = p.receivedBatteries ?? p.invoicedBatteries ?? 0;
    const custom = palletUnitMap?.[p.id];
    const actualUnits = custom !== undefined && custom > 0
      ? Math.min(fullUnits, custom)
      : (p.allocatedUnits !== undefined && p.allocatedUnits > 0 ? Math.min(fullUnits, p.allocatedUnits) : fullUnits);
    const ratio = fullUnits > 0 ? actualUnits / fullUnits : 1;
    const grossKg = toExactWeight((p.grossWeightKg || 0) * ratio);
    const netKg = p.netWeightKg ? toExactWeight(p.netWeightKg * ratio) : 0;

    return {
      id: p.id,
      palletNumber: String(p.palletNumber || idx + 1),
      modelCode: p.model || 'STANDARD',
      brand: p.brand || '',
      invoiceNumber: p.invoiceNumber || '',
      boxCount: actualUnits,
      grossWeightKg: grossKg,
      netWeightKg: netKg,
      mergedTransfers: p.mergedTransfers && p.mergedTransfers.length > 0 ? p.mergedTransfers : undefined,
      sourceFile: 'CFS_WAREHOUSE'
    };
  });

  const totalPallets = palletItems.length;
  const totalBoxes = palletItems.reduce((s, p) => s + (p.boxCount || 0), 0);
  const grossWeightKg = toExactWeight(palletItems.reduce((s, p) => s + (p.grossWeightKg || 0), 0));
  const netWeightKg = toExactWeight(palletItems.reduce((s, p) => s + (p.netWeightKg || 0), 0));

  const uniqueInvoices: string[] = Array.from(new Set(palletItems.map((p) => p.invoiceNumber).filter((inv): inv is string => Boolean(inv))));
  const primaryInvoice = uniqueInvoices[0] || 'DISPATCH-1';

  // Retrieve source ledger metadata if available
  const ledgerEntries = getCFSLedgerEntries();
  const matchedEntries = ledgerEntries.filter((e) =>
    uniqueInvoices.some((inv) => inv.toUpperCase() === e.customInvoiceNo?.trim().toUpperCase())
  );
  const firstEntry = matchedEntries[0];
  const src =
    (firstEntry?.finalInvoiceUploaded && firstEntry?.finalInvoice?.sourceShipmentJson)
      ? firstEntry.finalInvoice.sourceShipmentJson
      : firstEntry?.sourceShipmentJson;

  const matchedSbLines: string[] = [];
  matchedEntries.forEach((entry) => {
    if (entry.shippingBillNo) {
      const dt = entry.shippingBillDate ? ` DT. ${entry.shippingBillDate}` : '';
      matchedSbLines.push(`SB NO. ${entry.shippingBillNo}${dt}`);
    }
  });
  const shippingBillNumbers = Array.from(new Set(matchedSbLines)).join('\n');

  const palletRanges = synthesizePalletRanges(palletItems);
  // Prefer extracted Marks & Nos header (e.g. "EINT/ OMAN") across linked invoices; fall back to [customerName, destinationPort].
  const extractedMarkHeaderLines: string[] = [];
  const seenMarkLine = new Set<string>();
  matchedEntries.forEach((entry) => {
    const entrySrc =
      entry.finalInvoiceUploaded && entry.finalInvoice?.sourceShipmentJson
        ? entry.finalInvoice.sourceShipmentJson
        : entry.sourceShipmentJson;
    const raw = (entrySrc?.shippingMarks || '').trim();
    if (!raw) return;
    raw.split(/\r?\n/).forEach((line) => {
      const cleanLine = line.replace(/^\s*PALLET\s*NOS?:\s*/i, '').trim();
      if (!cleanLine || /^(?:N\/?M|NIL|NONE|NO\s*MARKS?)$/i.test(cleanLine)) return;
      const key = cleanLine.toUpperCase();
      if (!seenMarkLine.has(key)) {
        seenMarkLine.add(key);
        extractedMarkHeaderLines.push(cleanLine);
      }
    });
  });

  const marksLines =
    extractedMarkHeaderLines.length > 0
      ? [...extractedMarkHeaderLines]
      : [customerName, destinationPort].filter(Boolean);
  palletRanges.forEach((r) => {
    if (r && !seenMarkLine.has(r.trim().toUpperCase())) {
      seenMarkLine.add(r.trim().toUpperCase());
      marksLines.push(r);
    }
  });
  const shippingMarks = marksLines.join('\n');

  // Clean slate for manual Container Planning: start with 0 containers & unallocated cargo
  const allocatedContainers: ExtractedShipmentJSON['containers'] = [];
  const totalTare = 0;

  const base = createEmptyShipmentJSON(uniqueInvoices.length > 1 ? 'MULTI_INVOICE' : 'SINGLE_INVOICE');

  let resolvedCustomerName = customerName || src?.consigneeName || firstEntry?.customer || '';
  let resolvedCustomerAddress = src?.consigneeAddress || firstEntry?.consigneeAddress || '';
  if (resolvedCustomerName.includes('\n') && !resolvedCustomerAddress) {
    const lines = resolvedCustomerName.split('\n').map((l) => l.trim()).filter(Boolean);
    resolvedCustomerName = lines[0];
    resolvedCustomerAddress = lines.slice(1).join('\n');
  }

  return {
    ...base,
    shipperName: exporterShipper || src?.shipperName || '',
    shipperAddress: src?.shipperAddress || '',
    shipperIec: src?.shipperIec || '',
    shipperGstin: src?.shipperGstin || '',
    consigneeName: resolvedCustomerName,
    consigneeAddress: resolvedCustomerAddress,
    notifyPartyName: src?.notifyPartyName || 'SAME AS CONSIGNEE',
    notifyPartyAddress: src?.notifyPartyAddress || '',
    invoiceNumbers: uniqueInvoices.length > 0 ? uniqueInvoices : [primaryInvoice],
    invoiceDates: [formatToDDMMYYYY(new Date())],
    shipperReference: primaryInvoice,
    forwarderReference: src?.forwarderReference || '',
    shippingBillNumbers: shippingBillNumbers || src?.shippingBillNumbers || '',
    vesselName: src?.vesselName || '',
    voyageNumber: src?.voyageNumber || '',
    carrierName: src?.carrierName || '',
    bookingNumber: src?.bookingNumber || '',
    portOfLoading: src?.portOfLoading || 'NHAVA SHEVA, INDIA',
    placeOfReceipt: src?.placeOfReceipt || 'NHAVA SHEVA',
    dgDeclarationPlaceAndDate: `Mumbai, India / ${formatToDDMMYYYY(new Date())}`,
    portOfDischarge: destinationPort || src?.portOfDischarge || '',
    placeOfDelivery: destinationPort || src?.placeOfDelivery || '',
    finalDestination: destinationPort || src?.finalDestination || '',
    productDescription: cleanTechnicalName(src?.productDescription),
    brandName: resolveShipmentBrandsLabel({
      brandName: matchedEntries
        .map((e) =>
          (e.finalInvoiceUploaded && e.finalInvoice?.sourceShipmentJson?.brandName) ||
          e.sourceShipmentJson?.brandName ||
          ''
        )
        .concat(src?.brandName || '')
        .filter(Boolean)
        .join(', '),
      pallets: palletItems
    }),
    hsnCode: src?.hsnCode || '85071000',
    properShippingName: 'BATTERIES, WET, FILLED WITH ACID',
    unNumber: '2794',
    imoClass: '8',
    packingGroup: 'III',
    totalPallets,
    totalBoxes,
    totalPackages: totalBoxes,
    grossWeightKg,
    netWeightKg,
    volumeCbm: Number((totalPallets * 1.15).toFixed(2)),
    containerType: '20GP',
    tareWeightKg: totalTare,
    containerNumber: '',
    sealNumber: '',
    containers: allocatedContainers,
    pallets: palletItems,
    selectedPalletIds: dispatchablePallets.map((p) => p.id),
    selectedPalletUnits,
    shippingMarks,
    freightTerms: src?.freightTerms || 'FREIGHT COLLECT',
    freeTimeClause: src?.freeTimeClause || '14 DAYS FREE TIME DETENTION AT DESTINATION',
    sourceFiles: ['CFS_WAREHOUSE_LEDGER'],
    extractedAt: new Date().toISOString()
  };
}

/**
 * Builds unified ExtractedShipmentJSON from one or more selected inventory invoices (Sprint 6).
 * Scoped strictly to remaining available pallets, populates autoAllocate20GPContainers,
 * and attaches sourceLedgerIds & selectedPalletIds for closed-loop dispatch tracking.
 */
export function buildShipmentFromInventoryInvoices(
  selections: { entry: CFSLedgerEntry; palletIds?: string[] }[],
  palletUnitMap?: Record<string, number>
): ExtractedShipmentJSON {
  if (selections.length === 0) {
    return createEmptyShipmentJSON('SINGLE_INVOICE');
  }

  // If single selection and it has sourceShipmentJson:
  // ALWAYS derive pallet quantities and weights from live floor stock (IN_WAREHOUSE & receivedBatteries > 0)
  // so PARTIALLY_RECEIVED landed units/weights and NOT_RECEIVED 0-unit exclusions are 100% accurate.
  if (selections.length === 1 && selections[0].entry.sourceShipmentJson) {
    const { entry, palletIds } = selections[0];
    const source = JSON.parse(JSON.stringify(selections[0].entry.sourceShipmentJson)) as ExtractedShipmentJSON;

    const palletIdSet = palletIds && palletIds.length > 0 ? new Set(palletIds) : null;
    const availableStockPallets = (entry.pallets || []).filter((p) =>
      p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0 && (!palletIdSet || palletIdSet.has(p.id))
    );

    const templateByNum = new Map<string, PalletItem>();
    (source.pallets || []).forEach((tp) => {
      const k = String(tp.palletNumber || '').trim();
      if (k && !templateByNum.has(k)) templateByNum.set(k, tp);
    });

    const selectedPalletUnits: Record<string, number> = {};
    const filteredPallets: PalletItem[] = availableStockPallets.map((sp) => {
      const pNum = String(sp.palletNumber).trim();
      const parentNum = sp.parentPalletNumber ? String(sp.parentPalletNumber).trim() : '';
      const tpl = templateByNum.get(pNum) || (parentNum ? templateByNum.get(parentNum) : undefined);

      const floorUnits = sp.receivedBatteries ?? 0;
      const customUnits = palletUnitMap?.[sp.id];
      const dispatchUnits = customUnits !== undefined && customUnits > 0
        ? Math.min(floorUnits, customUnits)
        : (sp.allocatedUnits !== undefined && sp.allocatedUnits > 0 ? Math.min(floorUnits, sp.allocatedUnits) : floorUnits);

      if (customUnits !== undefined && customUnits > 0) {
        selectedPalletUnits[sp.id] = dispatchUnits;
      } else if (sp.allocatedUnits !== undefined && sp.allocatedUnits > 0) {
        selectedPalletUnits[sp.id] = dispatchUnits;
      }

      const ratio = floorUnits > 0 ? dispatchUnits / floorUnits : 1;
      const landedGrossKg = toExactWeight((sp.grossWeightKg || tpl?.grossWeightKg || 0) * ratio);
      const landedNetKg = sp.netWeightKg !== undefined
        ? toExactWeight(sp.netWeightKg * ratio)
        : (tpl?.netWeightKg ? toExactWeight(tpl.netWeightKg * ratio) : 0);

      return {
        ...(tpl || {}),
        id: sp.id,
        palletNumber: pNum,
        modelCode: sp.model || tpl?.modelCode || 'STANDARD',
        brand: sp.brand || tpl?.brand || '',
        invoiceNumber: sp.invoiceNumber || entry.customInvoiceNo || tpl?.invoiceNumber || '',
        boxCount: dispatchUnits,
        grossWeightKg: landedGrossKg,
        netWeightKg: landedNetKg,
        mergedTransfers: sp.mergedTransfers && sp.mergedTransfers.length > 0 ? sp.mergedTransfers : tpl?.mergedTransfers,
        sourceFile: tpl?.sourceFile || 'CFS_WAREHOUSE'
      };
    });

    source.pallets = filteredPallets;
    source.totalPallets = filteredPallets.length;
    source.totalBoxes = filteredPallets.reduce((s, p) => s + (p.boxCount || 0), 0);
    source.totalPackages = source.totalBoxes;
    source.outerPackagingCount = filteredPallets.length;
    source.innerPackageCount = source.totalBoxes;
    source.grossWeightKg = toExactWeight(filteredPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0));
    source.netWeightKg = toExactWeight(filteredPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0));
    source.containers = [];
    source.tareWeightKg = 0;
    source.containerNumber = '';
    source.sealNumber = '';
    source.volumeCbm = Number((filteredPallets.length * 1.15).toFixed(2));
    if (Object.keys(selectedPalletUnits).length > 0) {
      source.selectedPalletUnits = selectedPalletUnits;
    }

    source.shipperReference = source.shipperReference || entry.customInvoiceNo || source.invoiceNumbers?.[0] || '';
    source.forwarderReference = source.forwarderReference || '';
    source.sourceLedgerIds = [entry.id];
    source.selectedPalletIds = availableStockPallets.map((p) => p.id);
    source.isDispatched = false;
    return source;
  }

  // Multi-invoice or synthesized fallback:
  const allPallets: PalletStockUnit[] = [];
  const sourceLedgerIds: string[] = [];
  const selectedPalletIds: string[] = [];

  selections.forEach(({ entry, palletIds }) => {
    sourceLedgerIds.push(entry.id);
    const availableUnits = (entry.pallets || []).filter((p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0);
    const toInclude = palletIds && palletIds.length > 0
      ? availableUnits.filter((p) => palletIds.includes(p.id))
      : availableUnits;
    toInclude.forEach((p) => {
      allPallets.push(p);
      selectedPalletIds.push(p.id);
    });
  });

  const firstEntry = selections[0].entry;
  const customerName = firstEntry.customer || 'Consignee';
  const destinationPort = firstEntry.pod || '';
  const exporterShipper = firstEntry.exporterShipper || '';

  const shipment = buildShipmentFromStockPallets(allPallets, customerName, destinationPort, exporterShipper, palletUnitMap);

  const invoiceNumbers = Array.from(new Set(selections.map((s) => s.entry.customInvoiceNo).filter(Boolean)));
  if (invoiceNumbers.length > 0) {
    shipment.invoiceNumbers = invoiceNumbers;
    shipment.shipperReference = invoiceNumbers.join(', ');
  }
  shipment.uploadMode = invoiceNumbers.length > 1 ? 'MULTI_INVOICE' : 'SINGLE_INVOICE';
  shipment.sourceLedgerIds = sourceLedgerIds;
  shipment.selectedPalletIds = selectedPalletIds;
  shipment.isDispatched = false;

  return shipment;
}

/**
 * Closed-Loop Workspace Dispatch Execution (Sprint 6):
 * Deducts dispatched pallets/batteries from linked CFS Ledger rows,
 * updates balance counters, marks entries DONE/PARTIAL, and records STOCK-OUT movement logs.
 */
export function executeWorkspaceDispatch(
  shipment: ExtractedShipmentJSON,
  dispatchDetails: {
    containerNo: string;
    sealNo: string;
    shippingBillNo?: string;
    shippingBillDate?: string;
    stuffingDate?: string;
    portGateInDate?: string;
    vehicleNo?: string;
  }
): { updatedEntries: CFSLedgerEntry[]; stuffedCount: number } {
  const existing = getCFSLedgerEntries();
  const today = formatToDDMMYYYY(new Date());

  const targetPalletIds = new Set(shipment.selectedPalletIds || []);
  const targetInvoiceSet = new Set((shipment.invoiceNumbers || []).map((i) => i.trim().toUpperCase()));
  const targetLedgerIdSet = new Set(shipment.sourceLedgerIds || []);

  const affectedEntries: CFSLedgerEntry[] = [];
  let totalStuffedCount = 0;
  let totalStuffedBatteriesCount = 0;
  const dispatchedInvoicesList: string[] = [];
  const dispatchedCustomersList: string[] = [];

  // Map each pallet ID and 0-based pallet index to its assigned ContainerAllocation (if multi-container planned)
  const palletToContainerMap = new Map<string, { containerNo: string; sealNo: string }>();
  if (shipment.containers && shipment.containers.length > 0) {
    shipment.containers.forEach((cont) => {
      const cNo = (cont.containerNumber || '').trim();
      const sNo = (cont.sealNumber || '').trim();
      (cont.assignedPalletIds || []).forEach((pid) => {
        if (pid) palletToContainerMap.set(pid, { containerNo: cNo, sealNo: sNo });
      });
      (cont.palletIndices || []).forEach((idx) => {
        const sp = shipment.pallets?.[idx];
        if (sp?.palletNumber) {
          palletToContainerMap.set(sp.palletNumber.trim(), { containerNo: cNo, sealNo: sNo });
        }
      });
    });
  }

  const resolvePalletContainer = (p: PalletStockUnit) => {
    const pNumKey = p.palletNumber !== undefined && p.palletNumber !== null ? String(p.palletNumber).trim() : '';
    const direct = palletToContainerMap.get(p.id) || (pNumKey ? palletToContainerMap.get(pNumKey) : undefined);
    return {
      containerNo: direct?.containerNo || dispatchDetails.containerNo,
      sealNo: direct?.sealNo || dispatchDetails.sealNo
    };
  };

  const updatedEntries = existing.map((entry) => {
    const isTargetLedger = targetLedgerIdSet.has(entry.id);
    const isTargetInvoice = targetInvoiceSet.has(entry.customInvoiceNo.trim().toUpperCase());
    if (!isTargetLedger && !isTargetInvoice) return entry;

    let newlyStuffedPallets = 0;
    let newlyStuffedBatteries = 0;
    let hadUnitSplitDispatch = false;
    let mergedLooseUnitsIncluded = 0;
    const unitSplitNotes: string[] = [];
    const newlyStuffedPalletIds: string[] = [];
    const entryContainerSet = new Set<string>();
    const entrySealSet = new Set<string>();

    const updatedPallets: PalletStockUnit[] = [];

    (entry.pallets || []).forEach((p, pIdx) => {
      const isMatch = targetPalletIds.size > 0
        ? targetPalletIds.has(p.id)
        : p.status === 'IN_WAREHOUSE';

      if (isMatch && p.status === 'IN_WAREHOUSE' && (p.receivedBatteries ?? 0) > 0) {
        const availableUnits = p.receivedBatteries ?? 0;
        const requestedUnits = shipment.selectedPalletUnits?.[p.id] ?? p.allocatedUnits ?? availableUnits;
        const unitsToDispatch = Math.min(availableUnits, Math.max(0, requestedUnits));
        const isFullDispatch = unitsToDispatch >= availableUnits;
        const palletAssign = resolvePalletContainer(p);
        if (palletAssign.containerNo) entryContainerSet.add(palletAssign.containerNo);
        if (palletAssign.sealNo) entrySealSet.add(palletAssign.sealNo);

        if (isFullDispatch) {
          newlyStuffedPallets += 1;
          newlyStuffedBatteries += availableUnits;
          newlyStuffedPalletIds.push(p.id);
          if (p.mergedTransfers && p.mergedTransfers.length > 0) {
            mergedLooseUnitsIncluded += p.mergedTransfers.reduce((s, mt) => s + (mt.units || 0), 0);
          }
          updatedPallets.push({
            ...p,
            status: 'STUFFED_DISPATCHED' as const,
            containerNo: palletAssign.containerNo,
            stuffedDate: dispatchDetails.stuffingDate || today,
            allocatedUnits: undefined
          });
        } else {
          // Partial Unit Dispatch:
          // 1. Mark dispatched slice as STUFFED_DISPATCHED (keep pendingUnits once on remaining floor slice)
          const ratioDispatched = availableUnits > 0 ? unitsToDispatch / availableUnits : 1;
          const ratioRemaining = availableUnits > 0 ? (availableUnits - unitsToDispatch) / availableUnits : 0;
          const remainingUnits = availableUnits - unitsToDispatch;

          hadUnitSplitDispatch = true;
          unitSplitNotes.push(`${unitsToDispatch}/${availableUnits}u of PLT #${p.palletNumber} (${remainingUnits}u Floor Stock)`);
          newlyStuffedPallets += 1;
          newlyStuffedBatteries += unitsToDispatch;
          newlyStuffedPalletIds.push(p.id);

          updatedPallets.push({
            ...p,
            receivedBatteries: unitsToDispatch,
            invoicedBatteries: unitsToDispatch,
            pendingUnits: 0,
            grossWeightKg: toExactWeight((p.grossWeightKg || 0) * ratioDispatched),
            netWeightKg: p.netWeightKg !== undefined ? toExactWeight(p.netWeightKg * ratioDispatched) : 0,
            status: 'STUFFED_DISPATCHED' as const,
            containerNo: palletAssign.containerNo,
            stuffedDate: dispatchDetails.stuffingDate || today,
            allocatedUnits: undefined
          });

          // 2. Spawn remaining units into Floor Stock
          updatedPallets.push({
            ...p,
            id: `${p.id}_floor_${Date.now()}_${pIdx}`,
            palletNumber: p.palletNumber,
            parentPalletNumber: p.palletNumber,
            isFloorStock: true,
            receivedBatteries: remainingUnits,
            invoicedBatteries: remainingUnits,
            pendingUnits: p.pendingUnits || 0,
            grossWeightKg: toExactWeight((p.grossWeightKg || 0) * ratioRemaining),
            netWeightKg: p.netWeightKg !== undefined ? toExactWeight(p.netWeightKg * ratioRemaining) : 0,
            status: 'IN_WAREHOUSE' as const,
            allocatedUnits: undefined
          });
        }
      } else {
        updatedPallets.push(p);
      }
    });

    totalStuffedCount += newlyStuffedPallets > 0 ? newlyStuffedPallets : (newlyStuffedPalletIds.length > 0 ? 1 : 0);

    const currentDispatched = new Set(entry.dispatchedPalletIds || []);
    newlyStuffedPalletIds.forEach((id) => currentDispatched.add(id));

    const entryResolvedContainers = Array.from(entryContainerSet).filter(Boolean).join(', ') || dispatchDetails.containerNo;
    const entryResolvedSeals = Array.from(entrySealSet).filter(Boolean).join(', ') || dispatchDetails.sealNo;

    const updated = recomputeCFSDerivedFields({
      ...entry,
      updatedAt: new Date().toISOString(),
      dispatchedAt: new Date().toISOString(),
      actualStuffedPallets: (entry.actualStuffedPallets || 0) + newlyStuffedPallets,
      actualStuffedBatteries: (entry.actualStuffedBatteries || 0) + newlyStuffedBatteries,
      containerNo: entryResolvedContainers || entry.containerNo,
      sealNo: entryResolvedSeals || entry.sealNo,
      shippingBillNo: dispatchDetails.shippingBillNo || entry.shippingBillNo,
      shippingBillDate: dispatchDetails.shippingBillDate || entry.shippingBillDate,
      stuffingDate: dispatchDetails.stuffingDate || entry.stuffingDate || today,
      portGateInDate: dispatchDetails.portGateInDate || entry.portGateInDate || today,
      vehicleNo: dispatchDetails.vehicleNo || entry.vehicleNo,
      pallets: updatedPallets,
      dispatchedPalletIds: Array.from(currentDispatched)
    });

    // Record movement log
    if (newlyStuffedPallets > 0 || newlyStuffedBatteries > 0) {
      const grossKg = newlyStuffedPalletIds.length > 0
        ? toExactWeight(updatedPallets.filter((p) => newlyStuffedPalletIds.includes(p.id)).reduce((s, p) => s + (p.grossWeightKg || 0), 0))
        : (entry.invoicedPallets > 0 ? toExactWeight((entry.invoicedGrossWeightKg / entry.invoicedPallets) * (newlyStuffedPallets || 1)) : 0);

      const dispatchRemarks = hadUnitSplitDispatch
        ? `Units Mode Dispatch: ${unitSplitNotes.join(', ')}`
        : updated.balancePallets === 0
        ? `Full Dispatch (Stock-Out)${mergedLooseUnitsIncluded > 0 ? ` • incl. ${mergedLooseUnitsIncluded} merged loose units` : ''}`
        : `Partial Dispatch${mergedLooseUnitsIncluded > 0 ? ` • incl. ${mergedLooseUnitsIncluded} merged loose units` : ''}`;

      recordMovementLog({
        sourceLedgerId: entry.id,
        receivedDate: entry.cartingInDate || entry.truckReportingDate || entry.lastPltRecdDate || today,
        dispatchedDate: dispatchDetails.stuffingDate || today,
        status: updated.balancePallets === 0 ? 'DISPATCHED' : 'PARTIAL_DISPATCHED',
        movementDate: dispatchDetails.stuffingDate || today,
        direction: 'STOCK_OUT',
        customer: entry.customer,
        customInvoiceNo: entry.customInvoiceNo,
        modelDescription: (entry.pallets || []).map((p) => p.model).filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ') || '-',
        pallets: newlyStuffedPallets,
        batteries: newlyStuffedBatteries,
        grossWeightKg: grossKg,
        containerNo: entryResolvedContainers,
        sealNo: entryResolvedSeals,
        shippingBillNo: dispatchDetails.shippingBillNo || entry.shippingBillNo,
        shippingBillDate: dispatchDetails.shippingBillDate || entry.shippingBillDate,
        vehicleNo: dispatchDetails.vehicleNo || entry.vehicleNo,
        remainingBalancePallets: updated.balancePallets,
        remainingBalanceBatteries: updated.balanceBatteries,
        remarks: dispatchRemarks
      }, { suppressAppActivity: true });
      totalStuffedBatteriesCount += newlyStuffedBatteries;
      if (entry.customInvoiceNo && !dispatchedInvoicesList.includes(entry.customInvoiceNo)) {
        dispatchedInvoicesList.push(entry.customInvoiceNo);
      }
      if (entry.customer && !dispatchedCustomersList.includes(entry.customer)) {
        dispatchedCustomersList.push(entry.customer);
      }
    }

    affectedEntries.push(updated);
    return updated;
  });

  // Closed-loop shortfall lifecycle fulfillment:
  // If any newly dispatched entry arrived as a SHORT_FILL, mark the corresponding prior shortfall as FULFILLED
  affectedEntries.forEach((entry) => {
    if (entry.shortFillLinks && entry.shortFillLinks.length > 0) {
      entry.shortFillLinks.forEach((link) => {
        const priorIdx = updatedEntries.findIndex(
          (e) => (link.priorShortfallLedgerId && e.id === link.priorShortfallLedgerId) ||
                 (e.customInvoiceNo && e.customInvoiceNo.trim().toUpperCase() === link.priorShortfallInvoiceNo.trim().toUpperCase())
        );

        if (priorIdx !== -1) {
          const prior = updatedEntries[priorIdx];
          const updatedShortfalls = (prior.shortfalls || []).map((sf) => {
            const matchesPallet = !link.palletNumber || String(sf.palletNumber).trim() === String(link.palletNumber).trim();
            if (matchesPallet) {
              const updatedLinks = (sf.linkedShortFills || []).map((lsf) => {
                if (lsf.shortFillInvoiceNo.trim().toUpperCase() === entry.customInvoiceNo.trim().toUpperCase()) {
                  return {
                    ...lsf,
                    dispatched: true,
                    dispatchedDate: dispatchDetails.stuffingDate || today,
                    dispatchContainerNo: dispatchDetails.containerNo
                  };
                }
                return lsf;
              });

              return {
                ...sf,
                status: 'FULFILLED' as const,
                fulfilledDate: dispatchDetails.stuffingDate || today,
                fulfilledMonth: entry.month || today,
                fulfilledContainerNo: dispatchDetails.containerNo,
                linkedShortFills: updatedLinks
              };
            }
            return sf;
          });

          const priorUpdated = {
            ...prior,
            shortfalls: updatedShortfalls,
            updatedAt: new Date().toISOString()
          };
          updatedEntries[priorIdx] = priorUpdated;
          if (!affectedEntries.some((e) => e.id === priorUpdated.id)) {
            affectedEntries.push(priorUpdated);
          }
        }
      });
    }
  });

  saveCFSLedgerEntries(updatedEntries);
  affectedEntries.forEach((e) => syncEntryToCloud(e));
  logConsolidatedDispatchActivity(
    dispatchedInvoicesList,
    dispatchedCustomersList,
    totalStuffedCount,
    totalStuffedBatteriesCount,
    dispatchDetails
  );
  return { updatedEntries: affectedEntries, stuffedCount: totalStuffedCount };
}

/**
 * 1-Click Multi-Tab Unified 25-Column Master Report Export (.xlsx)
 * Consolidates CFS Stock and Carting into a single master sheet with zero row loss.
 * Includes Grouped 2-Row Headers and Live Excel Formulas (=F3-L3, =G3-M3, =+L3-P3, =+M3-Q3)
 */
export function exportCFSMasterReportXlsx(entries: CFSLedgerEntry[], targetMonth: CFSMonth = 'ALL'): void {
  const wb = XLSX.utils.book_new();

  const monthsToExport: string[] = targetMonth === 'ALL'
    ? Array.from(new Set(entries.map((e) => e.month || 'OCT'))).filter(Boolean)
    : [targetMonth];

  if (monthsToExport.length === 0) {
    monthsToExport.push('OCT');
  }

  // Helper to build a sheet for a given set of rows
  const buildSheetForRows = (rows: CFSLedgerEntry[]) => {
    const wsData: any[][] = [];

    // Row 1: Merged Group Headers (25 Columns)
    wsData.push([
      'Shipment Identity', '', '', '', '', // 1-5 (A-E)
      'EIL Invoiced Qty', '',             // 6-7 (F-G)
      'Gate-In & Carting Details', '', '', '', '', '', // 8-13 (H-M)
      'Factory Shortfall', '',            // 14-15 (N-O)
      'Dispatch & Stuffing', '', '', '', '', '', // 16-21 (P-U)
      'Live Balance & Ageing', '', '', '' // 22-25 (V-Y)
    ]);

    // Row 2: Detailed 25 Columns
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
      'Shipping Bill No. & Date',     // 21 (U)
      'Balance Pallets',              // 22 (V = L - P)
      'Balance Batteries',            // 23 (W = M - Q)
      'Days in CFS',                  // 24 (X)
      'Remarks'                       // 25 (Y)
    ]);

    // Row 3+: Data Rows with Live Formulas (Every unique row is preserved intact)
    rows.forEach((e, idx) => {
      const r = idx + 3; // 1-based Excel row number
      const invoiceDate = e.invoiceDate || (e.createdAt ? formatToDDMMYYYY(new Date(e.createdAt)) : '');
      const firstTruck = resolveEarliestPalletTruckingSummary(e.pallets);
      const effectiveCartingDate = firstTruck.cartingInDate || e.cartingInDate || '';
      const truckDate = firstTruck.truckReportingDate || e.truckReportingDate || e.lastPltRecdDate || effectiveCartingDate || '';
      const effectiveVehicleNo = firstTruck.vehicleNo || e.vehicleNo || '';
      const slipNo = firstTruck.cartingSlipNo || e.cartingSlipNo || e.gateInStatus || '';
      const sbSummary = [e.shippingBillNo, e.shippingBillDate].filter(Boolean).join(' / ');
      const combinedRemarks = [e.remarks, e.unloadingRemarks].filter(Boolean).join(' | ');

      wsData.push([
        idx + 1,                                       // 1: Sr. No.
        e.customInvoiceNo || '',                       // 2: Custom Invoice No.
        invoiceDate,                                   // 3: Invoice Date
        e.customer || '',                              // 4: Customer / Buyer
        e.pod || '',                                   // 5: Destination / POD
        e.invoicedPallets || 0,                        // 6: Invoiced Pallets
        e.invoicedBatteries || 0,                      // 7: Invoiced Batteries
        truckDate,                                     // 8: Truck Reporting Date
        effectiveCartingDate,                          // 9: Carting In Date
        effectiveVehicleNo,                            // 10: Vehicle / Truck No.
        slipNo,                                        // 11: Carting Slip / Gate Pass No.
        e.actualReceivedPallets || 0,                  // 12: Actual Received Pallets
        e.actualReceivedBatteries || 0,                // 13: Actual Received Batteries
        { f: `F${r}-L${r}` },                          // 14: Shortfall Pallets formula
        { f: `G${r}-M${r}` },                          // 15: Shortfall Batteries formula
        e.actualStuffedPallets || 0,                   // 16: Stuffed Pallets
        e.actualStuffedBatteries || 0,                 // 17: Stuffed Batteries
        e.stuffingDate || '',                          // 18: Stuffing Date
        e.containerNo || '',                           // 19: Container No.
        e.sealNo || '',                                // 20: Seal No.
        sbSummary,                                     // 21: Shipping Bill No. & Date
        { f: `+L${r}-P${r}` },                         // 22: Balance Pallets formula
        { f: `+M${r}-Q${r}` },                         // 23: Balance Batteries formula
        e.daysInCFS || 0,                              // 24: Days in CFS
        combinedRemarks                                // 25: Remarks
      ]);
    });

    const ws = XLSX.utils.aoa_to_sheet(wsData);

    // Apply header merges (25 columns)
    ws['!merges'] = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: 4 } },  // 1-5: Shipment Identity (A-E)
      { s: { r: 0, c: 5 }, e: { r: 0, c: 6 } },  // 6-7: EIL Invoiced Qty (F-G)
      { s: { r: 0, c: 7 }, e: { r: 0, c: 12 } }, // 8-13: Gate-In & Carting Details (H-M)
      { s: { r: 0, c: 13 }, e: { r: 0, c: 14 } },// 14-15: Factory Shortfall (N-O)
      { s: { r: 0, c: 15 }, e: { r: 0, c: 20 } },// 16-21: Dispatch & Stuffing (P-U)
      { s: { r: 0, c: 21 }, e: { r: 0, c: 24 } } // 22-25: Live Balance & Ageing (V-Y)
    ];

    // Set 25 column widths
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
      { wch: 24 }, // 21: Shipping Bill No. & Date
      { wch: 15 }, // 22: Balance Pallets
      { wch: 16 }, // 23: Balance Batteries
      { wch: 12 }, // 24: Days in CFS
      { wch: 24 }  // 25: Remarks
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
    const monthRows = entries.filter((e) => (e.month || '').toUpperCase() === month.toUpperCase());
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
    ? Array.from(new Set(entries.map((e) => e.month || 'OCT'))).filter(Boolean)
    : [targetMonth];

  if (monthsToExport.length === 0) {
    monthsToExport.push('OCT');
  }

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
        e.shippingBillNo || '',
        e.shippingBillDate || '',
        e.containerNo || '',
        e.sealNo || '',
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
    const monthRows = entries.filter((e) => (e.month || '').toUpperCase() === month.toUpperCase());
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

/**
 * Imports an existing CFS Stock or Carting .xlsx into the persistent ledger
 */
export async function importCFSExcel(file: File): Promise<{ importedCount: number; errors: string[] }> {
  try {
    const arrayBuffer = await file.arrayBuffer();
    const wb = XLSX.read(arrayBuffer, { type: 'array' });
    const errors: string[] = [];
    let count = 0;

    const firstSheetName = wb.SheetNames[0];
    if (!firstSheetName) {
      return { importedCount: 0, errors: ['No sheets found in workbook.'] };
    }

    // Check all sheets or first sheet
    for (const sheetName of wb.SheetNames) {
      const ws = wb.Sheets[sheetName];
      const data: any[][] = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
      if (data.length < 2) continue;

      // Find header row (either row 1 or row 2)
      let headerRowIndex = -1;
      let isStockReport = false;
      let isCartingReport = false;

      for (let r = 0; r < Math.min(5, data.length); r++) {
        const rowStr = data[r].join(' ').toUpperCase();
        if (rowStr.includes('CUSTOM INVOICE') || (rowStr.includes('CUSTOMER') && rowStr.includes('PALLETS'))) {
          headerRowIndex = r;
          isStockReport = true;
          break;
        } else if (rowStr.includes('INVOICE NO') && rowStr.includes('CONSIGNEE')) {
          headerRowIndex = r;
          isCartingReport = true;
          break;
        }
      }

      if (headerRowIndex === -1) continue;

      const headers = data[headerRowIndex].map((h: any) => String(h).trim().toUpperCase());

      // Parse data rows
      for (let r = headerRowIndex + 1; r < data.length; r++) {
        const row = data[r];
        if (!row || row.length === 0 || !row.some((val: any) => Boolean(String(val).trim()))) continue;

        if (isStockReport) {
          const customer = String(row[0] || '').trim();
          const invoiceNo = String(row[1] || '').trim();
          if (!invoiceNo && !customer) continue;

          const invPallets = Number(row[2]) || 0;
          const invBatteries = Number(row[3]) || 0;
          const recPallets = Number(row[4]) || invPallets;
          const recBatteries = Number(row[5]) || invBatteries;
          const cartingDate = formatToDDMMYYYY(row[8]);
          const stfPallets = Number(row[9]) || 0;
          const stfBatteries = Number(row[10]) || 0;
          const sbNo = String(row[13] || '').trim();
          const sbDate = formatToDDMMYYYY(row[14]);
          const contNo = String(row[15] || '').trim();
          const sealNo = String(row[16] || '').trim();
          const stfDate = formatToDDMMYYYY(row[17]);
          const pickDate = formatToDDMMYYYY(row[18]);
          const gateDate = formatToDDMMYYYY(row[19]);
          const remarks = String(row[21] || '').trim();

          const entry: CFSLedgerEntry = recomputeCFSDerivedFields({
            id: `cfs-imp-${Date.now()}-${count}`,
            createdAt: new Date().toISOString(),
            month: getMonthFromDate(cartingDate || sheetName),
            customer: customer || 'Customer',
            exporterShipper: '',
            customInvoiceNo: invoiceNo || `INV-${count + 1}`,
            pod: '',
            invoicedPallets: invPallets,
            invoicedBatteries: invBatteries,
            invoicedGrossWeightKg: invPallets * 1000,
            actualReceivedPallets: recPallets,
            actualReceivedBatteries: recBatteries,
            shortfallPallets: Math.max(0, invPallets - recPallets),
            shortfallBatteries: Math.max(0, invBatteries - recBatteries),
            cartingInDate: cartingDate || formatToDDMMYYYY(new Date()),
            vehicleNo: '',
            lastPltRecdDate: cartingDate || formatToDDMMYYYY(new Date()),
            secondVehicleDate: '',
            secondVehicleNo: '',
            gateInStatus: '1',
            actualStuffedPallets: stfPallets,
            actualStuffedBatteries: stfBatteries,
            balancePallets: Math.max(0, recPallets - stfPallets),
            balanceBatteries: Math.max(0, recBatteries - stfBatteries),
            shippingBillNo: sbNo,
            shippingBillDate: sbDate,
            containerNo: contNo,
            sealNo,
            stuffingDate: stfDate,
            pickupDate: pickDate,
            portGateInDate: gateDate,
            daysInCFS: safeDiffDays(cartingDate, gateDate),
            remarks,
            pallets: []
          });

          addOrUpdateCFSEntry(entry);
          count++;
        } else if (isCartingReport) {
          const invCol = headers.findIndex((h) => h.includes('INVOICE'));
          const consCol = headers.findIndex((h) => h.includes('CONSIGNEE'));
          const podCol = headers.findIndex((h) => h.includes('POD'));
          const grossCol = headers.findIndex((h) => h.includes('GROSS'));
          const batCol = headers.findIndex((h) => h.includes('BATTERIES'));
          const pltCol = headers.findIndex((h) => h.includes('PALLET') && !h.includes('RECEIVED') && !h.includes('PENDING'));
          const recPltCol = headers.findIndex((h) => h.includes('RECEIVED'));
          const dateCol = headers.findIndex((h) => h.includes('CARTING'));
          const vehCol = headers.findIndex((h) => h.includes('VEHICLE'));

          const invoiceNo = String(row[invCol >= 0 ? invCol : 0] || '').trim();
          const customer = String(row[consCol >= 0 ? consCol : 1] || '').trim();
          if (!invoiceNo && !customer) continue;

          const grossKg = Number(row[grossCol >= 0 ? grossCol : 6]) || 0;
          const batteries = Number(row[batCol >= 0 ? batCol : 7]) || 0;
          const pallets = Number(row[pltCol >= 0 ? pltCol : 8]) || 0;
          const recPallets = Number(row[recPltCol >= 0 ? recPltCol : 9]) || pallets;
          const cartingDate = formatToDDMMYYYY(row[dateCol >= 0 ? dateCol : 12]);
          const vehicleNo = String(row[vehCol >= 0 ? vehCol : 13] || '').trim();

          const entry: CFSLedgerEntry = recomputeCFSDerivedFields({
            id: `cfs-imp-crt-${Date.now()}-${count}`,
            createdAt: new Date().toISOString(),
            month: getMonthFromDate(cartingDate),
            customer: customer || 'Consignee',
            exporterShipper: '',
            customInvoiceNo: invoiceNo || `INV-${count + 1}`,
            pod: String(row[podCol >= 0 ? podCol : 5] || '').trim(),
            invoicedPallets: pallets,
            invoicedBatteries: batteries,
            invoicedGrossWeightKg: grossKg,
            actualReceivedPallets: recPallets,
            actualReceivedBatteries: batteries,
            shortfallPallets: Math.max(0, pallets - recPallets),
            shortfallBatteries: 0,
            cartingInDate: cartingDate || formatToDDMMYYYY(new Date()),
            vehicleNo,
            lastPltRecdDate: cartingDate || formatToDDMMYYYY(new Date()),
            secondVehicleDate: '',
            secondVehicleNo: '',
            gateInStatus: '1',
            actualStuffedPallets: 0,
            actualStuffedBatteries: 0,
            balancePallets: recPallets,
            balanceBatteries: batteries,
            shippingBillNo: '',
            shippingBillDate: '',
            containerNo: '',
            sealNo: '',
            stuffingDate: '',
            pickupDate: '',
            portGateInDate: '',
            daysInCFS: 0,
            remarks: 'IN CFS - READY',
            pallets: []
          });

          addOrUpdateCFSEntry(entry);
          count++;
        }
      }
    }

    return { importedCount: count, errors };
  } catch (err: any) {
    return { importedCount: 0, errors: [err.message || 'Failed to parse Excel file'] };
  }
}

// =========================================================================
// Sprint 5: Inventory Movement Logs & Outgoing History Engine
// =========================================================================

export function getPersistedMovementLogs(): InventoryMovementRecord[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(CFS_MOVEMENT_LOGS_STORAGE_KEY) || localStorage.getItem(LEGACY_CFS_MOVEMENT_LOGS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export const getCFSMovementLogs = getPersistedMovementLogs;

export function savePersistedMovementLogs(records: InventoryMovementRecord[]): void {
  if (typeof window === 'undefined') return;
  try {
    const json = JSON.stringify(records);
    localStorage.setItem(CFS_MOVEMENT_LOGS_STORAGE_KEY, json);
    localStorage.setItem(LEGACY_CFS_MOVEMENT_LOGS_KEY, json);
  } catch (err) {
    console.error('Failed to save movement logs to localStorage:', err);
  }
}

function logConsolidatedDispatchActivity(
  dispatchedInvoices: string[],
  dispatchedCustomers: string[],
  stuffedPallets: number,
  stuffedUnits: number,
  dispatchDetails: { containerNo: string; sealNo: string; shippingBillNo?: string; vehicleNo?: string }
): void {
  if (stuffedPallets <= 0 && stuffedUnits <= 0) return;
  const invText = dispatchedInvoices.join(', ') || 'Shipment';
  const countLabel = dispatchedInvoices.length > 1 ? ` across ${dispatchedInvoices.length} invoices` : '';
  logAppActivity({
    category: 'DISPATCH',
    action: 'Dispatch (Stock-Out)',
    summary: `Dispatched ${stuffedPallets} Plts (${stuffedUnits} units)${countLabel} into Container ${dispatchDetails.containerNo}`,
    invoiceNo: invText,
    containerNo: dispatchDetails.containerNo,
    customer: dispatchedCustomers.join(', ') || undefined,
    details: {
      pallets: stuffedPallets,
      batteries: stuffedUnits,
      sealNo: dispatchDetails.sealNo,
      shippingBillNo: dispatchDetails.shippingBillNo,
      vehicleNo: dispatchDetails.vehicleNo
    }
  });
}

export function recordMovementLog(
  record: Omit<InventoryMovementRecord, 'id' | 'createdAt'>,
  options?: { suppressAppActivity?: boolean; customAction?: string; customSummary?: string }
): InventoryMovementRecord {
  const newRecord: InventoryMovementRecord = {
    ...record,
    operator: record.operator || getCurrentOperatorName(),
    id: `mov_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    createdAt: new Date().toISOString()
  };
  const existing = getPersistedMovementLogs();
  savePersistedMovementLogs([newRecord, ...existing]);
  syncMovementLogToCloud(newRecord);
  recordUserActivity(
    newRecord.direction === 'STOCK_OUT' ? 'Dispatch' : 'Stock-In',
    `${newRecord.customInvoiceNo || 'Entry'} • ${newRecord.pallets || 0} Plts / ${newRecord.batteries || 0}u`
  );
  if (!options?.suppressAppActivity) {
    logAppActivity({
      category: newRecord.direction === 'STOCK_OUT' ? 'DISPATCH' : 'WAREHOUSE',
      action:
        options?.customAction ||
        (newRecord.direction === 'STOCK_OUT' ? 'Dispatch (Stock-Out)' : 'Stock-In Recorded'),
      summary:
        options?.customSummary ||
        `${newRecord.direction === 'STOCK_OUT' ? 'Dispatched' : 'Received'} ${newRecord.pallets || 0} Plts (${newRecord.batteries || 0} units) for ${newRecord.customInvoiceNo || 'Entry'}`,
      invoiceNo: newRecord.customInvoiceNo,
      containerNo: newRecord.containerNo,
      customer: newRecord.customer,
      details: {
        status: newRecord.status,
        pallets: newRecord.pallets,
        batteries: newRecord.batteries,
        grossWeightKg: newRecord.grossWeightKg,
        sealNo: newRecord.sealNo,
        shippingBillNo: newRecord.shippingBillNo,
        vehicleNo: newRecord.vehicleNo,
        remainingPallets: newRecord.remainingBalancePallets,
        remainingUnits: newRecord.remainingBalanceBatteries,
        remarks: newRecord.remarks
      }
    });
  }
  return newRecord;
}

export const CFS_DELETED_LOGS_STORAGE_KEY = 'ekdant_cfs_deleted_logs_v1';

export function getDeletedMovementLogIds(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(CFS_DELETED_LOGS_STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function saveDeletedMovementLogIds(ids: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(CFS_DELETED_LOGS_STORAGE_KEY, JSON.stringify(ids));
  } catch (err) {
    console.error('Failed to save deleted log ids to localStorage:', err);
  }
}

export function deleteMovementLog(logId: string): void {
  // 1. Delete from persisted logs if present
  const persisted = getPersistedMovementLogs();
  const filteredPersisted = persisted.filter((l) => l.id !== logId);
  savePersistedMovementLogs(filteredPersisted);
  deleteMovementLogFromCloud(logId);

  // 2. Add to deleted log IDs set
  const deleted = getDeletedMovementLogIds();
  if (!deleted.includes(logId)) {
    saveDeletedMovementLogIds([...deleted, logId]);
  }

  // 3. If it is a derived log (id starts with 'log_'), delete the underlying CFS ledger entry
  if (logId.startsWith('log_')) {
    const entryId = logId.replace(/^log_/, '');
    deleteCFSEntry(entryId);
  }
}

export function getDerivedInventoryMovements(entries: CFSLedgerEntry[]): InventoryMovementRecord[] {
  const derived: InventoryMovementRecord[] = [];
  const deletedIds = new Set(getDeletedMovementLogIds());

  entries.forEach((e) => {
    const logId = `log_${e.id}`;
    if (deletedIds.has(logId)) return;

    const modelDesc = (e.pallets || [])
      .map((p) => p.model)
      .filter(Boolean)
      .filter((v, i, a) => a.indexOf(v) === i)
      .join(', ') || '-';

    const recPallets = e.actualReceivedPallets || e.invoicedPallets || 0;
    const recBatteries = e.actualReceivedBatteries || e.invoicedBatteries || 0;
    const isDispatched = (e.actualStuffedPallets || 0) > 0 || Boolean(e.containerNo && e.containerNo.trim() !== '');
    const isFullyDispatched = isDispatched && (e.balancePallets === 0);
    const isPartialDispatched = isDispatched && (e.balancePallets > 0);

    const status: InventoryMovementStatus = isFullyDispatched
      ? 'DISPATCHED'
      : isPartialDispatched
      ? 'PARTIAL_DISPATCHED'
      : 'IN_STOCK';

    const receivedDate = e.cartingInDate || e.truckReportingDate || e.lastPltRecdDate || formatToDDMMYYYY(e.createdAt);
    const dispatchedDate = isDispatched
      ? (e.stuffingDate || e.portGateInDate || e.pickupDate || receivedDate)
      : '-';

    const dispatchedPallets = (e.actualStuffedPallets && e.actualStuffedPallets > 0)
      ? e.actualStuffedPallets
      : Math.max(0, recPallets - (e.balancePallets ?? 0));
    const dispatchedBatteries = (e.actualStuffedBatteries && e.actualStuffedBatteries > 0)
      ? e.actualStuffedBatteries
      : Math.max(0, recBatteries - (e.balanceBatteries ?? 0));

    derived.push({
      id: logId,
      sourceLedgerId: e.id,
      receivedDate,
      dispatchedDate,
      movementDate: isDispatched ? dispatchedDate : receivedDate,
      status,
      direction: isDispatched ? 'STOCK_OUT' : 'STOCK_IN',
      customer: e.customer || 'Customer',
      customInvoiceNo: e.customInvoiceNo,
      modelDescription: modelDesc,
      pallets: isDispatched ? dispatchedPallets : recPallets,
      batteries: isDispatched ? dispatchedBatteries : recBatteries,
      grossWeightKg: e.invoicedGrossWeightKg || 0,
      containerNo: e.containerNo || '-',
      sealNo: e.sealNo || '-',
      shippingBillNo: e.shippingBillNo || '-',
      shippingBillDate: e.shippingBillDate || '-',
      vehicleNo: e.vehicleNo || '-',
      remainingBalancePallets: e.balancePallets ?? 0,
      remainingBalanceBatteries: e.balanceBatteries ?? 0,
      createdAt: e.updatedAt || e.dispatchedAt || e.createdAt || new Date().toISOString(),
      remarks: e.remarks || (isFullyDispatched ? 'Dispatched' : isPartialDispatched ? 'Partial Dispatched' : 'In Stock')
    });
  });

  const persisted = getPersistedMovementLogs().filter((r) => !deletedIds.has(r.id));
  
  // Deduplicate: If an invoice is live in derived, avoid duplicate records from persisted
  const derivedInvoiceSet = new Set(derived.map((d) => d.customInvoiceNo.trim().toUpperCase()));
  const extraPersisted = persisted.filter(
    (p) => !derivedInvoiceSet.has(p.customInvoiceNo.trim().toUpperCase())
  );
  const combined = [...derived, ...extraPersisted];

  function parseLogTimestamp(record: InventoryMovementRecord): number {
    if (record.createdAt) {
      const t = new Date(record.createdAt).getTime();
      if (!isNaN(t) && t > 100000) return t;
    }
    const dateStr = (record.dispatchedDate && record.dispatchedDate !== '-')
      ? record.dispatchedDate
      : (record.receivedDate || record.movementDate || '');
    if (dateStr) {
      const parts = dateStr.split(/[./-]/);
      if (parts.length === 3) {
        const day = parseInt(parts[0], 10);
        const month = parseInt(parts[1], 10);
        const year = parseInt(parts[2], 10);
        if (!isNaN(day) && !isNaN(month) && !isNaN(year)) {
          return new Date(year, month - 1, day).getTime();
        }
      }
    }
    return 0;
  }

  // Sort latest on top, oldest at the bottom
  const sorted = combined.sort((a, b) => {
    const tA = parseLogTimestamp(a);
    const tB = parseLogTimestamp(b);
    if (tB !== tA) return tB - tA;
    // Dispatched transactions have precedence
    if (a.status === 'DISPATCHED' && b.status !== 'DISPATCHED') return -1;
    if (b.status === 'DISPATCHED' && a.status !== 'DISPATCHED') return 1;
    return 0;
  });

  // Secondary deduplication guard by invoice number and container number
  const seenKeys = new Set<string>();
  const deduplicated: InventoryMovementRecord[] = [];
  for (const record of sorted) {
    const key = `${record.customInvoiceNo.trim().toUpperCase()}__${(record.containerNo || '-').trim().toUpperCase()}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      deduplicated.push(record);
    }
  }

  return deduplicated;
}

export function exportCFSMovementLogsXlsx(records: InventoryMovementRecord[]): void {
  const rows = records.map((r) => ({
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
    'Shipping Bill No.': r.shippingBillNo || '-',
    'SB Date': r.shippingBillDate || '-',
    'Vehicle / Haulier': r.vehicleNo || '-',
    'Remaining Balance (Plt)': r.remainingBalancePallets,
    'Remaining Balance (Units)': r.remainingBalanceBatteries,
    'Remarks': r.remarks || ''
  }));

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

// =========================================================================
// Sprint 7: Stale-While-Revalidate Cloud Hydration, Live Realtime & Guards
// =========================================================================

let activeInventoryHydrationPromise: Promise<{
  entries: CFSLedgerEntry[];
  logs: InventoryMovementRecord[];
  error?: string;
}> | null = null;

function dispatchLedgerSyncEvents(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('cfs_ledger_updated'));
  window.dispatchEvent(new CustomEvent('ekdant-ledger-updated'));
}

export async function hydrateInventoryFromSupabase(): Promise<{
  entries: CFSLedgerEntry[];
  logs: InventoryMovementRecord[];
  error?: string;
}> {
  if (!supabase || !isSupabaseConfigured()) {
    updateSyncStatus('local');
    return {
      entries: getCFSLedgerEntries(),
      logs: getPersistedMovementLogs()
    };
  }

  if (activeInventoryHydrationPromise) {
    return activeInventoryHydrationPromise;
  }

  activeInventoryHydrationPromise = (async () => {
    try {
      updateSyncStatus('syncing');

      // 1. Fetch cloud ledger entries & movement logs concurrently
      const [ledgerRes, logsRes] = await Promise.all([
        supabase.from('cfs_inventory_ledger').select('*'),
        supabase.from('cfs_movement_logs').select('*')
      ]);

      if (ledgerRes.error || logsRes.error) {
        const errMsg = (ledgerRes.error || logsRes.error)?.message || 'Cloud hydration failed';
        console.warn('[Supabase] Hydration fetch error:', errMsg);
        updateSyncStatus('error');
        return {
          entries: getCFSLedgerEntries(),
          logs: getPersistedMovementLogs(),
          error: errMsg
        };
      }

      const cloudNowIso = new Date().toISOString();

      // --- Reconcile Ledger Entries (with Cross-PC Delete Pruning) ---
      const cloudEntryMap = new Map<
        string,
        { cloudEntry: CFSLedgerEntry; cloudUpdatedMs: number; syncedIso: string }
      >();
      if (Array.isArray(ledgerRes.data)) {
        ledgerRes.data.forEach((row: any) => {
          if (!row?.id || !row?.payload) return;
          const rawEntry = row.payload as CFSLedgerEntry;
          const syncedIso = rawEntry.cloudSyncedAt || row.updated_at || cloudNowIso;
          const cloudUpdatedMs = new Date(
            rawEntry.updatedAt || row.updated_at || rawEntry.createdAt || 0
          ).getTime();
          cloudEntryMap.set(row.id, {
            cloudEntry: recomputeCFSDerivedFields({ ...rawEntry, cloudSyncedAt: syncedIso }),
            cloudUpdatedMs,
            syncedIso
          });
        });
      }

      const localEntries = getCFSLedgerEntries();
      const nextEntries: CFSLedgerEntry[] = [];
      const prunedEntries: CFSLedgerEntry[] = [];
      const unsyncedEntriesToPush: CFSLedgerEntry[] = [];
      let entriesChanged = false;
      let quietSyncStampNeeded = false;

      localEntries.forEach((local) => {
        if (inFlightDeleteLedgerIds.has(local.id)) {
          entriesChanged = true;
          return;
        }

        const cloudRec = cloudEntryMap.get(local.id);
        if (cloudRec) {
          cloudEntryMap.delete(local.id);
          const localUpdatedMs = new Date(local.updatedAt || local.createdAt || 0).getTime();
          const mergedNotes = mergeInvoiceNotesLists(
            local.invoiceNotes,
            cloudRec.cloudEntry.invoiceNotes
          );
          if (localUpdatedMs > cloudRec.cloudUpdatedMs) {
            const withMergedNotes =
              mergedNotes.length !== (local.invoiceNotes?.length || 0)
                ? recomputeCFSDerivedFields({ ...local, invoiceNotes: mergedNotes })
                : local;
            if (withMergedNotes !== local) entriesChanged = true;
            nextEntries.push(withMergedNotes);
            if (!inFlightUpsertLedgerIds.has(local.id)) {
              unsyncedEntriesToPush.push(withMergedNotes);
            }
          } else {
            const mergedEntry = recomputeCFSDerivedFields({
              ...local,
              ...cloudRec.cloudEntry,
              ...(mergedNotes.length > 0 ? { invoiceNotes: mergedNotes } : {}),
              cloudSyncedAt: cloudRec.syncedIso
            });
            const localComparable = JSON.stringify({ ...local, cloudSyncedAt: undefined });
            const cloudComparable = JSON.stringify({ ...mergedEntry, cloudSyncedAt: undefined });
            if (cloudRec.cloudUpdatedMs > localUpdatedMs || localComparable !== cloudComparable) {
              entriesChanged = true;
            } else if (local.cloudSyncedAt !== cloudRec.syncedIso) {
              quietSyncStampNeeded = true;
            }
            nextEntries.push(mergedEntry);
          }
          return;
        }

        // Absent in Supabase response:
        // If previously cloud-synced & not currently uploading, another PC deleted it -> prune cleanly.
        if (local.cloudSyncedAt && !inFlightUpsertLedgerIds.has(local.id)) {
          prunedEntries.push(local);
          entriesChanged = true;
          return;
        }

        // Unsynced offline/in-flight creation -> keep locally and push to cloud
        nextEntries.push(local);
        if (!inFlightUpsertLedgerIds.has(local.id)) {
          unsyncedEntriesToPush.push(local);
        }
      });

      // Add entries newly created on other PCs
      if (cloudEntryMap.size > 0) {
        entriesChanged = true;
        cloudEntryMap.forEach(({ cloudEntry }) => {
          nextEntries.unshift(cloudEntry);
        });
      }

      let finalEntries = nextEntries;
      if (prunedEntries.length > 0) {
        finalEntries = rollbackShortfillsFromDeletedEntries(prunedEntries, nextEntries);
      }

      if (entriesChanged) {
        saveCFSLedgerEntries(finalEntries);
        dispatchLedgerSyncEvents();
      } else if (quietSyncStampNeeded && typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(CFS_LEDGER_STORAGE_KEY, JSON.stringify(finalEntries));
        } catch {
          // non-fatal
        }
      }

      // --- Reconcile Movement Logs (with Cross-PC Delete Pruning) ---
      const cloudLogMap = new Map<string, InventoryMovementRecord>();
      if (Array.isArray(logsRes.data)) {
        logsRes.data.forEach((row: any) => {
          if (!row?.id || !row?.payload) return;
          const rawLog = row.payload as InventoryMovementRecord;
          const syncedIso = rawLog.cloudSyncedAt || row.created_at || cloudNowIso;
          cloudLogMap.set(row.id, { ...rawLog, cloudSyncedAt: syncedIso });
        });
      }

      const localLogs = getPersistedMovementLogs();
      const nextLogs: InventoryMovementRecord[] = [];
      const unsyncedLogsToPush: InventoryMovementRecord[] = [];
      let logsChanged = false;
      let quietLogStampNeeded = false;

      localLogs.forEach((localLog) => {
        if (inFlightDeleteLogIds.has(localLog.id)) {
          logsChanged = true;
          return;
        }

        const cloudLog = cloudLogMap.get(localLog.id);
        if (cloudLog) {
          cloudLogMap.delete(localLog.id);
          if (localLog.cloudSyncedAt !== cloudLog.cloudSyncedAt) {
            quietLogStampNeeded = true;
          }
          nextLogs.push({ ...localLog, ...cloudLog });
          return;
        }

        if (localLog.cloudSyncedAt && !inFlightUpsertLogIds.has(localLog.id)) {
          logsChanged = true;
          return;
        }

        nextLogs.push(localLog);
        if (!inFlightUpsertLogIds.has(localLog.id)) {
          unsyncedLogsToPush.push(localLog);
        }
      });

      if (cloudLogMap.size > 0) {
        logsChanged = true;
        cloudLogMap.forEach((cloudLog) => {
          nextLogs.unshift(cloudLog);
        });
      }

      if (logsChanged) {
        savePersistedMovementLogs(nextLogs);
        dispatchLedgerSyncEvents();
      } else if (quietLogStampNeeded) {
        savePersistedMovementLogs(nextLogs);
      }

      // Push any offline/unsynced local creations/updates up to Supabase
      if (unsyncedEntriesToPush.length > 0 || unsyncedLogsToPush.length > 0) {
        await Promise.allSettled([
          ...unsyncedEntriesToPush.map((e) => syncEntryToCloud(e)),
          ...unsyncedLogsToPush.map((l) => syncMovementLogToCloud(l))
        ]);
      }

      updateSyncStatus('synced');
      return {
        entries: getCFSLedgerEntries(),
        logs: getPersistedMovementLogs()
      };
    } catch (err: any) {
      console.warn('[Supabase] Hydration caught error:', err);
      updateSyncStatus('error');
      return {
        entries: getCFSLedgerEntries(),
        logs: getPersistedMovementLogs(),
        error: err?.message || 'Hydration exception'
      };
    } finally {
      activeInventoryHydrationPromise = null;
    }
  })();

  return activeInventoryHydrationPromise;
}

function handleLedgerRealtimePayload(payload: any): void {
  const eventType = String(payload?.eventType || '').toUpperCase();
  if (eventType === 'DELETE') {
    const deletedId = payload?.old?.id as string | undefined;
    if (!deletedId) return;
    const existing = getCFSLedgerEntries();
    const target = existing.find((e) => e.id === deletedId);
    if (!target) return;
    const remaining = existing.filter((e) => e.id !== deletedId);
    const updatedRemaining = rollbackShortfillsFromDeletedEntries([target], remaining);
    saveCFSLedgerEntries(updatedRemaining);
    dispatchLedgerSyncEvents();
    return;
  }

  if (eventType === 'INSERT' || eventType === 'UPDATE') {
    const row = payload?.new as any;
    const rawEntry = row?.payload as CFSLedgerEntry | undefined;
    if (!rawEntry?.id || inFlightDeleteLedgerIds.has(rawEntry.id)) return;

    const syncedIso = rawEntry.cloudSyncedAt || row?.updated_at || new Date().toISOString();
    const incoming = recomputeCFSDerivedFields({ ...rawEntry, cloudSyncedAt: syncedIso });
    const incomingMs = new Date(rawEntry.updatedAt || row?.updated_at || rawEntry.createdAt || 0).getTime();

    const existing = getCFSLedgerEntries();
    const idx = existing.findIndex((e) => e.id === incoming.id);
    if (idx === -1) {
      saveCFSLedgerEntries([incoming, ...existing]);
      dispatchLedgerSyncEvents();
      return;
    }

    const current = existing[idx];
    const currentMs = new Date(current.updatedAt || current.createdAt || 0).getTime();
    if (incomingMs < currentMs) return;

    const currentComparable = JSON.stringify({ ...current, cloudSyncedAt: undefined });
    const incomingComparable = JSON.stringify({ ...incoming, cloudSyncedAt: undefined });
    if (currentComparable === incomingComparable) {
      if (current.cloudSyncedAt !== syncedIso) {
        markLedgerEntryCloudSyncedQuietly(current.id, current.updatedAt || current.createdAt, syncedIso);
      }
      return;
    }

    const updated = [...existing];
    const mergedNotes = mergeInvoiceNotesLists(current.invoiceNotes, incoming.invoiceNotes);
    updated[idx] = recomputeCFSDerivedFields({
      ...current,
      ...incoming,
      ...(mergedNotes.length > 0 ? { invoiceNotes: mergedNotes } : {})
    });
    saveCFSLedgerEntries(updated);
    dispatchLedgerSyncEvents();
  }
}

function handleMovementLogRealtimePayload(payload: any): void {
  const eventType = String(payload?.eventType || '').toUpperCase();
  if (eventType === 'DELETE') {
    const deletedId = payload?.old?.id as string | undefined;
    if (!deletedId) return;
    const existing = getPersistedMovementLogs();
    if (!existing.some((l) => l.id === deletedId)) return;
    savePersistedMovementLogs(existing.filter((l) => l.id !== deletedId));
    dispatchLedgerSyncEvents();
    return;
  }

  if (eventType === 'INSERT' || eventType === 'UPDATE') {
    const row = payload?.new as any;
    const rawLog = row?.payload as InventoryMovementRecord | undefined;
    if (!rawLog?.id || inFlightDeleteLogIds.has(rawLog.id)) return;

    const syncedIso = rawLog.cloudSyncedAt || row?.created_at || new Date().toISOString();
    const incoming: InventoryMovementRecord = { ...rawLog, cloudSyncedAt: syncedIso };
    const existing = getPersistedMovementLogs();
    const idx = existing.findIndex((l) => l.id === incoming.id);
    if (idx === -1) {
      savePersistedMovementLogs([incoming, ...existing]);
      dispatchLedgerSyncEvents();
      return;
    }

    const currentComparable = JSON.stringify({ ...existing[idx], cloudSyncedAt: undefined });
    const incomingComparable = JSON.stringify({ ...incoming, cloudSyncedAt: undefined });
    if (currentComparable === incomingComparable) return;

    const updated = [...existing];
    updated[idx] = { ...existing[idx], ...incoming };
    savePersistedMovementLogs(updated);
    dispatchLedgerSyncEvents();
  }
}

let activeInventoryRealtimeRefs = 0;
let inventoryRealtimeChannel: any = null;
let removeInventoryWindowListeners: (() => void) | null = null;
let lastInventoryCatchUpAtMs = 0;

/**
 * Subscribes to live Supabase Realtime postgres_changes on cfs_inventory_ledger and
 * cfs_movement_logs, plus focus/visibility/online catch-up hydration across PCs.
 */
export function subscribeInventoryRealtime(): () => void {
  if (typeof window === 'undefined') return () => {};
  activeInventoryRealtimeRefs += 1;

  if (activeInventoryRealtimeRefs === 1 && supabase && isSupabaseConfigured()) {
    const client = supabase;
    inventoryRealtimeChannel = client
      .channel('ekdant-cfs-live-sync')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'cfs_inventory_ledger' },
        (payload) => handleLedgerRealtimePayload(payload)
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'cfs_movement_logs' },
        (payload) => handleMovementLogRealtimePayload(payload)
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          updateSyncStatus('synced');
        }
      });

    const triggerCatchUpHydration = () => {
      const now = Date.now();
      if (now - lastInventoryCatchUpAtMs < 3000) return;
      lastInventoryCatchUpAtMs = now;
      void hydrateInventoryFromSupabase();
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        triggerCatchUpHydration();
      }
    };

    window.addEventListener('focus', triggerCatchUpHydration);
    window.addEventListener('online', triggerCatchUpHydration);
    document.addEventListener('visibilitychange', handleVisibility);

    removeInventoryWindowListeners = () => {
      window.removeEventListener('focus', triggerCatchUpHydration);
      window.removeEventListener('online', triggerCatchUpHydration);
      document.removeEventListener('visibilitychange', handleVisibility);
    };

    lastInventoryCatchUpAtMs = Date.now();
    void hydrateInventoryFromSupabase();
  }

  return () => {
    activeInventoryRealtimeRefs = Math.max(0, activeInventoryRealtimeRefs - 1);
    if (activeInventoryRealtimeRefs === 0) {
      if (inventoryRealtimeChannel && supabase) {
        void supabase.removeChannel(inventoryRealtimeChannel);
        inventoryRealtimeChannel = null;
      }
      if (removeInventoryWindowListeners) {
        removeInventoryWindowListeners();
        removeInventoryWindowListeners = null;
      }
    }
  };
}

/**
 * Live Multi-PC Double-Dispatch Guard:
 * Hydrates fresh state from Supabase (when configured) and verifies every targeted pallet
 * is still IN_WAREHOUSE with enough floor units before committing Stock-Out deduction.
 */
export async function verifyPalletsAvailableForDispatch(
  shipment: ExtractedShipmentJSON
): Promise<{ ok: true } | { ok: false; conflictMessage: string }> {
  if (supabase && isSupabaseConfigured()) {
    const res = await hydrateInventoryFromSupabase();
    if (res.error) {
      return {
        ok: false,
        conflictMessage: `Could not verify live warehouse stock against Supabase (${res.error}). Please retry so pallets are not double-dispatched.`
      };
    }
  }

  const freshEntries = getCFSLedgerEntries();
  const targetPalletIds = new Set(shipment.selectedPalletIds || []);
  const targetInvoiceSet = new Set(
    (shipment.invoiceNumbers || []).map((i) => i.trim().toUpperCase()).filter(Boolean)
  );
  const targetLedgerIdSet = new Set(shipment.sourceLedgerIds || []);

  // Shipments created from raw uploads without warehouse ledger links don't deduct ledger pallets
  if (targetLedgerIdSet.size === 0 && targetInvoiceSet.size === 0 && targetPalletIds.size === 0) {
    return { ok: true };
  }

  const matchingEntries = freshEntries.filter(
    (e) =>
      targetLedgerIdSet.has(e.id) ||
      targetInvoiceSet.has((e.customInvoiceNo || '').trim().toUpperCase())
  );

  // If no ledger entry matches at all: either uploaded PDF wasn't linked to ledger OR linked ledger was deleted
  const hasExplicitLedgerLink = targetLedgerIdSet.size > 0 || targetPalletIds.size > 0;
  if (matchingEntries.length === 0) {
    if (hasExplicitLedgerLink) {
      dispatchLedgerSyncEvents();
      return {
        ok: false,
        conflictMessage: `Target warehouse ledger entry (${(shipment.invoiceNumbers || []).join(', ') || 'selected stock'}) no longer exists — it may have been deleted on another PC.`
      };
    }
    return { ok: true };
  }

  const conflicts: string[] = [];

  if (targetPalletIds.size > 0) {
    targetPalletIds.forEach((palletId) => {
      let foundEntry: CFSLedgerEntry | null = null;
      let foundPallet: PalletStockUnit | null = null;
      for (const entry of matchingEntries) {
        const match = (entry.pallets || []).find((p) => p.id === palletId);
        if (match) {
          foundEntry = entry;
          foundPallet = match;
          break;
        }
      }

      if (!foundEntry || !foundPallet) {
        conflicts.push(`Selected pallet (${palletId}) was removed or split on another PC.`);
        return;
      }

      if (foundPallet.status !== 'IN_WAREHOUSE') {
        const containerSuffix = foundPallet.containerNo ? ` into Container ${foundPallet.containerNo}` : '';
        conflicts.push(
          `Invoice ${foundEntry.customInvoiceNo} Pallet #${foundPallet.palletNumber} is already ${foundPallet.status}${containerSuffix}.`
        );
        return;
      }

      const availableUnits = foundPallet.receivedBatteries ?? 0;
      const requestedUnits = shipment.selectedPalletUnits?.[foundPallet.id] ?? foundPallet.allocatedUnits ?? availableUnits;
      if (availableUnits <= 0 || requestedUnits > availableUnits) {
        conflicts.push(
          `Invoice ${foundEntry.customInvoiceNo} Pallet #${foundPallet.palletNumber} has ${availableUnits} floor unit(s) available, cannot dispatch ${requestedUnits}.`
        );
      }
    });
  } else {
    const anyAvailable = matchingEntries.some((entry) =>
      (entry.pallets || []).some((p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries ?? 0) > 0)
    );
    if (!anyAvailable) {
      conflicts.push(
        `All pallets for Invoice ${(shipment.invoiceNumbers || []).join(', ') || matchingEntries.map((e) => e.customInvoiceNo).join(', ')} have already been dispatched on another PC.`
      );
    }
  }

  if (conflicts.length > 0) {
    dispatchLedgerSyncEvents();
    return {
      ok: false,
      conflictMessage: `${conflicts.slice(0, 3).join(' ')}${conflicts.length > 3 ? ` (+${conflicts.length - 3} more)` : ''}`
    };
  }

  return { ok: true };
}

export function exportInventoryBackupJson(): void {
  if (typeof window === 'undefined') return;
  const data = {
    version: '1.0',
    exportedAt: new Date().toISOString(),
    ledgerEntries: getCFSLedgerEntries(),
    movementLogs: getPersistedMovementLogs(),
    deletedLogIds: getDeletedMovementLogIds()
  };
  const jsonStr = JSON.stringify(data, null, 2);
  const blob = new Blob([jsonStr], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ekdant_warehouse_backup_${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  logAppActivity({
    category: 'EXPORT',
    action: 'Exported Backup JSON',
    summary: 'Downloaded full Warehouse JSON backup',
    details: {
      ledgerEntries: data.ledgerEntries.length,
      movementLogs: data.movementLogs.length
    }
  });
}

export async function importInventoryBackupJson(jsonString: string): Promise<{
  success: boolean;
  entriesCount?: number;
  logsCount?: number;
  error?: string;
}> {
  try {
    const data = JSON.parse(jsonString);
    if (!data || (!Array.isArray(data.ledgerEntries) && !Array.isArray(data.movementLogs))) {
      return { success: false, error: 'Invalid backup format. Expected ledgerEntries or movementLogs.' };
    }

    let entriesCount = 0;
    if (Array.isArray(data.ledgerEntries)) {
      const validEntries: CFSLedgerEntry[] = data.ledgerEntries.map((e: any) => recomputeCFSDerivedFields(e));
      saveCFSLedgerEntries(validEntries);
      entriesCount = validEntries.length;
      validEntries.forEach((entry) => syncEntryToCloud(entry));
    }

    let logsCount = 0;
    if (Array.isArray(data.movementLogs)) {
      savePersistedMovementLogs(data.movementLogs);
      logsCount = data.movementLogs.length;
      data.movementLogs.forEach((log: any) => syncMovementLogToCloud(log));
    }

    if (Array.isArray(data.deletedLogIds)) {
      saveDeletedMovementLogIds(data.deletedLogIds);
    }

    logAppActivity({
      category: 'SYSTEM',
      action: 'Imported Backup JSON',
      summary: `Restored ${entriesCount} ledger entries and ${logsCount} movement logs from JSON backup`,
      details: { entriesCount, logsCount }
    });

    return { success: true, entriesCount, logsCount };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to parse JSON backup' };
  }
}

// Alias for closed-loop workspace dispatch deduction
export const deductInventoryOnDispatch = executeWorkspaceDispatch;

// =========================================================================
// Sprint 7.1: Manual Inward, Shortfall (PALLET vs UNITS) & Multi-Short-Fill
// =========================================================================

export interface ManualInwardShortfallInput {
  mode: ShortfallMode; // 'PALLET' | 'UNITS'
  palletNumber: string | number;
  billedUnits: number;
  shortfallUnits: number;
}

export interface ManualInwardShortFillInput {
  priorShortfallInvoiceNo: string;
  priorShortfallLedgerId?: string;
  palletNumber?: string | number;
  arrivedPalletNumber?: string | number;
  unitsFilled: number;
  regularUnits?: number;
  grossWeightKg?: number;
  netWeightKg?: number;
}

export interface RecordManualInwardParams {
  existingEntryId?: string;
  inwardBatchId?: string;
  inwardRefNo?: string;
  customer: string;
  consigneeAddress?: string;
  sourceShipmentJson?: ExtractedShipmentJSON;
  exporterShipper?: string;
  customInvoiceNo: string;
  invoiceDate?: string;
  pod?: string;
  receiptMode: ReceiptMode; // 'RECEIVED_FULL' | 'SHORT_FALL' | 'SHORT_FILL'
  invoicedPallets: number;
  invoicedBatteries: number;
  invoicedGrossWeightKg: number;
  invoicedNetWeightKg?: number;
  actualGrossWeightKg?: number;
  actualNetWeightKg?: number;
  cartingInDate?: string;
  vehicleNo?: string;
  truckReportingDate?: string;
  cartingSlipNo?: string;
  pallets?: {
    palletNumber: number | string;
    model: string;
    brand?: string;
    invoicedBatteries: number;
    receivedBatteries?: number;
    grossWeightKg?: number;
    netWeightKg?: number;
    invoicedGrossWeightKg?: number;
    invoicedNetWeightKg?: number;
    receiptStatus?: PalletRowReceiptStatus;
    partialReceipts?: PartialReceiptLog[];
    pendingUnits?: number;
    truckReportingDate?: string;
    cartingInDate?: string;
    vehicleNo?: string;
    cartingSlipNo?: string;
    remarks?: string;
  }[];
  shortfallInputs?: ManualInwardShortfallInput[];
  shortFillInputs?: ManualInwardShortFillInput[];
  month?: string;
  remarks?: string;
  invoiceNotes?: InvoiceNoteEntry[];
  finalInvoiceUploaded?: boolean;
  finalInvoice?: FinalInvoiceSnapshot;
  suppressActivityLog?: boolean;
}

export function getNextInwardRefNo(): string {
  const existing = getCFSLedgerEntries();
  let maxNum = 0;
  existing.forEach((e) => {
    if (e.inwardRefNo) {
      const m = e.inwardRefNo.match(/(\d+)$/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (!isNaN(n) && n > maxNum) maxNum = n;
      }
    }
  });
  return `INW-${String(maxNum + 1).padStart(3, '0')}`;
}

/**
 * Records a manual stock-inward with exact weights, shortfall handling, or short-fill reconciliation.
 */
export function recordManualInward(params: RecordManualInwardParams): CFSLedgerEntry {
  const allExistingLedgers = getCFSLedgerEntries();
  const existingEntry = params.existingEntryId ? allExistingLedgers.find((e) => e.id === params.existingEntryId) : null;

  const today = formatToDDMMYYYY(new Date());
  const entryMonth = params.month || (existingEntry?.month) || getMonthFromDate(params.cartingInDate || params.truckReportingDate || new Date());
  const entryId = existingEntry ? existingEntry.id : `cfs_inw_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

  const invoicedGrossKg = toExactWeight(params.invoicedGrossWeightKg);
  const invoicedNetKg = params.invoicedNetWeightKg !== undefined ? toExactWeight(params.invoicedNetWeightKg) : undefined;
  const actualGrossKg = params.actualGrossWeightKg !== undefined ? toExactWeight(params.actualGrossWeightKg) : invoicedGrossKg;
  const actualNetKg = params.actualNetWeightKg !== undefined ? toExactWeight(params.actualNetWeightKg) : invoicedNetKg;

  // Synthesize or map pallets
  let rawPallets = params.pallets && params.pallets.length > 0 ? params.pallets : [];
  if (rawPallets.length === 0 && params.invoicedPallets > 0) {
    const avgUnits = Math.floor(params.invoicedBatteries / params.invoicedPallets);
    const unitRemainder = params.invoicedBatteries - (avgUnits * params.invoicedPallets);
    const avgGross = invoicedGrossKg > 0 ? invoicedGrossKg / params.invoicedPallets : 0;
    const avgNet = (invoicedNetKg || 0) > 0 ? (invoicedNetKg! / params.invoicedPallets) : 0;

    for (let i = 1; i <= params.invoicedPallets; i++) {
      const units = i === params.invoicedPallets ? avgUnits + unitRemainder : avgUnits;
      rawPallets.push({
        palletNumber: i,
        model: 'STANDARD',
        invoicedBatteries: units,
        receivedBatteries: units,
        grossWeightKg: toExactWeight(avgGross),
        netWeightKg: toExactWeight(avgNet)
      });
    }
  }

  // Pre-resolve proportional decimal weights across raw pallets with exact remainder balancing (0.00 kg drift)
  const totalPalletUnits = rawPallets.reduce((sum, p) => sum + (p.invoicedBatteries || 0), 0);
  const hasShortfallInputs = Boolean(params.shortfallInputs && params.shortfallInputs.length > 0);
  const denominatorUnits = hasShortfallInputs && params.invoicedBatteries > 0
    ? params.invoicedBatteries
    : (totalPalletUnits > 0 ? totalPalletUnits : (rawPallets.length || 1));

  let accumulatedGross = 0;
  let accumulatedNet = 0;

  const sourcePalletWeightMap = new Map<string, { grossWeightKg: number; netWeightKg: number }>();
  const resolvedSourceJson = params.sourceShipmentJson || existingEntry?.sourceShipmentJson;
  (resolvedSourceJson?.pallets || []).forEach((sp) => {
    const k = cleanPalletNumber(sp.palletNumber).toUpperCase();
    if (k && (sp.grossWeightKg || 0) > 0) {
      const prev = sourcePalletWeightMap.get(k);
      if (prev) {
        prev.grossWeightKg = toExactWeight(prev.grossWeightKg + (sp.grossWeightKg || 0));
        prev.netWeightKg = toExactWeight(prev.netWeightKg + (sp.netWeightKg || 0));
      } else {
        sourcePalletWeightMap.set(k, {
          grossWeightKg: toExactWeight(sp.grossWeightKg || 0),
          netWeightKg: toExactWeight(sp.netWeightKg || 0)
        });
      }
    }
  });

  const existingPalletWeightMap = new Map<string, { grossWeightKg: number; netWeightKg: number }>();
  (existingEntry?.pallets || []).forEach((ep) => {
    const k = cleanPalletNumber(ep.palletNumber).toUpperCase();
    const eg = (ep.invoicedGrossWeightKg || 0) > 0 ? ep.invoicedGrossWeightKg! : (ep.grossWeightKg || 0);
    const en = (ep.invoicedNetWeightKg || 0) > 0 ? ep.invoicedNetWeightKg! : (ep.netWeightKg || 0);
    if (k && eg > 0) {
      existingPalletWeightMap.set(k, { grossWeightKg: toExactWeight(eg), netWeightKg: toExactWeight(en) });
    }
  });

  const resolvedRawPallets = rawPallets.map((p, idx) => {
    const isLast = idx === rawPallets.length - 1;
    const pKey = cleanPalletNumber(p.palletNumber).toUpperCase();
    const srcWt = sourcePalletWeightMap.get(pKey) || existingPalletWeightMap.get(pKey);
    let palletGross: number;
    let palletNet: number;

    if (p.grossWeightKg !== undefined && p.grossWeightKg > 0) {
      palletGross = toExactWeight(p.grossWeightKg);
    } else if (p.invoicedGrossWeightKg !== undefined && p.invoicedGrossWeightKg > 0) {
      palletGross = toExactWeight(p.invoicedGrossWeightKg);
    } else if (p.receiptStatus !== 'NOT_RECEIVED' && srcWt && srcWt.grossWeightKg > 0) {
      palletGross = srcWt.grossWeightKg;
    } else if (p.grossWeightKg !== undefined) {
      palletGross = toExactWeight(p.grossWeightKg);
    } else {
      if (isLast && !hasShortfallInputs) {
        palletGross = toExactWeight(Math.max(0, invoicedGrossKg - accumulatedGross));
      } else {
        const units = p.receivedBatteries ?? p.invoicedBatteries ?? 0;
        const ratio = denominatorUnits > 0 ? units / denominatorUnits : (1 / (rawPallets.length || 1));
        palletGross = toExactWeight(invoicedGrossKg * ratio);
        accumulatedGross = toExactWeight(accumulatedGross + palletGross);
      }
    }

    if (p.netWeightKg !== undefined && p.netWeightKg > 0) {
      palletNet = toExactWeight(p.netWeightKg);
    } else if (p.invoicedNetWeightKg !== undefined && p.invoicedNetWeightKg > 0) {
      palletNet = toExactWeight(p.invoicedNetWeightKg);
    } else if (p.receiptStatus !== 'NOT_RECEIVED' && srcWt && srcWt.netWeightKg > 0) {
      palletNet = srcWt.netWeightKg;
    } else if (p.netWeightKg !== undefined) {
      palletNet = toExactWeight(p.netWeightKg);
    } else if (invoicedNetKg !== undefined) {
      if (isLast && !hasShortfallInputs) {
        palletNet = toExactWeight(Math.max(0, invoicedNetKg - accumulatedNet));
      } else {
        const units = p.receivedBatteries ?? p.invoicedBatteries ?? 0;
        const ratio = denominatorUnits > 0 ? units / denominatorUnits : (1 / (rawPallets.length || 1));
        palletNet = toExactWeight(invoicedNetKg * ratio);
        accumulatedNet = toExactWeight(accumulatedNet + palletNet);
      }
    } else {
      palletNet = 0;
    }

    const invoicedPalletGross =
      p.invoicedGrossWeightKg !== undefined && p.invoicedGrossWeightKg > 0
        ? toExactWeight(p.invoicedGrossWeightKg)
        : palletGross > 0
        ? palletGross
        : (srcWt?.grossWeightKg || 0);
    const invoicedPalletNet =
      p.invoicedNetWeightKg !== undefined && p.invoicedNetWeightKg > 0
        ? toExactWeight(p.invoicedNetWeightKg)
        : palletNet > 0
        ? palletNet
        : (srcWt?.netWeightKg || 0);

    return {
      ...p,
      grossWeightKg: palletGross,
      netWeightKg: palletNet,
      invoicedGrossWeightKg: invoicedPalletGross,
      invoicedNetWeightKg: invoicedPalletNet
    };
  });

  const finalPalletMap = new Map<string, FinalInvoicePalletRow>();
  const resolvedFinalInv = params.finalInvoice ?? existingEntry?.finalInvoice;
  const resolvedFinalUploaded = params.finalInvoiceUploaded ?? existingEntry?.finalInvoiceUploaded ?? false;
  if (resolvedFinalUploaded && resolvedFinalInv?.pallets) {
    resolvedFinalInv.pallets.forEach((fp) => {
      const k = cleanPalletNumber(fp.palletNumber).toUpperCase();
      if (k) finalPalletMap.set(k, fp);
    });
  }

  // 1. Physically received stock enters active floor stock (IN_WAREHOUSE)
  // Pallets marked NOT_RECEIVED stay in PENDING_GATE_IN with 0 floor units.
  // Pallets marked PARTIALLY_RECEIVED occupy floor space with landed units and pro-rata weight.
  const finalPalletUnits: PalletStockUnit[] = resolvedRawPallets.map((p, idx) => {
    const rStatus: PalletRowReceiptStatus = p.receiptStatus || 'RECEIVED';
    const invBat = p.invoicedBatteries || 0;
    const matchedFinalPlt = finalPalletMap.get(cleanPalletNumber(p.palletNumber).toUpperCase());
    let recBat = invBat;
    let pendUnits = 0;
    let floorStatus: 'IN_WAREHOUSE' | 'PENDING_GATE_IN' = 'IN_WAREHOUSE';
    let pGross = p.grossWeightKg;
    let pNet = p.netWeightKg;

    if (rStatus === 'NOT_RECEIVED') {
      recBat = 0;
      pendUnits = invBat;
      floorStatus = 'PENDING_GATE_IN';
      pGross = 0;
      pNet = 0;
    } else if (rStatus === 'PARTIALLY_RECEIVED') {
      recBat = p.receivedBatteries !== undefined ? p.receivedBatteries : invBat;
      pendUnits = Math.max(0, invBat - recBat);
      floorStatus = 'IN_WAREHOUSE';
      const scaled = scalePalletWeightsKeepingTare(p.grossWeightKg, p.netWeightKg, invBat, recBat);
      pGross = scaled.grossWeightKg;
      pNet = scaled.netWeightKg;
    } else if (rStatus === 'SHORTFALL') {
      recBat = p.receivedBatteries !== undefined ? p.receivedBatteries : 0;
      pendUnits = 0;
      floorStatus = recBat > 0 ? 'IN_WAREHOUSE' : 'PENDING_GATE_IN';
      if (recBat > 0 && matchedFinalPlt && matchedFinalPlt.grossWeightKg > 0 && matchedFinalPlt.quantity === recBat) {
        pGross = toExactWeight(matchedFinalPlt.grossWeightKg);
        pNet = toExactWeight(matchedFinalPlt.netWeightKg || scalePalletWeightsKeepingTare(p.grossWeightKg, p.netWeightKg, invBat, recBat).netWeightKg);
      } else {
        const scaled = scalePalletWeightsKeepingTare(p.grossWeightKg, p.netWeightKg, invBat, recBat);
        pGross = scaled.grossWeightKg;
        pNet = scaled.netWeightKg;
      }
    } else {
      recBat = invBat;
      pendUnits = 0;
      floorStatus = 'IN_WAREHOUSE';
      if (matchedFinalPlt && matchedFinalPlt.grossWeightKg > 0 && matchedFinalPlt.quantity === recBat) {
        pGross = toExactWeight(matchedFinalPlt.grossWeightKg);
        pNet = toExactWeight(matchedFinalPlt.netWeightKg || pGross);
      }
    }

    const rawPltNum = String(p.palletNumber ?? '').trim();
    const safePltNum = !rawPltNum || rawPltNum.toUpperCase() === 'NULL' ? 'NULL' : p.palletNumber;
    return {
      id: `plt-${params.customInvoiceNo}-${safePltNum}-${Date.now()}-${idx}`,
      palletNumber: safePltNum,
      model: p.model || 'STANDARD',
      brand: p.brand || '',
      invoicedBatteries: invBat,
      receivedBatteries: recBat,
      remainingUnits: recBat,
      pendingUnits: pendUnits,
      receiptStatus: rStatus,
      partialReceipts: p.partialReceipts || (rStatus === 'PARTIALLY_RECEIVED' && recBat > 0 ? [{
        id: `pr_${Date.now()}_${idx}`,
        arrivalDate: params.cartingInDate || today,
        unitsReceived: recBat,
        recordedAt: new Date().toISOString()
      }] : []),
      grossWeightKg: pGross,
      netWeightKg: pNet,
      invoicedGrossWeightKg: (p.invoicedGrossWeightKg || 0) > 0 ? p.invoicedGrossWeightKg : undefined,
      invoicedNetWeightKg: (p.invoicedNetWeightKg || 0) > 0 ? p.invoicedNetWeightKg : undefined,
      status: floorStatus,
      invoiceNumber: params.customInvoiceNo,
      truckReportingDate: p.truckReportingDate || undefined,
      cartingInDate: p.cartingInDate || undefined,
      vehicleNo: p.vehicleNo ? p.vehicleNo.trim().toUpperCase() : undefined,
      cartingSlipNo: p.cartingSlipNo || undefined,
      remarks: p.remarks || undefined
    };
  });

  const shortfallRecords: ShortfallRecord[] = [];
  let totalShortfallPallets = 0;
  let totalShortfallBatteries = 0;

  // 2. Shortfall inputs are recorded strictly in the shortfall backlog (never on floor)
  if (params.shortfallInputs && params.shortfallInputs.length > 0) {
    params.shortfallInputs.forEach((sf, sfIdx) => {
      const pNumStr = String(sf.palletNumber).trim();
      const sfUnits = sf.shortfallUnits || sf.billedUnits || 0;
      if (sfUnits <= 0) return;

      if (sf.mode === 'PALLET') {
        totalShortfallPallets += 1;
      }
      totalShortfallBatteries += sfUnits;

      shortfallRecords.push({
        id: `sf-${params.customInvoiceNo}-${pNumStr}-${Date.now()}_${sfIdx}`,
        mode: sf.mode,
        palletNumber: sf.palletNumber,
        billedUnits: sf.billedUnits || sfUnits,
        shortfallUnits: sfUnits,
        remainingShortfallUnits: sfUnits,
        openedDate: today,
        openedMonth: entryMonth,
        status: 'OPEN',
        linkedShortFills: []
      });
    });
  }

  // 3. Process short fill links against prior shortfall entries (multi-row sequential safe)
  if (params.shortFillInputs && params.shortFillInputs.length > 0) {
    const shortFillInputs = params.shortFillInputs;

    // Group short fill inputs by prior invoice so all rows update prior invoice atomically
    const inputsByPriorInvoice = new Map<string, ManualInwardShortFillInput[]>();
    shortFillInputs.forEach((sfi) => {
      const key = cleanInvoiceNumber(sfi.priorShortfallInvoiceNo) || (sfi.priorShortfallLedgerId || '').trim();
      if (!key) return;
      const list = inputsByPriorInvoice.get(key) || [];
      list.push(sfi);
      inputsByPriorInvoice.set(key, list);
    });

    inputsByPriorInvoice.forEach((sfInputs) => {
      const allLedger = getCFSLedgerEntries();
      const firstInput = sfInputs[0];
      const targetClean = cleanInvoiceNumber(firstInput.priorShortfallInvoiceNo);
      const priorEntry = allLedger.find(
        (e) => (firstInput.priorShortfallLedgerId && e.id === firstInput.priorShortfallLedgerId) ||
               (targetClean && cleanInvoiceNumber(e.customInvoiceNo) === targetClean)
      );

      if (!priorEntry) return;

      let totalUnitsAllocated = 0;
      let totalPalletsAllocated = 0;
      let totalGrossAllocated = 0;
      let totalNetAllocated = 0;
      let currentShortfalls = priorEntry.shortfalls ? [...priorEntry.shortfalls] : [];

      sfInputs.forEach((sfi) => {
        let unitsToAllocate = sfi.unitsFilled;
        totalUnitsAllocated += unitsToAllocate;
        totalGrossAllocated = toExactWeight(totalGrossAllocated + (sfi.grossWeightKg || 0));
        totalNetAllocated = toExactWeight(totalNetAllocated + (sfi.netWeightKg || 0));

        if (currentShortfalls.length > 0) {
          const sfiPalletClean = cleanPalletNumber(sfi.palletNumber);
          const openShortfalls = currentShortfalls.filter(
            (sf) => sf.status !== 'CLEARED' && sf.status !== 'FULFILLED' && (sf.remainingShortfallUnits ?? sf.shortfallUnits) > 0
          );
          const singleOpenMatch = openShortfalls.length === 1 ? openShortfalls[0] : null;

          currentShortfalls = currentShortfalls.map((sf) => {
            if (unitsToAllocate <= 0 || sf.status === 'CLEARED' || sf.status === 'FULFILLED') return sf;
            const sfPalletClean = cleanPalletNumber(sf.palletNumber);
            const matchPallet = !sfi.palletNumber || sfPalletClean === sfiPalletClean || (singleOpenMatch && sf.id === singleOpenMatch.id);
            if (!matchPallet) return sf;

            const remUnits = sf.remainingShortfallUnits ?? sf.shortfallUnits;
            const fillAmt = Math.min(unitsToAllocate, remUnits);
            const unitShare = sfi.unitsFilled > 0 ? fillAmt / sfi.unitsFilled : 1;
            unitsToAllocate -= fillAmt;
            const newRemaining = Math.max(0, remUnits - fillAmt);
            const isCleared = newRemaining === 0;
            if (sf.mode === 'PALLET' && isCleared) {
              totalPalletsAllocated += 1;
            }

            const linked: LinkedShortFill = {
              shortFillInvoiceNo: params.customInvoiceNo,
              shortFillLedgerId: entryId,
              palletNumber: sf.palletNumber,
              arrivedPalletNumber: sfi.arrivedPalletNumber,
              unitsFilled: fillAmt,
              grossWeightKg: sfi.grossWeightKg ? toExactWeight(sfi.grossWeightKg * unitShare) : undefined,
              netWeightKg: sfi.netWeightKg ? toExactWeight(sfi.netWeightKg * unitShare) : undefined,
              filledDate: today,
              filledMonth: entryMonth
            };

            return {
              ...sf,
              remainingShortfallUnits: newRemaining,
              status: isCleared ? ('CLEARED' as const) : ('PARTIAL_FILL' as const),
              clearedDate: isCleared ? today : sf.clearedDate,
              clearedMonth: isCleared ? entryMonth : sf.clearedMonth,
              linkedShortFills: [...(sf.linkedShortFills || []), linked]
            };
          });
        } else {
          // Prior entry had no shortfalls array, synthesize a shortfall record and fulfill it
          const sfUnits = Math.min(unitsToAllocate, priorEntry.shortfallBatteries || unitsToAllocate);
          const isPalletMode = (priorEntry.shortfallPallets || 0) > 0;
          if (isPalletMode) totalPalletsAllocated += 1;
          const unitShare = sfi.unitsFilled > 0 ? sfUnits / sfi.unitsFilled : 1;

          const linked: LinkedShortFill = {
            shortFillInvoiceNo: params.customInvoiceNo,
            shortFillLedgerId: entryId,
            palletNumber: sfi.palletNumber || '1',
            arrivedPalletNumber: sfi.arrivedPalletNumber,
            unitsFilled: sfUnits,
            grossWeightKg: sfi.grossWeightKg ? toExactWeight(sfi.grossWeightKg * unitShare) : undefined,
            netWeightKg: sfi.netWeightKg ? toExactWeight(sfi.netWeightKg * unitShare) : undefined,
            filledDate: today,
            filledMonth: entryMonth
          };

          currentShortfalls.push({
            id: `sf-${priorEntry.customInvoiceNo}-${sfi.palletNumber || '1'}-${Date.now()}`,
            mode: isPalletMode ? 'PALLET' : 'UNITS',
            palletNumber: sfi.palletNumber || '1',
            billedUnits: sfUnits,
            shortfallUnits: sfUnits,
            remainingShortfallUnits: 0,
            status: 'CLEARED',
            openedDate: priorEntry.invoiceDate || today,
            openedMonth: priorEntry.month || entryMonth,
            clearedDate: today,
            clearedMonth: entryMonth,
            linkedShortFills: [linked]
          });
        }
      });

      const remainingShortfallBatteries = currentShortfalls.length > 0
        ? currentShortfalls.reduce((sum, sf) => sum + (sf.status !== 'CLEARED' && sf.status !== 'FULFILLED' ? (sf.remainingShortfallUnits ?? sf.shortfallUnits) : 0), 0)
        : 0;
      const remainingShortfallPallets = currentShortfalls.length > 0
        ? currentShortfalls.filter((sf) => sf.mode === 'PALLET' && sf.status !== 'CLEARED' && sf.status !== 'FULFILLED' && (sf.remainingShortfallUnits ?? sf.shortfallUnits) > 0).length
        : 0;

      // Update prior entry's cleared shortfall status & recovery links (physical recovery units/weights sit on the supplying invoice's floor stock)
      const updatedPriorEntry = recomputeCFSDerivedFields({
        ...priorEntry,
        shortfalls: currentShortfalls,
        shortfallBatteries: remainingShortfallBatteries,
        shortfallPallets: remainingShortfallPallets,
        updatedAt: new Date().toISOString()
      });

      addOrUpdateCFSEntry(updatedPriorEntry);

      // Record Shortfill Fulfillment on target invoice
      recordMovementLog({
        sourceLedgerId: updatedPriorEntry.id,
        receivedDate: today,
        status: 'IN_STOCK',
        direction: 'STOCK_IN',
        customer: updatedPriorEntry.customer,
        customInvoiceNo: updatedPriorEntry.customInvoiceNo,
        modelDescription: `Shortfill Fulfillment (via Inv #${params.customInvoiceNo})`,
        pallets: totalPalletsAllocated,
        batteries: totalUnitsAllocated,
        grossWeightKg: totalGrossAllocated > 0 ? totalGrossAllocated : undefined,
        remainingBalancePallets: updatedPriorEntry.balancePallets || 0,
        remainingBalanceBatteries: updatedPriorEntry.balanceBatteries || 0,
        remarks: `Shortfill Allocated: +${totalUnitsAllocated} units${totalGrossAllocated > 0 ? ` (${totalGrossAllocated} kg)` : ''} received under Inv #${params.customInvoiceNo} to fulfill prior Shortfall`
      }, { suppressAppActivity: true });
    });
  }

  const actualRecPallets = finalPalletUnits.filter((p) => p.status === 'IN_WAREHOUSE').length;
  const actualRecBatteries = finalPalletUnits.reduce((sum, p) => sum + (p.receivedBatteries || 0), 0);
  const actualRecGross = toExactWeight(
    finalPalletUnits.filter((p) => p.status === 'IN_WAREHOUSE').reduce((sum, p) => sum + p.grossWeightKg, 0)
  );
  const actualRecNet = invoicedNetKg !== undefined
    ? toExactWeight(finalPalletUnits.filter((p) => p.status === 'IN_WAREHOUSE').reduce((sum, p) => sum + p.netWeightKg, 0))
    : undefined;

  // Multi-part inward calculation: count pending units & pallets yet to land
  const pendingInwardBatteries = finalPalletUnits.reduce((sum, p) => sum + (p.pendingUnits || 0), 0);
  const pendingInwardPallets = finalPalletUnits.filter((p) => (p.pendingUnits || 0) > 0 || p.status === 'PENDING_GATE_IN').length;
  const isInwardPending = pendingInwardBatteries > 0;

  const computedInvoicedPallets = params.invoicedPallets > 0
    ? params.invoicedPallets
    : finalPalletUnits.length;
  const computedInvoicedBatteries = params.invoicedBatteries > 0
    ? params.invoicedBatteries
    : finalPalletUnits.reduce((sum, p) => sum + (p.invoicedBatteries || p.receivedBatteries || 0), 0);

  const stuffedPallets = existingEntry ? existingEntry.actualStuffedPallets || 0 : 0;
  const stuffedBatteries = existingEntry ? existingEntry.actualStuffedBatteries || 0 : 0;

  const newEntry: CFSLedgerEntry = recomputeCFSDerivedFields({
    id: entryId,
    inwardBatchId: params.inwardBatchId || existingEntry?.inwardBatchId,
    inwardRefNo: params.inwardRefNo || existingEntry?.inwardRefNo,
    createdAt: existingEntry ? existingEntry.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    month: entryMonth,
    customer: params.customer,
    consigneeAddress: params.consigneeAddress || existingEntry?.consigneeAddress || (params.sourceShipmentJson?.consigneeAddress || existingEntry?.sourceShipmentJson?.consigneeAddress || ''),
    sourceShipmentJson: params.sourceShipmentJson || existingEntry?.sourceShipmentJson,
    exporterShipper: params.exporterShipper || (existingEntry?.exporterShipper || ''),
    customInvoiceNo: params.customInvoiceNo,
    invoiceDate: params.invoiceDate || (existingEntry?.invoiceDate) || today,
    pod: params.pod || (existingEntry?.pod) || '',
    invoicedPallets: computedInvoicedPallets,
    invoicedBatteries: computedInvoicedBatteries,
    invoicedGrossWeightKg: invoicedGrossKg,
    invoicedNetWeightKg: invoicedNetKg,
    actualGrossWeightKg: (totalShortfallBatteries > 0 || isInwardPending) ? actualRecGross : actualGrossKg,
    actualNetWeightKg: (totalShortfallBatteries > 0 || isInwardPending) ? actualRecNet : actualNetKg,
    actualReceivedPallets: actualRecPallets,
    actualReceivedBatteries: actualRecBatteries,
    shortfallPallets: totalShortfallPallets,
    shortfallBatteries: totalShortfallBatteries,
    inwardStatus: isInwardPending ? 'PENDING_INWARD' : 'COMPLETED',
    pendingInwardPallets: pendingInwardPallets,
    pendingInwardBatteries: pendingInwardBatteries,
    receiptMode: isInwardPending
      ? 'PARTIAL_INWARD'
      : (totalShortfallBatteries > 0
          ? 'SHORT_FALL'
          : (params.shortFillInputs && params.shortFillInputs.length > 0
              ? 'SHORT_FILL'
              : (params.receiptMode || 'RECEIVED_FULL'))),
    shortfalls: shortfallRecords,
    shortFillLinks: (() => {
      const inputs = params.shortFillInputs || [];
      const newLinks: ShortFillLink[] = inputs.map((sfi) => ({
        priorShortfallInvoiceNo: sfi.priorShortfallInvoiceNo,
        priorShortfallLedgerId: sfi.priorShortfallLedgerId || '',
        palletNumber: sfi.palletNumber,
        arrivedPalletNumber: sfi.arrivedPalletNumber,
        unitsFilled: sfi.unitsFilled,
        grossWeightKg: sfi.grossWeightKg,
        netWeightKg: sfi.netWeightKg,
        date: today,
        filledDate: today
      }));
      const existing = existingEntry?.shortFillLinks || [];
      existing.forEach((ex) => {
        const overwritten = newLinks.some(
          (nl) =>
            cleanInvoiceNumber(nl.priorShortfallInvoiceNo) === cleanInvoiceNumber(ex.priorShortfallInvoiceNo) &&
            cleanPalletNumber(nl.palletNumber) === cleanPalletNumber(ex.palletNumber) &&
            nl.unitsFilled === ex.unitsFilled
        );
        if (!overwritten) {
          newLinks.push(ex);
        }
      });
      return newLinks;
    })(),
    dgCreated: existingEntry ? existingEntry.dgCreated : false,
    blCreated: existingEntry ? existingEntry.blCreated : false,
    finalInvoiceUploaded: params.finalInvoiceUploaded ?? existingEntry?.finalInvoiceUploaded ?? false,
    finalInvoice: params.finalInvoice ?? existingEntry?.finalInvoice,
    ...(() => {
      const earliestTruck = resolveEarliestPalletTruckingSummary(finalPalletUnits);
      const validStr = (v?: string) => (v && v !== '-' && v !== '—' ? v.trim() : '');
      return {
        cartingInDate:
          validStr(earliestTruck.cartingInDate) ||
          validStr(params.cartingInDate) ||
          validStr(existingEntry?.cartingInDate) ||
          today,
        vehicleNo:
          validStr(earliestTruck.vehicleNo) ||
          validStr(params.vehicleNo) ||
          validStr(existingEntry?.vehicleNo) ||
          '',
        truckReportingDate:
          validStr(earliestTruck.truckReportingDate) ||
          validStr(params.truckReportingDate) ||
          validStr(existingEntry?.truckReportingDate) ||
          today,
        cartingSlipNo:
          validStr(earliestTruck.cartingSlipNo) ||
          validStr(params.cartingSlipNo) ||
          validStr(existingEntry?.cartingSlipNo) ||
          ''
      };
    })(),
    lastPltRecdDate: actualRecPallets === computedInvoicedPallets ? today : (existingEntry?.lastPltRecdDate || ''),
    actualStuffedPallets: stuffedPallets,
    actualStuffedBatteries: stuffedBatteries,
    balancePallets: Math.max(0, actualRecPallets - stuffedPallets),
    balanceBatteries: Math.max(0, actualRecBatteries - stuffedBatteries),
    shippingBillNo: existingEntry?.shippingBillNo || '',
    shippingBillDate: existingEntry?.shippingBillDate || '',
    containerNo: existingEntry?.containerNo || '',
    sealNo: existingEntry?.sealNo || '',
    stuffingDate: existingEntry?.stuffingDate || '',
    pickupDate: existingEntry?.pickupDate || '',
    portGateInDate: existingEntry?.portGateInDate || '',
    daysInCFS: existingEntry?.daysInCFS || 0,
    remarks: params.remarks || (existingEntry?.remarks) || (isInwardPending ? 'Carting In-Progress' : (totalShortfallBatteries > 0 ? 'FACTORY SHORTFALL' : 'IN CFS - READY')),
    invoiceNotes: params.invoiceNotes ?? existingEntry?.invoiceNotes ?? [],
    pallets: finalPalletUnits
  });

  addOrUpdateCFSEntry(newEntry);

  const isEdit = Boolean(existingEntry);
  const validReceivedDate = (newEntry.cartingInDate && newEntry.cartingInDate !== '-' && newEntry.cartingInDate !== '—')
    ? newEntry.cartingInDate
    : (newEntry.truckReportingDate && newEntry.truckReportingDate !== '-' && newEntry.truckReportingDate !== '—')
    ? newEntry.truckReportingDate
    : today;

  const mainAction = isEdit
    ? (params.finalInvoiceUploaded && !existingEntry?.finalInvoiceUploaded
        ? 'Final Invoice Reconciled'
        : 'Inward Edited')
    : 'Stock-In Recorded';
  const mainSummary = isInwardPending
    ? `${isEdit ? 'Updated' : 'Split intake for'} ${newEntry.customInvoiceNo}: ${actualRecBatteries}/${computedInvoicedBatteries} units landed (${pendingInwardBatteries} pending arrival)`
    : isEdit && params.finalInvoiceUploaded && !existingEntry?.finalInvoiceUploaded
    ? `Linked & reconciled Final Invoice for ${newEntry.customInvoiceNo} (${actualRecPallets} Plts, ${actualRecBatteries} units${totalShortfallBatteries > 0 ? `, ${totalShortfallBatteries} shortfall` : ''})`
    : `${isEdit ? 'Updated inward' : 'Received'} ${actualRecPallets} Plts (${actualRecBatteries} units) for ${newEntry.customInvoiceNo}`;

  recordMovementLog({
    sourceLedgerId: newEntry.id,
    receivedDate: validReceivedDate,
    status: 'IN_STOCK',
    direction: 'STOCK_IN',
    customer: newEntry.customer,
    customInvoiceNo: newEntry.customInvoiceNo,
    modelDescription: isEdit
      ? (params.finalInvoiceUploaded && !existingEntry?.finalInvoiceUploaded
          ? 'Final Invoice Uploaded & Reconciled'
          : 'Inward Edited')
      : isInwardPending
      ? 'Carting Inward (Split Intake)'
      : 'Carting Inward (Gate-In)',
    pallets: actualRecPallets,
    batteries: actualRecBatteries,
    grossWeightKg: actualRecGross,
    vehicleNo: newEntry.vehicleNo,
    remainingBalancePallets: newEntry.balancePallets,
    remainingBalanceBatteries: newEntry.balanceBatteries,
    remarks: isEdit
      ? (params.finalInvoiceUploaded && !existingEntry?.finalInvoiceUploaded
          ? `Final Invoice (${newEntry.finalInvoice?.fileName || 'Uploaded'}) linked (${actualRecPallets} Plt, ${actualRecBatteries} Units${totalShortfallBatteries > 0 ? `, ${totalShortfallBatteries} Shortfall` : ''})`
          : `Inward Edited: Details & quantities updated (${actualRecPallets} Plt, ${actualRecBatteries} Units landed${pendingInwardBatteries > 0 ? `, ${pendingInwardBatteries} pending` : ''}) • Truck: ${newEntry.vehicleNo || '—'}`)
      : isInwardPending
      ? `Split Intake Gate-In (${actualRecBatteries} units landed, ${pendingInwardBatteries} pending arrival) • Truck: ${newEntry.vehicleNo || '—'}`
      : `Carting Inward Gate-In (${actualRecPallets} Plt, ${actualRecBatteries} Units) • Truck: ${newEntry.vehicleNo || '—'}`
  }, {
    suppressAppActivity: params.suppressActivityLog,
    customAction: mainAction,
    customSummary: mainSummary
  });

  // Also record distinct partial arrival batch logs if present on pallets
  const partialBatchesByDate: Record<string, { units: number; pallets: number; pltNums: (string | number)[] }> = {};
  (finalPalletUnits || []).forEach((p) => {
    (p.partialReceipts || []).forEach((pr) => {
      const pDate = (pr.arrivalDate && pr.arrivalDate !== '-' && pr.arrivalDate !== '—') ? pr.arrivalDate : today;
      if (!partialBatchesByDate[pDate]) {
        partialBatchesByDate[pDate] = { units: 0, pallets: 0, pltNums: [] };
      }
      partialBatchesByDate[pDate].units += pr.unitsReceived;
      if (!partialBatchesByDate[pDate].pltNums.includes(p.palletNumber)) {
        partialBatchesByDate[pDate].pltNums.push(p.palletNumber);
        partialBatchesByDate[pDate].pallets += 1;
      }
    });
  });

  const dateKeys = Object.keys(partialBatchesByDate);
  if (dateKeys.length > 1) {
    dateKeys.forEach((d) => {
      if (d !== validReceivedDate) {
        const batch = partialBatchesByDate[d];
        recordMovementLog({
          sourceLedgerId: newEntry.id,
          receivedDate: d,
          status: 'IN_STOCK',
          direction: 'STOCK_IN',
          customer: newEntry.customer,
          customInvoiceNo: newEntry.customInvoiceNo,
          modelDescription: 'Carting Inward (Split Intake)',
          pallets: batch.pallets,
          batteries: batch.units,
          vehicleNo: newEntry.vehicleNo,
          remainingBalancePallets: newEntry.balancePallets,
          remainingBalanceBatteries: newEntry.balanceBatteries,
          remarks: `Partial Delivery Arrived: +${batch.units} units across ${batch.pallets} pallet(s) (PLT #${batch.pltNums.slice(0, 4).join(', #')}) on ${d}`
        }, { suppressAppActivity: true });
      }
    });
  }

  if (params.shortFillInputs && params.shortFillInputs.length > 0) {
    const totalSupplied = params.shortFillInputs.reduce((s: number, sf) => s + (sf.unitsFilled || 0), 0);
    const targets = params.shortFillInputs.map((sf) => `${sf.unitsFilled}u to #${sf.priorShortfallInvoiceNo}`).join(', ');
    recordMovementLog({
      sourceLedgerId: newEntry.id,
      receivedDate: newEntry.cartingInDate || today,
      status: 'IN_STOCK',
      direction: 'STOCK_OUT',
      customer: newEntry.customer,
      customInvoiceNo: newEntry.customInvoiceNo,
      modelDescription: 'Shortfill Supplied',
      pallets: 0,
      batteries: totalSupplied,
      remainingBalancePallets: newEntry.balancePallets,
      remainingBalanceBatteries: newEntry.balanceBatteries,
      remarks: `Shortfill Supplied: Allocated ${targets} to fulfill prior shortfall`
    }, { suppressAppActivity: true });
  }

  return newEntry;
}

/**
 * Analyzes an invoice to detect any unreceived, missing, or pending inward stock
 * that has not yet been reconciled into formal Shortfall records.
 */
export function getInvoiceMissingUnits(entry: CFSLedgerEntry): {
  missingBatteries: number;
  missingPallets: number;
  hasMissingStock: boolean;
} {
  const existingShortfallBat = entry.shortfallBatteries || 0;
  const existingShortfallPlt = entry.shortfallPallets || 0;

  // Shortfalls recovered via Shortfill move shortfallBatteries -> 0 and store filled qty in linkedShortFills
  // while keeping physical recovery units on the supplying invoice to avoid double-counting floor stock.
  const recoveredShortfillBat = (entry.shortfalls || []).reduce(
    (sum, sf) =>
      sum + (sf.linkedShortFills || []).reduce((s, l) => s + (l.unitsFilled || 0), 0),
    0
  );
  const totalShortfallRecordBat = (entry.shortfalls || []).reduce(
    (sum, sf) => sum + (sf.shortfallUnits || 0),
    0
  );
  const accountedShortfallBat = Math.max(
    existingShortfallBat + recoveredShortfillBat,
    totalShortfallRecordBat
  );

  const clearedShortfallPlt = (entry.shortfalls || []).filter(
    (sf) =>
      sf.mode === 'PALLET' &&
      (sf.status === 'CLEARED' || sf.status === 'FULFILLED' || (sf.remainingShortfallUnits || 0) <= 0)
  ).length;
  const totalShortfallRecordPlt = (entry.shortfalls || []).filter(
    (sf) => sf.mode === 'PALLET'
  ).length;
  const accountedShortfallPlt = Math.max(
    existingShortfallPlt + clearedShortfallPlt,
    totalShortfallRecordPlt
  );

  const invoicedBat = entry.invoicedBatteries || 0;
  const receivedBat = entry.actualReceivedBatteries || 0;
  const rawDiffBat = Math.max(0, invoicedBat - receivedBat - accountedShortfallBat);

  const invoicedPlt = entry.invoicedPallets || 0;
  const receivedPlt = entry.actualReceivedPallets || 0;
  const rawDiffPlt = Math.max(0, invoicedPlt - receivedPlt - accountedShortfallPlt);

  // Exclude missing units already converted into formal shortfalls (including Shortfill-recovered shortfalls)
  let adjustedPalletMissingBat = 0;
  let adjustedPalletMissingPlt = 0;
  const shortfallPalletNums = new Set(
    (entry.shortfalls || []).map((sf) => cleanPalletNumber(sf.palletNumber))
  );

  if (entry.pallets && entry.pallets.length > 0) {
    entry.pallets.forEach((p) => {
      const pNumClean = cleanPalletNumber(p.palletNumber);
      if (p.receiptStatus === 'SHORTFALL') return;
      if (p.receiptStatus === 'SHORTFILL' && shortfallPalletNums.has(pNumClean)) return;

      const invU = p.invoicedBatteries || 0;
      const recU = p.receivedBatteries || 0;
      const pendU = p.pendingUnits || 0;
      const alreadyHasShortfall = shortfallPalletNums.has(pNumClean) && pendU === 0;

      if (p.receiptStatus === 'NOT_RECEIVED' || p.status === 'PENDING_GATE_IN') {
        if (!alreadyHasShortfall) {
          adjustedPalletMissingPlt += 1;
          adjustedPalletMissingBat += pendU > 0 ? pendU : invU;
        }
      } else if (pendU > 0) {
        adjustedPalletMissingBat += pendU;
      } else if (
        p.receiptStatus === 'PARTIALLY_RECEIVED' &&
        !alreadyHasShortfall &&
        entry.inwardStatus === 'PENDING_INWARD' &&
        invU > recU
      ) {
        adjustedPalletMissingBat += Math.max(0, invU - recU);
      }
    });
  }

  const hasShortfallAccounted =
    (entry.shortfallBatteries || 0) > 0 ||
    (entry.shortfallPallets || 0) > 0 ||
    Boolean(entry.shortfalls && entry.shortfalls.some((s) => (s.shortfallUnits || 0) > 0)) ||
    Boolean(entry.pallets && entry.pallets.some((p) => p.receiptStatus === 'SHORTFALL'));

  // Note: when all pallet rows are reconciled (no unreceived / pending pallet rows) and Shortfall or COMPLETED inward is recorded,
  // header-level count rounding variances must not falsely regress Carting Status back to Partially Received.
  if (
    entry.inwardStatus === 'COMPLETED' &&
    entry.pallets &&
    entry.pallets.length > 0 &&
    adjustedPalletMissingBat === 0 &&
    adjustedPalletMissingPlt === 0 &&
    (hasShortfallAccounted || rawDiffBat === 0)
  ) {
    return { missingBatteries: 0, missingPallets: 0, hasMissingStock: false };
  }

  const missingBatteries = (entry.inwardStatus === 'COMPLETED' && rawDiffBat === 0)
    ? adjustedPalletMissingBat
    : Math.max(adjustedPalletMissingBat, rawDiffBat);
  const missingPallets = (entry.inwardStatus === 'COMPLETED' && rawDiffPlt === 0)
    ? adjustedPalletMissingPlt
    : Math.max(adjustedPalletMissingPlt, rawDiffPlt);
  const hasMissingStock = missingBatteries > 0 || missingPallets > 0;

  return { missingBatteries, missingPallets, hasMissingStock };
}

/**
 * Computes standard Carting Status for any ledger entry:
 * 'Fully Received' | 'Partially Received' | 'Not Received' | 'Shortfall' | 'Shortfill'
 */
export function getInvoiceCartingStatus(
  entry: CFSLedgerEntry,
  allEntries?: CFSLedgerEntry[]
): 'Fully Received' | 'Partially Received' | 'Not Received' | 'Shortfall' | 'Shortfill' {
  const pallets = entry.pallets || [];
  const shortfallPalletNums = new Set(
    (entry.shortfalls || []).map((sf) => cleanPalletNumber(sf.palletNumber))
  );

  const suppliedShortFills = getSuppliedShortFillsForInvoice(entry, allEntries);
  const hasIncomingShortfill = Boolean(
    entry.shortfalls &&
    entry.shortfalls.some((s) => (s.linkedShortFills && s.linkedShortFills.length > 0))
  );
  const hasShortfill =
    entry.receiptMode === 'SHORT_FILL' ||
    (entry.shortFillLinks && entry.shortFillLinks.length > 0) ||
    suppliedShortFills.length > 0 ||
    hasIncomingShortfill ||
    pallets.some((p) => p.receiptStatus === 'SHORTFILL');

  const hasShortfall =
    (entry.shortfallBatteries || 0) > 0 ||
    (entry.shortfallPallets || 0) > 0 ||
    Boolean(entry.shortfalls && entry.shortfalls.some((s) => (s.shortfallUnits || 0) > 0 || (s.remainingShortfallUnits || 0) > 0)) ||
    pallets.some((p) => p.receiptStatus === 'SHORTFALL');

  const missing = getInvoiceMissingUnits(entry);
  const hasNotReceivedPallet = pallets.some(
    (p) =>
      (p.receiptStatus === 'NOT_RECEIVED' || p.status === 'PENDING_GATE_IN') &&
      p.receiptStatus !== 'SHORTFALL' &&
      !(shortfallPalletNums.has(cleanPalletNumber(p.palletNumber)) && (p.pendingUnits || 0) === 0) &&
      (p.receivedBatteries || 0) === 0
  );
  const hasPartiallyReceivedPallet = pallets.some(
    (p) =>
      (p.pendingUnits || 0) > 0 &&
      p.receiptStatus !== 'SHORTFALL' &&
      !(p.receiptStatus === 'SHORTFILL' && shortfallPalletNums.has(cleanPalletNumber(p.palletNumber)))
  );
  const isPendingInwardLifecycle = (entry.inwardStatus === 'PENDING_INWARD' || (entry.pendingInwardBatteries || 0) > 0) && missing.hasMissingStock;
  const hasUnreceivedQuantities = missing.hasMissingStock;
  const isCompletelyNotReceived =
    !hasShortfall &&
    ((entry.actualReceivedPallets === 0 && entry.invoicedPallets > 0) ||
    (pallets.length > 0 && pallets.every((p) => p.receiptStatus === 'NOT_RECEIVED' || (p.status === 'PENDING_GATE_IN' && (p.receivedBatteries || 0) === 0))));

  if (isCompletelyNotReceived) {
    return 'Not Received';
  }
  if (hasNotReceivedPallet || hasPartiallyReceivedPallet || isPendingInwardLifecycle || hasUnreceivedQuantities) {
    return 'Partially Received';
  }
  if (hasShortfill) {
    return 'Shortfill';
  }
  if (hasShortfall) {
    return 'Shortfall';
  }
  return 'Fully Received';
}

/**
 * Dispatch gate: an inward entry is Ready to Dispatch ONLY when:
 * 1) Its Final Invoice has been uploaded into the system, AND
 * 2) Its Carting Status is Fully Received, Shortfall, or Shortfill (not Not Received / Partially Received).
 */
export function isEntryReadyForDispatch(
  entry: CFSLedgerEntry,
  allEntries?: CFSLedgerEntry[]
): {
  ready: boolean;
  reason?: string;
  cartingStatus: 'Fully Received' | 'Partially Received' | 'Not Received' | 'Shortfall' | 'Shortfill';
} {
  const cartingStatus = getInvoiceCartingStatus(entry, allEntries);
  if (cartingStatus === 'Not Received' || cartingStatus === 'Partially Received') {
    return {
      ready: false,
      reason: `Carting status is ${cartingStatus}`,
      cartingStatus
    };
  }
  if (!entry.finalInvoiceUploaded) {
    return {
      ready: false,
      reason: 'Final Invoice must be uploaded before dispatch',
      cartingStatus
    };
  }
  return { ready: true, cartingStatus };
}

/**
 * Builds a structured FinalInvoiceSnapshot from a parsed ExtractedShipmentJSON.
 */
export function buildFinalInvoiceSnapshot(
  shipment: ExtractedShipmentJSON,
  fileName: string
): FinalInvoiceSnapshot {
  const pallets: FinalInvoicePalletRow[] = (shipment.pallets || []).map((p, idx) => {
    const gross = toExactWeight(p.grossWeightKg || 0);
    const net = toExactWeight(p.netWeightKg || 0);
    const palletWt = toExactWeight(Math.max(0, gross - net));
    return {
      palletNumber: String(p.palletNumber || idx + 1).trim(),
      model: String(p.modelCode || shipment.productDescription || 'STANDARD').trim(),
      quantity: Number(p.boxCount) || 0,
      grossWeightKg: gross,
      netWeightKg: net,
      palletWeightKg: palletWt
    };
  });

  const totalPallets = pallets.length > 0 ? pallets.length : (shipment.totalPallets || 0);
  const totalUnits = pallets.length > 0
    ? pallets.reduce((s, p) => s + (p.quantity || 0), 0)
    : (shipment.totalBoxes || shipment.totalPackages || 0);
  const totalGrossWeightKg = toExactWeight(
    pallets.length > 0
      ? pallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0)
      : (shipment.grossWeightKg || 0)
  );
  const totalNetWeightKg = toExactWeight(
    pallets.length > 0
      ? pallets.reduce((s, p) => s + (p.netWeightKg || 0), 0)
      : (shipment.netWeightKg || 0)
  );
  const totalPalletWeightKg = toExactWeight(Math.max(0, totalGrossWeightKg - totalNetWeightKg));

  return {
    fileName,
    uploadedAt: new Date().toISOString(),
    invoiceNo: shipment.invoiceNumbers?.[0] || shipment.shipperReference || '',
    invoiceDate: shipment.invoiceDates?.[0] || '',
    totalPallets,
    totalUnits,
    totalGrossWeightKg,
    totalNetWeightKg,
    totalPalletWeightKg,
    pallets,
    sourceShipmentJson: shipment
  };
}

/**
 * Compares Carting Invoice pallet rows against a parsed FinalInvoiceSnapshot.
 * Highlights missing/shortfall pallet quantities and total gross/net/pallet weight diffs.
 */
export function compareCartingVsFinalInvoice(
  cartingPallets: Array<{
    palletNumber: string | number;
    model: string;
    billedUnits: number;
    grossWeightKg?: number;
    netWeightKg?: number;
  }>,
  finalInvoice: FinalInvoiceSnapshot
): FinalInvoiceComparisonSummary {
  const rows: FinalInvoiceComparisonRow[] = [];
  const finalByCleanPlt = new Map<string, FinalInvoicePalletRow>();

  (finalInvoice.pallets || []).forEach((fp) => {
    const key = cleanPalletNumber(fp.palletNumber).toUpperCase();
    if (!key) return;
    const prev = finalByCleanPlt.get(key);
    if (prev) {
      prev.quantity += fp.quantity || 0;
      prev.grossWeightKg = toExactWeight(prev.grossWeightKg + (fp.grossWeightKg || 0));
      prev.netWeightKg = toExactWeight(prev.netWeightKg + (fp.netWeightKg || 0));
      prev.palletWeightKg = toExactWeight(Math.max(0, prev.grossWeightKg - prev.netWeightKg));
    } else {
      finalByCleanPlt.set(key, { ...fp });
    }
  });

  const matchedFinalKeys = new Set<string>();
  const hasFinalPalletRows = (finalInvoice.pallets || []).length > 0;
  let remainingSummaryUnits = finalInvoice.totalUnits || 0;

  let totalCartingQty = 0;
  let totalCartingGrossKg = 0;
  let totalCartingNetKg = 0;
  let totalCartingPalletWtKg = 0;
  const missingPalletNumbers: string[] = [];

  cartingPallets.forEach((cp) => {
    const pltStr = String(cp.palletNumber || '').trim();
    const cleanKey = cleanPalletNumber(pltStr).toUpperCase();
    const cartingQty = Number(cp.billedUnits) || 0;
    const cGross = toExactWeight(cp.grossWeightKg || 0);
    const cNet = toExactWeight(cp.netWeightKg || 0);
    const cPalletWt = toExactWeight(Math.max(0, cGross - cNet));

    totalCartingQty += cartingQty;
    totalCartingGrossKg = toExactWeight(totalCartingGrossKg + cGross);
    totalCartingNetKg = toExactWeight(totalCartingNetKg + cNet);
    totalCartingPalletWtKg = toExactWeight(totalCartingPalletWtKg + cPalletWt);

    let fQty = 0;
    let fGross = 0;
    let fNet = 0;
    let fPalletWt = 0;
    let fModel = cp.model || '';

    if (hasFinalPalletRows) {
      const matched = finalByCleanPlt.get(cleanKey);
      if (matched) {
        matchedFinalKeys.add(cleanKey);
        fQty = matched.quantity || 0;
        fGross = toExactWeight(matched.grossWeightKg || 0);
        fNet = toExactWeight(matched.netWeightKg || 0);
        fPalletWt = toExactWeight(Math.max(0, fGross - fNet));
        fModel = matched.model || fModel;
      }
    } else {
      // Invoice-level totals only fallback (e.g., commercial invoice PDF without per-pallet breakdown)
      fQty = Math.min(cartingQty, remainingSummaryUnits);
      remainingSummaryUnits = Math.max(0, remainingSummaryUnits - fQty);
      const ratio = cartingQty > 0 ? fQty / cartingQty : 0;
      fGross = toExactWeight(cGross * ratio);
      fNet = toExactWeight(cNet * ratio);
      fPalletWt = toExactWeight(Math.max(0, fGross - fNet));
    }

    const qtyDiff = fQty - cartingQty;
    const missingQty = Math.max(0, cartingQty - fQty);
    if (missingQty > 0) {
      missingPalletNumbers.push(pltStr);
    }

    let status: FinalInvoiceComparisonRow['status'] = 'MATCH';
    if (missingQty > 0) {
      status = 'SHORTFALL';
    } else if (qtyDiff > 0) {
      status = 'EXTRA';
    } else if (
      Math.abs(fGross - cGross) > 0.05 ||
      Math.abs(fNet - cNet) > 0.05 ||
      (fModel && cp.model && fModel.trim().toUpperCase() !== cp.model.trim().toUpperCase())
    ) {
      status = 'CHANGED';
    }

    rows.push({
      palletNumber: pltStr,
      modelNumber: cp.model || 'STANDARD',
      finalModelNumber: fModel || cp.model || 'STANDARD',
      cartingQty,
      finalQty: fQty,
      qtyDiff,
      missingQty,
      cartingGrossWeightKg: cGross,
      finalGrossWeightKg: fGross,
      cartingNetWeightKg: cNet,
      finalNetWeightKg: fNet,
      cartingPalletWeightKg: cPalletWt,
      finalPalletWeightKg: fPalletWt,
      status
    });
  });

  // Include any extra pallets billed in Final Invoice that weren't in Carting
  if (hasFinalPalletRows) {
    finalByCleanPlt.forEach((fp, key) => {
      if (matchedFinalKeys.has(key)) return;
      rows.push({
        palletNumber: fp.palletNumber,
        modelNumber: '—',
        finalModelNumber: fp.model || 'STANDARD',
        cartingQty: 0,
        finalQty: fp.quantity || 0,
        qtyDiff: fp.quantity || 0,
        missingQty: 0,
        cartingGrossWeightKg: 0,
        finalGrossWeightKg: toExactWeight(fp.grossWeightKg || 0),
        cartingNetWeightKg: 0,
        finalNetWeightKg: toExactWeight(fp.netWeightKg || 0),
        cartingPalletWeightKg: 0,
        finalPalletWeightKg: toExactWeight(fp.palletWeightKg || 0),
        status: 'EXTRA'
      });
    });
  }

  const totalFinalQty = hasFinalPalletRows
    ? rows.reduce((s, r) => s + r.finalQty, 0)
    : finalInvoice.totalUnits;
  const totalFinalGrossKg = hasFinalPalletRows && finalInvoice.totalGrossWeightKg === 0
    ? toExactWeight(rows.reduce((s, r) => s + r.finalGrossWeightKg, 0))
    : toExactWeight(finalInvoice.totalGrossWeightKg || rows.reduce((s, r) => s + r.finalGrossWeightKg, 0));
  const totalFinalNetKg = hasFinalPalletRows && finalInvoice.totalNetWeightKg === 0
    ? toExactWeight(rows.reduce((s, r) => s + r.finalNetWeightKg, 0))
    : toExactWeight(finalInvoice.totalNetWeightKg || rows.reduce((s, r) => s + r.finalNetWeightKg, 0));
  const totalFinalPalletWtKg = toExactWeight(Math.max(0, totalFinalGrossKg - totalFinalNetKg));

  return {
    rows,
    totalCartingPallets: cartingPallets.length,
    totalFinalPallets: finalInvoice.totalPallets || rows.filter((r) => r.finalQty > 0).length,
    totalCartingQty,
    totalFinalQty,
    totalMissingQty: rows.reduce((s, r) => s + r.missingQty, 0),
    totalCartingGrossKg,
    totalFinalGrossKg,
    totalCartingNetKg,
    totalFinalNetKg,
    totalCartingPalletWtKg,
    totalFinalPalletWtKg,
    missingPalletNumbers
  };
}

/**
 * Converts remaining pending unreceived units for an in-progress carting invoice into a formal
 * ShortfallRecord (mode: 'PALLET' or 'UNITS') labeled "Shortfall - Factory Pending", closing the pending inward
 * and immediately unlocking DG and BL document generation and dispatch execution.
 */
export function convertPendingInwardToShortfall(
  entryId: string,
  remarksReason: string = 'Shortfall - Factory Pending',
  customShortfallUnits?: number,
  customShortfallPallets?: number,
  customMode?: 'PALLET' | 'UNITS'
): CFSLedgerEntry | null {
  const entries = getCFSLedgerEntries();
  const entry = entries.find((e) => e.id === entryId);
  if (!entry) return null;

  const today = formatToDDMMYYYY(new Date());
  const entryMonth = entry.month || getMonthFromDate(today);

  const currentShortfalls: ShortfallRecord[] = entry.shortfalls ? [...entry.shortfalls] : [];
  let addedShortfallBatteries = 0;
  let addedShortfallPallets = 0;

  // Case A: Custom shortfall parameters explicitly supplied (e.g. from Dispatch Modal)
  if (customShortfallUnits !== undefined && customShortfallUnits > 0) {
    const sMode = customMode || (customShortfallPallets && customShortfallPallets > 0 ? 'PALLET' : 'UNITS');
    currentShortfalls.push({
      id: `sf-${entry.customInvoiceNo}-auto-${Date.now()}`,
      mode: sMode,
      palletNumber: entry.pallets?.[0]?.palletNumber || 1,
      billedUnits: customShortfallUnits,
      shortfallUnits: customShortfallUnits,
      remainingShortfallUnits: customShortfallUnits,
      openedDate: today,
      openedMonth: entryMonth,
      status: 'OPEN',
      linkedShortFills: []
    });
    addedShortfallBatteries = customShortfallUnits;
    addedShortfallPallets = customShortfallPallets ?? (sMode === 'PALLET' ? 1 : 0);

    // Only convert unreceived 0-unit pallets if explicit pallet-mode shortfall was chosen;
    // in unit-mode, clear pendingUnits on reconciled partial pallets and mark SHORTFALL cleanly.
    let palletsToConvert = sMode === 'PALLET' ? addedShortfallPallets : 0;
    let unitsToSettle = sMode === 'UNITS' ? addedShortfallBatteries : 0;
    const updatedPallets = (entry.pallets || []).map((p) => {
      const recU = p.receivedBatteries || 0;
      const pendU = p.pendingUnits || 0;
      if (recU === 0 && (p.receiptStatus === 'NOT_RECEIVED' || p.status === 'PENDING_GATE_IN') && palletsToConvert > 0) {
        palletsToConvert--;
        return {
          ...p,
          pendingUnits: 0,
          receiptStatus: 'SHORTFALL' as const,
          status: 'PENDING_GATE_IN' as const
        };
      }
      if (sMode === 'UNITS' && unitsToSettle > 0 && (pendU > 0 || p.receiptStatus === 'PARTIALLY_RECEIVED' || p.receiptStatus === 'NOT_RECEIVED')) {
        const invU = p.invoicedBatteries || 0;
        const missingHere = pendU > 0 ? pendU : Math.max(0, invU - recU);
        if (missingHere > 0) {
          const settledHere = Math.min(unitsToSettle, missingHere);
          unitsToSettle -= settledHere;
          const remainingPend = Math.max(0, missingHere - settledHere);
          return {
            ...p,
            pendingUnits: remainingPend,
            receiptStatus: remainingPend === 0 ? ('SHORTFALL' as const) : p.receiptStatus,
            status: recU > 0 ? ('IN_WAREHOUSE' as const) : ('PENDING_GATE_IN' as const)
          };
        }
      }
      return p;
    });

    const hasRemainingPending = updatedPallets.some(
      (p) => (p.pendingUnits || 0) > 0 || (p.status === 'PENDING_GATE_IN' && p.receiptStatus === 'NOT_RECEIVED')
    );

    const finalShortfallBat = (entry.shortfallBatteries || 0) + addedShortfallBatteries;
    const finalShortfallPlt = (entry.shortfallPallets || 0) + addedShortfallPallets;

    const updatedEntry = recomputeCFSDerivedFields({
      ...entry,
      inwardStatus: hasRemainingPending ? 'PENDING_INWARD' : 'COMPLETED',
      shortfallBatteries: finalShortfallBat,
      shortfallPallets: finalShortfallPlt,
      shortfalls: currentShortfalls,
      receiptMode: 'SHORT_FALL',
      pallets: updatedPallets,
      remarks: remarksReason,
      updatedAt: new Date().toISOString()
    });

    addOrUpdateCFSEntry(updatedEntry);

    recordMovementLog({
      sourceLedgerId: entry.id,
      receivedDate: entry.cartingInDate || today,
      dispatchedDate: today,
      movementDate: today,
      status: 'IN_STOCK',
      direction: 'STOCK_OUT',
      customer: entry.customer,
      customInvoiceNo: entry.customInvoiceNo,
      modelDescription: 'Factory Pending Shortfall',
      pallets: addedShortfallPallets,
      batteries: addedShortfallBatteries,
      remainingBalancePallets: updatedEntry.balancePallets || 0,
      remainingBalanceBatteries: updatedEntry.balanceBatteries || 0,
      remarks: `${remarksReason} - ${addedShortfallBatteries} units recorded as Shortfall`
    });

    return updatedEntry;
  }

  // Case B: General inward conversion (e.g. from DG/BL or Dispatch action prompt)
  const updatedPallets = (entry.pallets || []).map((p, idx) => {
    // Already-dispatched pallets must never be reverted to IN_WAREHOUSE
    if (p.status === 'STUFFED_DISPATCHED') return p;

    const pend = p.pendingUnits || 0;
    const invU = p.invoicedBatteries || 0;
    const recU = p.receivedBatteries || 0;
    const isNotReceived = p.receiptStatus === 'NOT_RECEIVED' || p.status === 'PENDING_GATE_IN';
    const isPartiallyReceived = p.receiptStatus === 'PARTIALLY_RECEIVED' || pend > 0 || (invU > recU && recU > 0);

    if (p.receiptStatus !== 'SHORTFALL' && (isNotReceived || isPartiallyReceived)) {
      const sfUnits = pend > 0 ? pend : isNotReceived ? invU : Math.max(0, invU - recU);
      const isFullPallet = isNotReceived || recU === 0;

      if (sfUnits > 0) {
        currentShortfalls.push({
          id: `sf-${entry.customInvoiceNo}-${p.palletNumber || idx + 1}-${Date.now()}_${idx}`,
          mode: isFullPallet ? 'PALLET' : 'UNITS',
          palletNumber: p.palletNumber || idx + 1,
          billedUnits: invU || sfUnits,
          shortfallUnits: sfUnits,
          remainingShortfallUnits: sfUnits,
          openedDate: today,
          openedMonth: entryMonth,
          status: 'OPEN',
          linkedShortFills: []
        });

        addedShortfallBatteries += sfUnits;
        if (isFullPallet) addedShortfallPallets += 1;
      }

      return {
        ...p,
        pendingUnits: 0,
        receiptStatus: 'SHORTFALL' as const,
        status: recU > 0 ? ('IN_WAREHOUSE' as const) : ('PENDING_GATE_IN' as const)
      };
    }
    return p;
  });

  const finalShortfallBat = (entry.shortfallBatteries || 0) + addedShortfallBatteries;
  const finalShortfallPlt = (entry.shortfallPallets || 0) + addedShortfallPallets;

  const updatedEntry = recomputeCFSDerivedFields({
    ...entry,
    inwardStatus: 'COMPLETED',
    pendingInwardPallets: 0,
    pendingInwardBatteries: 0,
    shortfallBatteries: finalShortfallBat,
    shortfallPallets: finalShortfallPlt,
    shortfalls: currentShortfalls,
    receiptMode: 'SHORT_FALL',
    pallets: updatedPallets,
    remarks: remarksReason,
    updatedAt: new Date().toISOString()
  });

  addOrUpdateCFSEntry(updatedEntry);

  recordMovementLog({
    sourceLedgerId: entry.id,
    receivedDate: entry.cartingInDate || today,
    dispatchedDate: today,
    movementDate: today,
    status: 'IN_STOCK',
    direction: 'STOCK_OUT',
    customer: entry.customer,
    customInvoiceNo: entry.customInvoiceNo,
    modelDescription: 'Factory Pending Shortfall',
    pallets: addedShortfallPallets,
    batteries: addedShortfallBatteries,
    remainingBalancePallets: entry.balancePallets || 0,
    remainingBalanceBatteries: entry.balanceBatteries || 0,
    remarks: `Converted ${addedShortfallBatteries} pending units to Shortfall - Factory Pending for DG/BL generation`
  });

  return updatedEntry;
}

// =========================================================================
// Sprint 7.1: Pallet Unit Split Helper (Capped by Available Floor Stock)
// =========================================================================

/**
 * Splits N units from an existing warehouse pallet, creating a split piece
 * with proportional decimal weights and exact remainder balancing (0.00 kg drift).
 */
export function splitPalletUnits(
  entryId: string,
  palletId: string,
  unitsToSplit: number
): { updatedEntry: CFSLedgerEntry; splitPallet: PalletStockUnit; sourcePallet: PalletStockUnit } | null {
  const existing = getCFSLedgerEntries();
  const entryIndex = existing.findIndex((e) => e.id === entryId);
  if (entryIndex === -1) return null;

  const entry = existing[entryIndex];
  const targetPalletIndex = (entry.pallets || []).findIndex((p) => p.id === palletId);
  if (targetPalletIndex === -1) return null;

  const sourcePallet = entry.pallets[targetPalletIndex];
  const availableUnits = sourcePallet.receivedBatteries || sourcePallet.invoicedBatteries || 0;

  if (unitsToSplit <= 0 || unitsToSplit >= availableUnits) {
    console.warn(`[splitPalletUnits] Invalid unitsToSplit: ${unitsToSplit}. Must be between 1 and ${availableUnits - 1}.`);
    return null;
  }

  const remainingUnits = availableUnits - unitsToSplit;
  const origGross = sourcePallet.grossWeightKg || 0;
  const origNet = sourcePallet.netWeightKg || 0;

  // Proportional weight distribution with exact remainder balancing (0.00 kg drift)
  const splitGross = toExactWeight((origGross / availableUnits) * unitsToSplit);
  const splitNet = toExactWeight((origNet / availableUnits) * unitsToSplit);
  const remainingGross = toExactWeight(origGross - splitGross);
  const remainingNet = toExactWeight(origNet - splitNet);

  const basePalletNumber = String(sourcePallet.parentPalletNumber || sourcePallet.palletNumber)
    .replace(/-S\d+$/i, '')
    .replace(/-[A-Z]$/i, '');
  const existingSplits = (entry.pallets || []).filter((p) => {
    const pBase = String(p.parentPalletNumber || p.palletNumber)
      .replace(/-S\d+$/i, '')
      .replace(/-[A-Z]$/i, '');
    return pBase === basePalletNumber && p.isSplitPiece;
  });
  const splitSuffix = `-S${existingSplits.length + 1}`;
  const splitPalletNumber = `${basePalletNumber}${splitSuffix}`;

  const updatedSourcePallet: PalletStockUnit = {
    ...sourcePallet,
    parentPalletNumber: sourcePallet.parentPalletNumber || basePalletNumber,
    isSplitPiece: true,
    invoicedBatteries: remainingUnits,
    receivedBatteries: remainingUnits,
    remainingUnits: remainingUnits,
    grossWeightKg: remainingGross,
    netWeightKg: remainingNet
  };

  const splitPallet: PalletStockUnit = {
    id: `${sourcePallet.id}_split_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    palletNumber: splitPalletNumber,
    parentPalletNumber: basePalletNumber,
    isSplitPiece: true,
    model: sourcePallet.model,
    brand: sourcePallet.brand,
    invoiceNumber: sourcePallet.invoiceNumber || entry.customInvoiceNo,
    invoicedBatteries: unitsToSplit,
    receivedBatteries: unitsToSplit,
    allocatedUnits: unitsToSplit,
    remainingUnits: unitsToSplit,
    grossWeightKg: splitGross,
    netWeightKg: splitNet,
    status: sourcePallet.status
  };

  const updatedPallets = [...entry.pallets];
  updatedPallets[targetPalletIndex] = updatedSourcePallet;
  updatedPallets.splice(targetPalletIndex + 1, 0, splitPallet);

  const updatedEntry: CFSLedgerEntry = recomputeCFSDerivedFields({
    ...entry,
    invoicedPallets: entry.invoicedPallets + 1,
    actualReceivedPallets: entry.actualReceivedPallets + 1,
    pallets: updatedPallets,
    updatedAt: new Date().toISOString()
  });

  existing[entryIndex] = updatedEntry;
  saveCFSLedgerEntries(existing);
  syncEntryToCloud(updatedEntry);

  return {
    updatedEntry,
    splitPallet,
    sourcePallet: updatedSourcePallet
  };
}

/**
 * Merges / tops-up units from a source pallet onto an existing target pallet
 * without creating a new physical pallet (preserving pallet count and 22-pallet container limits).
 * Applies exact decimal delta weights (0.00 kg drift) and attaches a MergedTransfer record.
 */
export function mergeUnitsOntoPallet(
  entryId: string,
  sourcePalletId: string,
  targetPalletId: string,
  unitsToMove: number
): {
  success: boolean;
  error?: string;
  updatedEntry?: CFSLedgerEntry;
  sourcePallet?: PalletStockUnit;
  targetPallet?: PalletStockUnit;
} {
  const existing = getCFSLedgerEntries();
  const entryIndex = existing.findIndex((e) => e.id === entryId);
  if (entryIndex === -1) return { success: false, error: 'Ledger entry not found' };

  const entry = existing[entryIndex];
  const sourceIndex = (entry.pallets || []).findIndex((p) => p.id === sourcePalletId);
  const targetIndex = (entry.pallets || []).findIndex((p) => p.id === targetPalletId);

  if (sourceIndex === -1 || targetIndex === -1) {
    return { success: false, error: 'Source or target pallet not found in entry' };
  }
  if (sourcePalletId === targetPalletId) {
    return { success: false, error: 'Cannot merge a pallet onto itself' };
  }

  const sourcePallet = entry.pallets[sourceIndex];
  const targetPallet = entry.pallets[targetIndex];

  const sourceAvailableUnits = sourcePallet.receivedBatteries ?? sourcePallet.invoicedBatteries ?? 0;
  if (unitsToMove <= 0 || unitsToMove > sourceAvailableUnits) {
    return { success: false, error: `Invalid unitsToMove: ${unitsToMove}. Max available: ${sourceAvailableUnits}.` };
  }

  // Exact proportional decimal weights
  const origSourceGross = sourcePallet.grossWeightKg || 0;
  const origSourceNet = sourcePallet.netWeightKg || 0;

  const deltaGross = toExactWeight((origSourceGross / sourceAvailableUnits) * unitsToMove);
  const deltaNet = toExactWeight((origSourceNet / sourceAvailableUnits) * unitsToMove);

  const newSourceUnits = sourceAvailableUnits - unitsToMove;
  const newSourceGross = toExactWeight(origSourceGross - deltaGross);
  const newSourceNet = toExactWeight(origSourceNet - deltaNet);

  const targetAvailableUnits = targetPallet.receivedBatteries ?? targetPallet.invoicedBatteries ?? 0;
  const origTargetGross = targetPallet.grossWeightKg || 0;
  const origTargetNet = targetPallet.netWeightKg || 0;

  const newTargetUnits = targetAvailableUnits + unitsToMove;
  const newTargetGross = toExactWeight(origTargetGross + deltaGross);
  const newTargetNet = toExactWeight(origTargetNet + deltaNet);

  const transferRecord: MergedTransfer = {
    fromPalletId: sourcePallet.id,
    fromPalletNumber: sourcePallet.palletNumber,
    units: unitsToMove,
    grossWeightKg: deltaGross,
    netWeightKg: deltaNet
  };

  const updatedSourcePallet: PalletStockUnit = {
    ...sourcePallet,
    invoicedBatteries: newSourceUnits,
    receivedBatteries: newSourceUnits,
    remainingUnits: newSourceUnits,
    grossWeightKg: newSourceGross,
    netWeightKg: newSourceNet
  };

  const updatedTargetPallet: PalletStockUnit = {
    ...targetPallet,
    invoicedBatteries: newTargetUnits,
    receivedBatteries: newTargetUnits,
    remainingUnits: newTargetUnits,
    grossWeightKg: newTargetGross,
    netWeightKg: newTargetNet,
    mergedTransfers: [...(targetPallet.mergedTransfers || []), transferRecord]
  };

  let updatedPallets = [...entry.pallets];
  updatedPallets[sourceIndex] = updatedSourcePallet;
  updatedPallets[targetIndex] = updatedTargetPallet;

  // Remove emptied loose floor stock slice cleanly so no 0-unit ghost row lingers on floor
  if (newSourceUnits === 0 && (sourcePallet.isFloorStock || sourcePallet.id.includes('_floor_'))) {
    updatedPallets = updatedPallets.filter((p) => p.id !== sourcePallet.id);
  }

  const updatedEntry: CFSLedgerEntry = recomputeCFSDerivedFields({
    ...entry,
    pallets: updatedPallets,
    updatedAt: new Date().toISOString()
  });

  existing[entryIndex] = updatedEntry;
  saveCFSLedgerEntries(existing);
  syncEntryToCloud(updatedEntry);

  const today = formatToDDMMYYYY(new Date());
  recordMovementLog({
    sourceLedgerId: updatedEntry.id,
    receivedDate: updatedEntry.cartingInDate || updatedEntry.truckReportingDate || today,
    status: 'IN_STOCK',
    direction: 'STOCK_IN',
    customer: updatedEntry.customer,
    customInvoiceNo: updatedEntry.customInvoiceNo,
    modelDescription: 'Loose Stock Merged',
    pallets: 0,
    batteries: unitsToMove,
    grossWeightKg: deltaGross,
    vehicleNo: updatedEntry.vehicleNo,
    remainingBalancePallets: updatedEntry.balancePallets || 0,
    remainingBalanceBatteries: updatedEntry.balanceBatteries || 0,
    remarks: `Transfer / Merged +${unitsToMove} loose units (${sourcePallet.isFloorStock ? `EX-PLT #${sourcePallet.parentPalletNumber || sourcePallet.palletNumber}` : `PLT #${sourcePallet.palletNumber}`}) onto PLT #${targetPallet.palletNumber} (New total: ${newTargetUnits} u)`
  });

  return {
    success: true,
    updatedEntry,
    sourcePallet: updatedSourcePallet,
    targetPallet: updatedTargetPallet
  };
}

export interface LooseStockSplitAllocation {
  sourceEntryId: string;
  sourcePalletId: string;
  targetEntryId: string;
  targetPalletId: string;
  units: number;
}

/**
 * Applies user-defined split allocations from loose floor stock rows onto selected target pallets
 * before opening the Dispatch Tool:
 * - Same-invoice targets are merged persistently via mergeUnitsOntoPallet.
 * - Cross-invoice targets are merged onto the Dispatch Tool pallet items cleanly while keeping
 *   the source pallet in selectedPalletIds for closed-loop stock-out deduction.
 */
export function prepareShipmentWithLooseAllocations(
  initialSelections: { entry: CFSLedgerEntry; palletIds: string[] }[],
  allocations: LooseStockSplitAllocation[],
  palletUnitMap?: Record<string, number>
): { shipment: ExtractedShipmentJSON; resolvedPalletIds: string[] } {
  const sameInvoiceAllocs = allocations.filter((a) => a.sourceEntryId === a.targetEntryId && a.units > 0);
  const crossInvoiceAllocs = allocations.filter((a) => a.sourceEntryId !== a.targetEntryId && a.units > 0);

  const mergedSourceIds = new Set<string>();
  const crossSourceAllocatedUnits = new Map<string, number>();
  const ensuredTargetIdsByEntry = new Map<string, Set<string>>();

  allocations.forEach((a) => {
    if (a.units <= 0) return;
    if (!ensuredTargetIdsByEntry.has(a.targetEntryId)) {
      ensuredTargetIdsByEntry.set(a.targetEntryId, new Set());
    }
    ensuredTargetIdsByEntry.get(a.targetEntryId)!.add(a.targetPalletId);
  });

  // 1. Execute persistent same-invoice merges
  sameInvoiceAllocs.forEach((a) => {
    const res = mergeUnitsOntoPallet(a.sourceEntryId, a.sourcePalletId, a.targetPalletId, a.units);
    if (res.success) {
      mergedSourceIds.add(a.sourcePalletId);
    }
  });

  // 2. Refresh entries & rebuild selections preserving target pallets + cross-invoice loose sources
  const freshEntries = getCFSLedgerEntries();
  const freshById = new Map(freshEntries.map((e) => [e.id, e]));

  const selectionMap = new Map<string, Set<string>>();
  initialSelections.forEach(({ entry, palletIds }) => {
    const fresh = freshById.get(entry.id) || entry;
    const validReadyIds = new Set(
      (fresh.pallets || [])
        .filter((p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0)
        .map((p) => p.id)
    );
    const picked = new Set(palletIds.filter((id) => validReadyIds.has(id) && !mergedSourceIds.has(id)));
    const extraTargets = ensuredTargetIdsByEntry.get(entry.id);
    if (extraTargets) {
      extraTargets.forEach((tid) => {
        if (validReadyIds.has(tid)) picked.add(tid);
      });
    }
    if (picked.size > 0) {
      selectionMap.set(entry.id, picked);
    }
  });

  // Add any cross-invoice target entry that wasn't originally in initialSelections
  ensuredTargetIdsByEntry.forEach((tIds, entryId) => {
    const fresh = freshById.get(entryId);
    if (!fresh) return;
    const validReadyIds = new Set(
      (fresh.pallets || [])
        .filter((p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0)
        .map((p) => p.id)
    );
    if (!selectionMap.has(entryId)) selectionMap.set(entryId, new Set());
    const set = selectionMap.get(entryId)!;
    tIds.forEach((tid) => {
      if (validReadyIds.has(tid)) set.add(tid);
    });
  });

  crossInvoiceAllocs.forEach((a) => {
    crossSourceAllocatedUnits.set(
      a.sourcePalletId,
      (crossSourceAllocatedUnits.get(a.sourcePalletId) || 0) + a.units
    );
    if (!selectionMap.has(a.sourceEntryId)) selectionMap.set(a.sourceEntryId, new Set());
    selectionMap.get(a.sourceEntryId)!.add(a.sourcePalletId);
  });

  const finalSelections: { entry: CFSLedgerEntry; palletIds: string[] }[] = [];
  const resolvedPalletIds: string[] = [];
  selectionMap.forEach((idSet, entryId) => {
    const fresh = freshById.get(entryId);
    if (!fresh || idSet.size === 0) return;
    const ids = Array.from(idSet);
    finalSelections.push({ entry: fresh, palletIds: ids });
    ids.forEach((id) => resolvedPalletIds.push(id));
  });

  const mergedUnitMap = { ...(palletUnitMap || {}) };
  crossSourceAllocatedUnits.forEach((units, sourceId) => {
    mergedUnitMap[sourceId] = units;
  });

  const shipment = buildShipmentFromInventoryInvoices(finalSelections, mergedUnitMap);

  // 3. For cross-invoice merges, fold loose pallet items onto target pallet items in shipment
  if (crossInvoiceAllocs.length > 0) {
    const sourceMeta = new Map<string, { palletNumber: string; invoiceNo: string; avail: number; gross: number; net: number }>();
    const targetMeta = new Map<string, { palletNumber: string; invoiceNo: string }>();

    freshEntries.forEach((e) => {
      (e.pallets || []).forEach((p) => {
        sourceMeta.set(p.id, {
          palletNumber: String(p.palletNumber),
          invoiceNo: e.customInvoiceNo,
          avail: p.receivedBatteries ?? p.invoicedBatteries ?? 0,
          gross: p.grossWeightKg || 0,
          net: p.netWeightKg || 0
        });
        targetMeta.set(p.id, {
          palletNumber: String(p.palletNumber),
          invoiceNo: e.customInvoiceNo
        });
      });
    });

    const sourceNumsMerged = new Set<string>();
    crossInvoiceAllocs.forEach((a) => {
      const s = sourceMeta.get(a.sourcePalletId);
      const t = targetMeta.get(a.targetPalletId);
      if (!s || !t || s.avail <= 0) return;

      const deltaGross = toExactWeight((s.gross / s.avail) * a.units);
      const deltaNet = toExactWeight((s.net / s.avail) * a.units);

      const targetItem = shipment.pallets.find(
        (pi) =>
          String(pi.palletNumber).trim() === String(t.palletNumber).trim() &&
          (!pi.invoiceNumber || pi.invoiceNumber.trim().toUpperCase() === t.invoiceNo.trim().toUpperCase())
      );

      if (targetItem) {
        targetItem.boxCount = (targetItem.boxCount || 0) + a.units;
        targetItem.grossWeightKg = toExactWeight((targetItem.grossWeightKg || 0) + deltaGross);
        targetItem.netWeightKg = toExactWeight((targetItem.netWeightKg || 0) + deltaNet);
        targetItem.mergedTransfers = [
          ...(targetItem.mergedTransfers || []),
          {
            fromPalletId: a.sourcePalletId,
            fromPalletNumber: `${s.palletNumber} (${s.invoiceNo})`,
            units: a.units,
            grossWeightKg: deltaGross,
            netWeightKg: deltaNet
          }
        ];
        sourceNumsMerged.add(`${s.palletNumber}::${s.invoiceNo}`);

        const srcEntry = freshById.get(a.sourceEntryId);
        const tgtEntry = freshById.get(a.targetEntryId);
        const todayStr = formatToDDMMYYYY(new Date());
        if (srcEntry) {
          recordMovementLog({
            sourceLedgerId: srcEntry.id,
            receivedDate: srcEntry.cartingInDate || srcEntry.truckReportingDate || todayStr,
            status: 'IN_STOCK',
            direction: 'STOCK_OUT',
            customer: srcEntry.customer,
            customInvoiceNo: srcEntry.customInvoiceNo,
            modelDescription: 'Loose Stock Combined (Transfer)',
            pallets: 0,
            batteries: a.units,
            grossWeightKg: deltaGross,
            remainingBalancePallets: srcEntry.balancePallets || 0,
            remainingBalanceBatteries: srcEntry.balanceBatteries || 0,
            remarks: `Transfer: Combined ${a.units} loose units onto Inv #${t.invoiceNo} PLT #${t.palletNumber}`
          });
        }
        if (tgtEntry) {
          recordMovementLog({
            sourceLedgerId: tgtEntry.id,
            receivedDate: tgtEntry.cartingInDate || tgtEntry.truckReportingDate || todayStr,
            status: 'IN_STOCK',
            direction: 'STOCK_IN',
            customer: tgtEntry.customer,
            customInvoiceNo: tgtEntry.customInvoiceNo,
            modelDescription: 'Loose Stock Combined (Transfer)',
            pallets: 0,
            batteries: a.units,
            grossWeightKg: deltaGross,
            remainingBalancePallets: tgtEntry.balancePallets || 0,
            remainingBalanceBatteries: tgtEntry.balanceBatteries || 0,
            remarks: `Transfer: Added +${a.units} loose units from Inv #${s.invoiceNo} onto PLT #${t.palletNumber}`
          });
        }
      }
    });

    if (sourceNumsMerged.size > 0) {
      shipment.pallets = shipment.pallets.filter(
        (pi) => !sourceNumsMerged.has(`${String(pi.palletNumber)}::${pi.invoiceNumber || ''}`)
      );
      shipment.totalPallets = shipment.pallets.length;
      shipment.outerPackagingCount = shipment.pallets.length;
      shipment.totalBoxes = shipment.pallets.reduce((s, p) => s + (p.boxCount || 0), 0);
      shipment.totalPackages = shipment.totalBoxes;
      shipment.innerPackageCount = shipment.totalBoxes;
      shipment.grossWeightKg = toExactWeight(shipment.pallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0));
      shipment.netWeightKg = toExactWeight(shipment.pallets.reduce((s, p) => s + (p.netWeightKg || 0), 0));
      shipment.containers = [];
      shipment.containerNumber = '';
      shipment.sealNumber = '';
      shipment.tareWeightKg = 0;
    }
  }

  return { shipment, resolvedPalletIds };
}

// =========================================================================
// Sprint 7.1: DG/BL Document Gate & Dispatch Restore Actions
// =========================================================================

/**
 * Stamps DG or BL generation completion flags onto target ledger rows
 */
export function markLedgerDocumentCreated(ledgerIds: string[], docType: 'DG' | 'BL'): void {
  if (!ledgerIds || ledgerIds.length === 0) return;
  const ledgerIdSet = new Set(ledgerIds);
  const existing = getCFSLedgerEntries();

  const updatedEntries = existing.map((entry) => {
    if (!ledgerIdSet.has(entry.id)) return entry;
    const updated: CFSLedgerEntry = {
      ...entry,
      dgCreated: docType === 'DG' ? true : entry.dgCreated,
      blCreated: docType === 'BL' ? true : entry.blCreated,
      updatedAt: new Date().toISOString()
    };
    syncEntryToCloud(updated);
    return updated;
  });

  saveCFSLedgerEntries(updatedEntries);
}

/**
 * Restores all pallets and units from a completed dispatch back into active floor stock.
 * Recomputes balances, reverts shortfill/shortfall links, and cleans up movement logs in local cache and Supabase.
 */
export function restoreDispatchedRecord(
  dispatchOrLogId: string,
  customInvoiceNo?: string,
  directLedgerId?: string,
  recombineFloorStock: boolean = true
): {
  success: boolean;
  error?: string;
  restoredEntry?: CFSLedgerEntry;
  restoredPallets?: number;
  restoredBatteries?: number;
  recombinedFloorUnits?: number;
  recombinedFloorPallets?: number;
} {
  const rawId = (dispatchOrLogId || '').trim();
  const cleanId = rawId
    .replace(/^act_disp_/, '')
    .replace(/^act_inw_/, '')
    .replace(/^disp_synth_/, '')
    .replace(/^inw_synth_/, '')
    .replace(/^log_/, '')
    .trim();
  const directId = (directLedgerId || '').trim();
  const invUpper = (customInvoiceNo || '').trim().toUpperCase();

  const allLogs = getPersistedMovementLogs();
  const targetLog = allLogs.find(
    (l) =>
      l.id === rawId ||
      l.id === cleanId ||
      (directId && l.sourceLedgerId === directId) ||
      l.sourceLedgerId === rawId ||
      l.sourceLedgerId === cleanId ||
      (invUpper && l.customInvoiceNo && l.customInvoiceNo.trim().toUpperCase() === invUpper)
  );

  const existingEntries = getCFSLedgerEntries();
  const entryIndex = existingEntries.findIndex(
    (e) =>
      (directId && e.id === directId) ||
      (cleanId && e.id === cleanId) ||
      (rawId && e.id === rawId) ||
      (targetLog?.sourceLedgerId && e.id === targetLog.sourceLedgerId) ||
      (invUpper && e.customInvoiceNo && e.customInvoiceNo.trim().toUpperCase() === invUpper) ||
      (cleanId && e.customInvoiceNo && e.customInvoiceNo.trim().toUpperCase() === cleanId.toUpperCase()) ||
      (targetLog?.customInvoiceNo &&
        e.customInvoiceNo &&
        e.customInvoiceNo.trim().toUpperCase() === targetLog.customInvoiceNo.trim().toUpperCase())
  );

  if (entryIndex === -1) {
    if (targetLog) {
      const persisted = getPersistedMovementLogs().filter((l) => l.id !== targetLog.id);
      savePersistedMovementLogs(persisted);
      return { success: true, restoredPallets: targetLog.pallets, restoredBatteries: targetLog.batteries };
    }
    return { success: false, error: 'Dispatch record or entry not found.' };
  }

  const entry = existingEntries[entryIndex];
  const containerNo = targetLog?.containerNo?.trim().toUpperCase() || entry.containerNo?.trim().toUpperCase() || '';
  const dispatchedIds = new Set(entry.dispatchedPalletIds || []);
  const restoredPalletIds = new Set<string>();
  const restoredPalletNumbers = new Set<string | number>();

  let restoredPalletsCount = 0;
  let restoredBatteriesCount = 0;

  let updatedPallets = (entry.pallets || []).map((p) => {
    const isMatchingContainer = Boolean(containerNo && p.containerNo && p.containerNo.trim().toUpperCase() === containerNo);
    const isDispatched = p.status === 'STUFFED_DISPATCHED';

    if (isDispatched && (isMatchingContainer || !containerNo || dispatchedIds.has(p.id) || !p.containerNo)) {
      restoredPalletsCount += 1;
      restoredBatteriesCount += p.receivedBatteries || p.invoicedBatteries || 0;
      dispatchedIds.delete(p.id);
      restoredPalletIds.add(p.id);
      if (p.palletNumber !== undefined) restoredPalletNumbers.add(p.palletNumber);
      if (p.parentPalletNumber !== undefined) restoredPalletNumbers.add(p.parentPalletNumber);

      return {
        ...p,
        status: 'IN_WAREHOUSE' as const,
        containerNo: undefined,
        stuffedDate: undefined,
        allocatedUnits: undefined
      };
    }
    return p;
  });

  let recombinedFloorUnits = 0;
  let recombinedFloorPallets = 0;

  if (recombineFloorStock) {
    const floorPalletIdsToRemove = new Set<string>();

    const cleanPalletNo = (val: any) =>
      String(val || '')
        .replace(/^PLT\s*#?/i, '')
        .replace(/^#/, '')
        .trim()
        .toLowerCase();

    // Identify loose floor stock pallets spawned from or associated with this dispatch/invoice
    const floorStockPallets = updatedPallets.filter(
      (p) =>
        p.status === 'IN_WAREHOUSE' &&
        !restoredPalletIds.has(p.id) &&
        (p.isFloorStock || p.id.includes('_floor_') || p.parentPalletNumber !== undefined)
    );

    floorStockPallets.forEach((fp) => {
      const fpTargetNum = cleanPalletNo(fp.parentPalletNumber || fp.palletNumber);

      // Strictly find the matching parent pallet: must NOT be loose floor stock and must match ID prefix or pallet number
      const parentPallet = updatedPallets.find((p) => {
        if (p.id === fp.id) return false;
        if (p.isFloorStock || p.id.includes('_floor_')) return false;

        // 1. Direct ID prefix match (fp.id was generated as `${p.id}_floor_${timestamp}`)
        if (fp.id.startsWith(`${p.id}_floor_`) || (fp.id.includes('_floor_') && fp.id.split('_floor_')[0] === p.id)) {
          return true;
        }

        // 2. Normalized pallet number match (e.g. "3" === "3", "4" === "4")
        const pNum = cleanPalletNo(p.palletNumber);
        if (fpTargetNum && pNum && pNum === fpTargetNum) {
          return true;
        }

        return false;
      });

      if (parentPallet) {
        const looseUnits = fp.receivedBatteries || fp.invoicedBatteries || 0;
        const looseGross = fp.grossWeightKg || 0;
        const looseNet = fp.netWeightKg || 0;

        parentPallet.receivedBatteries = (parentPallet.receivedBatteries || 0) + looseUnits;
        parentPallet.invoicedBatteries = (parentPallet.invoicedBatteries || 0) + looseUnits;
        parentPallet.grossWeightKg = toExactWeight((parentPallet.grossWeightKg || 0) + looseGross);
        if (parentPallet.netWeightKg !== undefined || looseNet > 0) {
          parentPallet.netWeightKg = toExactWeight((parentPallet.netWeightKg || 0) + looseNet);
        }
        parentPallet.isFloorStock = false;
        parentPallet.parentPalletNumber = undefined;

        recombinedFloorUnits += looseUnits;
        recombinedFloorPallets += 1;
        floorPalletIdsToRemove.add(fp.id);
      }
    });

    if (floorPalletIdsToRemove.size > 0) {
      updatedPallets = updatedPallets.filter((p) => !floorPalletIdsToRemove.has(p.id));
    }
  }

  const rawRecPallets = Number(entry.actualReceivedPallets) || Number(entry.invoicedPallets) || 0;
  const recPallets = recombinedFloorPallets > 0
    ? Math.max(1, rawRecPallets - recombinedFloorPallets)
    : rawRecPallets;
  const recBatteries = Number(entry.actualReceivedBatteries) || Number(entry.invoicedBatteries) || 0;

  const effectiveRestoredPallets = restoredPalletsCount > 0
    ? restoredPalletsCount
    : (targetLog?.pallets || entry.actualStuffedPallets || recPallets);

  const effectiveRestoredBatteries = restoredBatteriesCount > 0
    ? restoredBatteriesCount
    : (targetLog?.batteries || entry.actualStuffedBatteries || recBatteries);

  const updatedStuffedPallets = Math.max(0, (entry.actualStuffedPallets || 0) - effectiveRestoredPallets);
  const updatedStuffedBatteries = Math.max(0, (entry.actualStuffedBatteries || 0) - effectiveRestoredBatteries);
  const updatedBalancePallets = Math.max(0, recPallets - updatedStuffedPallets);
  const updatedBalanceBatteries = Math.max(0, recBatteries - updatedStuffedBatteries);

  const isFullyOnFloor = updatedStuffedPallets === 0;

  const updatedShortfalls = (entry.shortfalls || []).map((sf) => {
    if (sf.status === 'FULFILLED' || (sf.status === 'CLEARED' && (sf.remainingShortfallUnits > 0 || isFullyOnFloor))) {
      const isCleared = sf.remainingShortfallUnits === 0;
      return {
        ...sf,
        status: isCleared ? ('CLEARED' as const) : (sf.remainingShortfallUnits < sf.shortfallUnits ? ('PARTIAL_FILL' as const) : ('OPEN' as const)),
        clearedDate: isCleared ? sf.clearedDate : undefined,
        clearedMonth: isCleared ? sf.clearedMonth : undefined,
        fulfilledDate: undefined,
        fulfilledMonth: undefined,
        fulfilledContainerNo: undefined
      };
    }
    return sf;
  });

  const updatedEntry: CFSLedgerEntry = recomputeCFSDerivedFields({
    ...entry,
    actualReceivedPallets: recPallets,
    pallets: updatedPallets,
    shortfalls: updatedShortfalls,
    dispatchedPalletIds: isFullyOnFloor ? [] : Array.from(dispatchedIds),
    actualStuffedPallets: updatedStuffedPallets,
    actualStuffedBatteries: updatedStuffedBatteries,
    balancePallets: updatedBalancePallets,
    balanceBatteries: updatedBalanceBatteries,
    containerNo: isFullyOnFloor ? '' : entry.containerNo,
    sealNo: isFullyOnFloor ? '' : entry.sealNo,
    shippingBillNo: isFullyOnFloor ? '' : entry.shippingBillNo,
    shippingBillDate: isFullyOnFloor ? '' : entry.shippingBillDate,
    stuffingDate: isFullyOnFloor ? '' : entry.stuffingDate,
    pickupDate: isFullyOnFloor ? '' : entry.pickupDate,
    portGateInDate: isFullyOnFloor ? '' : entry.portGateInDate,
    dispatchedAt: isFullyOnFloor ? undefined : entry.dispatchedAt,
    remarks: isFullyOnFloor ? 'IN CFS - READY' : (updatedStuffedPallets > 0 ? 'PARTIAL / BALANCE IN CFS' : entry.remarks),
    updatedAt: new Date().toISOString()
  });

  existingEntries[entryIndex] = updatedEntry;

  // Revert prior shortfall status from FULFILLED back to CLEARED/OPEN across all entries referencing this entry
  const entryInvoiceUpper = (entry.customInvoiceNo || '').trim().toUpperCase();

  existingEntries.forEach((prior, pIdx) => {
    if (pIdx === entryIndex) return;

    let priorModified = false;
    const updatedPriorShortfalls = (prior.shortfalls || []).map((sf) => {
      const hasMatchingLink = (sf.linkedShortFills || []).some(
        (lsf) => lsf.shortFillInvoiceNo.trim().toUpperCase() === entryInvoiceUpper
      );
      if (!hasMatchingLink) return sf;

      priorModified = true;
      const updatedLinks = (sf.linkedShortFills || []).map((lsf) =>
        lsf.shortFillInvoiceNo.trim().toUpperCase() === entryInvoiceUpper
          ? { ...lsf, dispatched: false, dispatchedDate: undefined, dispatchContainerNo: undefined }
          : lsf
      );

      const isCleared = sf.remainingShortfallUnits === 0;
      const fallbackStatus = isCleared
        ? ('CLEARED' as const)
        : (sf.remainingShortfallUnits < sf.shortfallUnits ? ('PARTIAL_FILL' as const) : ('OPEN' as const));

      return {
        ...sf,
        status: sf.status === 'FULFILLED' ? fallbackStatus : sf.status,
        fulfilledDate: undefined,
        fulfilledMonth: undefined,
        fulfilledContainerNo: undefined,
        linkedShortFills: updatedLinks
      };
    });

    if (priorModified) {
      const updatedPrior = {
        ...prior,
        shortfalls: updatedPriorShortfalls,
        updatedAt: new Date().toISOString()
      };
      existingEntries[pIdx] = updatedPrior;
      syncEntryToCloud(updatedPrior);
    }
  });

  saveCFSLedgerEntries(existingEntries);
  syncEntryToCloud(updatedEntry);

  // Remove persisted STOCK_OUT movement logs for this dispatch (safely without calling deleteCFSEntry)
  const persistedLogs = getPersistedMovementLogs();
  const remainingPersisted = persistedLogs.filter(
    (l) =>
      !(targetLog && l.id === targetLog.id) &&
      !(l.sourceLedgerId && l.sourceLedgerId === entry.id && l.direction === 'STOCK_OUT') &&
      !(l.customInvoiceNo && l.customInvoiceNo.trim().toUpperCase() === entryInvoiceUpper && l.direction === 'STOCK_OUT')
  );
  if (remainingPersisted.length !== persistedLogs.length) {
    savePersistedMovementLogs(remainingPersisted);
  }

  logAppActivity({
    category: 'DISPATCH',
    action: 'Undo Dispatch',
    summary: `Restored ${effectiveRestoredPallets} Plts (${effectiveRestoredBatteries} units) for ${updatedEntry.customInvoiceNo} back to floor stock`,
    invoiceNo: updatedEntry.customInvoiceNo,
    customer: updatedEntry.customer,
    details: {
      restoredPallets: effectiveRestoredPallets,
      restoredUnits: effectiveRestoredBatteries,
      recombinedFloorUnits
    }
  });

  return {
    success: true,
    restoredEntry: updatedEntry,
    restoredPallets: effectiveRestoredPallets,
    restoredBatteries: effectiveRestoredBatteries,
    recombinedFloorUnits,
    recombinedFloorPallets
  };
}

// =========================================================================
// Sprint 7.1: Financial-Year Monthly Shortfall Status Engine
// =========================================================================

const FY_MONTH_ORDER = ['APR', 'MAY', 'JUNE', 'JULY', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR'];

/**
 * Returns the operational status of a shortfall record for a given financial year month
 */
export function getShortfallStatusForMonth(
  shortfall: ShortfallRecord,
  targetMonth: string
): 'OPEN' | 'PARTIAL_FILL' | 'CLEARED' | 'FULFILLED' | 'NOT_OPEN' {
  if (!targetMonth || targetMonth === 'ALL') {
    return shortfall.status;
  }

  const upperTarget = targetMonth.toUpperCase();
  const openedMonthUpper = (shortfall.openedMonth || '').toUpperCase();
  const clearedMonthUpper = (shortfall.clearedMonth || '').toUpperCase();
  const fulfilledMonthUpper = (shortfall.fulfilledMonth || '').toUpperCase();

  const targetIdx = FY_MONTH_ORDER.indexOf(upperTarget);
  const openedIdx = FY_MONTH_ORDER.indexOf(openedMonthUpper);
  const clearedIdx = clearedMonthUpper ? FY_MONTH_ORDER.indexOf(clearedMonthUpper) : -1;
  const fulfilledIdx = fulfilledMonthUpper ? FY_MONTH_ORDER.indexOf(fulfilledMonthUpper) : -1;

  // If targetMonth is prior to openedMonth in financial year cycle
  if (openedIdx !== -1 && targetIdx !== -1 && targetIdx < openedIdx) {
    return 'NOT_OPEN';
  }

  // If fulfilled in or before targetMonth
  if (fulfilledIdx !== -1 && targetIdx !== -1 && targetIdx >= fulfilledIdx) {
    return 'FULFILLED';
  }

  // If already cleared in or before targetMonth
  if (clearedIdx !== -1 && targetIdx !== -1 && targetIdx >= clearedIdx) {
    if (shortfall.status === 'FULFILLED') {
      return 'FULFILLED';
    }
    return 'CLEARED';
  }

  // Check fills that occurred on or before targetMonth
  if (shortfall.linkedShortFills && shortfall.linkedShortFills.length > 0) {
    const fillsUpToMonth = shortfall.linkedShortFills.filter((fill) => {
      const fillMonthIdx = FY_MONTH_ORDER.indexOf((fill.filledMonth || '').toUpperCase());
      return fillMonthIdx !== -1 && targetIdx !== -1 && fillMonthIdx <= targetIdx;
    });

    const unitsFilledUpToMonth = fillsUpToMonth.reduce((sum, f) => sum + (f.unitsFilled || 0), 0);
    if (unitsFilledUpToMonth >= shortfall.shortfallUnits) {
      const allDispatched = fillsUpToMonth.every((f) => f.dispatched);
      if (allDispatched || shortfall.status === 'FULFILLED') {
        return 'FULFILLED';
      }
      return 'CLEARED';
    }
    if (unitsFilledUpToMonth > 0) {
      return 'PARTIAL_FILL';
    }
  }

  return 'OPEN';
}



