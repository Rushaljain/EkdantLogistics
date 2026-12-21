// Ekdant Logistics - Manual Inward Pop-Up Modal
// Document-First SmartFill + Row-by-Row Tallying (Received, Shortfall, Shortfill)
// Strict Floor Inventory Hygiene (0 phantom stock, exact decimal weights, zero drift)

import React, { useState, useMemo, useRef, useEffect } from 'react';
import { DateInput } from './DateInput.tsx';
import { InvoiceNotesPanel } from './InvoiceNotesPanel.tsx';
import {
  X,
  Minus,
  Maximize2,
  Plus,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  ArrowDownToLine,
  Boxes,
  Sparkles,
  Loader2,
  Check,
  Pencil,
  Layers,
  Lock,
  ArrowRightLeft,
  ChevronLeft,
  ChevronRight,
  Upload,
  Scale,
  Truck,
  RefreshCw,
  Save
} from 'lucide-react';
import type {
  CFSLedgerEntry,
  InvoiceNoteEntry,
  ReceiptMode,
  ExtractedShipmentJSON,
  PalletRowReceiptStatus,
  PartialReceiptLog,
  FinalInvoiceSnapshot,
  FinalInvoiceComparisonRow
} from '../types/index.ts';
import {
  getCFSLedgerEntries,
  saveCFSLedgerEntries,
  addOrUpdateCFSEntry,
  recordManualInward,
  cleanInvoiceNumber,
  cleanPalletNumber,
  getSuppliedShortFillsForInvoice,
  getNextInwardRefNo,
  buildFinalInvoiceSnapshot,
  compareCartingVsFinalInvoice,
  type ManualInwardShortfallInput,
  type ManualInwardShortFillInput,
  type RecordManualInwardParams,
  toExactWeight,
  scalePalletWeightsKeepingTare,
  formatToDDMMYYYY,
  recordMovementLog
} from '../utils/inventoryStore.ts';
import { archiveInwardFilesToVault } from '../utils/documentVault.ts';
import { logAppActivity } from '../utils/activityLogger.ts';
import { parseDocumentsToJSON, parseMultiInvoiceDocuments } from '../utils/documentParser.ts';
import { mergeDuplicatePalletsWithinInvoice, joinDistinctSlashValues } from '../utils/manifestKeywordReference.ts';

interface ManualInwardModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (newEntry: CFSLedgerEntry) => void;
  editingEntry?: CFSLedgerEntry | null;
  initialShortfallInvoiceNo?: string;
}

export interface InwardPalletRow {
  id: string;
  palletNumber: string;
  model: string;
  billedUnits: number | '';
  grossWeightKg?: number;
  netWeightKg?: number;
  baseBilledUnits?: number;
  baseGrossWeightKg?: number;
  baseNetWeightKg?: number;
  receiptStatus: PalletRowReceiptStatus;
  // Multi-part intake tracking
  partialReceipts?: PartialReceiptLog[];
  currentArrivalDate?: string;
  currentCartingDate?: string;
  currentVehicleNo?: string;
  currentReceivedUnits?: number | '';
  // Shortfall options
  isFullMissing?: boolean;
  shortfallUnits?: number | '';
  // Shortfill options
  priorInvoiceNo?: string;
  priorShortfallPalletNumber?: string;
  shortfillEntirePallet?: boolean;
  shortfillUnits?: number | '';
  regularUnits?: number;
  palletNumberChanged?: boolean;
  arrivedPalletNumber?: string;
  // Per-pallet Saved state
  isSaved?: boolean;
  // Per-pallet Trucking & Gate-In Details
  truckReportingDate?: string;
  cartingInDate?: string;
  vehicleNo?: string;
  cartingSlipNo?: string;
  remarks?: string;
  truckingDirty?: boolean;
  truckingSaved?: boolean;
}

export interface InwardInvoiceTabDraft {
  tabId: string;
  customInvoiceNo: string;
  invoiceDate: string;
  customer: string;
  consigneeAddress: string;
  exporterShipper: string;
  pod: string;
  invoicedPalletsStr: string;
  invoicedBatteriesStr: string;
  manualGrossWeightKgStr: string;
  manualNetWeightKgStr: string;
  truckReportingDate: string;
  cartingInDate: string;
  vehicleNo: string;
  cartingSlipNo: string;
  remarks: string;
  invoiceNotes?: InvoiceNoteEntry[];
  palletRows: InwardPalletRow[];
  sourceShipmentJson?: ExtractedShipmentJSON;
  uploadedFileName?: string;
  packingListFound?: boolean;
}

function createEmptyTabDraft(overrides?: Partial<InwardInvoiceTabDraft>): InwardInvoiceTabDraft {
  return {
    tabId: `tab_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    customInvoiceNo: '',
    invoiceDate: '',
    customer: '',
    consigneeAddress: '',
    exporterShipper: '',
    pod: '',
    invoicedPalletsStr: '',
    invoicedBatteriesStr: '',
    manualGrossWeightKgStr: '',
    manualNetWeightKgStr: '',
    truckReportingDate: '',
    cartingInDate: '',
    vehicleNo: '',
    cartingSlipNo: '',
    remarks: '',
    invoiceNotes: [],
    palletRows: [],
    sourceShipmentJson: undefined,
    uploadedFileName: undefined,
    packingListFound: undefined,
    ...overrides
  };
}

function computeDraftMetrics(
  palletRows: InwardPalletRow[],
  invPalletsStr: string,
  invBatteriesStr: string,
  manualGrossWeightKgStr: string,
  manualNetWeightKgStr: string
) {
  const invPallets = parseInt(invPalletsStr, 10) || 0;
  const invBatteries = parseInt(invBatteriesStr, 10) || 0;

  if (palletRows.length === 0) {
    const gKg = parseFloat(manualGrossWeightKgStr) || 0;
    const nKg = parseFloat(manualNetWeightKgStr) || 0;
    const tKg = gKg >= nKg && nKg > 0 ? toExactWeight(gKg - nKg) : 0;
    return {
      totalInvoicedPallets: invPallets,
      totalInvoicedUnits: invBatteries,
      floorPallets: invPallets,
      floorUnits: invBatteries,
      pendingPallets: 0,
      pendingUnits: 0,
      shortfallPallets: 0,
      shortfallUnits: 0,
      shortfillPallets: 0,
      shortfillUnits: 0,
      totalNetWeightSum: nKg,
      totalGrossWeightSum: gKg,
      totalPalletTareSum: tKg
    };
  }

  let invoicedUnitsSum = 0;
  let floorPalletsCount = 0;
  let floorUnitsSum = 0;
  let pendingPalletsCount = 0;
  let pendingUnitsSum = 0;
  let shortfallPalletsCount = 0;
  let shortfallUnitsSum = 0;
  let shortfillPalletsCount = 0;
  let shortfillUnitsSum = 0;

  let netWeightSum = 0;
  let grossWeightSum = 0;
  let palletTareSum = 0;

  palletRows.forEach((row) => {
    const bUnits = typeof row.billedUnits === 'number' ? row.billedUnits : 0;
    invoicedUnitsSum += bUnits;

    const pGross = typeof row.grossWeightKg === 'number' ? row.grossWeightKg : (parseFloat(String(row.grossWeightKg || '')) || 0);
    const pNet = typeof row.netWeightKg === 'number' ? row.netWeightKg : (parseFloat(String(row.netWeightKg || '')) || 0);

    let effectiveUnitsForWeight = bUnits;

    if (row.receiptStatus === 'RECEIVED') {
      floorPalletsCount += 1;
      floorUnitsSum += bUnits;
    } else if (row.receiptStatus === 'NOT_RECEIVED') {
      pendingPalletsCount += 1;
      pendingUnitsSum += bUnits;
      effectiveUnitsForWeight = 0;
    } else if (row.receiptStatus === 'PARTIALLY_RECEIVED') {
      const landedUnits = row.partialReceipts && row.partialReceipts.length > 0
        ? row.partialReceipts.reduce((sum, r) => sum + (r.unitsReceived || 0), 0)
        : (typeof row.currentReceivedUnits === 'number' ? row.currentReceivedUnits : 0);
      const pendUnits = Math.max(0, bUnits - landedUnits);
      if (landedUnits > 0) floorPalletsCount += 1;
      floorUnitsSum += landedUnits;
      if (pendUnits > 0) {
        pendingUnitsSum += pendUnits;
        if (landedUnits === 0) pendingPalletsCount += 1;
      }
      effectiveUnitsForWeight = landedUnits;
    } else if (row.receiptStatus === 'SHORTFALL') {
      if (row.isFullMissing) {
        shortfallPalletsCount += 1;
        shortfallUnitsSum += bUnits;
        effectiveUnitsForWeight = 0;
      } else {
        floorPalletsCount += 1;
        const sfUnits = typeof row.shortfallUnits === 'number' ? row.shortfallUnits : 0;
        const recdUnits = Math.max(0, bUnits - sfUnits);
        floorUnitsSum += recdUnits;
        shortfallUnitsSum += sfUnits;
        effectiveUnitsForWeight = recdUnits;
      }
    } else if (row.receiptStatus === 'SHORTFILL') {
      floorPalletsCount += 1;
      shortfillPalletsCount += 1;
      const fillUnits = typeof row.shortfillUnits === 'number' ? row.shortfillUnits : 0;
      const regUnits = typeof row.regularUnits === 'number' ? row.regularUnits : 0;
      const enteringUnits = fillUnits + regUnits;
      floorUnitsSum += enteringUnits;
      shortfillUnitsSum += fillUnits;
      effectiveUnitsForWeight = enteringUnits;
    }

    const landedWeights =
      effectiveUnitsForWeight <= 0
        ? { grossWeightKg: 0, netWeightKg: 0 }
        : effectiveUnitsForWeight !== bUnits && bUnits > 0
        ? scalePalletWeightsKeepingTare(pGross, pNet, bUnits, effectiveUnitsForWeight)
        : { grossWeightKg: toExactWeight(pGross), netWeightKg: toExactWeight(pNet) };

    netWeightSum = toExactWeight(netWeightSum + landedWeights.netWeightKg);
    grossWeightSum = toExactWeight(grossWeightSum + landedWeights.grossWeightKg);
    if (landedWeights.grossWeightKg >= landedWeights.netWeightKg && landedWeights.netWeightKg > 0) {
      palletTareSum = toExactWeight(palletTareSum + (landedWeights.grossWeightKg - landedWeights.netWeightKg));
    }
  });

  const totalInvoicedPallets = Math.max(
    invPallets,
    palletRows.filter((r) => r.receiptStatus !== 'SHORTFILL').length
  );
  const totalInvoicedUnits = Math.max(invBatteries, invoicedUnitsSum);

  return {
    totalInvoicedPallets,
    totalInvoicedUnits,
    floorPallets: floorPalletsCount,
    floorUnits: floorUnitsSum,
    pendingPallets: pendingPalletsCount,
    pendingUnits: pendingUnitsSum,
    shortfallPallets: shortfallPalletsCount,
    shortfallUnits: shortfallUnitsSum,
    shortfillPallets: shortfillPalletsCount,
    shortfillUnits: shortfillUnitsSum,
    totalNetWeightSum: toExactWeight(netWeightSum),
    totalGrossWeightSum: toExactWeight(grossWeightSum),
    totalPalletTareSum: toExactWeight(palletTareSum)
  };
}

function splitShipmentIntoTabDrafts(
  shipment: ExtractedShipmentJSON,
  sharedDefaults?: {
    truckReportingDate?: string;
    cartingInDate?: string;
    vehicleNo?: string;
    cartingSlipNo?: string;
  }
): InwardInvoiceTabDraft[] {
  const norm = (s?: string) => String(s || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const invNumbers = (shipment.invoiceNumbers || []).map((n) => n.trim()).filter(Boolean);
  const docPallets = shipment.pallets || [];

  const mapExtractedPalletsToRows = (list: typeof docPallets): InwardPalletRow[] =>
    mergeDuplicatePalletsWithinInvoice(list, shipment.invoiceNumbers?.[0]).map((p, idx) => {
      const rawPlt = String(p.palletNumber ?? '').trim();
      const safePlt = !rawPlt || rawPlt.toUpperCase() === 'NULL' ? 'NULL' : rawPlt;
      return {
        id: `plt_row_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 6)}`,
        palletNumber: safePlt,
      model: p.modelCode || 'STANDARD',
      billedUnits: p.boxCount || '',
      grossWeightKg: p.grossWeightKg ? toExactWeight(p.grossWeightKg) : undefined,
      netWeightKg: p.netWeightKg ? toExactWeight(p.netWeightKg) : undefined,
      baseBilledUnits: p.boxCount || undefined,
      baseGrossWeightKg: p.grossWeightKg ? toExactWeight(p.grossWeightKg) : undefined,
      baseNetWeightKg: p.netWeightKg ? toExactWeight(p.netWeightKg) : undefined,
      receiptStatus: 'NOT_RECEIVED',
      isFullMissing: false,
      shortfallUnits: '',
      priorInvoiceNo: '',
      priorShortfallPalletNumber: '',
      shortfillEntirePallet: false,
      shortfillUnits: '',
      regularUnits: 0,
      palletNumberChanged: false,
      arrivedPalletNumber: ''
    };
    });

  // Single invoice or no distinct invoice numbers found
  if (invNumbers.length <= 1) {
    const docPalletCount = shipment.totalPallets || docPallets.length;
    const docBoxesCount =
      shipment.totalBoxes ||
      docPallets.reduce((s, p) => s + (p.boxCount || 0), 0) ||
      shipment.totalPackages;
    const sumDocPalletNet = docPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0);
    const sumDocPalletGross = docPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0);

    const finalGross = sumDocPalletGross > 0 && sumDocPalletGross > (shipment.grossWeightKg || 0)
      ? toExactWeight(sumDocPalletGross)
      : toExactWeight(shipment.grossWeightKg);
    const finalNet = sumDocPalletNet > 0 && (shipment.netWeightKg === 0 || sumDocPalletNet > shipment.netWeightKg)
      ? toExactWeight(sumDocPalletNet)
      : (shipment.netWeightKg > 0 ? toExactWeight(shipment.netWeightKg) : 0);

    const singlePackingListFound =
      shipment.packingListFound !== undefined ? shipment.packingListFound : docPallets.length > 0;

    let rows: InwardPalletRow[] = [];
    if (docPallets.length > 0) {
      rows = mapExtractedPalletsToRows(docPallets);
    } else if (docPalletCount > 0 && singlePackingListFound !== false) {
      const avgUnits = docBoxesCount > 0 ? Math.floor(docBoxesCount / docPalletCount) : 0;
      const remainder = docBoxesCount > 0 ? docBoxesCount - avgUnits * docPalletCount : 0;
      for (let i = 1; i <= docPalletCount; i++) {
        const units = i === docPalletCount ? avgUnits + remainder : avgUnits;
        rows.push({
          id: `plt_row_${Date.now()}_${i}_${Math.random().toString(36).substring(2, 6)}`,
          palletNumber: String(i),
          model: 'STANDARD',
          billedUnits: units > 0 ? units : '',
          receiptStatus: 'NOT_RECEIVED',
          isFullMissing: false,
          shortfallUnits: '',
          priorInvoiceNo: '',
          priorShortfallPalletNumber: '',
          shortfillEntirePallet: false,
          shortfillUnits: '',
          regularUnits: 0,
          palletNumberChanged: false,
          arrivedPalletNumber: ''
        });
      }
    }

    return [
      createEmptyTabDraft({
        customInvoiceNo: (invNumbers[0] || '').toUpperCase(),
        invoiceDate: shipment.invoiceDates?.[0] || '',
        customer: shipment.consigneeName || '',
        consigneeAddress: shipment.consigneeAddress || '',
        exporterShipper: shipment.shipperName || '',
        pod: shipment.portOfDischarge || '',
        invoicedPalletsStr: docPalletCount > 0 ? String(docPalletCount) : '',
        invoicedBatteriesStr: docBoxesCount > 0 ? String(docBoxesCount) : '',
        manualGrossWeightKgStr: finalGross > 0 ? String(finalGross) : '',
        manualNetWeightKgStr: finalNet > 0 ? String(finalNet) : '',
        truckReportingDate: sharedDefaults?.truckReportingDate || '',
        cartingInDate: sharedDefaults?.cartingInDate || '',
        vehicleNo: sharedDefaults?.vehicleNo || '',
        cartingSlipNo: sharedDefaults?.cartingSlipNo || '',
        palletRows: rows,
        sourceShipmentJson: shipment,
        packingListFound: singlePackingListFound
      })
    ];
  }

  // Multi-invoice splitting: map each pallet to its invoice bucket
  const buckets = new Map<number, typeof docPallets>();
  invNumbers.forEach((_, idx) => buckets.set(idx, []));
  const unassigned: typeof docPallets = [];

  docPallets.forEach((p) => {
    const pInvNorm = norm(p.invoiceNumber);
    const pFileNorm = norm(p.sourceFile);
    let matchedIdx = -1;

    if (pInvNorm) {
      matchedIdx = invNumbers.findIndex((inv) => {
        const iNorm = norm(inv);
        return iNorm === pInvNorm || (iNorm.length >= 4 && (pInvNorm.includes(iNorm) || iNorm.includes(pInvNorm)));
      });
    }
    if (matchedIdx === -1 && pFileNorm) {
      matchedIdx = invNumbers.findIndex((inv) => {
        const iNorm = norm(inv);
        return iNorm.length >= 4 && pFileNorm.includes(iNorm);
      });
    }
    if (matchedIdx >= 0) {
      buckets.get(matchedIdx)!.push(p);
    } else {
      unassigned.push(p);
    }
  });

  // If unmatched pallets exist, check if sourceFile groups map cleanly to empty invoice buckets
  if (unassigned.length > 0) {
    const emptyBucketIndices = invNumbers.map((_, i) => i).filter((i) => buckets.get(i)!.length === 0);
    const distinctFiles = Array.from(new Set(unassigned.map((p) => p.sourceFile || '')));
    if (emptyBucketIndices.length > 0 && distinctFiles.length === emptyBucketIndices.length) {
      distinctFiles.forEach((file, fIdx) => {
        const targetBucket = emptyBucketIndices[fIdx];
        buckets.set(targetBucket, unassigned.filter((p) => (p.sourceFile || '') === file));
      });
    } else {
      buckets.set(0, [...buckets.get(0)!, ...unassigned]);
    }
  }

  const totalDocBoxes = docPallets.reduce((s, p) => s + (p.boxCount || 0), 0);

  return invNumbers.map((invNo, idx) => {
    const invPallets = buckets.get(idx) || [];
    const invDate = shipment.invoiceDates?.[idx] || shipment.invoiceDates?.[0] || '';
    const invBoxes = invPallets.reduce((s, p) => s + (p.boxCount || 0), 0);
    const sumGross = invPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0);
    const sumNet = invPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0);

    const shareRatio = totalDocBoxes > 0 && invBoxes > 0
      ? invBoxes / totalDocBoxes
      : 1 / invNumbers.length;

    const invGross = sumGross > 0
      ? toExactWeight(sumGross)
      : (shipment.grossWeightKg > 0 ? toExactWeight(shipment.grossWeightKg * shareRatio) : 0);
    const invNet = sumNet > 0
      ? toExactWeight(sumNet)
      : (shipment.netWeightKg > 0 ? toExactWeight(shipment.netWeightKg * shareRatio) : 0);

    const perInvoiceShipment: ExtractedShipmentJSON = {
      ...JSON.parse(JSON.stringify(shipment)),
      uploadMode: 'SINGLE_INVOICE',
      invoiceNumbers: [invNo],
      invoiceDates: invDate ? [invDate] : [],
      invoiceValues: shipment.invoiceValues?.[idx] !== undefined ? [shipment.invoiceValues[idx]] : [],
      totalPallets: invPallets.length,
      totalBoxes: invBoxes,
      totalPackages: invBoxes,
      outerPackagingCount: invPallets.length,
      innerPackageCount: invBoxes,
      grossWeightKg: invGross,
      netWeightKg: invNet,
      pallets: invPallets,
      packingListFound: invPallets.length > 0
    };

    return createEmptyTabDraft({
      customInvoiceNo: invNo.toUpperCase(),
      invoiceDate: invDate,
      customer: shipment.consigneeName || '',
      consigneeAddress: shipment.consigneeAddress || '',
      exporterShipper: shipment.shipperName || '',
      pod: shipment.portOfDischarge || '',
      invoicedPalletsStr: invPallets.length > 0 ? String(invPallets.length) : '',
      invoicedBatteriesStr: invBoxes > 0 ? String(invBoxes) : '',
      manualGrossWeightKgStr: invGross > 0 ? String(invGross) : '',
      manualNetWeightKgStr: invNet > 0 ? String(invNet) : '',
      truckReportingDate: sharedDefaults?.truckReportingDate || '',
      cartingInDate: sharedDefaults?.cartingInDate || '',
      vehicleNo: sharedDefaults?.vehicleNo || '',
      cartingSlipNo: sharedDefaults?.cartingSlipNo || '',
      palletRows: mapExtractedPalletsToRows(invPallets),
      sourceShipmentJson: perInvoiceShipment,
      packingListFound: invPallets.length > 0
    });
  });
}

function generateRuntimeToken(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
}

function getPriorRemainingShortfallUnits(e: CFSLedgerEntry): number {
  if (e.shortfalls && e.shortfalls.length > 0) {
    return e.shortfalls.reduce(
      (sum, sf) =>
        sum +
        (sf.status !== 'CLEARED' && (sf.remainingShortfallUnits ?? sf.shortfallUnits) > 0
          ? sf.remainingShortfallUnits ?? sf.shortfallUnits
          : 0),
      0
    );
  }
  return e.shortfallBatteries || 0;
}

function sortPriorInvoicesByOpenShortfall(entries: CFSLedgerEntry[]): CFSLedgerEntry[] {
  return entries
    .filter((e) => e.customInvoiceNo && e.customInvoiceNo.trim())
    .sort((a, b) => {
      const remA = getPriorRemainingShortfallUnits(a);
      const remB = getPriorRemainingShortfallUnits(b);
      if (remA > 0 && remB === 0) return -1;
      if (remB > 0 && remA === 0) return 1;
      return a.customInvoiceNo.localeCompare(b.customInvoiceNo);
    });
}

function computeOpenPalletsForInvoice(priorInvoices: CFSLedgerEntry[], invNo?: string) {
  if (!invNo) return [];
  const targetClean = cleanInvoiceNumber(invNo);
  const entry = priorInvoices.find(
    (e) => cleanInvoiceNumber(e.customInvoiceNo) === targetClean
  );
  if (!entry) return [];

  if (entry.shortfalls && entry.shortfalls.length > 0) {
    const openSfs = entry.shortfalls.filter(
      (sf) => sf.status !== 'CLEARED' && (sf.remainingShortfallUnits ?? sf.shortfallUnits) > 0
    );
    if (openSfs.length > 0) return openSfs;
  }

  if ((entry.shortfallBatteries || 0) > 0) {
    return [
      {
        id: `sf_synth_${entry.id}`,
        mode: 'UNITS' as const,
        palletNumber: '1',
        billedUnits: entry.shortfallBatteries || 0,
        shortfallUnits: entry.shortfallBatteries || 0,
        remainingShortfallUnits: entry.shortfallBatteries || 0,
        openedDate: entry.invoiceDate || '',
        openedMonth: entry.month || '',
        status: 'OPEN' as const,
        linkedShortFills: []
      }
    ];
  }

  return [];
}

function buildInitialModalValues(
  editingEntry: CFSLedgerEntry | null | undefined,
  initialShortfallInvoiceNo: string | undefined,
  priorInvoices: CFSLedgerEntry[]
) {
  if (editingEntry) {
    const srcPltMap = new Map<string, { grossWeightKg: number; netWeightKg: number }>();
    (editingEntry.sourceShipmentJson?.pallets || []).forEach((sp) => {
      const k = cleanPalletNumber(sp.palletNumber).toUpperCase();
      if (k && (sp.grossWeightKg || 0) > 0) {
        const prev = srcPltMap.get(k);
        if (prev) {
          prev.grossWeightKg = toExactWeight(prev.grossWeightKg + (sp.grossWeightKg || 0));
          prev.netWeightKg = toExactWeight(prev.netWeightKg + (sp.netWeightKg || 0));
        } else {
          srcPltMap.set(k, {
            grossWeightKg: toExactWeight(sp.grossWeightKg || 0),
            netWeightKg: toExactWeight(sp.netWeightKg || 0)
          });
        }
      }
    });

    const rows: InwardPalletRow[] = (editingEntry.pallets || []).map((p, idx) => {
      const sf = editingEntry.shortfalls?.find(
        (s) => String(s.palletNumber).trim() === String(p.palletNumber).trim()
      );
      const sfi = editingEntry.shortFillLinks?.find(
        (s) => String(s.palletNumber).trim() === String(p.palletNumber).trim() ||
               String(s.arrivedPalletNumber).trim() === String(p.palletNumber).trim()
      );

      let receiptStatus: PalletRowReceiptStatus = 'RECEIVED';
      let isFullMissing = false;
      let shortfallUnits: number | '' = '';
      let priorInvoiceNo = '';
      let priorShortfallPalletNumber = '';
      let shortfillUnits: number | '' = '';
      let regularUnits = 0;

      const bUnits = p.invoicedBatteries || p.receivedBatteries || 0;
      const recBat = p.receivedBatteries || 0;
      const srcPlt = srcPltMap.get(cleanPalletNumber(p.palletNumber).toUpperCase());
      let fullGross = (p.invoicedGrossWeightKg || 0) > 0
        ? p.invoicedGrossWeightKg
        : (p.grossWeightKg || 0) > 0
        ? p.grossWeightKg
        : (srcPlt?.grossWeightKg ?? p.grossWeightKg);
      let fullNet = (p.invoicedNetWeightKg || 0) > 0
        ? p.invoicedNetWeightKg
        : (p.netWeightKg || 0) > 0
        ? p.netWeightKg
        : (srcPlt?.netWeightKg ?? p.netWeightKg);
      if (sf && recBat > 0 && recBat < bUnits && !(p.invoicedGrossWeightKg && p.invoicedGrossWeightKg > 0) && (p.grossWeightKg || 0) > 0) {
        const restored = scalePalletWeightsKeepingTare(p.grossWeightKg, p.netWeightKg, recBat, bUnits);
        fullGross = restored.grossWeightKg;
        fullNet = restored.netWeightKg;
      }

      if (p.receiptStatus === 'NOT_RECEIVED' || (p.status === 'PENDING_GATE_IN' && !sf)) {
        receiptStatus = 'NOT_RECEIVED';
      } else if (p.receiptStatus === 'PARTIALLY_RECEIVED' || ((p.pendingUnits || 0) > 0 && !sf)) {
        receiptStatus = 'PARTIALLY_RECEIVED';
      } else if (sf) {
        receiptStatus = 'SHORTFALL';
        isFullMissing = sf.mode === 'PALLET';
        shortfallUnits = sf.shortfallUnits;
      } else if (sfi) {
        receiptStatus = 'SHORTFILL';
        priorInvoiceNo = sfi.priorShortfallInvoiceNo;
        priorShortfallPalletNumber = String(sfi.palletNumber);
        shortfillUnits = sfi.unitsFilled;
        regularUnits = Math.max(0, bUnits - sfi.unitsFilled);
      }

      return {
        id: p.id || `${generateRuntimeToken('plt_row')}_${idx}`,
        palletNumber: String(p.palletNumber),
        model: p.model || 'STANDARD',
        billedUnits: bUnits,
        grossWeightKg: fullGross,
        netWeightKg: fullNet,
        baseBilledUnits: bUnits || undefined,
        baseGrossWeightKg: fullGross,
        baseNetWeightKg: fullNet,
        receiptStatus,
        partialReceipts: p.partialReceipts || [],
        currentReceivedUnits: (p.partialReceipts && p.partialReceipts.length > 0) ? '' : (p.receivedBatteries || ''),
        currentArrivalDate: editingEntry.cartingInDate || '',
        isFullMissing,
        shortfallUnits,
        priorInvoiceNo,
        priorShortfallPalletNumber,
        shortfillEntirePallet: isFullMissing || (typeof shortfillUnits === 'number' && shortfillUnits === bUnits),
        shortfillUnits,
        regularUnits,
        palletNumberChanged: Boolean(sfi?.arrivedPalletNumber && String(sfi.arrivedPalletNumber) !== String(sfi.palletNumber)),
        arrivedPalletNumber: sfi?.arrivedPalletNumber ? String(sfi.arrivedPalletNumber) : '',
        isSaved: true,
        ...(() => {
          const autoFillFromEntry = receiptStatus === 'RECEIVED' || receiptStatus === 'PARTIALLY_RECEIVED';
          const resolvedTruckDate = p.truckReportingDate || (autoFillFromEntry ? editingEntry.truckReportingDate || undefined : undefined);
          const resolvedCartDate = p.cartingInDate || (autoFillFromEntry ? editingEntry.cartingInDate || undefined : undefined);
          const resolvedVehNo = p.vehicleNo || (autoFillFromEntry ? editingEntry.vehicleNo || undefined : undefined);
          const resolvedSlipNo = p.cartingSlipNo || (autoFillFromEntry ? editingEntry.cartingSlipNo || undefined : undefined);
          const resolvedRemarks = p.remarks || (autoFillFromEntry ? editingEntry.remarks || undefined : undefined);
          return {
            truckReportingDate: resolvedTruckDate,
            cartingInDate: resolvedCartDate,
            vehicleNo: resolvedVehNo,
            cartingSlipNo: resolvedSlipNo,
            remarks: resolvedRemarks,
            truckingDirty: false,
            truckingSaved: Boolean(resolvedTruckDate || resolvedCartDate || resolvedVehNo || resolvedSlipNo || resolvedRemarks)
          };
        })()
      };
    });

    // Reconstruct full-pallet (mode: 'PALLET') shortfalls that weren't placed in floor pallets
    // so re-opening & saving Edit Inward preserves full-pallet Shortfalls cleanly.
    const rowPalletKeys = new Set(rows.map((r) => cleanPalletNumber(r.palletNumber).toUpperCase()));
    (editingEntry.shortfalls || []).forEach((sf, sfIdx) => {
      if (sf.status === 'CLEARED' || sf.status === 'FULFILLED') return;
      const sfKey = cleanPalletNumber(sf.palletNumber).toUpperCase();
      if (sf.mode === 'PALLET' && sfKey && !rowPalletKeys.has(sfKey)) {
        const srcPlt = srcPltMap.get(sfKey);
        const billedU = sf.billedUnits || sf.shortfallUnits || 0;
        const sfGross = srcPlt?.grossWeightKg ?? 0;
        const sfNet = srcPlt?.netWeightKg ?? 0;
        rows.push({
          id: `${generateRuntimeToken('plt_row')}_sf_${sfIdx}`,
          palletNumber: String(sf.palletNumber),
          model: 'STANDARD',
          billedUnits: billedU,
          grossWeightKg: sfGross,
          netWeightKg: sfNet,
          baseBilledUnits: billedU || undefined,
          baseGrossWeightKg: sfGross,
          baseNetWeightKg: sfNet,
          receiptStatus: 'SHORTFALL',
          partialReceipts: [],
          currentReceivedUnits: 0,
          currentArrivalDate: editingEntry.cartingInDate || '',
          isFullMissing: true,
          shortfallUnits: sf.shortfallUnits,
          priorInvoiceNo: '',
          priorShortfallPalletNumber: '',
          shortfillEntirePallet: true,
          shortfillUnits: '',
          regularUnits: 0,
          palletNumberChanged: false,
          arrivedPalletNumber: '',
          isSaved: true
        });
      }
    });

    return {
      inwardBatchId: editingEntry.inwardBatchId || `inw_batch_${editingEntry.id}`,
      inwardRefNo: editingEntry.inwardRefNo || '',
      customInvoiceNo: editingEntry.customInvoiceNo || '',
      invoiceDate: editingEntry.invoiceDate || editingEntry.cartingInDate || '',
      customer: editingEntry.customer || '',
      consigneeAddress: editingEntry.consigneeAddress || editingEntry.sourceShipmentJson?.consigneeAddress || '',
      exporterShipper: editingEntry.exporterShipper || '',
      pod: editingEntry.pod || '',
      invoicedPalletsStr: String(editingEntry.invoicedPallets || ''),
      invoicedBatteriesStr: String(editingEntry.invoicedBatteries || ''),
      manualGrossWeightKgStr: String(editingEntry.invoicedGrossWeightKg || editingEntry.actualGrossWeightKg || ''),
      manualNetWeightKgStr:
        editingEntry.invoicedNetWeightKg !== undefined
          ? String(editingEntry.invoicedNetWeightKg)
          : editingEntry.actualNetWeightKg !== undefined
          ? String(editingEntry.actualNetWeightKg)
          : '',
      truckReportingDate: editingEntry.truckReportingDate || editingEntry.cartingInDate || '',
      cartingInDate: editingEntry.cartingInDate || '',
      vehicleNo: editingEntry.vehicleNo || '',
      cartingSlipNo: editingEntry.shippingBillNo || '',
      remarks: editingEntry.remarks || '',
      invoiceNotes: editingEntry.invoiceNotes || [],
      palletRows: rows,
      activeSourceShipmentJson: editingEntry.sourceShipmentJson,
      finalInvoiceData: editingEntry.finalInvoice || null,
      hasClosedComparison: Boolean(editingEntry.finalInvoiceUploaded)
    };
  }

  let preCustomer = '';
  let preConsigneeAddress = '';
  let preExporterShipper = '';
  let prePod = '';
  let preRows: InwardPalletRow[] = [];

  if (initialShortfallInvoiceNo) {
    const cleanTarget = cleanInvoiceNumber(initialShortfallInvoiceNo);
    const targetEntry = priorInvoices.find((e) => cleanInvoiceNumber(e.customInvoiceNo) === cleanTarget);
    if (targetEntry) {
      const openPlts = computeOpenPalletsForInvoice(priorInvoices, targetEntry.customInvoiceNo);
      const firstPlt = openPlts[0];
      const remUnits = firstPlt
        ? (firstPlt.remainingShortfallUnits ?? firstPlt.shortfallUnits)
        : (targetEntry.shortfallBatteries || 0);
      preCustomer = targetEntry.customer || '';
      preConsigneeAddress = targetEntry.consigneeAddress || '';
      preExporterShipper = targetEntry.exporterShipper || '';
      prePod = targetEntry.pod || '';
      preRows = [
        {
          id: `${generateRuntimeToken('plt_row')}_shortfill_0`,
          palletNumber: firstPlt ? String(firstPlt.palletNumber) : '1',
          model: 'STANDARD',
          billedUnits: remUnits,
          receiptStatus: 'SHORTFILL',
          isFullMissing: false,
          shortfallUnits: '',
          priorInvoiceNo: targetEntry.customInvoiceNo,
          priorShortfallPalletNumber: firstPlt ? String(firstPlt.palletNumber) : '1',
          shortfillEntirePallet: true,
          shortfillUnits: remUnits,
          regularUnits: 0,
          palletNumberChanged: false,
          arrivedPalletNumber: '',
          isSaved: true
        }
      ];
    }
  }

  return {
    inwardBatchId: generateRuntimeToken('inw_batch'),
    inwardRefNo: getNextInwardRefNo(),
    customInvoiceNo: '',
    invoiceDate: '',
    customer: preCustomer,
    consigneeAddress: preConsigneeAddress,
    exporterShipper: preExporterShipper,
    pod: prePod,
    invoicedPalletsStr: '',
    invoicedBatteriesStr: '',
    manualGrossWeightKgStr: '',
    manualNetWeightKgStr: '',
    truckReportingDate: '',
    cartingInDate: '',
    vehicleNo: '',
    cartingSlipNo: '',
    remarks: '',
    invoiceNotes: [] as InvoiceNoteEntry[],
    palletRows: preRows,
    activeSourceShipmentJson: undefined as ExtractedShipmentJSON | undefined,
    finalInvoiceData: null as FinalInvoiceSnapshot | null,
    hasClosedComparison: false
  };
}

export function ManualInwardModal({
  isOpen,
  onClose,
  onSuccess,
  editingEntry,
  initialShortfallInvoiceNo
}: ManualInwardModalProps): React.JSX.Element | null {
  // Fresh entries fetched once on mount
  const [existingEntries, setExistingEntries] = useState<CFSLedgerEntry[]>(() => (isOpen ? getCFSLedgerEntries() : []));
  const [initialSnap] = useState(() =>
    buildInitialModalValues(
      editingEntry,
      initialShortfallInvoiceNo,
      sortPriorInvoicesByOpenShortfall(existingEntries)
    )
  );

  const reloadModalEntries = () => {
    setExistingEntries(getCFSLedgerEntries());
  };

  const isReadOnly = Boolean(
    editingEntry && (
      (editingEntry.actualStuffedPallets || 0) > 0 ||
      (editingEntry.pallets && editingEntry.pallets.length > 0 && editingEntry.pallets.every((p) => p.status === 'STUFFED_DISPATCHED')) ||
      (editingEntry.balancePallets === 0 && (editingEntry.actualStuffedBatteries || 0) > 0)
    )
  );

  // Distinct known customers
  const knownCustomers = useMemo(() => {
    const set = new Set<string>();
    existingEntries.forEach((e) => {
      if (e.customer && e.customer.trim()) set.add(e.customer.trim());
    });
    return Array.from(set).sort();
  }, [existingEntries]);

  // Helper to compute remaining shortfall units for any ledger entry
  const getEntryRemainingShortfallUnits = (e: CFSLedgerEntry): number => getPriorRemainingShortfallUnits(e);

  // All prior invoices (both dispatched and in CFS) available for selection, prioritizing open shortfalls
  const allPriorInvoices = useMemo(
    () => sortPriorInvoicesByOpenShortfall(existingEntries),
    [existingEntries]
  );

  // Invoices with open shortfalls (for shortfill dropdown)
  const openShortfallInvoices = useMemo(() => {
    return allPriorInvoices.filter((e) => getPriorRemainingShortfallUnits(e) > 0);
  }, [allPriorInvoices]);

  // Document Upload & SmartFill State
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadedCartingFilesRef = useRef<File[]>([]);
  const pendingCartingFilesRef = useRef<File[]>([]);
  const uploadedFinalFilesRef = useRef<File[]>([]);
  const [isParsingDoc, setIsParsingDoc] = useState(false);
  const [parsingProgressMsg, setParsingProgressMsg] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);
  const [uploadedFileName, setUploadedFileName] = useState('');
  const [pendingSmartFill, setPendingSmartFill] = useState<ExtractedShipmentJSON | null>(null);
  const [pendingSmartFillDrafts, setPendingSmartFillDrafts] = useState<InwardInvoiceTabDraft[] | null>(null);
  const [skippedPreviewTabIds, setSkippedPreviewTabIds] = useState<Set<string>>(() => new Set());
  const [showSmartFillPrompt, setShowSmartFillPrompt] = useState(false);

  // Final Invoice & Comparison State (Available once inward is created / editingEntry exists)
  const [finalInvoiceData, setFinalInvoiceData] = useState<FinalInvoiceSnapshot | null>(() => initialSnap.finalInvoiceData);
  const [showComparisonModal, setShowComparisonModal] = useState(false);
  const [hasClosedComparison, setHasClosedComparison] = useState(() => initialSnap.hasClosedComparison);

  // Inward Batch & Multi-Invoice Tabs Queue
  const [inwardBatchId, setInwardBatchId] = useState<string>(() => initialSnap.inwardBatchId);
  const [inwardRefNo, setInwardRefNo] = useState<string>(() => initialSnap.inwardRefNo);
  const [invoiceTabs, setInvoiceTabs] = useState<InwardInvoiceTabDraft[]>(() => [createEmptyTabDraft()]);
  const [activeTabIndex, setActiveTabIndex] = useState<number>(0);

  // Form State: Commercial Identity & Consignee
  const [customInvoiceNo, setCustomInvoiceNo] = useState(() => initialSnap.customInvoiceNo);
  const [invoiceDate, setInvoiceDate] = useState(() => initialSnap.invoiceDate);
  const [customer, setCustomer] = useState(() => initialSnap.customer);
  const [consigneeAddress, setConsigneeAddress] = useState(() => initialSnap.consigneeAddress);
  const [exporterShipper, setExporterShipper] = useState(() => initialSnap.exporterShipper);
  const [pod, setPod] = useState(() => initialSnap.pod);

  // Form State: Invoiced Quantities & Exact Weights
  const [invoicedPalletsStr, setInvoicedPalletsStr] = useState(() => initialSnap.invoicedPalletsStr);
  const [invoicedBatteriesStr, setInvoicedBatteriesStr] = useState(() => initialSnap.invoicedBatteriesStr);
  const [manualGrossWeightKgStr, setManualGrossWeightKgStr] = useState(() => initialSnap.manualGrossWeightKgStr);
  const [manualNetWeightKgStr, setManualNetWeightKgStr] = useState(() => initialSnap.manualNetWeightKgStr);

  // Form State: Gate-In & Haulier Logistics
  const [truckReportingDate, setTruckReportingDate] = useState(() => initialSnap.truckReportingDate);
  const [cartingInDate, setCartingInDate] = useState(() => initialSnap.cartingInDate);
  const [vehicleNo, setVehicleNo] = useState(() => initialSnap.vehicleNo);
  const [cartingSlipNo, setCartingSlipNo] = useState(() => initialSnap.cartingSlipNo);
  const [remarks, setRemarks] = useState(() => initialSnap.remarks);
  const [invoiceNotes, setInvoiceNotes] = useState<InvoiceNoteEntry[]>(() => initialSnap.invoiceNotes);

  // Form State: Pallet Rows Breakdown
  const [palletRows, setPalletRows] = useState<InwardPalletRow[]>(() => initialSnap.palletRows);
  const [activeSourceShipmentJson, setActiveSourceShipmentJson] = useState<ExtractedShipmentJSON | undefined>(() => initialSnap.activeSourceShipmentJson);
  const [activePackingListFound, setActivePackingListFound] = useState<boolean | undefined>(undefined);

  // Validation & Submission State
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isMinimised, setIsMinimised] = useState(false);

  // Per-Pallet Trucking Details Floating Popover & Sync Scope Prompt
  const [openTruckingRowId, setOpenTruckingRowId] = useState<string | null>(null);
  const [syncPromptRowId, setSyncPromptRowId] = useState<string | null>(null);
  const [flipTruckingPopoverUp, setFlipTruckingPopoverUp] = useState(false);
  const [showMissingPalletPopup, setShowMissingPalletPopup] = useState(false);
  const [intakeLogsDirtyByRow, setIntakeLogsDirtyByRow] = useState<Record<string, boolean>>({});
  const [intakeLogsSavedByRow, setIntakeLogsSavedByRow] = useState<Record<string, boolean>>({});
  const palletInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  const handleSaveIntakeLogsForRow = (row: InwardPalletRow) => {
    if (editingEntry && editingEntry.pallets) {
      const nextPallets = editingEntry.pallets.map((p) =>
        p.id === row.id || String(p.palletNumber).trim() === String(row.palletNumber).trim()
          ? { ...p, partialReceipts: row.partialReceipts || [] }
          : p
      );
      addOrUpdateCFSEntry({
        ...editingEntry,
        pallets: nextPallets,
        updatedAt: new Date().toISOString()
      });
    }
    setIntakeLogsDirtyByRow((prev) => ({ ...prev, [row.id]: false }));
    setIntakeLogsSavedByRow((prev) => ({ ...prev, [row.id]: true }));
    const latestLog = (row.partialReceipts || [])[(row.partialReceipts || []).length - 1];
    logAppActivity({
      category: 'WAREHOUSE',
      action: 'Saved Pallet Intake & Trucking Logs',
      summary: `Updated intake/trucking logs for Inv #${customInvoiceNo || editingEntry?.customInvoiceNo || '—'} PLT #${row.palletNumber} (${(row.partialReceipts || []).length} batch(es))`,
      invoiceNo: customInvoiceNo || editingEntry?.customInvoiceNo,
      customer: customer || editingEntry?.customer,
      details: {
        palletNumber: row.palletNumber,
        batches: (row.partialReceipts || []).length,
        latestCartingDate: latestLog?.cartingDate || latestLog?.arrivalDate || '',
        latestVehicleNo: latestLog?.vehicleNo || ''
      }
    });
  };

  useEffect(() => {
    setOpenTruckingRowId(null);
    setSyncPromptRowId(null);
  }, [activeTabIndex]);

  useEffect(() => {
    if (!openTruckingRowId) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && target.closest('[data-trucking-popover-area="true"]')) return;
      setOpenTruckingRowId(null);
      setSyncPromptRowId(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenTruckingRowId(null);
        setSyncPromptRowId(null);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openTruckingRowId]);

  const handleSyncPalletTrucking = (
    sourceRow: InwardPalletRow,
    scope: 'CURRENT_INVOICE' | 'ALL_INVOICES'
  ) => {
    const payload: Partial<InwardPalletRow> = {
      truckReportingDate: sourceRow.truckReportingDate ?? truckReportingDate,
      cartingInDate: sourceRow.cartingInDate ?? cartingInDate,
      vehicleNo: sourceRow.vehicleNo ?? vehicleNo,
      cartingSlipNo: sourceRow.cartingSlipNo ?? cartingSlipNo,
      remarks: sourceRow.remarks ?? remarks,
      truckingDirty: false,
      truckingSaved: true
    };
    setPalletRows((prev) => prev.map((r) => ({ ...r, ...payload })));
    if (scope === 'ALL_INVOICES') {
      setInvoiceTabs((prevTabs) =>
        prevTabs.map((tab) => ({
          ...tab,
          palletRows: tab.palletRows.map((r) => ({ ...r, ...payload }))
        }))
      );
    }
    setSyncPromptRowId(null);
    logAppActivity({
      category: 'WAREHOUSE',
      action: 'Synced Pallet Trucking Details',
      summary: `Synced trucking from PLT #${sourceRow.palletNumber} (${payload.vehicleNo || 'No Truck'} • ${payload.cartingInDate || 'No Date'}) to ${scope === 'ALL_INVOICES' ? 'all invoices in intake' : `Inv #${customInvoiceNo || 'current'}`}`,
      invoiceNo: customInvoiceNo || editingEntry?.customInvoiceNo,
      customer: customer || editingEntry?.customer,
      details: {
        scope,
        sourcePallet: sourceRow.palletNumber,
        vehicleNo: payload.vehicleNo || '',
        cartingInDate: payload.cartingInDate || ''
      }
    });
  };

  // Pallet Transfer State (Move units from source pallet to target pallet)
  const [transferSourceRow, setTransferSourceRow] = useState<InwardPalletRow | null>(null);
  const [transferSelectedInvoiceId, setTransferSelectedInvoiceId] = useState<string>('');
  const [transferSelectedTargetKey, setTransferSelectedTargetKey] = useState<string>('');
  const [transferUnitsInput, setTransferUnitsInput] = useState<number | ''>('');
  const [transferAck, setTransferAck] = useState<{
    sourcePalletNum: string;
    targetPalletNum: string;
    targetInvoiceNo: string;
    unitsTransferred: number;
    newTotalUnits: number;
    sourceDiscarded: boolean;
    remainingSourceUnits: number;
  } | null>(null);

  // Live Comparison between Carting Invoice pallet rows and uploaded Final Invoice
  const sourcePalletWeightMap = useMemo(() => {
    const map = new Map<string, { grossWeightKg: number; netWeightKg: number }>();
    const srcPallets = (editingEntry?.sourceShipmentJson?.pallets || activeSourceShipmentJson?.pallets || []);
    srcPallets.forEach((sp) => {
      const k = cleanPalletNumber(sp.palletNumber).toUpperCase();
      if (!k || (sp.grossWeightKg || 0) <= 0) return;
      const prev = map.get(k);
      if (prev) {
        prev.grossWeightKg = toExactWeight(prev.grossWeightKg + (sp.grossWeightKg || 0));
        prev.netWeightKg = toExactWeight(prev.netWeightKg + (sp.netWeightKg || 0));
      } else {
        map.set(k, {
          grossWeightKg: toExactWeight(sp.grossWeightKg || 0),
          netWeightKg: toExactWeight(sp.netWeightKg || 0)
        });
      }
    });
    return map;
  }, [editingEntry, activeSourceShipmentJson]);

  const finalComparisonSummary = useMemo(() => {
    if (!editingEntry || !finalInvoiceData) return null;
    const cartingInput = palletRows.map((r) => {
      const pKey = cleanPalletNumber(r.palletNumber).toUpperCase();
      const srcPlt = sourcePalletWeightMap.get(pKey);
      const rawGross = typeof r.grossWeightKg === 'number' ? r.grossWeightKg : (parseFloat(String(r.grossWeightKg || '')) || 0);
      const rawNet = typeof r.netWeightKg === 'number' ? r.netWeightKg : (parseFloat(String(r.netWeightKg || '')) || 0);
      return {
        palletNumber: r.palletNumber,
        model: r.model || 'STANDARD',
        billedUnits: typeof r.billedUnits === 'number' ? r.billedUnits : (parseInt(String(r.billedUnits || ''), 10) || 0),
        grossWeightKg: rawGross > 0 ? rawGross : (r.baseGrossWeightKg && r.baseGrossWeightKg > 0 ? r.baseGrossWeightKg : (srcPlt?.grossWeightKg || 0)),
        netWeightKg: rawNet > 0 ? rawNet : (r.baseNetWeightKg && r.baseNetWeightKg > 0 ? r.baseNetWeightKg : (srcPlt?.netWeightKg || 0))
      };
    });
    return compareCartingVsFinalInvoice(cartingInput, finalInvoiceData);
  }, [editingEntry, finalInvoiceData, palletRows, sourcePalletWeightMap]);

  const comparisonRowByCleanPallet = useMemo(() => {
    const map = new Map<string, FinalInvoiceComparisonRow>();
    if (!finalComparisonSummary) return map;
    finalComparisonSummary.rows.forEach((r) => {
      const k = cleanPalletNumber(r.palletNumber).toUpperCase();
      if (k) map.set(k, r);
    });
    return map;
  }, [finalComparisonSummary]);

  const isFinalInvoiceAvailable = Boolean(
    editingEntry && (finalInvoiceData || editingEntry.finalInvoiceUploaded)
  );

  const captureCurrentFormIntoDraft = (existingTabId?: string): InwardInvoiceTabDraft => {
    const derivedNetStr =
      palletRows.length > 0 && summaryMetrics.totalNetWeightSum > 0
        ? String(summaryMetrics.totalNetWeightSum)
        : manualNetWeightKgStr;
    return {
      tabId: existingTabId || invoiceTabs[activeTabIndex]?.tabId || generateRuntimeToken('tab'),
      customInvoiceNo,
      invoiceDate,
      customer,
      consigneeAddress,
      exporterShipper,
      pod,
      invoicedPalletsStr,
      invoicedBatteriesStr,
      manualGrossWeightKgStr,
      manualNetWeightKgStr: derivedNetStr,
      truckReportingDate,
      cartingInDate,
      vehicleNo,
      cartingSlipNo,
      remarks,
      invoiceNotes,
      palletRows,
      sourceShipmentJson: activeSourceShipmentJson,
      packingListFound: activePackingListFound
    };
  };

  const loadDraftIntoForm = (draft: InwardInvoiceTabDraft) => {
    setCustomInvoiceNo(draft.customInvoiceNo);
    setInvoiceDate(draft.invoiceDate);
    setCustomer(draft.customer);
    setConsigneeAddress(draft.consigneeAddress);
    setExporterShipper(draft.exporterShipper);
    setPod(draft.pod);
    setInvoicedPalletsStr(draft.invoicedPalletsStr);
    setInvoicedBatteriesStr(draft.invoicedBatteriesStr);
    setManualGrossWeightKgStr(draft.manualGrossWeightKgStr);
    setManualNetWeightKgStr(draft.manualNetWeightKgStr);
    setTruckReportingDate(draft.truckReportingDate);
    setCartingInDate(draft.cartingInDate);
    setVehicleNo(draft.vehicleNo);
    setCartingSlipNo(draft.cartingSlipNo);
    setRemarks(draft.remarks);
    setInvoiceNotes(draft.invoiceNotes || []);
    setPalletRows(draft.palletRows);
    setActiveSourceShipmentJson(draft.sourceShipmentJson);
    setActivePackingListFound(draft.packingListFound);
  };

  const handleSwitchTab = (targetIdx: number) => {
    if (targetIdx === activeTabIndex || targetIdx < 0 || targetIdx >= invoiceTabs.length) return;
    const savedCurrent = captureCurrentFormIntoDraft();
    const nextTabs = invoiceTabs.map((t, i) => (i === activeTabIndex ? savedCurrent : t));
    setInvoiceTabs(nextTabs);
    loadDraftIntoForm(nextTabs[targetIdx]);
    setActiveTabIndex(targetIdx);
    setErrorMsg(null);
  };

  const handleAddInvoiceTab = () => {
    const savedCurrent = captureCurrentFormIntoDraft();
    const newBlank = createEmptyTabDraft({
      customer: customer || savedCurrent.customer,
      consigneeAddress: consigneeAddress || savedCurrent.consigneeAddress,
      exporterShipper: exporterShipper || savedCurrent.exporterShipper,
      pod: pod || savedCurrent.pod,
      truckReportingDate: truckReportingDate || savedCurrent.truckReportingDate,
      cartingInDate: cartingInDate || savedCurrent.cartingInDate,
      vehicleNo: vehicleNo || savedCurrent.vehicleNo,
      cartingSlipNo: cartingSlipNo || savedCurrent.cartingSlipNo
    });
    const nextTabs = [...invoiceTabs.map((t, i) => (i === activeTabIndex ? savedCurrent : t)), newBlank];
    const nextIdx = nextTabs.length - 1;
    setInvoiceTabs(nextTabs);
    loadDraftIntoForm(newBlank);
    setActiveTabIndex(nextIdx);
    setErrorMsg(null);
  };

  const handleRemoveInvoiceTab = (idxToRemove: number) => {
    if (invoiceTabs.length <= 1) return;
    const savedCurrent = captureCurrentFormIntoDraft();
    const synced = invoiceTabs.map((t, i) => (i === activeTabIndex ? savedCurrent : t));
    const filtered = synced.filter((_, i) => i !== idxToRemove);
    const nextIdx = Math.min(idxToRemove, filtered.length - 1);
    setInvoiceTabs(filtered);
    loadDraftIntoForm(filtered[nextIdx]);
    setActiveTabIndex(nextIdx);
    setErrorMsg(null);
  };

  const handleSyncSharedToAllTabs = () => {
    const savedCurrent = captureCurrentFormIntoDraft();
    const updated = invoiceTabs.map((t, i) => {
      const base = i === activeTabIndex ? savedCurrent : t;
      return {
        ...base,
        customer: base.customer || customer,
        consigneeAddress: base.consigneeAddress || consigneeAddress,
        exporterShipper: base.exporterShipper || exporterShipper,
        pod: base.pod || pod,
        truckReportingDate: truckReportingDate || base.truckReportingDate,
        cartingInDate: cartingInDate || base.cartingInDate,
        vehicleNo: vehicleNo || base.vehicleNo,
        cartingSlipNo: cartingSlipNo || base.cartingSlipNo
      };
    });
    setInvoiceTabs(updated);
  };

  // Clean reset form state
  const resetForm = () => {
    const freshTab = createEmptyTabDraft();
    setInvoiceTabs([freshTab]);
    setActiveTabIndex(0);
    setInwardBatchId('');
    setInwardRefNo('');
    setCustomInvoiceNo('');
    setInvoiceDate('');
    setCustomer('');
    setConsigneeAddress('');
    setExporterShipper('');
    setPod('');
    setInvoicedPalletsStr('');
    setInvoicedBatteriesStr('');
    setManualGrossWeightKgStr('');
    setManualNetWeightKgStr('');
    setTruckReportingDate('');
    setCartingInDate('');
    setVehicleNo('');
    setCartingSlipNo('');
    setRemarks('');
    setInvoiceNotes([]);
    setPalletRows([]);
    setActiveSourceShipmentJson(undefined);
    setActivePackingListFound(undefined);
    setIsMinimised(false);
    setErrorMsg(null);
    setUploadedFileName('');
    setPendingSmartFill(null);
    setPendingSmartFillDrafts(null);
    setSkippedPreviewTabIds(new Set());
    setShowSmartFillPrompt(false);
    setFinalInvoiceData(null);
    setShowComparisonModal(false);
    setHasClosedComparison(false);
    setIsParsingDoc(false);
    setParsingProgressMsg('');
    uploadedCartingFilesRef.current = [];
    pendingCartingFilesRef.current = [];
    uploadedFinalFilesRef.current = [];
  };

  const handleClose = () => {
    resetForm();
    onClose();
  };

  // Top Invoiced Units (for live helper tally badge)
  const invBatteries = parseInt(invoicedBatteriesStr, 10) || 0;

  // -------------------------------------------------------------
  // DOCUMENT UPLOAD & SMARTFILL LOGIC (Supports multiple documents & invoices)
  // -------------------------------------------------------------
  const processUploadedFiles = async (files: File[]) => {
    if (files.length === 0) return;
    if (editingEntry) {
      uploadedFinalFilesRef.current = files;
    } else {
      // Stage uploaded files without discarding previously added invoice files in this inward batch
      pendingCartingFilesRef.current = files;
    }
    setErrorMsg(null);
    setIsParsingDoc(true);
    const summaryLabel = files.length > 1
      ? `${files.length} documents (${files.map(f => f.name).join(', ')})`
      : files[0].name;
    setParsingProgressMsg(`Extracting ${summaryLabel}...`);
    try {
      const customKey = localStorage.getItem('ekdant_custom_gemini_key') || undefined;
      const sharedDefaults = {
        truckReportingDate,
        cartingInDate,
        vehicleNo,
        cartingSlipNo
      };

      if (editingEntry) {
        // Parse Final Invoice (supports single PDF/Excel or multi-invoice Excel workbook)
        const multiResult = await parseMultiInvoiceDocuments(
          files,
          customKey,
          (progress) => {
            setParsingProgressMsg(progress.message || 'Extracting Final Invoice...');
          }
        );

        let matchedShipment: ExtractedShipmentJSON | null = null;
        const targetCleanInv = cleanInvoiceNumber(customInvoiceNo || editingEntry.customInvoiceNo);

        if (multiResult.invoices && multiResult.invoices.length > 0) {
          matchedShipment =
            multiResult.invoices.find((inv) =>
              (inv.invoiceNumbers || []).some((n) => cleanInvoiceNumber(n) === targetCleanInv)
            ) ||
            (multiResult.invoices.length === 1 ? multiResult.invoices[0] : null);

          if (!matchedShipment) {
            // Try fallback single parse or use first invoice with warning? Better: merge/warn if multi-invoice file lacks target invoice
            matchedShipment = multiResult.invoices[0];
          }
        } else {
          const singleRes = await parseDocumentsToJSON(
            files,
            'SINGLE_INVOICE',
            customKey,
            (progress) => {
              setParsingProgressMsg(progress.message || 'Extracting Final Invoice...');
            }
          );
          matchedShipment = singleRes.shipmentJson || null;
        }

        if (matchedShipment) {
          const snapshot = buildFinalInvoiceSnapshot(matchedShipment, summaryLabel);
          setUploadedFileName(summaryLabel);
          setFinalInvoiceData(snapshot);
          setHasClosedComparison(false);
          setShowComparisonModal(true);
        } else {
          setErrorMsg('Final Invoice parsed without shipment data. Please verify the file.');
        }
      } else {
        const multiResult = await parseMultiInvoiceDocuments(
          files,
          customKey,
          (progress) => {
            setParsingProgressMsg(progress.message || 'Extracting data...');
          }
        );

        if (multiResult.invoices && multiResult.invoices.length > 0) {
          const drafts = multiResult.invoices.flatMap((inv) =>
            splitShipmentIntoTabDrafts(inv, sharedDefaults)
          );
          setUploadedFileName(summaryLabel);
          setPendingSmartFill(multiResult.invoices[0]);
          setPendingSmartFillDrafts(drafts);
          setSkippedPreviewTabIds(new Set());
          setShowSmartFillPrompt(true);
        } else {
          setErrorMsg('Documents parsed without invoice data. Please verify files.');
        }
      }
    } catch (err: any) {
      setErrorMsg(`Document parsing failed: ${err.message || 'Unknown error'}`);
    } finally {
      setIsParsingDoc(false);
      setParsingProgressMsg('');
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      processUploadedFiles(Array.from(e.target.files));
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      processUploadedFiles(Array.from(e.dataTransfer.files));
    }
  };

  const handleToggleSkipPreviewInvoice = (tabId: string) => {
    setSkippedPreviewTabIds((prev) => {
      const next = new Set(prev);
      if (next.has(tabId)) next.delete(tabId);
      else next.add(tabId);
      return next;
    });
  };

  const isTabDraftBlank = (t: InwardInvoiceTabDraft): boolean =>
    !t.customInvoiceNo.trim() &&
    t.palletRows.length === 0 &&
    !t.invoicedPalletsStr.trim() &&
    !t.invoicedBatteriesStr.trim() &&
    !t.manualGrossWeightKgStr.trim();

  const mergeUploadedCartingFiles = (incomingFiles: File[], replaceAll: boolean) => {
    if (replaceAll || uploadedCartingFilesRef.current.length === 0) {
      uploadedCartingFilesRef.current = [...incomingFiles];
      return;
    }
    const merged = [...uploadedCartingFilesRef.current];
    const seen = new Set(merged.map((f) => `${f.name}::${f.size}::${f.lastModified}`));
    incomingFiles.forEach((f) => {
      const key = `${f.name}::${f.size}::${f.lastModified}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(f);
      }
    });
    uploadedCartingFilesRef.current = merged;
  };

  const handleApplySmartFill = (mode: 'append' | 'replace' = 'append') => {
    if (!pendingSmartFill) return;
    const rawDrafts =
      pendingSmartFillDrafts && pendingSmartFillDrafts.length > 0
        ? pendingSmartFillDrafts
        : splitShipmentIntoTabDrafts(pendingSmartFill, {
            truckReportingDate,
            cartingInDate,
            vehicleNo,
            cartingSlipNo
          });
    const drafts = rawDrafts.filter((d) => !skippedPreviewTabIds.has(d.tabId));
    if (drafts.length === 0) return;

    if (editingEntry) {
      // When editing an existing single invoice, populate current form cleanly
      const first = drafts[0];
      if (first) {
        loadDraftIntoForm({
          ...first,
          customInvoiceNo: customInvoiceNo || first.customInvoiceNo,
          truckReportingDate: truckReportingDate || first.truckReportingDate,
          cartingInDate: cartingInDate || first.cartingInDate,
          vehicleNo: vehicleNo || first.vehicleNo,
          cartingSlipNo: cartingSlipNo || first.cartingSlipNo
        });
      }
      pendingCartingFilesRef.current = [];
      setShowSmartFillPrompt(false);
      return;
    }

    const savedCurrent = captureCurrentFormIntoDraft();
    const syncedExisting = invoiceTabs.map((t, i) => (i === activeTabIndex ? savedCurrent : t));
    const populatedExisting = syncedExisting.filter((t) => !isTabDraftBlank(t));

    if (mode === 'append' && populatedExisting.length > 0) {
      const nextTabs = [...populatedExisting];
      let targetIdx = nextTabs.length;
      let firstTouchedSet = false;

      drafts.forEach((draft) => {
        const cleanNew = cleanInvoiceNumber(draft.customInvoiceNo);
        const matchIdx = cleanNew
          ? nextTabs.findIndex((existing) => cleanInvoiceNumber(existing.customInvoiceNo) === cleanNew)
          : -1;
        if (matchIdx >= 0) {
          nextTabs[matchIdx] = { ...draft, tabId: nextTabs[matchIdx].tabId };
          if (!firstTouchedSet) {
            targetIdx = matchIdx;
            firstTouchedSet = true;
          }
        } else {
          nextTabs.push(draft);
          if (!firstTouchedSet) {
            targetIdx = nextTabs.length - 1;
            firstTouchedSet = true;
          }
        }
      });

      const resolvedIdx = Math.max(0, Math.min(targetIdx, nextTabs.length - 1));
      setInvoiceTabs(nextTabs);
      loadDraftIntoForm(nextTabs[resolvedIdx]);
      setActiveTabIndex(resolvedIdx);
      mergeUploadedCartingFiles(pendingCartingFilesRef.current, false);
    } else {
      setInvoiceTabs(drafts);
      loadDraftIntoForm(drafts[0]);
      setActiveTabIndex(0);
      mergeUploadedCartingFiles(pendingCartingFilesRef.current, true);
    }

    pendingCartingFilesRef.current = [];
    setErrorMsg(null);
    setShowSmartFillPrompt(false);
  };

  const handleDismissSmartFill = () => {
    if (!editingEntry && pendingCartingFilesRef.current.length > 0) {
      mergeUploadedCartingFiles(pendingCartingFilesRef.current, false);
      pendingCartingFilesRef.current = [];
    }
    setSkippedPreviewTabIds(new Set());
    setShowSmartFillPrompt(false);
  };

  // -------------------------------------------------------------
  // PALLET ROW HANDLERS
  // -------------------------------------------------------------
  const handleAddPalletRow = () => {
    const nextPalletNum = palletRows.length + 1;
    setPalletRows((prev) => [
      ...prev,
      {
        id: `plt_row_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        palletNumber: String(nextPalletNum),
        model: '',
        billedUnits: '',
        netWeightKg: undefined,
        grossWeightKg: undefined,
        receiptStatus: 'NOT_RECEIVED',
        isFullMissing: false,
        shortfallUnits: '',
        priorInvoiceNo: '',
        priorShortfallPalletNumber: '',
        shortfillEntirePallet: false,
        shortfillUnits: '',
        regularUnits: 0,
        palletNumberChanged: false,
        arrivedPalletNumber: ''
      }
    ]);
  };

  const handleOpenTransferModal = (row: InwardPalletRow) => {
    setTransferSourceRow(row);
    const units = typeof row.billedUnits === 'number' ? row.billedUnits : (parseInt(String(row.billedUnits), 10) || 0);
    setTransferUnitsInput(units > 0 ? units : '');
    setTransferSelectedInvoiceId('CURRENT');
    setTransferSelectedTargetKey('');
  };

  const handleConfirmTransferUnits = () => {
    if (!transferSourceRow) return;
    const unitsToMove = typeof transferUnitsInput === 'number' ? transferUnitsInput : parseInt(String(transferUnitsInput), 10) || 0;
    if (unitsToMove <= 0) {
      alert('Please enter a valid number of units to transfer (> 0).');
      return;
    }
    if (!transferSelectedTargetKey) {
      alert('Please select a target pallet to receive the units.');
      return;
    }

    const sourceTotalUnits = typeof transferSourceRow.billedUnits === 'number'
      ? transferSourceRow.billedUnits
      : (parseInt(String(transferSourceRow.billedUnits), 10) || 0);

    if (unitsToMove > sourceTotalUnits) {
      alert(`Cannot transfer ${unitsToMove} units. Source pallet only has ${sourceTotalUnits} units.`);
      return;
    }

    const isFullTransfer = unitsToMove >= sourceTotalUnits;
    const remainingSourceUnits = Math.max(0, sourceTotalUnits - unitsToMove);
    const sourceRatio = sourceTotalUnits > 0 ? unitsToMove / sourceTotalUnits : 1;
    const remainingRatio = sourceTotalUnits > 0 ? remainingSourceUnits / sourceTotalUnits : 0;

    const sourcePalletNum = transferSourceRow.palletNumber || 'Source Pallet';
    const sourceNetKg = transferSourceRow.netWeightKg || 0;
    const sourceGrossKg = transferSourceRow.grossWeightKg || 0;

    // Battery cargo weight only (excluding 25kg wooden tare)
    const sourceTareKg = (sourceGrossKg > sourceNetKg && sourceNetKg > 0) ? Math.min(25, toExactWeight(sourceGrossKg - sourceNetKg)) : 0;
    const sourceCargoGrossKg = Math.max(0, sourceGrossKg - sourceTareKg);

    const transferredNetKg = toExactWeight(sourceNetKg * sourceRatio);
    const transferredCargoGrossKg = toExactWeight(sourceCargoGrossKg * sourceRatio);

    const remainingNetKg = toExactWeight(sourceNetKg * remainingRatio);
    const remainingGrossKg = toExactWeight((sourceCargoGrossKg * remainingRatio) + (remainingSourceUnits > 0 ? sourceTareKg : 0));

    if (transferSelectedInvoiceId === 'CURRENT') {
      // Target is another pallet in the CURRENT inward modal
      const targetRow = palletRows.find((r) => r.id === transferSelectedTargetKey);
      if (!targetRow) {
        alert('Selected target pallet not found.');
        return;
      }

      const targetBilled = typeof targetRow.billedUnits === 'number' ? targetRow.billedUnits : (parseInt(String(targetRow.billedUnits), 10) || 0);
      const newTargetUnits = targetBilled + unitsToMove;
      const targetPalletNum = targetRow.palletNumber;

      // If full transfer: discard source pallet. If partial transfer: update source pallet with remaining units/weight
      setPalletRows((prev) => {
        let rows = prev;
        if (isFullTransfer) {
          rows = rows.filter((r) => r.id !== transferSourceRow.id);
        } else {
          rows = rows.map((r) => {
            if (r.id === transferSourceRow.id) {
              return {
                ...r,
                billedUnits: remainingSourceUnits,
                netWeightKg: remainingNetKg,
                grossWeightKg: remainingGrossKg
              };
            }
            return r;
          });
        }

        return rows.map((r) => {
          if (r.id === targetRow.id) {
            return {
              ...r,
              billedUnits: newTargetUnits,
              netWeightKg: toExactWeight((r.netWeightKg || 0) + transferredNetKg),
              grossWeightKg: toExactWeight((r.grossWeightKg || 0) + transferredCargoGrossKg)
            };
          }
          return r;
        });
      });

      // If editing an existing inward entry, also update the existing entry in storage so it syncs immediately
      if (editingEntry?.id) {
        const freshEntries = getCFSLedgerEntries();
        const currentInwardEntry = freshEntries.find((e) => e.id === editingEntry.id);
        if (currentInwardEntry) {
          let updatedPallets = currentInwardEntry.pallets || [];
          if (isFullTransfer) {
            updatedPallets = updatedPallets.filter((p) => p.id !== transferSourceRow.id && String(p.palletNumber) !== String(transferSourceRow.palletNumber));
          } else {
            updatedPallets = updatedPallets.map((p) => {
              if (p.id === transferSourceRow.id || String(p.palletNumber) === String(transferSourceRow.palletNumber)) {
                return {
                  ...p,
                  invoicedBatteries: remainingSourceUnits,
                  receivedBatteries: remainingSourceUnits,
                  remainingUnits: remainingSourceUnits,
                  grossWeightKg: remainingGrossKg,
                  netWeightKg: remainingNetKg
                };
              }
              return p;
            });
          }

          updatedPallets = updatedPallets.map((p) => {
            if (p.id === targetRow.id || String(p.palletNumber) === String(targetRow.palletNumber)) {
              return {
                ...p,
                invoicedBatteries: newTargetUnits,
                receivedBatteries: newTargetUnits,
                remainingUnits: newTargetUnits,
                grossWeightKg: toExactWeight((p.grossWeightKg || 0) + transferredCargoGrossKg),
                netWeightKg: toExactWeight((p.netWeightKg || 0) + transferredNetKg)
              };
            }
            return p;
          });

          const updatedCurrentEntry = {
            ...currentInwardEntry,
            pallets: updatedPallets,
            updatedAt: new Date().toISOString()
          };

          const newLedgerList = freshEntries.map((e) => e.id === updatedCurrentEntry.id ? updatedCurrentEntry : e);
          saveCFSLedgerEntries(newLedgerList);
          reloadModalEntries();
        }
      }

      // If full transfer: decrement invoiced pallets count by 1 since source pallet is discarded
      if (isFullTransfer) {
        setInvoicedPalletsStr((prevStr) => {
          const count = parseInt(prevStr, 10);
          return count > 1 ? String(count - 1) : prevStr;
        });
      }

      const today = formatToDDMMYYYY(new Date());
      recordMovementLog({
        sourceLedgerId: editingEntry?.id,
        receivedDate: today,
        status: 'IN_STOCK',
        direction: 'STOCK_OUT',
        customer: editingEntry?.customer || 'Consignee',
        customInvoiceNo: customInvoiceNo || editingEntry?.customInvoiceNo || 'N/A',
        modelDescription: `Pallet Transfer (PLT #${sourcePalletNum} → PLT #${targetPalletNum})`,
        pallets: isFullTransfer ? 1 : 0,
        batteries: unitsToMove,
        remainingBalancePallets: editingEntry?.balancePallets || 0,
        remainingBalanceBatteries: remainingSourceUnits,
        remarks: `Transferred ${unitsToMove} units from PLT #${sourcePalletNum} to PLT #${targetPalletNum} within invoice #${customInvoiceNo || editingEntry?.customInvoiceNo || 'Current'}`
      });

      // Show Acknowledgement pop-up
      setTransferAck({
        sourcePalletNum: `PLT #${sourcePalletNum}`,
        targetPalletNum: `PLT #${targetPalletNum}`,
        targetInvoiceNo: customInvoiceNo || 'Current Inward',
        unitsTransferred: unitsToMove,
        newTotalUnits: newTargetUnits,
        sourceDiscarded: isFullTransfer,
        remainingSourceUnits
      });
      setTransferSourceRow(null);
    } else {
      // Target is a pallet in an EXISTING saved invoice in the warehouse ledger
      const freshEntries = getCFSLedgerEntries();
      const targetEntry = freshEntries.find((e) => e.id === transferSelectedInvoiceId);
      if (!targetEntry) {
        alert('Selected invoice not found in warehouse ledger.');
        return;
      }

      const targetPallet = (targetEntry.pallets || []).find((p) => p.id === transferSelectedTargetKey || String(p.palletNumber) === transferSelectedTargetKey);
      if (!targetPallet) {
        alert('Selected target pallet not found in target invoice.');
        return;
      }

      const currentTargetUnits = targetPallet.receivedBatteries || targetPallet.invoicedBatteries || 0;
      const newTargetUnits = currentTargetUnits + unitsToMove;
      const targetPalletNum = targetPallet.palletNumber;

      // Update target pallet with transferred units and cargo weight
      const updatedPallets = (targetEntry.pallets || []).map((p) => {
        if (p.id === targetPallet.id || String(p.palletNumber) === String(targetPallet.palletNumber)) {
          return {
            ...p,
            receivedBatteries: newTargetUnits,
            invoicedBatteries: newTargetUnits,
            remainingUnits: newTargetUnits,
            grossWeightKg: toExactWeight((p.grossWeightKg || 0) + transferredCargoGrossKg),
            netWeightKg: toExactWeight((p.netWeightKg || 0) + transferredNetKg)
          };
        }
        return p;
      });

      // Update target invoice: recalculate actual received and balance
      const updatedTargetEntry = {
        ...targetEntry,
        invoicedBatteries: (targetEntry.invoicedBatteries || 0) + unitsToMove,
        actualReceivedBatteries: (targetEntry.actualReceivedBatteries || 0) + unitsToMove,
        balanceBatteries: (targetEntry.balanceBatteries || 0) + unitsToMove,
        invoicedGrossWeightKg: toExactWeight((targetEntry.invoicedGrossWeightKg || 0) + transferredCargoGrossKg),
        invoicedNetWeightKg: toExactWeight((targetEntry.invoicedNetWeightKg || 0) + transferredNetKg),
        actualGrossWeightKg: toExactWeight((targetEntry.actualGrossWeightKg || 0) + transferredCargoGrossKg),
        actualNetWeightKg: toExactWeight((targetEntry.actualNetWeightKg || 0) + transferredNetKg),
        pallets: updatedPallets,
        updatedAt: new Date().toISOString()
      };

      let newLedgerList = freshEntries.map((e) => e.id === updatedTargetEntry.id ? updatedTargetEntry : e);

      // If user is editing an existing inward, also update editing entry's pallets in storage
      if (editingEntry?.id) {
        const currentInwardEntry = newLedgerList.find((e) => e.id === editingEntry.id);
        if (currentInwardEntry) {
          let currentPallets = currentInwardEntry.pallets || [];
          if (isFullTransfer) {
            currentPallets = currentPallets.filter((p) => p.id !== transferSourceRow.id && String(p.palletNumber) !== String(transferSourceRow.palletNumber));
          } else {
            currentPallets = currentPallets.map((p) => {
              if (p.id === transferSourceRow.id || String(p.palletNumber) === String(transferSourceRow.palletNumber)) {
                return {
                  ...p,
                  invoicedBatteries: remainingSourceUnits,
                  receivedBatteries: remainingSourceUnits,
                  remainingUnits: remainingSourceUnits,
                  grossWeightKg: remainingGrossKg,
                  netWeightKg: remainingNetKg
                };
              }
              return p;
            });
          }
          const updatedCurrent = {
            ...currentInwardEntry,
            pallets: currentPallets,
            updatedAt: new Date().toISOString()
          };
          newLedgerList = newLedgerList.map((e) => e.id === updatedCurrent.id ? updatedCurrent : e);
        }
      }

      saveCFSLedgerEntries(newLedgerList);
      reloadModalEntries();

      const today = formatToDDMMYYYY(new Date());
      recordMovementLog({
        sourceLedgerId: editingEntry?.id,
        receivedDate: today,
        status: 'IN_STOCK',
        direction: 'STOCK_OUT',
        customer: editingEntry?.customer || targetEntry.customer || 'Consignee',
        customInvoiceNo: customInvoiceNo || editingEntry?.customInvoiceNo || 'N/A',
        modelDescription: `Invoice Transfer to #${targetEntry.customInvoiceNo}`,
        pallets: isFullTransfer ? 1 : 0,
        batteries: unitsToMove,
        remainingBalancePallets: editingEntry?.balancePallets || 0,
        remainingBalanceBatteries: remainingSourceUnits,
        remarks: `Transferred ${unitsToMove} units from PLT #${sourcePalletNum} to PLT #${targetPalletNum} on Inv #${targetEntry.customInvoiceNo}`
      });
      recordMovementLog({
        sourceLedgerId: targetEntry.id,
        receivedDate: today,
        status: 'IN_STOCK',
        direction: 'STOCK_IN',
        customer: targetEntry.customer,
        customInvoiceNo: targetEntry.customInvoiceNo,
        modelDescription: `Invoice Transfer from #${customInvoiceNo || editingEntry?.customInvoiceNo || 'Inward'}`,
        pallets: isFullTransfer ? 1 : 0,
        batteries: unitsToMove,
        remainingBalancePallets: updatedTargetEntry.balancePallets || 0,
        remainingBalanceBatteries: updatedTargetEntry.balanceBatteries || 0,
        remarks: `Received ${unitsToMove} transferred units from PLT #${sourcePalletNum} (Inv #${customInvoiceNo || editingEntry?.customInvoiceNo || 'Inward'}) onto PLT #${targetPalletNum}`
      });

      // If full transfer: discard source pallet from current inward. If partial: preserve with remaining units
      if (isFullTransfer) {
        setPalletRows((prev) => prev.filter((r) => r.id !== transferSourceRow.id));
        setInvoicedPalletsStr((prevStr) => {
          const count = parseInt(prevStr, 10);
          return count > 1 ? String(count - 1) : prevStr;
        });
      } else {
        setPalletRows((prev) =>
          prev.map((r) => {
            if (r.id === transferSourceRow.id) {
              return {
                ...r,
                billedUnits: remainingSourceUnits,
                netWeightKg: remainingNetKg,
                grossWeightKg: remainingGrossKg
              };
            }
            return r;
          })
        );
      }

      // Also adjust total invoiced units if transferring out to another invoice
      setInvoicedBatteriesStr((prevStr) => {
        const count = parseInt(prevStr, 10);
        return count >= unitsToMove ? String(count - unitsToMove) : prevStr;
      });

      // Show Acknowledgement pop-up
      setTransferAck({
        sourcePalletNum: `PLT #${sourcePalletNum}`,
        targetPalletNum: `PLT #${targetPalletNum}`,
        targetInvoiceNo: targetEntry.customInvoiceNo,
        unitsTransferred: unitsToMove,
        newTotalUnits: newTargetUnits,
        sourceDiscarded: isFullTransfer,
        remainingSourceUnits
      });
      setTransferSourceRow(null);
    }
  };

  const handleRemovePalletRow = (rowId: string) => {
    setPalletRows((prev) => prev.filter((r) => r.id !== rowId));
  };

  const handleUpdatePalletRow = (rowId: string, updates: Partial<InwardPalletRow>) => {
    setPalletRows((prev) =>
      prev.map((r) => {
        if (r.id !== rowId) return r;
        const updated = { ...r, ...updates };

        // If status switches to SHORTFALL: default to partial unless pre-populated by Final Invoice comparison
        if (updates.receiptStatus === 'SHORTFALL' && r.receiptStatus !== 'SHORTFALL') {
          updated.isFullMissing = updates.isFullMissing ?? false;
          updated.shortfallUnits = updates.shortfallUnits !== undefined ? updates.shortfallUnits : '';
        }

        // If toggling full pallet missing
        if (updates.isFullMissing !== undefined) {
          if (updates.isFullMissing) {
            updated.shortfallUnits = updated.billedUnits;
          } else if (updates.shortfallUnits === undefined) {
            updated.shortfallUnits = '';
          }
        }

        // If status switches to SHORTFILL: preselect prior invoice if available
        if (updates.receiptStatus === 'SHORTFILL' && r.receiptStatus !== 'SHORTFILL') {
          if (!updated.priorInvoiceNo && openShortfallInvoices.length > 0) {
            const firstInv = openShortfallInvoices[0];
            updated.priorInvoiceNo = firstInv.customInvoiceNo;
            const openPlts = (firstInv.shortfalls || []).filter(
              (sf) => sf.status !== 'CLEARED' && (sf.remainingShortfallUnits ?? sf.shortfallUnits) > 0
            );
            if (openPlts.length > 0) {
              updated.priorShortfallPalletNumber = String(openPlts[0].palletNumber);
              updated.shortfillUnits = openPlts[0].remainingShortfallUnits ?? openPlts[0].shortfallUnits;
            }
          }
          updated.regularUnits = 0;
        }

        return updated;
      })
    );
  };

  // Helper to get open shortfall pallets for a specific prior invoice
  const getOpenPalletsForInvoice = (invNo?: string) => computeOpenPalletsForInvoice(allPriorInvoices, invNo);

  // -------------------------------------------------------------
  // LIVE SUMMARY FOOTER METRICS
  // -------------------------------------------------------------
  const summaryMetrics = computeDraftMetrics(
    palletRows,
    invoicedPalletsStr,
    invoicedBatteriesStr,
    manualGrossWeightKgStr,
    manualNetWeightKgStr
  );

  // Derived Net Wt string stays in sync with summed pallet net weights without an extra effect cycle
  const effectiveNetWeightKgStr =
    palletRows.length > 0 && summaryMetrics.totalNetWeightSum > 0
      ? String(summaryMetrics.totalNetWeightSum)
      : manualNetWeightKgStr;

  // Duplicate invoice check for active tab
  const duplicateWarning = useMemo(() => {
    const cleanCurrent = cleanInvoiceNumber(customInvoiceNo);
    if (!cleanCurrent) return null;

    const existingDup = existingEntries.find(
      (e) => (!editingEntry || e.id !== editingEntry.id) && cleanInvoiceNumber(e.customInvoiceNo) === cleanCurrent
    );
    if (existingDup) {
      return `Invoice #${existingDup.customInvoiceNo} already exists in Warehouse${existingDup.inwardRefNo ? ` (${existingDup.inwardRefNo})` : ''}. Recording again will create a duplicate entry.`;
    }

    if (!editingEntry && invoiceTabs.length > 1) {
      const otherTabDupIdx = invoiceTabs.findIndex(
        (t, i) => i !== activeTabIndex && cleanInvoiceNumber(t.customInvoiceNo) === cleanCurrent
      );
      if (otherTabDupIdx >= 0) {
        return `Duplicate Invoice #${customInvoiceNo.trim().toUpperCase()} also appears in Tab #${otherTabDupIdx + 1}.`;
      }
    }
    return null;
  }, [customInvoiceNo, existingEntries, editingEntry, invoiceTabs, activeTabIndex]);

  // -------------------------------------------------------------
  // FORM SUBMISSION & MAPPING (Single Edit OR Multi-Invoice Batch)
  // -------------------------------------------------------------
  const validateDraftAndBuildParams = (
    draft: InwardInvoiceTabDraft
  ): { ok: true; params: RecordManualInwardParams } | { ok: false; error: string } => {
    const trimmedInvoice = draft.customInvoiceNo.trim().toUpperCase();
    if (!trimmedInvoice) {
      return { ok: false, error: 'Invoice Number is required.' };
    }
    const trimmedCustomer = draft.customer.trim();
    if (!trimmedCustomer) {
      return { ok: false, error: 'Customer name is required.' };
    }
    const dInvPallets = parseInt(draft.invoicedPalletsStr, 10) || 0;
    const dInvBatteries = parseInt(draft.invoicedBatteriesStr, 10) || 0;
    const dGrossKg = parseFloat(draft.manualGrossWeightKgStr) || 0;
    const dNetKg = draft.manualNetWeightKgStr.trim() ? parseFloat(draft.manualNetWeightKgStr) : undefined;

    if (dGrossKg <= 0) {
      return { ok: false, error: 'Manual Gross Weight (kg) is required and must be greater than 0.' };
    }

    const dRows = draft.palletRows;
    if (dRows.length > 0) {
      for (let i = 0; i < dRows.length; i++) {
        const row = dRows[i];
        if (!row.palletNumber.trim()) {
          return { ok: false, error: `Pallet row #${i + 1}: Pallet Number is required.` };
        }
        if (row.receiptStatus === 'RECEIVED' || row.receiptStatus === 'NOT_RECEIVED' || row.receiptStatus === 'PARTIALLY_RECEIVED') {
          if (typeof row.billedUnits !== 'number' || row.billedUnits <= 0) {
            return { ok: false, error: `Pallet ${row.palletNumber}: Please enter valid Billed Units greater than 0.` };
          }
        } else if (row.receiptStatus === 'SHORTFALL') {
          if (!editingEntry && !isFinalInvoiceAvailable) {
            return {
              ok: false,
              error: `Pallet ${row.palletNumber}: Shortfall can only be marked after the Final Invoice is uploaded.`
            };
          }
          if (typeof row.billedUnits !== 'number' || row.billedUnits <= 0) {
            return { ok: false, error: `Pallet ${row.palletNumber}: Please enter valid Invoiced / Billed Units greater than 0.` };
          }
          if (!row.isFullMissing) {
            const sfUnits = typeof row.shortfallUnits === 'number' ? row.shortfallUnits : 0;
            if (sfUnits <= 0) {
              return { ok: false, error: `Pallet ${row.palletNumber}: Please enter Shortfall Units > 0 or check "Entire Pallet Not Received".` };
            }
            if (sfUnits >= row.billedUnits) {
              return {
                ok: false,
                error: `Pallet ${row.palletNumber}: For partial missing units, shortfall units (${sfUnits}) must be less than billed units (${row.billedUnits}). For a full missing pallet, please check "Entire Pallet Not Received".`
              };
            }
          }
        } else if (row.receiptStatus === 'SHORTFILL') {
          if (!row.priorInvoiceNo) {
            return { ok: false, error: `Pallet row #${i + 1}: Please select a Prior Shortfall Invoice to reconcile.` };
          }
          if (!row.priorShortfallPalletNumber) {
            return { ok: false, error: `Pallet row #${i + 1}: Please select a Missing Shortfall Pallet.` };
          }
          const fillUnits = typeof row.shortfillUnits === 'number' ? row.shortfillUnits : 0;
          if (fillUnits <= 0) {
            return { ok: false, error: `Pallet row #${i + 1}: Please enter Short-Fill Units greater than 0.` };
          }
          if (row.palletNumberChanged && !row.arrivedPalletNumber?.trim()) {
            return { ok: false, error: `Pallet row #${i + 1}: Arrived Pallet No. is required when "Pallet number changed" is checked.` };
          }
        }
      }
    } else {
      if (dInvPallets <= 0) {
        return { ok: false, error: 'Received Pallets must be greater than 0.' };
      }
      if (dInvBatteries <= 0) {
        return { ok: false, error: 'Received Units / Batteries must be greater than 0.' };
      }
    }

    const floorPallets: NonNullable<RecordManualInwardParams['pallets']> = [];
    const shortfallInputs: ManualInwardShortfallInput[] = [];
    const shortFillInputs: ManualInwardShortFillInput[] = [];

    if (dRows.length > 0) {
      dRows.forEach((row, idx) => {
        const rawPNum = row.palletNumber.trim();
        const pNum = !rawPNum || rawPNum.toUpperCase() === 'NULL' ? 'NULL' : rawPNum;
        const bUnits = typeof row.billedUnits === 'number' ? row.billedUnits : 0;
        const billedGross = row.grossWeightKg && row.grossWeightKg > 0 ? row.grossWeightKg : row.baseGrossWeightKg;
        const billedNet = row.netWeightKg && row.netWeightKg > 0 ? row.netWeightKg : row.baseNetWeightKg;

        const rowTrucking = {
          truckReportingDate: row.truckReportingDate?.trim() || undefined,
          cartingInDate: row.cartingInDate?.trim() || undefined,
          vehicleNo: row.vehicleNo?.trim() ? row.vehicleNo.trim().toUpperCase() : undefined,
          cartingSlipNo: row.cartingSlipNo?.trim() || undefined,
          remarks: row.remarks?.trim() || undefined
        };

        if (row.receiptStatus === 'RECEIVED') {
          floorPallets.push({
            palletNumber: pNum,
            model: row.model || 'STANDARD',
            invoicedBatteries: bUnits,
            receivedBatteries: bUnits,
            grossWeightKg: billedGross,
            netWeightKg: billedNet,
            invoicedGrossWeightKg: billedGross,
            invoicedNetWeightKg: billedNet,
            receiptStatus: 'RECEIVED',
            partialReceipts: row.partialReceipts || [],
            pendingUnits: 0,
            ...rowTrucking
          });
        } else if (row.receiptStatus === 'NOT_RECEIVED') {
          floorPallets.push({
            palletNumber: pNum,
            model: row.model || 'STANDARD',
            invoicedBatteries: bUnits,
            receivedBatteries: 0,
            grossWeightKg: 0,
            netWeightKg: 0,
            invoicedGrossWeightKg: billedGross,
            invoicedNetWeightKg: billedNet,
            receiptStatus: 'NOT_RECEIVED',
            partialReceipts: [],
            pendingUnits: bUnits,
            ...rowTrucking
          });
        } else if (row.receiptStatus === 'PARTIALLY_RECEIVED') {
          const landedUnits = row.partialReceipts && row.partialReceipts.length > 0
            ? row.partialReceipts.reduce((sum, r) => sum + (r.unitsReceived || 0), 0)
            : (typeof row.currentReceivedUnits === 'number' ? row.currentReceivedUnits : 0);
          const pendUnits = Math.max(0, bUnits - landedUnits);

          floorPallets.push({
            palletNumber: pNum,
            model: row.model || 'STANDARD',
            invoicedBatteries: bUnits,
            receivedBatteries: landedUnits,
            grossWeightKg: billedGross,
            netWeightKg: billedNet,
            invoicedGrossWeightKg: billedGross,
            invoicedNetWeightKg: billedNet,
            receiptStatus: 'PARTIALLY_RECEIVED',
            partialReceipts: row.partialReceipts || (landedUnits > 0 ? [{
              id: `pr_${Date.now()}_${idx}`,
              arrivalDate: row.currentArrivalDate || draft.cartingInDate || formatToDDMMYYYY(new Date()),
              unitsReceived: landedUnits,
              recordedAt: new Date().toISOString()
            }] : []),
            pendingUnits: pendUnits,
            ...rowTrucking
          });
        } else if (row.receiptStatus === 'SHORTFALL') {
          if (row.isFullMissing) {
            shortfallInputs.push({
              mode: 'PALLET',
              palletNumber: pNum,
              billedUnits: bUnits,
              shortfallUnits: bUnits
            });
          } else {
            const sfUnits = typeof row.shortfallUnits === 'number' ? row.shortfallUnits : 0;
            const recdUnits = Math.max(0, bUnits - sfUnits);
            if (recdUnits > 0) {
              floorPallets.push({
                palletNumber: pNum,
                model: row.model || 'STANDARD',
                invoicedBatteries: bUnits,
                receivedBatteries: recdUnits,
                grossWeightKg: billedGross,
                netWeightKg: billedNet,
                invoicedGrossWeightKg: billedGross,
                invoicedNetWeightKg: billedNet,
                receiptStatus: 'SHORTFALL',
                ...rowTrucking
              });
            }
            if (sfUnits > 0) {
              shortfallInputs.push({
                mode: 'UNITS',
                palletNumber: pNum,
                billedUnits: bUnits,
                shortfallUnits: sfUnits
              });
            }
          }
        } else if (row.receiptStatus === 'SHORTFILL') {
          const fillUnits = typeof row.shortfillUnits === 'number' ? row.shortfillUnits : 0;
          const regUnits = typeof row.regularUnits === 'number' ? row.regularUnits : 0;
          const totalUnits = fillUnits + regUnits;
          const physicalPalletNo =
            row.palletNumberChanged && row.arrivedPalletNumber?.trim()
              ? row.arrivedPalletNumber.trim()
              : pNum;

          if (totalUnits > 0) {
            floorPallets.push({
              palletNumber: physicalPalletNo,
              model: row.model || 'STANDARD',
              invoicedBatteries: totalUnits,
              receivedBatteries: totalUnits,
              grossWeightKg: billedGross,
              netWeightKg: billedNet,
              invoicedGrossWeightKg: billedGross,
              invoicedNetWeightKg: billedNet,
              receiptStatus: 'SHORTFILL',
              ...rowTrucking
            });
          }

          if (row.priorInvoiceNo && fillUnits > 0) {
            const targetClean = cleanInvoiceNumber(row.priorInvoiceNo);
            const priorEntry = allPriorInvoices.find(
              (e) => cleanInvoiceNumber(e.customInvoiceNo) === targetClean
            );
            const fillRatio = totalUnits > 0 ? Math.min(1, fillUnits / totalUnits) : 1;
            const fillGross = row.grossWeightKg ? toExactWeight(row.grossWeightKg * fillRatio) : undefined;
            const fillNet = row.netWeightKg ? toExactWeight(row.netWeightKg * fillRatio) : undefined;
            shortFillInputs.push({
              priorShortfallInvoiceNo: row.priorInvoiceNo,
              priorShortfallLedgerId: priorEntry?.id,
              palletNumber: row.priorShortfallPalletNumber || pNum,
              arrivedPalletNumber:
                row.palletNumberChanged && row.arrivedPalletNumber?.trim()
                  ? row.arrivedPalletNumber.trim()
                  : undefined,
              unitsFilled: fillUnits,
              regularUnits: regUnits,
              grossWeightKg: fillGross,
              netWeightKg: fillNet
            });
          }
        }
      });
    }

    const dedupedFloorPallets: NonNullable<RecordManualInwardParams['pallets']> = [];
    const floorIdxByNum = new Map<string, number>();
    for (const fp of floorPallets) {
      const k = String(fp.palletNumber || '').trim().replace(/^#/, '').toUpperCase();
      if (!k || k === 'NULL') {
        dedupedFloorPallets.push(fp);
        continue;
      }
      const existingIdx = floorIdxByNum.get(k);
      if (existingIdx === undefined) {
        floorIdxByNum.set(k, dedupedFloorPallets.length);
        dedupedFloorPallets.push({ ...fp });
      } else {
        const existing = dedupedFloorPallets[existingIdx];
        dedupedFloorPallets[existingIdx] = {
          ...existing,
          model: joinDistinctSlashValues(existing.model, fp.model) || existing.model,
          invoicedBatteries: (existing.invoicedBatteries || 0) + (fp.invoicedBatteries || 0),
          receivedBatteries: (existing.receivedBatteries || 0) + (fp.receivedBatteries || 0),
          grossWeightKg: (existing.grossWeightKg || 0) > 0 ? existing.grossWeightKg : fp.grossWeightKg,
          netWeightKg: toExactWeight((existing.netWeightKg || 0) + (fp.netWeightKg || 0)),
          invoicedGrossWeightKg: (existing.invoicedGrossWeightKg || 0) > 0 ? existing.invoicedGrossWeightKg : fp.invoicedGrossWeightKg,
          invoicedNetWeightKg: toExactWeight((existing.invoicedNetWeightKg || 0) + (fp.invoicedNetWeightKg || 0)),
          pendingUnits: (existing.pendingUnits || 0) + (fp.pendingUnits || 0),
          partialReceipts: [...(existing.partialReceipts || []), ...(fp.partialReceipts || [])],
          truckReportingDate: existing.truckReportingDate || fp.truckReportingDate,
          cartingInDate: existing.cartingInDate || fp.cartingInDate,
          vehicleNo: existing.vehicleNo || fp.vehicleNo,
          cartingSlipNo: existing.cartingSlipNo || fp.cartingSlipNo,
          remarks: existing.remarks || fp.remarks
        };
      }
    }

    const metrics = computeDraftMetrics(
      dRows,
      draft.invoicedPalletsStr,
      draft.invoicedBatteriesStr,
      draft.manualGrossWeightKgStr,
      draft.manualNetWeightKgStr
    );

    let computedReceiptMode: ReceiptMode = 'RECEIVED_FULL';
    if (metrics.pendingUnits > 0) {
      computedReceiptMode = 'PARTIAL_INWARD';
    } else if (shortfallInputs.length > 0) {
      computedReceiptMode = 'SHORT_FALL';
    } else if (shortFillInputs.length > 0) {
      computedReceiptMode = 'SHORT_FILL';
    }

    return {
      ok: true,
      params: {
        existingEntryId: editingEntry?.id,
        inwardBatchId: inwardBatchId || editingEntry?.inwardBatchId,
        inwardRefNo: inwardRefNo.trim() || editingEntry?.inwardRefNo || getNextInwardRefNo(),
        customer: trimmedCustomer,
        consigneeAddress: draft.consigneeAddress.trim() || (draft.sourceShipmentJson?.consigneeAddress || editingEntry?.consigneeAddress || ''),
        sourceShipmentJson: draft.sourceShipmentJson || editingEntry?.sourceShipmentJson,
        exporterShipper: draft.exporterShipper.trim(),
        customInvoiceNo: trimmedInvoice,
        invoiceDate: draft.invoiceDate.trim(),
        pod: draft.pod.trim(),
        receiptMode: computedReceiptMode,
        invoicedPallets: metrics.totalInvoicedPallets,
        invoicedBatteries: metrics.totalInvoicedUnits,
        invoicedGrossWeightKg: dGrossKg,
        invoicedNetWeightKg: dNetKg,
        actualGrossWeightKg: dRows.length > 0 && metrics.totalGrossWeightSum > 0 ? metrics.totalGrossWeightSum : dGrossKg,
        actualNetWeightKg: dRows.length > 0 && metrics.totalNetWeightSum > 0 ? metrics.totalNetWeightSum : dNetKg,
        cartingInDate: draft.cartingInDate.trim(),
        vehicleNo: draft.vehicleNo.trim().toUpperCase(),
        truckReportingDate: draft.truckReportingDate.trim(),
        cartingSlipNo: draft.cartingSlipNo.trim(),
        pallets: dedupedFloorPallets.length > 0 ? dedupedFloorPallets : undefined,
        shortfallInputs: shortfallInputs.length > 0 ? shortfallInputs : undefined,
        shortFillInputs: shortFillInputs.length > 0 ? shortFillInputs : undefined,
        remarks: draft.remarks.trim(),
        invoiceNotes: draft.invoiceNotes || [],
        finalInvoiceUploaded: editingEntry ? Boolean(finalInvoiceData || editingEntry.finalInvoiceUploaded) : undefined,
        finalInvoice: editingEntry && finalInvoiceData ? finalInvoiceData : undefined
      }
    };
  };

  const archiveUploadedFilesForEntry = (entry: CFSLedgerEntry, files: File[], isFinalMode: boolean) => {
    if (!files || files.length === 0 || !entry.customInvoiceNo) return;
    void archiveInwardFilesToVault(entry, files, isFinalMode);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setErrorMsg(null);

    const currentDraft = captureCurrentFormIntoDraft();

    if (editingEntry) {
      const check = validateDraftAndBuildParams(currentDraft);
      if (!check.ok) {
        setErrorMsg(check.error);
        return;
      }
      setIsSubmitting(true);
      try {
        const updatedEntry = recordManualInward(check.params);
        archiveUploadedFilesForEntry(updatedEntry, uploadedFinalFilesRef.current, true);
        resetForm();
        onSuccess(updatedEntry);
        onClose();
      } catch (err: any) {
        setErrorMsg(err.message || 'Failed to update inward.');
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    // Multi-Invoice Batch Validation across all tabs
    const allTabs = invoiceTabs.map((t, idx) => (idx === activeTabIndex ? currentDraft : t));
    const seenInvoiceNos = new Set<string>();
    const validatedParams: RecordManualInwardParams[] = [];

    for (let i = 0; i < allTabs.length; i++) {
      const tab = allTabs[i];
      const check = validateDraftAndBuildParams(tab);
      if (!check.ok) {
        setInvoiceTabs(allTabs);
        loadDraftIntoForm(tab);
        setActiveTabIndex(i);
        setErrorMsg(
          allTabs.length > 1
            ? `[Invoice Tab #${i + 1}${tab.customInvoiceNo ? ` (${tab.customInvoiceNo})` : ''}]: ${check.error}`
            : check.error
        );
        return;
      }
      const cleanInv = cleanInvoiceNumber(check.params.customInvoiceNo);
      if (seenInvoiceNos.has(cleanInv)) {
        setInvoiceTabs(allTabs);
        loadDraftIntoForm(tab);
        setActiveTabIndex(i);
        setErrorMsg(`Duplicate Invoice #${check.params.customInvoiceNo} found across multiple tabs in this Inward.`);
        return;
      }
      seenInvoiceNos.add(cleanInv);
      validatedParams.push(check.params);
    }

    setIsSubmitting(true);
    try {
      const resolvedBatchId = inwardBatchId || generateRuntimeToken('inw_batch');
      const resolvedRefNo = inwardRefNo.trim() || getNextInwardRefNo();
      let lastSaved: CFSLedgerEntry | null = null;
      const savedEntries: CFSLedgerEntry[] = [];
      const cartingFilesSnapshot = [...uploadedCartingFilesRef.current];
      const isBatch = validatedParams.length > 1;
      validatedParams.forEach((p) => {
        lastSaved = recordManualInward({
          ...p,
          inwardBatchId: resolvedBatchId,
          inwardRefNo: resolvedRefNo,
          suppressActivityLog: isBatch
        });
        savedEntries.push(lastSaved);
        archiveUploadedFilesForEntry(lastSaved, cartingFilesSnapshot, false);
      });

      if (isBatch && savedEntries.length > 1) {
        const invList = savedEntries.map((e) => e.customInvoiceNo).filter(Boolean);
        const custList = Array.from(new Set(savedEntries.map((e) => e.customer).filter(Boolean)));
        const totalInvoicedUnits = savedEntries.reduce((s, e) => s + (e.invoicedBatteries || 0), 0);
        const totalLandedUnits = savedEntries.reduce((s, e) => s + (e.actualReceivedBatteries || 0), 0);
        const totalLandedPlts = savedEntries.reduce((s, e) => s + (e.actualReceivedPallets || 0), 0);
        const totalPendingUnits = Math.max(0, totalInvoicedUnits - totalLandedUnits);
        const vaultNote = cartingFilesSnapshot.length > 0 ? ` • ${cartingFilesSnapshot.length} file(s) archived to Vault` : '';
        const truckNote = savedEntries[0]?.vehicleNo ? ` • Truck: ${savedEntries[0].vehicleNo}` : '';

        logAppActivity({
          category: 'WAREHOUSE',
          action: 'Batch Stock-In Recorded',
          summary:
            totalPendingUnits > 0
              ? `${resolvedRefNo}: ${savedEntries.length} invoices (${invList.join(', ')}) — ${totalLandedUnits}/${totalInvoicedUnits} units landed (${totalPendingUnits} pending)${truckNote}${vaultNote}`
              : `${resolvedRefNo}: ${savedEntries.length} invoices (${invList.join(', ')}) — ${totalLandedPlts} Plts (${totalLandedUnits} units) received${truckNote}${vaultNote}`,
          invoiceNo: invList.join(', '),
          customer: custList.join(', '),
          details: {
            refNo: resolvedRefNo,
            invoicesCount: savedEntries.length,
            landedPallets: totalLandedPlts,
            landedUnits: totalLandedUnits,
            pendingUnits: totalPendingUnits
          }
        });
      }
      resetForm();
      if (lastSaved) onSuccess(lastSaved);
      onClose();
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to record manual inward.');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!isOpen) return null;

  // MINIMISED FLOATING DRAWER BAR
  if (isMinimised) {
    return (
      <div className="fixed bottom-5 right-6 z-50 animate-fade-in font-sans">
        <div className="bg-surface border border-brand-primary/40 shadow-2xl rounded-2xl p-3 flex items-center space-x-3.5 max-w-md w-full ring-2 ring-brand-primary/20 backdrop-blur-md">
          <button
            type="button"
            onClick={() => setIsMinimised(false)}
            className="w-8 h-8 rounded-lg bg-emerald-500/10 text-emerald-600 flex items-center justify-center font-bold shrink-0 hover:bg-emerald-500/20 transition-colors cursor-pointer"
            title="Click to restore full form"
          >
            <ArrowDownToLine className="w-4 h-4" />
          </button>
          <div
            className="min-w-0 flex-1 cursor-pointer select-none"
            onClick={() => setIsMinimised(false)}
            title="Click to restore full form"
          >
            <div className="flex items-center space-x-2">
              <span className="text-xs font-bold text-content-primary truncate">
                Inward: {customInvoiceNo.trim() ? customInvoiceNo.trim() : 'New Entry'}
              </span>
              <span className="text-[10px] px-1.5 py-0.2 rounded font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                Minimised
              </span>
            </div>
            <div className="text-[11px] text-content-secondary truncate">
              {summaryMetrics.floorPallets > 0
                ? `${summaryMetrics.floorPallets} plts floor`
                : '0 plts'}
              {summaryMetrics.floorUnits > 0 ? ` • ${summaryMetrics.floorUnits} units` : ''}
              {summaryMetrics.shortfallUnits > 0
                ? ` • ${summaryMetrics.shortfallUnits} Units shortfall`
                : ''}
              {customer ? ` • ${customer}` : ''}
            </div>
          </div>
          <div className="flex items-center space-x-1 shrink-0">
            <button
              type="button"
              onClick={() => setIsMinimised(false)}
              className="p-1.5 rounded-lg text-content-secondary hover:text-content-primary hover:bg-surface-secondary transition-colors cursor-pointer"
              title="Restore / Maximise"
            >
              <Maximize2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={handleClose}
              className="p-1.5 rounded-lg text-content-muted hover:text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
              title="Close & Discard"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 animate-fade-in">
      <div className="bg-surface border border-divider rounded-2xl max-w-[1500px] w-[96vw] max-h-[94vh] flex flex-col shadow-2xl overflow-hidden font-sans relative">
        {/* MODAL HEADER */}
        <div className="px-5 py-3 border-b border-divider flex items-center justify-between gap-4 bg-surface-secondary/40 shrink-0">
          <div className="flex items-center space-x-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-emerald-500/10 text-emerald-600 flex items-center justify-center font-bold shrink-0">
              <ArrowDownToLine className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-bold text-content-primary tracking-tight flex items-center space-x-2">
                <span className="truncate">
                  {isReadOnly
                    ? 'View Inward Entry & Details'
                    : editingEntry
                    ? 'Edit Inward Entry & Verification'
                    : 'Stock-In / Inward Entry & Verification'}
                </span>
                {editingEntry ? (
                  <span className="px-2 py-0.5 rounded text-xs font-mono font-bold bg-brand-primary/10 text-brand-primary border border-brand-primary/30 shrink-0">
                    #{editingEntry.customInvoiceNo}
                  </span>
                ) : (
                  <div className="inline-flex items-center space-x-1.5 px-2.5 py-0.5 rounded-lg bg-surface border border-divider text-[11px] font-mono shrink-0 shadow-2xs">
                    <span className="text-content-secondary font-semibold">INWARD REF:</span>
                    <input
                      type="text"
                      value={inwardRefNo}
                      onChange={(e) => setInwardRefNo(e.target.value.toUpperCase())}
                      className="w-20 bg-transparent font-bold text-brand-primary focus:outline-none"
                      title="Inward Batch Reference Number (editable)"
                    />
                  </div>
                )}
                {isReadOnly && (
                  <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-300 shrink-0 flex items-center space-x-1">
                    <Lock className="w-3 h-3 text-amber-600" />
                    <span>DISPATCHED (LOCKED)</span>
                  </span>
                )}
              </h2>
            </div>
          </div>

          {/* Compact Header Upload Section (Reference Img 1) */}
          <div className="flex items-center space-x-2 shrink-0">
            <input
              type="file"
              ref={fileInputRef}
              onChange={handleFileInputChange}
              accept=".pdf,.xlsx,.xls,.doc,.docx,.csv,.txt"
              multiple
              className="hidden"
            />
            {isParsingDoc ? (
              <div className="flex items-center space-x-2 px-3 py-1.5 rounded-lg bg-brand-primary/10 text-brand-primary text-xs font-medium border border-brand-primary/20">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>{parsingProgressMsg || 'Analyzing...'}</span>
              </div>
            ) : editingEntry ? (
              <div className="flex items-center space-x-2">
                {!isReadOnly && (
                  <button
                    type="button"
                    onClick={() => {
                      const hasMissing = palletRows.some((r) => {
                        const val = r.palletNumber.trim().toUpperCase();
                        return !val || val === 'NULL';
                      });
                      if (hasMissing) {
                        setShowMissingPalletPopup(true);
                        return;
                      }
                      fileInputRef.current?.click();
                    }}
                    className="px-3 py-1.5 rounded-lg bg-surface border border-divider hover:border-brand-primary/40 hover:bg-surface-secondary text-brand-primary font-semibold text-xs flex items-center space-x-1.5 cursor-pointer shadow-2xs transition-colors"
                    title="Upload Final Invoice to compare against Carting Invoice & unlock Dispatch"
                  >
                    <Upload className="w-3.5 h-3.5 text-brand-primary" />
                    <span>Final Invoice</span>
                  </button>
                )}
                {finalInvoiceData && (
                  <>
                    <span
                      className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-emerald-100 border border-emerald-400 text-emerald-700 shrink-0"
                      title={`Final Invoice uploaded (${finalInvoiceData.fileName})`}
                    >
                      <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowComparisonModal(true)}
                      className="px-3 py-1.5 rounded-lg bg-indigo-50 border border-indigo-300 hover:bg-indigo-100 text-indigo-800 font-semibold text-xs flex items-center space-x-1.5 cursor-pointer shadow-2xs transition-colors"
                      title="Compare Carting Invoice vs Final Invoice side-by-side"
                    >
                      <Scale className="w-3.5 h-3.5 text-indigo-700" />
                      <span>View Comparison</span>
                    </button>
                  </>
                )}
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="px-3 py-1.5 rounded-lg bg-surface border border-divider hover:border-brand-primary/40 hover:bg-surface-secondary text-brand-primary font-semibold text-xs flex items-center space-x-1.5 cursor-pointer shadow-2xs transition-colors"
                title="Upload Carting Invoice & Packing List (new uploads add as separate tabs in this Inward)"
              >
                <Upload className="w-3.5 h-3.5 text-brand-primary" />
                <span>Carting Invoice</span>
              </button>
            )}

            <div className="h-4 w-px bg-divider mx-1" />

            <button
              type="button"
              onClick={() => setIsMinimised(true)}
              className="p-1 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary transition-colors cursor-pointer"
              title="Minimise"
            >
              <Minus className="w-5 h-5" />
            </button>
            <button
              type="button"
              onClick={handleClose}
              className="p-1 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary transition-colors cursor-pointer"
              title="Close"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* MULTI-INVOICE TAB STRIP (Visible for new inward sessions) */}
        {!editingEntry && (
          <div className="px-5 py-2.5 border-b border-divider bg-surface-secondary flex flex-wrap items-center justify-between gap-2.5 shrink-0">
            <div role="tablist" aria-label="Inward batch invoices" className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
              <span className="text-[10px] font-bold uppercase tracking-wider text-content-secondary shrink-0 mr-0.5">
                Invoices ({invoiceTabs.length}):
              </span>
              {invoiceTabs.map((tab, idx) => {
                const isActive = idx === activeTabIndex;
                const displayInv = isActive ? customInvoiceNo : tab.customInvoiceNo;
                const displayCustomer = isActive ? customer : tab.customer;
                const displayGross = isActive ? parseFloat(manualGrossWeightKgStr) || 0 : parseFloat(tab.manualGrossWeightKgStr) || 0;
                const displayRows = isActive ? palletRows : tab.palletRows;
                const pltCount = displayRows.length > 0 ? displayRows.length : (parseInt(isActive ? invoicedPalletsStr : tab.invoicedPalletsStr, 10) || 0);

                const isTabReady = Boolean(displayInv.trim() && displayCustomer.trim() && displayGross > 0 && pltCount > 0);
                const cleanNo = cleanInvoiceNumber(displayInv);
                const hasDup = Boolean(
                  cleanNo &&
                    (existingEntries.some((e) => cleanInvoiceNumber(e.customInvoiceNo) === cleanNo) ||
                      invoiceTabs.some((t, oIdx) => oIdx !== idx && cleanInvoiceNumber(oIdx === activeTabIndex ? customInvoiceNo : t.customInvoiceNo) === cleanNo))
                );

                return (
                  <div
                    key={tab.tabId}
                    className={`group flex items-center rounded-lg border text-xs font-mono transition-all shrink-0 select-none ${
                      isActive
                        ? 'bg-surface border-brand-primary text-brand-primary shadow-xs ring-1 ring-brand-primary/25 font-bold'
                        : 'bg-surface border-divider text-content-secondary hover:border-brand-primary/40 hover:bg-brand-primary-soft/40 hover:text-content-primary'
                    }`}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => handleSwitchTab(idx)}
                      className={`flex items-center space-x-1.5 py-1.5 pl-3 ${invoiceTabs.length > 1 ? 'pr-1.5' : 'pr-3'} cursor-pointer rounded-l-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary`}
                    >
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          hasDup
                            ? 'bg-rose-500'
                            : isTabReady
                            ? 'bg-emerald-500'
                            : 'bg-amber-400'
                        }`}
                        title={
                          hasDup
                            ? 'Duplicate invoice detected'
                            : isTabReady
                            ? 'Invoice ready to save'
                            : 'Needs invoice details / weights'
                        }
                      />
                      <span className="text-[10px] text-content-muted font-semibold">{idx + 1}.</span>
                      <span className="whitespace-nowrap">
                        {displayInv.trim() ? `#${displayInv.trim()}` : `Invoice #${idx + 1}`}
                      </span>
                      {pltCount > 0 && (
                        <span className="text-[10px] px-1.5 py-0.2 rounded bg-surface-secondary border border-divider text-content-secondary font-semibold">
                          {pltCount}p
                        </span>
                      )}
                    </button>
                    {invoiceTabs.length > 1 && (
                      <button
                        type="button"
                        onClick={() => handleRemoveInvoiceTab(idx)}
                        aria-label={`Remove ${displayInv.trim() ? `#${displayInv.trim()}` : `Invoice #${idx + 1}`} tab`}
                        className="mr-1.5 p-0.5 rounded hover:bg-rose-50 text-content-muted hover:text-rose-600 transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                        title="Remove this invoice tab"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                );
              })}

              <button
                type="button"
                onClick={handleAddInvoiceTab}
                className="inline-flex items-center space-x-1 px-2.5 py-1.5 rounded-lg border border-dashed border-divider bg-surface hover:border-brand-primary text-brand-primary hover:bg-brand-primary-soft/40 text-xs font-semibold transition-colors cursor-pointer shrink-0 shadow-2xs"
                title="Add another manual invoice tab to this Inward batch"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Invoice</span>
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center space-x-1 px-2.5 py-1.5 rounded-lg border border-divider bg-surface hover:border-brand-primary/50 text-content-primary hover:text-brand-primary hover:bg-brand-primary-soft/30 text-xs font-semibold transition-colors cursor-pointer shrink-0 shadow-2xs"
                title="Upload Carting Invoice file(s) as new tab(s) in this Inward batch"
              >
                <Upload className="w-3.5 h-3.5 text-brand-primary" />
                <span>Upload Tab</span>
              </button>
            </div>

            {invoiceTabs.length > 1 && (
              <div className="flex items-center space-x-2 shrink-0">
                <div className="inline-flex items-center rounded-lg border border-divider bg-surface shadow-2xs overflow-hidden">
                  <button
                    type="button"
                    disabled={activeTabIndex === 0}
                    onClick={() => handleSwitchTab(activeTabIndex - 1)}
                    className="px-2 py-1 text-content-secondary hover:bg-surface-secondary hover:text-content-primary disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer border-r border-divider transition-colors"
                    title="Previous Invoice Tab"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <span className="px-2 py-1 text-[11px] font-mono font-semibold text-content-secondary">
                    {activeTabIndex + 1} / {invoiceTabs.length}
                  </span>
                  <button
                    type="button"
                    disabled={activeTabIndex >= invoiceTabs.length - 1}
                    onClick={() => handleSwitchTab(activeTabIndex + 1)}
                    className="px-2 py-1 text-content-secondary hover:bg-surface-secondary hover:text-content-primary disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer border-l border-divider transition-colors"
                    title="Next Invoice Tab"
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>

                <button
                  type="button"
                  onClick={handleSyncSharedToAllTabs}
                  className="px-2.5 py-1.5 rounded-lg bg-brand-primary-soft border border-brand-primary/30 text-brand-primary hover:bg-brand-primary/10 text-[11px] font-semibold whitespace-nowrap cursor-pointer transition-colors"
                  title="Copy current Customer, POD, Vehicle No. & Carting Dates across all invoice tabs"
                >
                  Sync Consignee &amp; Truck to All
                </button>
              </div>
            )}
          </div>
        )}

        {/* SMARTFILL CONFIRMATION PROMPT DIALOG */}
        {showSmartFillPrompt && pendingSmartFill && (() => {
          const allDrafts = pendingSmartFillDrafts || [];
          const selectedDrafts = allDrafts.filter((d) => !skippedPreviewTabIds.has(d.tabId));
          const currentDraftForCount = captureCurrentFormIntoDraft();
          const existingPopulatedCount = editingEntry
            ? 0
            : invoiceTabs
                .map((t, i) => (i === activeTabIndex ? currentDraftForCount : t))
                .filter((t) => !isTabDraftBlank(t)).length;
          const willAppendToExisting = !editingEntry && existingPopulatedCount > 0;
          return (
          <div className="absolute inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-surface border border-emerald-500/30 rounded-2xl max-w-2xl w-full p-5 shadow-2xl space-y-4 animate-scale-up">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center space-x-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-emerald-500/15 text-emerald-600 flex items-center justify-center shrink-0">
                    <Sparkles className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-sm font-bold text-content-primary">
                      Documents Parsed &amp; Ready
                    </h3>
                    <p className="text-xs text-content-secondary font-mono truncate max-w-lg">
                      {uploadedFileName}
                    </p>
                  </div>
                </div>
              </div>

              {/* Extracted Details Snapshot */}
              {allDrafts.length > 1 ? (
                <div className="rounded-xl bg-surface-secondary/70 border border-divider p-3 space-y-2 max-h-64 overflow-y-auto">
                  <div className="text-[11px] text-content-secondary font-medium flex items-center justify-between pb-1 border-b border-divider/60 gap-2">
                    <span>Review detected invoices before loading under <strong>{inwardRefNo}</strong>:</span>
                    <strong className="text-content-primary truncate">{pendingSmartFill.consigneeName || 'Consignee'}</strong>
                  </div>
                  <div className="space-y-1.5">
                    {allDrafts.map((d, i) => {
                      const isSkipped = skippedPreviewTabIds.has(d.tabId);
                      const noPackingList = d.packingListFound === false;
                      return (
                      <div
                        key={d.tabId}
                        className={`flex items-center justify-between gap-2 p-2 rounded-lg border text-xs font-mono transition-colors ${
                          isSkipped
                            ? 'bg-surface-secondary/60 border-divider/60 opacity-60'
                            : noPackingList
                            ? 'bg-amber-50/40 border-amber-300/80'
                            : 'bg-surface border-divider'
                        }`}
                      >
                        <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-brand-primary/10 text-brand-primary shrink-0">
                            #{i + 1}
                          </span>
                          <strong className={`text-content-primary ${isSkipped ? 'line-through text-content-muted' : ''}`}>
                            {d.customInvoiceNo || 'Untitled'}
                          </strong>
                          {d.invoiceDate && <span className="text-[10px] text-content-muted">({d.invoiceDate})</span>}
                          {noPackingList && (
                            <span
                              className="inline-flex items-center space-x-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-300 text-amber-800 text-[10px] font-sans font-semibold shrink-0"
                              title="Only Commercial Invoice found — no Packing List / pallet table detected for this invoice"
                            >
                              <AlertTriangle className="w-3 h-3 text-amber-600 shrink-0" />
                              <span>Packing List Not Found</span>
                            </span>
                          )}
                        </div>
                        <div className="flex items-center space-x-3 text-[11px] shrink-0">
                          <span className="font-semibold text-emerald-700">{d.invoicedPalletsStr || d.palletRows.length || 0} Plts</span>
                          <span className="text-content-secondary">{d.invoicedBatteriesStr || 0} u</span>
                          <span className="font-semibold text-content-primary">{d.manualGrossWeightKgStr || 0} kg</span>
                          <button
                            type="button"
                            onClick={() => handleToggleSkipPreviewInvoice(d.tabId)}
                            className={`px-2.5 py-1 rounded-md border text-[10px] font-sans font-semibold transition-colors cursor-pointer ${
                              isSkipped
                                ? 'bg-slate-100 border-slate-300 text-slate-700 hover:bg-slate-200'
                                : 'bg-rose-50 border-rose-200 text-rose-700 hover:bg-rose-100'
                            }`}
                            title={isSkipped ? 'Include this invoice back into inward' : 'Skip this invoice from inward'}
                          >
                            {isSkipped ? 'Skipped · Undo' : 'Skip'}
                          </button>
                        </div>
                      </div>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="p-3 rounded-xl bg-surface-secondary/70 border border-divider text-xs space-y-2">
                  {allDrafts[0] && (allDrafts[0].packingListFound === false || skippedPreviewTabIds.has(allDrafts[0].tabId)) && (
                    <div className="flex items-center justify-between gap-2 pb-2 border-b border-divider/60">
                      <div className="flex items-center space-x-2">
                        {allDrafts[0].packingListFound === false && (
                          <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded bg-amber-50 border border-amber-300 text-amber-800 text-[10px] font-semibold">
                            <AlertTriangle className="w-3 h-3 text-amber-600 shrink-0" />
                            <span>Packing List Not Found (Invoice summary only)</span>
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => handleToggleSkipPreviewInvoice(allDrafts[0].tabId)}
                        className={`px-2.5 py-1 rounded-md border text-[10px] font-semibold transition-colors cursor-pointer shrink-0 ${
                          skippedPreviewTabIds.has(allDrafts[0].tabId)
                            ? 'bg-slate-100 border-slate-300 text-slate-700 hover:bg-slate-200'
                            : 'bg-rose-50 border-rose-200 text-rose-700 hover:bg-rose-100'
                        }`}
                      >
                        {skippedPreviewTabIds.has(allDrafts[0].tabId) ? 'Skipped · Undo' : 'Skip'}
                      </button>
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-2 text-[11px]">
                    <div>
                      <span className="text-content-muted block">Invoice Number:</span>
                      <strong className="text-content-primary font-mono">
                        {pendingSmartFill.invoiceNumbers?.[0] || 'N/A'}
                      </strong>
                    </div>
                    <div>
                      <span className="text-content-muted block">Customer / Consignee:</span>
                      <strong className="text-content-primary truncate block">
                        {pendingSmartFill.consigneeName || 'N/A'}
                      </strong>
                    </div>
                    <div>
                      <span className="text-content-muted block">Total Pallets:</span>
                      <strong className="text-content-primary font-mono">
                        {pendingSmartFill.totalPallets || pendingSmartFill.pallets?.length || 0} Plts
                      </strong>
                    </div>
                    <div>
                      <span className="text-content-muted block">Total Units / Boxes:</span>
                      <strong className="text-content-primary font-mono">
                        {pendingSmartFill.totalBoxes ||
                          pendingSmartFill.pallets?.reduce((s, p) => s + (p.boxCount || 0), 0) ||
                          0}{' '}
                        Units
                      </strong>
                    </div>
                    <div>
                      <span className="text-content-muted block">Gross Weight:</span>
                      <strong className="text-content-primary font-mono">
                        {toExactWeight(pendingSmartFill.grossWeightKg)} kg
                      </strong>
                    </div>
                    <div>
                      <span className="text-content-muted block">Net Weight:</span>
                      <strong className="text-content-primary font-mono">
                        {pendingSmartFill.netWeightKg > 0
                          ? `${toExactWeight(pendingSmartFill.netWeightKg)} kg`
                          : '—'}
                      </strong>
                    </div>
                  </div>
                </div>
              )}

              {willAppendToExisting && (
                <div className="px-3 py-2 rounded-lg bg-brand-primary-soft/50 border border-brand-primary/30 text-xs text-content-primary flex items-center justify-between gap-2">
                  <span>
                    <strong>{existingPopulatedCount}</strong> existing invoice tab{existingPopulatedCount > 1 ? 's' : ''} in this Inward will stay preserved — new invoice(s) will open in separate tab(s).
                  </span>
                </div>
              )}

              <p className="text-xs text-content-secondary">
                {selectedDrafts.length === 0
                  ? 'All detected invoices are skipped. Undo at least one invoice row above or choose Proceed Manually.'
                  : willAppendToExisting
                  ? `Add ${selectedDrafts.length} selected invoice(s) as new tab(s) alongside your existing ${existingPopulatedCount} invoice tab(s).`
                  : selectedDrafts.length > 1
                  ? `Load ${selectedDrafts.length} selected invoice(s) as separate tabs to verify pallets row-by-row.`
                  : 'Document data is ready. How would you like to proceed with this inward entry?'}
              </p>

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleDismissSmartFill}
                  className="px-3.5 py-2 rounded-lg border border-divider text-content-secondary hover:text-content-primary text-xs font-semibold hover:bg-surface-secondary transition-colors cursor-pointer"
                >
                  Proceed Manually
                </button>
                {willAppendToExisting && (
                  <button
                    type="button"
                    disabled={selectedDrafts.length === 0}
                    onClick={() => handleApplySmartFill('replace')}
                    className="px-3.5 py-2 rounded-lg border border-divider text-content-secondary hover:text-rose-600 hover:border-rose-300 disabled:opacity-45 disabled:cursor-not-allowed text-xs font-semibold hover:bg-rose-50/40 transition-colors cursor-pointer"
                    title="Discard existing invoice tabs in this modal and keep only the newly uploaded invoice(s)"
                  >
                    Replace Existing
                  </button>
                )}
                <button
                  type="button"
                  disabled={selectedDrafts.length === 0}
                  onClick={() => handleApplySmartFill('append')}
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 disabled:cursor-not-allowed text-white text-xs font-semibold flex items-center space-x-1.5 shadow-sm transition-colors cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>
                    {willAppendToExisting
                      ? `SmartFill & Add ${selectedDrafts.length > 1 ? `${selectedDrafts.length} Tabs` : 'as New Tab'}`
                      : allDrafts.length > 1
                      ? `SmartFill Selected (${selectedDrafts.length} ${selectedDrafts.length === 1 ? 'Tab' : 'Tabs'})`
                      : 'SmartFill Form'}
                  </span>
                </button>
              </div>
            </div>
          </div>
          );
        })()}

        {/* FORM CONTENT (Scrollable) */}
        <form
          onSubmit={handleSubmit}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`overflow-y-auto p-4 sm:p-5 space-y-5 flex-1 transition-colors ${
            isDragOver ? 'bg-brand-primary/5 ring-2 ring-brand-primary ring-inset rounded-b-2xl' : ''
          }`}
        >
          {/* Dispatched Lock Banner */}
          {isReadOnly && (
            <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-950 flex items-center justify-between gap-3 animate-fade-in font-sans">
              <div className="flex items-center space-x-2.5">
                <Lock className="w-4 h-4 text-amber-700 shrink-0" />
                <span>
                  <strong>Dispatched Shipment (Read-Only):</strong> This invoice has been stuffed into containers and dispatched. All fields are locked. To edit inward details, undo the dispatch first in <strong>Section 2: Status Logs</strong>.
                </span>
              </div>
            </div>
          )}

          {/* Duplicate Invoice Warning Banner */}
          {duplicateWarning && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 text-xs flex items-start space-x-2 animate-fade-in">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
              <span>{duplicateWarning}</span>
            </div>
          )}

          {/* Error Banner */}
          {errorMsg && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-600 text-xs flex items-start space-x-2 animate-fade-in">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          <fieldset disabled={isReadOnly} className="contents">

          {/* TOP AREA: Section 1 & 2 (Left) + Top-Right Invoice Notes Trail Card (Right) */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          <div className="lg:col-span-8 space-y-5">
          {/* SECTION 1: COMMERCIAL IDENTITY & CONSIGNEE */}
          <div className="space-y-2.5">
            <div className="flex items-center space-x-2 pb-1.5 border-b border-divider/60">
              <span className="text-xs font-bold text-content-primary uppercase tracking-wider">
                1. Commercial Identity &amp; Consignee
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs items-end">
              <div>
                <label className="block text-content-secondary font-medium mb-1 truncate" title="Custom Invoice No.">
                  Invoice No. <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={customInvoiceNo}
                  onChange={(e) => setCustomInvoiceNo(e.target.value.toUpperCase())}
                  className="w-full px-2.5 py-2 rounded-lg bg-surface border border-divider focus:border-brand-primary focus:ring-1 focus:ring-brand-primary text-content-primary font-mono font-medium outline-none transition-colors"
                />
              </div>

              <div>
                <label className="block text-content-secondary font-medium mb-1">
                  Invoice Date
                </label>
                <DateInput
                  value={invoiceDate}
                  onChange={setInvoiceDate}
                />
              </div>

              <div>
                <label className="block text-content-secondary font-medium mb-1 truncate" title="Consignee / Customer">
                  Consignee / Customer <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  list="known-customers-list"
                  value={customer}
                  onChange={(e) => setCustomer(e.target.value)}
                  className="w-full px-2.5 py-2 rounded-lg bg-surface border border-divider focus:border-brand-primary text-content-primary outline-none transition-colors"
                />
                <datalist id="known-customers-list">
                  {knownCustomers.map((cust) => (
                    <option key={cust} value={cust} />
                  ))}
                </datalist>
              </div>

              <div>
                <label className="block text-content-secondary font-medium mb-1 truncate" title="Consignee Address">
                  Consignee Address
                </label>
                <input
                  type="text"
                  placeholder="Address from invoice"
                  value={consigneeAddress}
                  onChange={(e) => setConsigneeAddress(e.target.value)}
                  className="w-full px-2.5 py-2 rounded-lg bg-surface border border-divider focus:border-brand-primary text-content-primary outline-none transition-colors"
                />
              </div>

              <div>
                <label className="block text-content-secondary font-medium mb-1 truncate" title="Exporter / Shipper">
                  Exporter / Shipper
                </label>
                <input
                  type="text"
                  value={exporterShipper}
                  onChange={(e) => setExporterShipper(e.target.value)}
                  className="w-full px-2.5 py-2 rounded-lg bg-surface border border-divider focus:border-brand-primary text-content-primary outline-none transition-colors"
                />
              </div>

              <div>
                <label className="block text-content-secondary font-medium mb-1 truncate" title="Port of Discharge (POD)">
                  POD
                </label>
                <input
                  type="text"
                  value={pod}
                  onChange={(e) => setPod(e.target.value)}
                  className="w-full px-2.5 py-2 rounded-lg bg-surface border border-divider focus:border-brand-primary text-content-primary outline-none transition-colors"
                />
              </div>
            </div>
          </div>

          {/* SECTION 2: INVOICED QUANTITIES & EXACT WEIGHTS */}
          <div className="space-y-2.5">
            <div className="flex items-center space-x-2 pb-1.5 border-b border-divider/60">
              <span className="text-xs font-bold text-content-primary uppercase tracking-wider">
                2. Invoiced Quantities &amp; Exact Weights
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs items-end">
              <div>
                <label className="block text-content-secondary font-medium mb-1 truncate" title="Invoiced Pallets">
                  Invoiced Plts <span className="text-red-500">*</span>
                </label>
                <input
                  type="number"
                  step="any"
                  min="0"
                  inputMode="decimal"
                  required
                  value={invoicedPalletsStr}
                  onChange={(e) => setInvoicedPalletsStr(e.target.value)}
                  onKeyDown={(e) => {
                    if (['e', 'E', '+', '-'].includes(e.key)) e.preventDefault();
                  }}
                  onWheel={(e) => e.currentTarget.blur()}
                  className="w-full px-2.5 py-2 rounded-lg bg-surface border border-divider focus:border-brand-primary text-content-primary font-mono font-medium outline-none transition-colors [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                />
              </div>

              <div>
                <label className="block text-content-secondary font-medium mb-1 truncate" title="Invoiced Units / Batteries">
                  Invoiced Units <span className="text-red-500">*</span>
                </label>
                <input
                  type="number"
                  step="any"
                  min="0"
                  inputMode="decimal"
                  required
                  value={invoicedBatteriesStr}
                  onChange={(e) => setInvoicedBatteriesStr(e.target.value)}
                  onKeyDown={(e) => {
                    if (['e', 'E', '+', '-'].includes(e.key)) e.preventDefault();
                  }}
                  onWheel={(e) => e.currentTarget.blur()}
                  className="w-full px-2.5 py-2 rounded-lg bg-surface border border-divider focus:border-brand-primary text-content-primary font-mono font-medium outline-none transition-colors [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                />
              </div>

              <div>
                <label className="block text-content-secondary font-medium mb-1 truncate" title="Manual Gross Weight (kg)">
                  Gross Wt (kg) <span className="text-red-500">*</span>
                </label>
                <input
                  type="number"
                  step="any"
                  min="0"
                  inputMode="decimal"
                  required
                  value={manualGrossWeightKgStr}
                  onChange={(e) => setManualGrossWeightKgStr(e.target.value)}
                  onKeyDown={(e) => {
                    if (['e', 'E', '+', '-'].includes(e.key)) e.preventDefault();
                  }}
                  onWheel={(e) => e.currentTarget.blur()}
                  className="w-full px-2.5 py-2 rounded-lg bg-surface border border-divider focus:border-brand-primary text-content-primary font-mono font-bold outline-none transition-colors [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                />
              </div>

              <div>
                {(() => {
                  const isNetWeightAutoSummed = palletRows.length > 0 && summaryMetrics.totalNetWeightSum > 0;
                  return (
                    <>
                      <label
                        className="block text-content-secondary font-medium truncate mb-1"
                        title={
                          isNetWeightAutoSummed
                            ? 'Automatically summed from pallet Net Wt column'
                            : 'Manual Net Weight (kg)'
                        }
                      >
                        Net Wt (kg){isNetWeightAutoSummed ? ' (Auto)' : ''}
                      </label>
                      <input
                        type="number"
                        step="any"
                        min="0"
                        inputMode="decimal"
                        readOnly={isNetWeightAutoSummed}
                        value={effectiveNetWeightKgStr}
                        onChange={(e) => {
                          if (!isNetWeightAutoSummed) {
                            setManualNetWeightKgStr(e.target.value);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (['e', 'E', '+', '-'].includes(e.key)) e.preventDefault();
                        }}
                        onWheel={(e) => e.currentTarget.blur()}
                        className={`w-full px-2.5 py-2 rounded-lg border border-divider font-mono outline-none transition-colors [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none ${
                          isNetWeightAutoSummed
                            ? 'bg-surface-secondary/70 text-content-secondary cursor-not-allowed'
                            : 'bg-surface text-content-primary focus:border-brand-primary'
                        }`}
                      />
                    </>
                  );
                })()}
              </div>
            </div>
          </div>
          </div>

          {/* TOP-RIGHT INVOICE NOTES CARD */}
          <div className="lg:col-span-4">
            <InvoiceNotesPanel
              notes={invoiceNotes}
              onChange={setInvoiceNotes}
              readOnly={isReadOnly}
              compact
              testIdPrefix="inward-"
            />
          </div>
          </div>

          {/* SECTION 2B: PALLET VERIFICATION & BREAKDOWN */}
          <div className="space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-divider/60">
              <div className="flex items-center space-x-2">
                <Boxes className="w-4 h-4 text-brand-primary" />
                <span className="text-xs font-bold text-content-primary uppercase tracking-wider">
                  2B. Pallet Verification &amp; Breakdown
                </span>
              </div>
              <div className="flex items-center space-x-2">
                <button
                  type="button"
                  onClick={handleAddPalletRow}
                  className="px-2.5 py-1 rounded-lg bg-surface border border-divider hover:bg-surface-secondary text-brand-primary text-xs font-semibold flex items-center space-x-1 cursor-pointer transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Pallet</span>
                </button>
              </div>
            </div>

            {/* LIVE HELPER STRIP */}
            <div className="p-2.5 rounded-lg bg-surface-secondary/60 border border-divider text-xs flex flex-col md:flex-row md:items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-content-secondary">
                <span>
                  Pallet Rows: <strong className="text-content-primary">{palletRows.length}</strong>
                </span>
                <span>•</span>
                <span>
                  Floor Received:{' '}
                  <strong className="text-emerald-700 font-mono font-bold">
                    {summaryMetrics.floorPallets} Plts ({summaryMetrics.floorUnits} Units)
                  </strong>
                </span>
                {summaryMetrics.shortfallUnits > 0 && (
                  <>
                    <span>•</span>
                    <span>
                      Shortfall:{' '}
                      <strong className="text-amber-700 font-mono font-bold">
                        {summaryMetrics.shortfallPallets} Plts ({summaryMetrics.shortfallUnits} Units)
                      </strong>
                    </span>
                  </>
                )}
                {summaryMetrics.shortfillUnits > 0 && (
                  <>
                    <span>•</span>
                    <span>
                      Shortfill:{' '}
                      <strong className="text-blue-700 font-mono font-bold">
                        {summaryMetrics.shortfillUnits} Units
                      </strong>
                    </span>
                  </>
                )}
                {summaryMetrics.totalGrossWeightSum > 0 && (
                  <>
                    <span>•</span>
                    <span>
                      Total Gross:{' '}
                      <strong className="text-content-primary font-mono font-bold">
                        {summaryMetrics.totalGrossWeightSum} kg
                      </strong>
                    </span>
                    <span>•</span>
                    <span>
                      Total Net:{' '}
                      <strong className="text-content-primary font-mono font-bold">
                        {summaryMetrics.totalNetWeightSum} kg
                      </strong>
                    </span>
                    <span>•</span>
                    <span>
                      Pallet Tare Wood:{' '}
                      <strong className="text-amber-800 dark:text-amber-300 font-mono font-bold">
                        {summaryMetrics.totalPalletTareSum} kg
                      </strong>
                    </span>
                  </>
                )}
              </div>

              <div className="shrink-0">
                {palletRows.length === 0 ? null : summaryMetrics.floorUnits + summaryMetrics.shortfallUnits === invBatteries ? (
                  <span className="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-700 font-semibold text-[11px] border border-emerald-500/20">
                    ✓ Matches Invoiced ({invBatteries} Units)
                  </span>
                ) : (
                  <span className="px-2 py-0.5 rounded bg-amber-500/10 text-amber-700 font-semibold text-[11px] border border-amber-500/20">
                    Floor ({summaryMetrics.floorUnits} Units) + Missing ({summaryMetrics.shortfallUnits} Units) vs Invoiced ({invBatteries} Units)
                  </span>
                )}
              </div>
            </div>

            {/* PALLET ROWS CARDS */}
            {activePackingListFound === false && (
              <div className="flex items-start space-x-2 p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 text-xs">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <strong className="font-semibold">Packing List Not Found:</strong> Only Commercial Invoice totals were detected for this invoice ({customInvoiceNo || 'Current Tab'}). Pallet rows were left blank so you can enter them manually or remove this tab before saving.
                </div>
              </div>
            )}
            {palletRows.length === 0 ? (
              <div className="py-3 px-4 rounded-xl bg-surface-secondary/30 border border-dashed border-divider text-center text-xs text-content-muted">
                <p>
                  No individual pallet rows added yet.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {palletRows.map((row, idx) => {
                  const bUnits = typeof row.billedUnits === 'number' ? row.billedUnits : 0;
                  const sfUnits = typeof row.shortfallUnits === 'number' ? row.shortfallUnits : 0;
                  const recdUnits = row.isFullMissing ? 0 : Math.max(0, bUnits - sfUnits);

                  const pGross = typeof row.grossWeightKg === 'number' ? row.grossWeightKg : (parseFloat(String(row.grossWeightKg || '')) || 0);
                  const pNet = typeof row.netWeightKg === 'number' ? row.netWeightKg : (parseFloat(String(row.netWeightKg || '')) || 0);
                  const palletTare = pGross > 0 && pNet > 0 && pGross >= pNet ? toExactWeight(pGross - pNet) : 0;

                  const priorPallets = getOpenPalletsForInvoice(row.priorInvoiceNo);
                  const targetSf = priorPallets.find(
                    (sf) => String(sf.palletNumber).trim() === String(row.priorShortfallPalletNumber).trim()
                  );
                  const maxFill = targetSf
                    ? targetSf.remainingShortfallUnits ?? targetSf.shortfallUnits
                    : 9999;

                  // Check if this pallet in the editing entry has an attached shortfill (received recovery from another inward)
                  const linkedShortfall = editingEntry?.shortfalls?.find(
                    (s) => String(s.palletNumber).trim() === String(row.palletNumber).trim()
                  );
                  const attachedFills = linkedShortfall?.linkedShortFills || [];
                  const hasAttachedFills = attachedFills.length > 0;
                  const totalAttachedUnits = attachedFills.reduce((sum, f) => sum + (f.unitsFilled || 0), 0);

                  // Check if this pallet was received as a shortfill supply for another invoice
                  const supplierShortFills = editingEntry
                    ? getSuppliedShortFillsForInvoice(editingEntry, allPriorInvoices).filter(
                        (s) => String(s.palletNumber).trim() === String(row.palletNumber).trim() ||
                               String(s.arrivedPalletNumber).trim() === String(row.palletNumber).trim()
                      )
                    : [];

                  const comparisonMatch = comparisonRowByCleanPallet.get(cleanPalletNumber(row.palletNumber).toUpperCase());
                  const finalMissingQty = comparisonMatch?.missingQty || 0;
                  const showFinalShortfallPill = Boolean(hasClosedComparison && finalInvoiceData && finalMissingQty > 0);

                  return (
                    <div
                      key={row.id}
                      className="p-3.5 rounded-xl border border-divider bg-surface shadow-xs transition-all text-xs space-y-3"
                    >
                      {/* Shortfill Recovery Indicator Banner (when editing an inward that received a shortfill) */}
                      {hasAttachedFills && (
                        <div className="px-3 py-2 rounded-lg bg-purple-100/70 border border-purple-200 text-purple-950 text-xs flex flex-wrap items-center justify-between gap-2 shadow-2xs">
                          <div className="flex items-center space-x-1.5 font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5 text-purple-600 shrink-0" />
                            <span>
                              <strong>Shortfill Attached:</strong> +{totalAttachedUnits} Units recovered via Inward{' '}
                              <strong>{attachedFills.map((f) => `#${f.shortFillInvoiceNo}`).join(', ')}</strong>
                            </span>
                          </div>
                          <span className="text-[10px] px-2 py-0.5 rounded font-bold uppercase bg-purple-200 text-purple-900 font-mono">
                            {linkedShortfall?.remainingShortfallUnits === 0 ? 'Shortfall 100% Fulfilled' : `${linkedShortfall?.remainingShortfallUnits} Units Still Pending`}
                          </span>
                        </div>
                      )}

                      {/* Shortfill Supplier Banners (when this pallet was inwarded to supply another invoice's shortfall) */}
                      {supplierShortFills.map((supplierShortFill, sIdx) => (
                        <div key={sIdx} className="px-3 py-2 rounded-lg bg-blue-100/70 border border-blue-200 text-blue-950 text-xs flex flex-wrap items-center justify-between gap-2 shadow-2xs">
                          <div className="flex items-center space-x-1.5 font-medium">
                            <Boxes className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                            <span>
                              <strong>Shortfill Supplier:</strong> Supplies {supplierShortFill.unitsFilled} Units to Inward{' '}
                              <strong>#{supplierShortFill.priorShortfallInvoiceNo}</strong> (Target PLT #{supplierShortFill.palletNumber})
                              {(supplierShortFill.filledDate || supplierShortFill.date) && (
                                <span className="text-blue-800 font-normal ml-1">on {supplierShortFill.filledDate || supplierShortFill.date}</span>
                              )}
                            </span>
                          </div>
                          <span className="text-[10px] px-2 py-0.5 rounded font-bold uppercase bg-blue-200 text-blue-900 font-mono">
                            Earmarked Recovery Stock
                          </span>
                        </div>
                      ))}

                      {/* ROW TOP HEADER: Pallet No, Model, Billed Units, Net kg, Gross kg, Pallet Wt, Status, Delete */}
                      <div
                        className="grid grid-cols-12 gap-2.5 items-center relative"
                        data-trucking-popover-area={openTruckingRowId === row.id ? 'true' : undefined}
                      >
                        <div className="col-span-12 sm:col-span-1 text-content-muted font-mono font-medium text-[11px] flex flex-col justify-center gap-1">
                          <div className="flex items-center gap-1.5">
                            <span>#{idx + 1}</span>
                            <button
                              type="button"
                              onClick={(e) => {
                                setSyncPromptRowId(null);
                                const rect = e.currentTarget.getBoundingClientRect();
                                const shouldFlipUp = rect.bottom + 300 > window.innerHeight && rect.top > 280;
                                setFlipTruckingPopoverUp(shouldFlipUp);
                                setOpenTruckingRowId((prev) => (prev === row.id ? null : row.id));
                              }}
                              title="Trucking & Carting Details for this pallet"
                              className={`relative p-1 rounded-md border transition-colors ${(() => {
                                if (openTruckingRowId === row.id) {
                                  return 'bg-brand-primary text-white border-brand-primary shadow-xs';
                                }
                                const effTruckDate = (row.truckReportingDate !== undefined ? row.truckReportingDate : truckReportingDate).trim();
                                const effCartDate = (row.cartingInDate !== undefined ? row.cartingInDate : cartingInDate).trim();
                                const effVehNo = (row.vehicleNo !== undefined ? row.vehicleNo : vehicleNo).trim();
                                const effSlipNo = (row.cartingSlipNo !== undefined ? row.cartingSlipNo : cartingSlipNo).trim();
                                const isFilledFully = Boolean(effTruckDate && effCartDate && effVehNo && effSlipNo);
                                return isFilledFully
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-300 hover:bg-emerald-100'
                                  : 'bg-amber-50 text-amber-600 border-amber-300 hover:bg-amber-100';
                              })()}`}
                            >
                              <Truck className="w-3.5 h-3.5" />
                            </button>
                          </div>
                          {hasAttachedFills && (
                            <span className="text-[8px] font-bold uppercase px-1 py-0.2 rounded bg-purple-100 text-purple-800 font-mono tracking-tight mt-0.5 w-fit" title="Shortfill Attached">
                              +SF
                            </span>
                          )}
                          {supplierShortFills.length > 0 && (
                            <span className="text-[8px] font-bold uppercase px-1 py-0.2 rounded bg-blue-100 text-blue-800 font-mono tracking-tight mt-0.5 w-fit" title="Supplies Shortfill">
                              SUPPLY
                            </span>
                          )}
                        </div>

                        {openTruckingRowId === row.id && (
                          <div
                            className={`absolute left-0 ${
                              flipTruckingPopoverUp ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
                            } z-40 w-[330px] sm:w-[440px] bg-surface border border-divider rounded-xl shadow-2xl p-3.5 space-y-3`}
                          >
                            <div className="flex items-center justify-between pb-2 border-b border-divider/70">
                              <div className="flex items-center gap-2">
                                <div className="p-1.5 rounded-lg bg-brand-primary/10 text-brand-primary">
                                  <Truck className="w-3.5 h-3.5" />
                                </div>
                                <div>
                                  <h4 className="text-xs font-bold text-content-primary">
                                    Trucking &amp; Carting Details
                                  </h4>
                                  <p className="text-[10px] text-content-muted font-mono">
                                    Pallet #{row.palletNumber || idx + 1}
                                  </p>
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => {
                                  setOpenTruckingRowId(null);
                                  setSyncPromptRowId(null);
                                }}
                                className="p-1 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary transition-colors"
                                title="Close"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                              <div>
                                <label className="block text-[10px] text-content-secondary font-medium mb-1">
                                  Truck Reporting Date
                                </label>
                                <DateInput
                                  value={row.truckReportingDate !== undefined ? row.truckReportingDate : truckReportingDate}
                                  onChange={(val) =>
                                    handleUpdatePalletRow(row.id, {
                                      truckReportingDate: val,
                                      truckingDirty: true,
                                      truckingSaved: false
                                    })
                                  }
                                />
                              </div>

                              <div>
                                <label className="block text-[10px] text-content-secondary font-medium mb-1">
                                  Carting In Date
                                </label>
                                <DateInput
                                  value={row.cartingInDate !== undefined ? row.cartingInDate : cartingInDate}
                                  onChange={(val) =>
                                    handleUpdatePalletRow(row.id, {
                                      cartingInDate: val,
                                      truckingDirty: true,
                                      truckingSaved: false
                                    })
                                  }
                                />
                              </div>

                              <div>
                                <label className="block text-[10px] text-content-secondary font-medium mb-1">
                                  Vehicle / Truck No.
                                </label>
                                <input
                                  type="text"
                                  value={row.vehicleNo !== undefined ? row.vehicleNo : vehicleNo}
                                  placeholder="e.g. MH 04 AB 1234"
                                  onChange={(e) =>
                                    handleUpdatePalletRow(row.id, {
                                      vehicleNo: e.target.value.toUpperCase(),
                                      truckingDirty: true,
                                      truckingSaved: false
                                    })
                                  }
                                  className="w-full px-2.5 py-1.5 rounded-lg bg-surface-secondary/50 border border-divider focus:border-brand-primary text-content-primary font-mono uppercase outline-none transition-colors text-xs"
                                />
                              </div>

                              <div>
                                <label className="block text-[10px] text-content-secondary font-medium mb-1">
                                  Carting Slip / Gate Pass
                                </label>
                                <input
                                  type="text"
                                  value={row.cartingSlipNo !== undefined ? row.cartingSlipNo : cartingSlipNo}
                                  placeholder="Slip / Gate Pass No."
                                  onChange={(e) =>
                                    handleUpdatePalletRow(row.id, {
                                      cartingSlipNo: e.target.value,
                                      truckingDirty: true,
                                      truckingSaved: false
                                    })
                                  }
                                  className="w-full px-2.5 py-1.5 rounded-lg bg-surface-secondary/50 border border-divider focus:border-brand-primary text-content-primary outline-none transition-colors text-xs"
                                />
                              </div>

                              <div className="sm:col-span-2">
                                <label className="block text-[10px] text-content-secondary font-medium mb-1">
                                  Remarks / Notes
                                </label>
                                <input
                                  type="text"
                                  value={row.remarks !== undefined ? row.remarks : remarks}
                                  placeholder="Optional haulier or gate-in remarks"
                                  onChange={(e) =>
                                    handleUpdatePalletRow(row.id, {
                                      remarks: e.target.value,
                                      truckingDirty: true,
                                      truckingSaved: false
                                    })
                                  }
                                  className="w-full px-2.5 py-1.5 rounded-lg bg-surface-secondary/50 border border-divider focus:border-brand-primary text-content-primary outline-none transition-colors text-xs"
                                />
                              </div>
                            </div>

                            {syncPromptRowId === row.id && (
                              <div className="p-2.5 rounded-lg bg-indigo-50/80 border border-indigo-200 space-y-2">
                                <p className="text-[11px] font-semibold text-indigo-950">
                                  Apply this pallet&apos;s trucking details to:
                                </p>
                                <div className="flex flex-wrap items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => handleSyncPalletTrucking(row, 'CURRENT_INVOICE')}
                                    className="px-2.5 py-1 rounded-md bg-white hover:bg-indigo-100 text-indigo-800 border border-indigo-300 text-[11px] font-semibold transition-colors"
                                  >
                                    All Pallets in This Invoice
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleSyncPalletTrucking(row, 'ALL_INVOICES')}
                                    className="px-2.5 py-1 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-semibold transition-colors"
                                  >
                                    All Pallets Across All Invoices
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setSyncPromptRowId(null)}
                                    className="ml-auto text-[10px] text-content-muted hover:text-content-primary font-medium"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            )}

                            <div className="flex items-center justify-between pt-2 border-t border-divider/70">
                              <button
                                type="button"
                                onClick={() =>
                                  setSyncPromptRowId((prev) => (prev === row.id ? null : row.id))
                                }
                                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-divider bg-surface-secondary hover:border-indigo-400 hover:text-indigo-700 text-content-primary text-[11px] font-semibold transition-colors"
                              >
                                <RefreshCw className="w-3 h-3" />
                                <span>Sync</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => {
                                  const nextTruckDate = row.truckReportingDate !== undefined ? row.truckReportingDate : truckReportingDate;
                                  const nextCartDate = row.cartingInDate !== undefined ? row.cartingInDate : cartingInDate;
                                  const nextVeh = row.vehicleNo !== undefined ? row.vehicleNo : vehicleNo;
                                  const nextSlip = row.cartingSlipNo !== undefined ? row.cartingSlipNo : cartingSlipNo;
                                  const nextRem = row.remarks !== undefined ? row.remarks : remarks;
                                  handleUpdatePalletRow(row.id, {
                                    truckReportingDate: nextTruckDate,
                                    cartingInDate: nextCartDate,
                                    vehicleNo: nextVeh,
                                    cartingSlipNo: nextSlip,
                                    remarks: nextRem,
                                    truckingDirty: false,
                                    truckingSaved: true
                                  });
                                  logAppActivity({
                                    category: 'WAREHOUSE',
                                    action: 'Saved Pallet Trucking Details',
                                    summary: `Updated trucking for Inv #${customInvoiceNo || editingEntry?.customInvoiceNo || '—'} PLT #${row.palletNumber} (${nextVeh || 'No Truck'} • Carting: ${nextCartDate || '—'})`,
                                    invoiceNo: customInvoiceNo || editingEntry?.customInvoiceNo,
                                    customer: customer || editingEntry?.customer,
                                    details: {
                                      palletNumber: row.palletNumber,
                                      vehicleNo: nextVeh || '',
                                      cartingInDate: nextCartDate || '',
                                      truckReportingDate: nextTruckDate || '',
                                      cartingSlipNo: nextSlip || ''
                                    }
                                  });
                                }}
                                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold transition-all ${
                                  row.truckingDirty
                                    ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs'
                                    : row.truckingSaved
                                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                    : 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs'
                                }`}
                              >
                                <Check className="w-3.5 h-3.5" />
                                <span>{row.truckingDirty ? 'Save' : row.truckingSaved ? 'Saved' : 'Save'}</span>
                              </button>
                            </div>
                          </div>
                        )}

                        {/* Pallet No */}
                        <div className="col-span-6 sm:col-span-2">
                          {(() => {
                            const isMissingPalletNo =
                              !row.palletNumber.trim() ||
                              row.palletNumber.trim().toUpperCase() === 'NULL';
                            return (
                              <>
                                <div className="flex items-center justify-between gap-1 mb-0.5">
                                  <label className="block text-[10px] text-content-secondary font-medium">
                                    Pallet No. <span className="text-red-500">*</span>
                                  </label>
                                  {isMissingPalletNo && (
                                    <span className="px-1.5 py-0.2 rounded bg-rose-100 text-rose-700 border border-rose-300 text-[9px] font-bold uppercase tracking-tight">
                                      Missing Pallet No.
                                    </span>
                                  )}
                                </div>
                                <div className="relative flex items-center">
                                  <input
                                    ref={(el) => {
                                      palletInputRefs.current[row.id] = el;
                                    }}
                                    type="text"
                                    required
                                    value={row.palletNumber}
                                    onChange={(e) =>
                                      handleUpdatePalletRow(row.id, { palletNumber: e.target.value })
                                    }
                                    className={`w-full px-2.5 py-1.5 rounded-lg border font-mono outline-none transition-colors ${
                                      isMissingPalletNo
                                        ? 'pr-8 bg-rose-50/70 border-rose-400 text-rose-600 font-bold focus:border-rose-500'
                                        : 'bg-surface border-divider text-content-primary focus:border-brand-primary'
                                    }`}
                                  />
                                  {isMissingPalletNo && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        handleUpdatePalletRow(row.id, { palletNumber: '' });
                                        setTimeout(() => {
                                          palletInputRefs.current[row.id]?.focus();
                                        }, 0);
                                      }}
                                      title="Add pallet number manually"
                                      className="absolute right-1.5 p-1 rounded-md bg-rose-600 hover:bg-rose-700 text-white transition-colors cursor-pointer"
                                    >
                                      <Plus className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                              </>
                            );
                          })()}
                        </div>

                        {/* Model */}
                        <div className="col-span-6 sm:col-span-2">
                          <label className="block text-[10px] text-content-secondary font-medium mb-0.5">
                            Model
                          </label>
                          <input
                            type="text"
                            value={row.model}
                            onChange={(e) =>
                              handleUpdatePalletRow(row.id, { model: e.target.value })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-divider text-content-primary font-mono text-xs outline-none focus:border-brand-primary"
                          />
                        </div>

                        {/* Billed Units */}
                        <div className="col-span-4 sm:col-span-1">
                          <label className="block text-[10px] text-content-secondary font-medium mb-0.5">
                            Billed <span className="text-red-500">*</span>
                          </label>
                          <input
                            type="number"
                            min="1"
                            step="1"
                            required
                            value={row.billedUnits}
                            onChange={(e) => {
                              const val =
                                e.target.value === ''
                                  ? ''
                                  : Math.max(1, parseInt(e.target.value, 10) || 1);
                              const updates: Partial<InwardPalletRow> = {
                                billedUnits: val,
                                ...(row.isFullMissing ? { shortfallUnits: val } : {})
                              };
                              const baseU = row.baseBilledUnits || (typeof row.billedUnits === 'number' ? row.billedUnits : 0);
                              const baseG = row.baseGrossWeightKg ?? row.grossWeightKg;
                              const baseN = row.baseNetWeightKg ?? row.netWeightKg;
                              if (typeof val === 'number' && val > 0 && baseU > 0 && ((baseG || 0) > 0 || (baseN || 0) > 0)) {
                                if (!row.baseBilledUnits) {
                                  updates.baseBilledUnits = baseU;
                                  updates.baseGrossWeightKg = baseG;
                                  updates.baseNetWeightKg = baseN;
                                }
                                const scaled = scalePalletWeightsKeepingTare(baseG, baseN, baseU, val);
                                updates.grossWeightKg = scaled.grossWeightKg;
                                updates.netWeightKg = scaled.netWeightKg;
                              }
                              handleUpdatePalletRow(row.id, updates);
                            }}
                            onWheel={(e) => e.currentTarget.blur()}
                            className="w-full px-2 py-1.5 rounded-lg bg-surface border border-divider text-content-primary font-mono font-bold outline-none focus:border-brand-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          />
                        </div>

                        {/* Net Weight (kg) */}
                        <div className="col-span-4 sm:col-span-1">
                          <label className="block text-[10px] text-content-secondary font-medium mb-0.5" title="Net Weight of batteries on this pallet in kg">
                            Net kg
                          </label>
                          <input
                            type="number"
                            step="any"
                            min="0"
                            value={row.netWeightKg !== undefined ? row.netWeightKg : ''}
                            onChange={(e) => {
                              const val = e.target.value === '' ? undefined : (parseFloat(e.target.value) || 0);
                              handleUpdatePalletRow(row.id, {
                                netWeightKg: val,
                                baseNetWeightKg: val,
                                baseBilledUnits: typeof row.billedUnits === 'number' ? row.billedUnits : row.baseBilledUnits
                              });
                            }}
                            onWheel={(e) => e.currentTarget.blur()}
                            className="w-full px-2 py-1.5 rounded-lg bg-surface border border-divider text-content-primary font-mono text-xs outline-none focus:border-brand-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          />
                        </div>

                        {/* Gross Weight (kg) */}
                        <div className="col-span-4 sm:col-span-1">
                          <label className="block text-[10px] text-content-secondary font-medium mb-0.5" title="Gross Weight of this pallet including wooden pallet/dunnage in kg">
                            Gross kg
                          </label>
                          <input
                            type="number"
                            step="any"
                            min="0"
                            value={row.grossWeightKg !== undefined ? row.grossWeightKg : ''}
                            onChange={(e) => {
                              const val = e.target.value === '' ? undefined : (parseFloat(e.target.value) || 0);
                              handleUpdatePalletRow(row.id, {
                                grossWeightKg: val,
                                baseGrossWeightKg: val,
                                baseBilledUnits: typeof row.billedUnits === 'number' ? row.billedUnits : row.baseBilledUnits
                              });
                            }}
                            onWheel={(e) => e.currentTarget.blur()}
                            className="w-full px-2 py-1.5 rounded-lg bg-surface border border-divider text-content-primary font-mono text-xs font-semibold outline-none focus:border-brand-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          />
                        </div>

                        {/* Palette Weight = Gross - Net */}
                        <div className="col-span-4 sm:col-span-1">
                          <label className="block text-[10px] text-content-secondary font-medium mb-0.5" title="Palette Weight (Tare Wood) = Gross Weight - Net Weight">
                            Pallet Wt
                          </label>
                          <div
                            className="h-[34px] px-2 rounded-lg border border-divider bg-surface text-content-primary flex items-center justify-center font-mono font-medium text-xs truncate"
                            title={`Palette Weight (Tare Wood) = Gross (${pGross} kg) - Net (${pNet} kg) = ${palletTare} kg`}
                          >
                            {palletTare > 0 ? `${palletTare} kg` : '—'}
                          </div>
                        </div>

                        {/* Receipt Status + Final Comparison Yellow Shortfall Pill */}
                        <div className="col-span-6 sm:col-span-2">
                          <label className="block text-[10px] text-content-secondary font-medium mb-0.5">
                            Receipt Status <span className="text-red-500">*</span>
                          </label>
                          <div className="flex items-center gap-1.5">
                            <select
                              value={row.receiptStatus}
                              onChange={(e) => {
                                const val = e.target.value as PalletRowReceiptStatus;
                                const updates: Partial<InwardPalletRow> = { receiptStatus: val };
                                if (val === 'PARTIALLY_RECEIVED' || val === 'SHORTFALL' || val === 'SHORTFILL') {
                                  updates.isSaved = false;
                                }
                                if (val === 'SHORTFALL' && finalMissingQty > 0) {
                                  const fullMiss = finalMissingQty >= bUnits;
                                  updates.isFullMissing = fullMiss;
                                  updates.shortfallUnits = fullMiss ? bUnits : finalMissingQty;
                                }
                                handleUpdatePalletRow(row.id, updates);
                              }}
                              className={`min-w-0 flex-1 px-2.5 py-1.5 rounded-lg font-semibold outline-none cursor-pointer border text-xs text-black transition-colors ${
                                row.receiptStatus === 'RECEIVED'
                                  ? 'bg-emerald-200 border-emerald-400'
                                  : row.receiptStatus === 'PARTIALLY_RECEIVED'
                                  ? 'bg-orange-200 border-orange-400'
                                  : row.receiptStatus === 'NOT_RECEIVED'
                                  ? 'bg-red-200 border-red-400'
                                  : row.receiptStatus === 'SHORTFALL'
                                  ? 'bg-yellow-200 border-yellow-400'
                                  : 'bg-blue-200 border-blue-400'
                              }`}
                            >
                              <option value="RECEIVED" className="bg-white text-black font-medium">Received (Full Physical)</option>
                              <option value="PARTIALLY_RECEIVED" className="bg-white text-black font-medium">Partially Received (Split Intake)</option>
                              <option value="NOT_RECEIVED" className="bg-white text-black font-medium">Not Received (Arriving Later)</option>
                              {(isFinalInvoiceAvailable || (Boolean(editingEntry) && row.receiptStatus === 'SHORTFALL')) && (
                                <option value="SHORTFALL" className="bg-white text-black font-medium">Shortfall (Missing / Partial)</option>
                              )}
                              <option value="SHORTFILL" className="bg-white text-black font-medium">Shortfill (Reconcile Prior)</option>
                            </select>
                            {showFinalShortfallPill && (
                              <span
                                className="inline-flex items-center px-2 py-1 rounded-lg text-[10px] font-bold bg-yellow-200 border border-yellow-400 text-yellow-950 whitespace-nowrap shrink-0 shadow-2xs"
                                title={`Final Invoice has ${finalMissingQty} fewer units vs Carting Invoice (select Shortfall before proceeding)`}
                              >
                                Shortfall (-{finalMissingQty}u)
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Action: Transfer & Delete */}
                        <div className="col-span-2 sm:col-span-1 text-right flex items-center justify-end space-x-1">
                          <button
                            type="button"
                            onClick={() => handleOpenTransferModal(row)}
                            className="p-1.5 rounded-md text-brand-primary hover:bg-brand-primary/10 transition-colors cursor-pointer"
                            title="Transfer pallet units to another pallet and discard this pallet"
                          >
                            <ArrowRightLeft className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemovePalletRow(row.id)}
                            className="p-1.5 text-content-muted hover:text-red-600 transition-colors cursor-pointer"
                            title="Remove pallet row"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* STATUS-SPECIFIC SUB-CARD */}

                      {/* 1. RECEIVED FULL */}
                      {row.receiptStatus === 'RECEIVED' && (
                        <div className="space-y-2">
                          <div className="px-3 py-2 rounded-lg bg-surface border border-emerald-200 dark:border-emerald-900/40 text-xs flex items-center justify-between shadow-2xs">
                            <span className="flex items-center space-x-1.5 text-content-primary">
                              <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                              <span>
                                Full Physical Receipt: <strong className="font-semibold">{bUnits} units</strong> entering active floor inventory.
                              </span>
                            </span>
                            <span className="font-mono text-content-secondary font-medium">0 missing</span>
                          </div>

                          {row.partialReceipts && row.partialReceipts.length > 0 && (
                            <div className="p-2.5 rounded-lg bg-surface-secondary/40 border border-divider space-y-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[10px] font-medium text-content-secondary uppercase tracking-wider block">
                                  Recorded Intake &amp; Trucking Logs ({row.partialReceipts.length}):
                                </span>
                                {!isReadOnly && (
                                  <button
                                    type="button"
                                    onClick={() => handleSaveIntakeLogsForRow(row)}
                                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${
                                      intakeLogsDirtyByRow[row.id]
                                        ? 'bg-blue-600 hover:bg-blue-700 text-white shadow-2xs'
                                        : intakeLogsSavedByRow[row.id]
                                        ? 'bg-emerald-600 text-white'
                                        : 'bg-blue-600 hover:bg-blue-700 text-white shadow-2xs'
                                    }`}
                                  >
                                    {!intakeLogsDirtyByRow[row.id] && intakeLogsSavedByRow[row.id] ? (
                                      <>
                                        <Check className="w-3 h-3" />
                                        <span>Saved</span>
                                      </>
                                    ) : (
                                      <>
                                        <Save className="w-3 h-3" />
                                        <span>Save</span>
                                      </>
                                    )}
                                  </button>
                                )}
                              </div>
                              <div className="border border-divider rounded-lg overflow-hidden bg-surface">
                                <table className="w-full text-[11px] font-mono">
                                  <thead className="bg-surface-secondary text-content-secondary text-[10px]">
                                    <tr>
                                      <th className="py-1 px-2 text-left">#</th>
                                      <th className="py-1 px-2 text-left">Date of Arrival</th>
                                      <th className="py-1 px-2 text-left">Carting Date</th>
                                      <th className="py-1 px-2 text-left">Truck / Vehicle No.</th>
                                      <th className="py-1 px-2 text-right">Units Received</th>
                                      {!isReadOnly && <th className="py-1 px-2 text-right">Action</th>}
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-divider">
                                    {row.partialReceipts.map((log, lIdx) => {
                                      const updateLog = (patch: Partial<PartialReceiptLog>) => {
                                        const nextLogs = (row.partialReceipts || []).map((item, idx) =>
                                          idx === lIdx ? { ...item, ...patch } : item
                                        );
                                        setIntakeLogsDirtyByRow((prev) => ({ ...prev, [row.id]: true }));
                                        setIntakeLogsSavedByRow((prev) => ({ ...prev, [row.id]: false }));
                                        handleUpdatePalletRow(row.id, { partialReceipts: nextLogs });
                                      };
                                      return (
                                        <tr key={log.id}>
                                          <td className="py-1 px-2 text-content-muted">{lIdx + 1}</td>
                                          <td className="py-1 px-2">
                                            {isReadOnly ? (
                                              <span className="font-medium text-content-primary">{log.arrivalDate || '—'}</span>
                                            ) : (
                                              <DateInput
                                                value={log.arrivalDate || ''}
                                                onChange={(d) => updateLog({ arrivalDate: d })}
                                              />
                                            )}
                                          </td>
                                          <td className="py-1 px-2">
                                            {isReadOnly ? (
                                              <span className="text-content-secondary">{log.cartingDate || '—'}</span>
                                            ) : (
                                              <DateInput
                                                value={log.cartingDate || ''}
                                                onChange={(d) => updateLog({ cartingDate: d })}
                                              />
                                            )}
                                          </td>
                                          <td className="py-1 px-2">
                                            {isReadOnly ? (
                                              <span className="text-content-secondary">{log.vehicleNo || '—'}</span>
                                            ) : (
                                              <input
                                                type="text"
                                                value={log.vehicleNo || ''}
                                                placeholder="Vehicle No."
                                                onChange={(e) => updateLog({ vehicleNo: e.target.value.toUpperCase() })}
                                                className="w-full px-2 py-1 rounded border border-divider bg-surface text-content-primary uppercase text-[11px] font-mono outline-none focus:border-brand-primary"
                                              />
                                            )}
                                          </td>
                                          <td className="py-1 px-2 text-right font-semibold text-emerald-600">
                                            +{log.unitsReceived} u
                                          </td>
                                          {!isReadOnly && (
                                            <td className="py-1 px-2 text-right">
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  const updatedLogs = (row.partialReceipts || []).filter((_, idx) => idx !== lIdx);
                                                  setIntakeLogsDirtyByRow((prev) => ({ ...prev, [row.id]: true }));
                                                  setIntakeLogsSavedByRow((prev) => ({ ...prev, [row.id]: false }));
                                                  handleUpdatePalletRow(row.id, { partialReceipts: updatedLogs });
                                                }}
                                                className="text-red-500 hover:text-red-700 p-0.5 cursor-pointer"
                                                title="Remove this intake log"
                                              >
                                                <Trash2 className="w-3 h-3 inline" />
                                              </button>
                                            </td>
                                          )}
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {/* 2. NOT RECEIVED (ARRIVING LATER) */}
                      {row.receiptStatus === 'NOT_RECEIVED' && (
                        <div className="px-3 py-2 rounded-lg bg-surface border border-divider text-xs flex items-center justify-between shadow-2xs">
                          <span className="flex items-center space-x-1.5 text-content-primary">
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                            <span>
                              <strong className="font-semibold">Not Received Yet:</strong> Pallet arriving in a future shipment • <span className="text-content-secondary">0 units on floor now • {bUnits} units pending arrival.</span>
                            </span>
                          </span>
                          <span className="font-mono font-medium text-amber-700 dark:text-amber-400 bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 rounded text-[10px]">
                            PENDING INWARD
                          </span>
                        </div>
                      )}

                      {/* 3. PARTIALLY RECEIVED (SPLIT INTAKE) */}
                      {row.receiptStatus === 'PARTIALLY_RECEIVED' && (() => {
                        const pastReceipts = row.partialReceipts || [];
                        const pastTotalUnits = pastReceipts.reduce((s, r) => s + (r.unitsReceived || 0), 0);
                        const remainingBeforeBatch = Math.max(0, bUnits - pastTotalUnits);
                        const totalLandedUnits = pastReceipts.length > 0 ? pastTotalUnits : (typeof row.currentReceivedUnits === 'number' ? row.currentReceivedUnits : 0);
                        const pendingUnits = Math.max(0, bUnits - totalLandedUnits);

                        return (
                          <>
                            {/* When Pallet is Saved: Show Clean Info Banner */}
                            {row.isSaved ? (
                              <div className="px-3 py-2 rounded-lg bg-surface border border-indigo-200 dark:border-indigo-900/40 text-xs flex items-center justify-between shadow-2xs">
                                <span className="flex items-center space-x-2 text-content-primary">
                                  <Boxes className="w-4 h-4 text-indigo-500 shrink-0" />
                                  <span>
                                    <strong className="font-semibold text-content-primary">Partially Received Pallet:</strong> {totalLandedUnits} units landed ({pastReceipts.length} {pastReceipts.length === 1 ? 'batch' : 'batches'}) • <span className="text-content-secondary">{pendingUnits} units pending in future deliveries.</span>
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  onClick={() => handleUpdatePalletRow(row.id, { isSaved: false })}
                                  className="text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 font-medium flex items-center space-x-1 cursor-pointer ml-2 shrink-0 underline text-[11px]"
                                  title="Edit partial intake logs"
                                >
                                  <Pencil className="w-3 h-3" />
                                  <span>Edit Pallet</span>
                                </button>
                              </div>
                            ) : (
                              <div className="p-3 rounded-lg bg-surface-secondary/40 border border-divider space-y-2.5">
                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                  <span className="text-xs font-medium text-content-primary flex items-center space-x-1.5">
                                    <Boxes className="w-4 h-4 text-indigo-500 shrink-0" />
                                    <span>Partially Received Pallet (Split Intake Across Trucks / Dates)</span>
                                  </span>
                                  <div className="text-[11px] font-mono flex items-center space-x-2">
                                    <span className="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 font-medium border border-emerald-500/20">
                                      Landed: {totalLandedUnits} u
                                    </span>
                                    <span className={`px-2 py-0.5 rounded font-medium border ${pendingUnits > 0 ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/20' : 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20'}`}>
                                      {pendingUnits > 0 ? `Pending: ${pendingUnits} u` : 'Fully Landed'}
                                    </span>
                                  </div>
                                </div>

                                {/* Intake Controls (Arrival Date, Carting Date, Truck/Vehicle No., Qty & Action) */}
                                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end pt-1 bg-surface p-2.5 rounded-lg border border-divider">
                                  <div className="sm:col-span-2">
                                    <label className="block text-[10px] text-content-secondary font-medium mb-1 truncate" title="Batch Arrival Date">
                                      Batch Arrival Date
                                    </label>
                                    <DateInput
                                      value={row.currentArrivalDate || row.cartingInDate || cartingInDate || ''}
                                      onChange={(d) => handleUpdatePalletRow(row.id, { currentArrivalDate: d })}
                                    />
                                  </div>

                                  <div className="sm:col-span-3">
                                    <label className="block text-[10px] text-content-secondary font-medium mb-1 truncate" title="Batch Carting Date">
                                      Batch Carting Date
                                    </label>
                                    <DateInput
                                      value={row.currentCartingDate !== undefined ? row.currentCartingDate : (row.cartingInDate || cartingInDate || '')}
                                      onChange={(d) => handleUpdatePalletRow(row.id, { currentCartingDate: d })}
                                      placeholder="DD/MM/YYYY"
                                    />
                                  </div>

                                  <div className="sm:col-span-2">
                                    <label className="block text-[10px] text-content-secondary font-medium mb-1 truncate" title="Batch Truck / Vehicle No.">
                                      Batch Truck No.
                                    </label>
                                    <input
                                      type="text"
                                      data-testid={`intake-vehicle-input-${row.palletNumber}`}
                                      value={row.currentVehicleNo !== undefined ? row.currentVehicleNo : (row.vehicleNo || vehicleNo)}
                                      placeholder="e.g. MH 04 5238"
                                      onChange={(e) => handleUpdatePalletRow(row.id, { currentVehicleNo: e.target.value.toUpperCase() })}
                                      className="w-full px-2.5 py-2 rounded-lg border font-mono font-medium bg-surface border-divider text-content-primary uppercase outline-none focus:border-brand-primary text-xs"
                                    />
                                  </div>

                                  <div className="sm:col-span-2">
                                    <label className="block text-[10px] text-content-secondary font-medium mb-1 truncate" title="Quantity Received (Units)">
                                      Qty (Units)
                                    </label>
                                    <input
                                      type="number"
                                      min="1"
                                      max={remainingBeforeBatch > 0 ? remainingBeforeBatch : bUnits}
                                      step="1"
                                      value={row.currentReceivedUnits !== undefined ? row.currentReceivedUnits : ''}
                                      placeholder={remainingBeforeBatch > 0 ? `Max ${remainingBeforeBatch}` : 'Units'}
                                      onChange={(e) => {
                                        const val = e.target.value === '' ? '' : Math.max(1, parseInt(e.target.value, 10) || 1);
                                        handleUpdatePalletRow(row.id, { currentReceivedUnits: val });
                                      }}
                                      onWheel={(e) => e.currentTarget.blur()}
                                      className="w-full px-2.5 py-2 rounded-lg border font-mono font-medium bg-surface border-divider text-content-primary outline-none focus:border-brand-primary text-xs"
                                    />
                                  </div>

                                  <div className="sm:col-span-3 flex items-center justify-end">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const val = typeof row.currentReceivedUnits === 'number' ? row.currentReceivedUnits : 0;
                                        if (val <= 0) {
                                          setErrorMsg(`Pallet ${row.palletNumber}: Please enter Quantity Received greater than 0.`);
                                          return;
                                        }
                                        if (bUnits > 0 && val > remainingBeforeBatch) {
                                          setErrorMsg(`Pallet ${row.palletNumber}: Received units (${val}) cannot exceed remaining pending ${remainingBeforeBatch} units.`);
                                          return;
                                        }
                                        const arrDate = row.currentArrivalDate || cartingInDate || formatToDDMMYYYY(new Date());
                                        const rowCartDate = (row.currentCartingDate !== undefined ? row.currentCartingDate : cartingInDate).trim();
                                        const rowVehNo = (row.currentVehicleNo !== undefined ? row.currentVehicleNo : vehicleNo).trim().toUpperCase();
                                        const newLog: PartialReceiptLog = {
                                          id: `pr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
                                          arrivalDate: arrDate,
                                          unitsReceived: val,
                                          ...(rowCartDate ? { cartingDate: rowCartDate } : {}),
                                          ...(rowVehNo ? { vehicleNo: rowVehNo } : {}),
                                          recordedAt: new Date().toISOString()
                                        };
                                        const updatedLogs = [...pastReceipts, newLog];
                                        const newTotalLanded = updatedLogs.reduce((s, l) => s + (l.unitsReceived || 0), 0);
                                        const isNowFullyReceived = bUnits > 0 && newTotalLanded >= bUnits;

                                        handleUpdatePalletRow(row.id, {
                                          partialReceipts: updatedLogs,
                                          currentReceivedUnits: '',
                                          currentCartingDate: undefined,
                                          currentVehicleNo: undefined,
                                          isSaved: isNowFullyReceived,
                                          ...(isNowFullyReceived ? { receiptStatus: 'RECEIVED' } : {})
                                        });
                                        setErrorMsg(null);
                                      }}
                                      className="w-full px-3 py-2 rounded-lg bg-brand-primary hover:bg-brand-primary/90 text-white font-medium text-xs flex items-center justify-center space-x-1 shadow-xs cursor-pointer transition-colors whitespace-nowrap"
                                    >
                                      <Plus className="w-3.5 h-3.5" />
                                      <span>Log Intake Batch</span>
                                    </button>
                                  </div>
                                </div>

                                {/* Past Intake Logs Table */}
                                {pastReceipts.length > 0 && (
                                  <div className="space-y-1.5">
                                    <span className="text-[10px] font-medium text-content-secondary uppercase tracking-wider block">
                                      Recorded Intake Logs ({pastReceipts.length}):
                                    </span>
                                    <div className="border border-divider rounded-lg overflow-hidden bg-surface">
                                      <table className="w-full text-[11px] font-mono">
                                        <thead className="bg-surface-secondary text-content-secondary text-[10px]">
                                          <tr>
                                            <th className="py-1 px-2 text-left">#</th>
                                            <th className="py-1 px-2 text-left">Date of Arrival</th>
                                            <th className="py-1 px-2 text-left">Carting Date</th>
                                            <th className="py-1 px-2 text-left">Truck / Vehicle No.</th>
                                            <th className="py-1 px-2 text-right">Units Received</th>
                                            <th className="py-1 px-2 text-right">Action</th>
                                          </tr>
                                        </thead>
                                        <tbody className="divide-y divide-divider">
                                          {pastReceipts.map((log, lIdx) => {
                                            const updateLog = (patch: Partial<PartialReceiptLog>) => {
                                              const nextLogs = pastReceipts.map((item, idx) =>
                                                idx === lIdx ? { ...item, ...patch } : item
                                              );
                                              handleUpdatePalletRow(row.id, { partialReceipts: nextLogs });
                                            };
                                            return (
                                              <tr key={log.id}>
                                                <td className="py-1 px-2 text-content-muted">{lIdx + 1}</td>
                                                <td className="py-1 px-2">
                                                  {isReadOnly ? (
                                                    <span className="font-medium text-content-primary">{log.arrivalDate}</span>
                                                  ) : (
                                                    <DateInput
                                                      value={log.arrivalDate || ''}
                                                      onChange={(d) => updateLog({ arrivalDate: d })}
                                                    />
                                                  )}
                                                </td>
                                                <td className="py-1 px-2">
                                                  {isReadOnly ? (
                                                    <span className="text-content-secondary">{log.cartingDate || '—'}</span>
                                                  ) : (
                                                    <DateInput
                                                      value={log.cartingDate || ''}
                                                      onChange={(d) => updateLog({ cartingDate: d })}
                                                    />
                                                  )}
                                                </td>
                                                <td className="py-1 px-2">
                                                  {isReadOnly ? (
                                                    <span className="text-content-secondary">{log.vehicleNo || '—'}</span>
                                                  ) : (
                                                    <input
                                                      type="text"
                                                      value={log.vehicleNo || ''}
                                                      placeholder="Vehicle No."
                                                      onChange={(e) => updateLog({ vehicleNo: e.target.value.toUpperCase() })}
                                                      className="w-full px-2 py-1 rounded border border-divider bg-surface text-content-primary uppercase text-[11px] font-mono outline-none focus:border-brand-primary"
                                                    />
                                                  )}
                                                </td>
                                                <td className="py-1 px-2 text-right font-semibold text-emerald-600">+{log.unitsReceived} u</td>
                                                <td className="py-1 px-2 text-right">
                                                  <button
                                                    type="button"
                                                    onClick={() => {
                                                      const updatedLogs = pastReceipts.filter((_, idx) => idx !== lIdx);
                                                      handleUpdatePalletRow(row.id, { partialReceipts: updatedLogs });
                                                    }}
                                                    className="text-red-500 hover:text-red-700 p-0.5 cursor-pointer"
                                                    title="Remove this intake log"
                                                  >
                                                    <Trash2 className="w-3 h-3 inline" />
                                                  </button>
                                                </td>
                                              </tr>
                                            );
                                          })}
                                        </tbody>
                                      </table>
                                    </div>
                                  </div>
                                )}

                                {/* Save Pallet Action */}
                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2 border-t border-divider">
                                  <span className="text-[11px] text-content-secondary">
                                    Review recorded logs and click Save Pallet to lock intake into inward.
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const currentInputUnits = typeof row.currentReceivedUnits === 'number' ? row.currentReceivedUnits : 0;
                                      let finalReceipts = [...pastReceipts];
                                      if (currentInputUnits > 0) {
                                        if (currentInputUnits > pendingUnits && pastReceipts.length > 0) {
                                          setErrorMsg(`Pallet ${row.palletNumber}: Received units cannot exceed remaining pending ${pendingUnits} units.`);
                                          return;
                                        }
                                        const arrDate = row.currentArrivalDate || row.cartingInDate || cartingInDate || formatToDDMMYYYY(new Date());
                                        const cDate = row.currentCartingDate !== undefined ? row.currentCartingDate : (row.cartingInDate || cartingInDate || '');
                                        const vNo = (row.currentVehicleNo !== undefined ? row.currentVehicleNo : (row.vehicleNo || vehicleNo || '')).trim().toUpperCase();
                                        finalReceipts.push({
                                          id: `pr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
                                          arrivalDate: arrDate,
                                          cartingDate: cDate || undefined,
                                          vehicleNo: vNo || undefined,
                                          unitsReceived: currentInputUnits,
                                          recordedAt: new Date().toISOString()
                                        });
                                      }
                                      if (finalReceipts.length === 0) {
                                        setErrorMsg(`Pallet ${row.palletNumber}: Please enter received units or log at least one intake batch.`);
                                        return;
                                      }
                                      const finalTotalLanded = finalReceipts.reduce((s, l) => s + (l.unitsReceived || 0), 0);
                                      const isNowFullyReceived = bUnits > 0 && finalTotalLanded >= bUnits;

                                      setErrorMsg(null);
                                      handleUpdatePalletRow(row.id, {
                                        partialReceipts: finalReceipts,
                                        currentReceivedUnits: '',
                                        isSaved: true,
                                        ...(isNowFullyReceived ? { receiptStatus: 'RECEIVED' } : {})
                                      });
                                    }}
                                    className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-medium text-xs flex items-center space-x-1.5 shadow-xs transition-colors cursor-pointer self-end sm:self-auto"
                                  >
                                    <Check className="w-3.5 h-3.5" />
                                    <span>Save Pallet</span>
                                  </button>
                                </div>
                              </div>
                            )}
                          </>
                        );
                      })()}

                      {/* 2. SHORTFALL (MISSING) */}
                      {row.receiptStatus === 'SHORTFALL' && (
                        <>
                          {/* When Pallet is Saved: Show Clean Info Banner */}
                          {row.isSaved ? (
                            <div className="px-3 py-2 rounded-lg bg-surface border border-amber-200 dark:border-amber-900/40 text-xs flex items-center justify-between shadow-2xs">
                              <span className="flex items-center space-x-2 text-content-primary">
                                <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
                                <span>
                                  {row.isFullMissing ? (
                                    <>
                                      <strong className="font-semibold text-content-primary">Entire Pallet Not Received (Full Missing):</strong> {bUnits} units missing (Transferred to Shortfall Backlog) • <span className="text-content-secondary">0 units entering floor stock.</span>
                                    </>
                                  ) : (
                                    <>
                                      <strong className="font-semibold text-content-primary">Partial Shortfall:</strong> {row.shortfallUnits || 0} units missing in Backlog • <span className="text-content-secondary font-medium">{recdUnits} units entering active floor inventory.</span>
                                    </>
                                  )}
                                </span>
                              </span>
                              <button
                                type="button"
                                onClick={() => handleUpdatePalletRow(row.id, { isSaved: false })}
                                className="text-amber-700 dark:text-amber-400 hover:text-amber-900 font-medium flex items-center space-x-1 cursor-pointer ml-2 shrink-0 underline text-[11px]"
                                title="Edit shortfall settings"
                              >
                                <Pencil className="w-3 h-3" />
                                <span>Edit Pallet</span>
                              </button>
                            </div>
                          ) : (
                            /* Editing Configuration Form */
                            <div className="p-3 rounded-lg bg-surface-secondary/40 border border-divider space-y-2.5">
                              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                <label className="flex items-center space-x-2 text-xs font-medium text-content-primary cursor-pointer select-none">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(row.isFullMissing)}
                                    onChange={(e) =>
                                      handleUpdatePalletRow(row.id, {
                                        isFullMissing: e.target.checked
                                      })
                                    }
                                    className="w-4 h-4 rounded border-divider text-amber-600 focus:ring-amber-500 cursor-pointer"
                                  />
                                  <span>Entire Pallet Not Received (Full Pallet Missing)</span>
                                </label>

                                <div className="text-[11px] font-mono">
                                  {row.isFullMissing ? (
                                    <span className="px-2 py-0.5 rounded bg-amber-500/10 text-amber-700 dark:text-amber-400 font-medium border border-amber-500/20">
                                      0 Units on Floor • {bUnits} Units to Backlog
                                    </span>
                                  ) : (
                                    <span className="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 font-medium border border-emerald-500/20">
                                      Floor: {recdUnits} Units • Backlog: {sfUnits} Units
                                    </span>
                                  )}
                                </div>
                              </div>

                              {row.isFullMissing ? (
                                <p className="text-[11px] text-content-secondary bg-surface p-2 rounded-md border border-divider">
                                  ⚠️ Pallet #{row.palletNumber} will not enter floor inventory. The full {bUnits} units are recorded strictly in the Shortfall Backlog.
                                </p>
                              ) : (
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                                  <div>
                                    <label className="block text-[10px] text-content-secondary font-medium mb-1">
                                      Missing / Shortfall Units <span className="text-red-500">*</span>
                                    </label>
                                    <input
                                      type="number"
                                      min="1"
                                      max={Math.max(1, bUnits - 1)}
                                      step="1"
                                      required
                                      value={row.shortfallUnits}
                                      onChange={(e) => {
                                        const val =
                                          e.target.value === ''
                                            ? ''
                                            : Math.max(1, parseInt(e.target.value, 10) || 1);
                                        handleUpdatePalletRow(row.id, { shortfallUnits: val });
                                      }}
                                      onWheel={(e) => e.currentTarget.blur()}
                                      className="w-full px-2.5 py-1.5 rounded-lg border font-mono font-medium bg-surface border-divider text-content-primary outline-none focus:border-brand-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none text-xs"
                                    />
                                    <span className="text-[10px] text-content-muted mt-0.5 block">
                                      Must be less than billed {bUnits} units
                                    </span>
                                  </div>

                                  <div className="flex flex-col justify-center">
                                    <span className="text-[10px] text-content-secondary font-medium">
                                      Physical Units Entering Warehouse Floor:
                                    </span>
                                    <span className="text-sm font-mono font-semibold text-emerald-600">
                                      {recdUnits} Units
                                    </span>
                                  </div>
                                </div>
                              )}

                              {/* Save Pallet Action */}
                              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2 border-t border-divider">
                                <span className="text-[11px] text-content-secondary">
                                  Review values and click Save Pallet to apply into inward.
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (!row.isFullMissing) {
                                      const sf = typeof row.shortfallUnits === 'number' ? row.shortfallUnits : 0;
                                      if (sf <= 0 || sf >= bUnits) {
                                        setErrorMsg(`Pallet ${row.palletNumber}: Missing units (${sf}) must be between 1 and ${bUnits - 1}`);
                                        return;
                                      }
                                    }
                                    setErrorMsg(null);
                                    handleUpdatePalletRow(row.id, { isSaved: true });
                                  }}
                                  className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-medium text-xs flex items-center space-x-1.5 shadow-xs transition-colors cursor-pointer self-end sm:self-auto"
                                >
                                  <Check className="w-3.5 h-3.5" />
                                  <span>Save Pallet</span>
                                </button>
                              </div>
                            </div>
                          )}
                        </>
                      )}

                      {/* 3. SHORTFILL (RECOVERY & AUTO-SPLIT) */}
                      {row.receiptStatus === 'SHORTFILL' && (() => {
                        const sfillUnits = typeof row.shortfillUnits === 'number' ? row.shortfillUnits : 0;
                        const autoRegUnits = Math.max(0, bUnits - sfillUnits);

                        return (
                          <>
                            {/* When Pallet is Saved: Show Clean Info Banner */}
                            {row.isSaved ? (
                              <div className="px-3 py-2 rounded-lg bg-surface border border-blue-200 dark:border-blue-900/40 text-xs flex items-center justify-between shadow-2xs">
                                <span className="flex items-center space-x-2 text-content-primary">
                                  <Layers className="w-4 h-4 text-blue-500 shrink-0" />
                                  <span>
                                    <strong className="font-semibold text-content-primary">Shortfill Reconciled:</strong> {sfillUnits} recovery units for INV #{row.priorInvoiceNo || '—'} (PLT #{row.priorShortfallPalletNumber || '—'})
                                    {autoRegUnits > 0 && ` + ${autoRegUnits} regular new units`}
                                    {' '}• <span className="text-content-secondary font-medium">{bUnits} units entering active floor inventory.</span>
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  onClick={() => handleUpdatePalletRow(row.id, { isSaved: false })}
                                  className="text-blue-600 dark:text-blue-400 hover:text-blue-800 font-medium flex items-center space-x-1 cursor-pointer ml-2 shrink-0 underline text-[11px]"
                                  title="Edit shortfill settings"
                                >
                                  <Pencil className="w-3 h-3" />
                                  <span>Edit Pallet</span>
                                </button>
                              </div>
                            ) : (
                              /* Editing Configuration Form */
                              <div className="p-3 rounded-lg bg-surface-secondary/40 border border-divider space-y-2.5">
                                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                                  {/* Prior Invoice Dropdown */}
                                  <div className="sm:col-span-2">
                                    <label className="block text-[10px] text-content-secondary font-medium mb-1">
                                      Prior Shortfall Invoice <span className="text-red-500">*</span>
                                    </label>
                                    <select
                                      value={row.priorInvoiceNo}
                                      onChange={(e) => {
                                        const inv = e.target.value;
                                        const openPlts = getOpenPalletsForInvoice(inv);
                                        const firstPlt = openPlts[0];
                                        handleUpdatePalletRow(row.id, {
                                          priorInvoiceNo: inv,
                                          priorShortfallPalletNumber: firstPlt
                                            ? String(firstPlt.palletNumber)
                                            : '',
                                          shortfillUnits: firstPlt
                                            ? Math.min(bUnits, firstPlt.remainingShortfallUnits ?? firstPlt.shortfallUnits)
                                            : ''
                                        });
                                      }}
                                      className="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-divider text-content-primary font-mono text-xs outline-none cursor-pointer focus:border-brand-primary"
                                    >
                                      <option value="" className="bg-surface text-content-secondary">-- Select Prior Invoice --</option>
                                      {openShortfallInvoices.map((ent) => {
                                        const rem = getEntryRemainingShortfallUnits(ent);
                                        return (
                                          <option key={ent.id} value={ent.customInvoiceNo} className="bg-surface text-content-primary">
                                            {ent.customInvoiceNo} — {ent.customer || 'No Customer'} ({rem} Units short)
                                          </option>
                                        );
                                      })}
                                    </select>
                                  </div>

                                  {/* Missing Pallet Dropdown */}
                                  <div>
                                    <label className="block text-[10px] text-content-secondary font-medium mb-1">
                                      Missing Pallet <span className="text-red-500">*</span>
                                    </label>
                                    <select
                                      value={row.priorShortfallPalletNumber}
                                      onChange={(e) => {
                                        const pNum = e.target.value;
                                        const matched = priorPallets.find(
                                          (sf) => String(sf.palletNumber).trim() === pNum.trim()
                                        );
                                        handleUpdatePalletRow(row.id, {
                                          priorShortfallPalletNumber: pNum,
                                          shortfillUnits: matched
                                            ? Math.min(bUnits, matched.remainingShortfallUnits ?? matched.shortfallUnits)
                                            : ''
                                        });
                                      }}
                                      className="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-divider text-content-primary font-mono text-xs outline-none cursor-pointer focus:border-brand-primary"
                                    >
                                      <option value="" className="bg-surface text-content-secondary">-- Select Pallet --</option>
                                      {priorPallets.map((sf) => (
                                        <option key={sf.id} value={String(sf.palletNumber)} className="bg-surface text-content-primary">
                                          PLT #{sf.palletNumber} (
                                          {sf.remainingShortfallUnits ?? sf.shortfallUnits} Units rem)
                                        </option>
                                      ))}
                                    </select>
                                  </div>

                                  {/* Shortfill Units Input */}
                                  <div>
                                    <label className="block text-[10px] text-content-secondary font-medium mb-1">
                                      Shortfill Units <span className="text-red-500">*</span>
                                    </label>
                                    <input
                                      type="number"
                                      min="1"
                                      max={maxFill || bUnits || undefined}
                                      step="1"
                                      required
                                      value={row.shortfillUnits}
                                      onChange={(e) => {
                                        const val =
                                          e.target.value === ''
                                            ? ''
                                            : Math.max(1, parseInt(e.target.value, 10) || 1);
                                        handleUpdatePalletRow(row.id, { shortfillUnits: val });
                                      }}
                                      onWheel={(e) => e.currentTarget.blur()}
                                      className="w-full px-2.5 py-1.5 rounded-lg border font-mono font-medium bg-surface border-divider text-content-primary outline-none focus:border-brand-primary [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none text-xs"
                                    />
                                  </div>
                                </div>

                                {/* Auto-Calculated Split Banner */}
                                <div className="p-2.5 rounded-lg bg-surface border border-divider text-xs text-content-primary flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 font-sans">
                                  <span>
                                    <strong className="font-semibold">Auto-Calculated Split:</strong>{' '}
                                    <span className="text-blue-600 dark:text-blue-400 font-semibold font-mono">{sfillUnits} Shortfill Units</span> (reconciling INV #{row.priorInvoiceNo || '—'}) +{' '}
                                    <span className="text-emerald-600 dark:text-emerald-400 font-semibold font-mono">{autoRegUnits} Regular New Units</span>
                                  </span>
                                  <span className="font-mono font-semibold text-content-secondary">
                                    = {bUnits} Total Units on Floor
                                  </span>
                                </div>

                                {/* Transit Pallet Renumbering Toggle */}
                                <div className="pt-1 border-t border-divider">
                                  <label className="flex items-center space-x-1.5 text-[11px] text-content-secondary font-medium mb-1 cursor-pointer select-none">
                                    <input
                                      type="checkbox"
                                      checked={Boolean(row.palletNumberChanged)}
                                      onChange={(e) =>
                                        handleUpdatePalletRow(row.id, {
                                          palletNumberChanged: e.target.checked,
                                          arrivedPalletNumber: e.target.checked
                                            ? row.arrivedPalletNumber
                                            : ''
                                        })
                                      }
                                      className="rounded border-divider text-brand-primary focus:ring-brand-primary cursor-pointer"
                                    />
                                    <span>Pallet Number Changed on Arrival</span>
                                  </label>
                                  {row.palletNumberChanged ? (
                                    <input
                                      type="text"
                                      required
                                      value={row.arrivedPalletNumber || ''}
                                      onChange={(e) =>
                                        handleUpdatePalletRow(row.id, {
                                          arrivedPalletNumber: e.target.value
                                        })
                                      }
                                      placeholder="Enter arrived pallet number..."
                                      className="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-divider text-content-primary font-mono text-xs outline-none focus:border-brand-primary"
                                    />
                                  ) : (
                                    <span className="text-[10px] text-content-muted block">
                                      Uses PLT #{row.priorShortfallPalletNumber || row.palletNumber}
                                    </span>
                                  )}
                                </div>

                                {/* Save Pallet Action */}
                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2 border-t border-divider">
                                  <span className="text-[11px] text-content-secondary">
                                    Review split and click Save Pallet to apply reconciliation into inward.
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (!row.priorInvoiceNo) {
                                        setErrorMsg(`Pallet ${row.palletNumber}: Please select a Prior Shortfall Invoice.`);
                                        return;
                                      }
                                      if (!row.priorShortfallPalletNumber) {
                                        setErrorMsg(`Pallet ${row.palletNumber}: Please select a Missing Shortfall Pallet.`);
                                        return;
                                      }
                                      if (sfillUnits <= 0) {
                                        setErrorMsg(`Pallet ${row.palletNumber}: Please enter Shortfill Units > 0.`);
                                        return;
                                      }
                                      setErrorMsg(null);
                                      handleUpdatePalletRow(row.id, { isSaved: true, regularUnits: autoRegUnits });
                                    }}
                                    className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-medium text-xs flex items-center space-x-1.5 shadow-xs transition-colors cursor-pointer self-end sm:self-auto"
                                  >
                                    <Check className="w-3.5 h-3.5" />
                                    <span>Save Pallet</span>
                                  </button>
                                </div>
                              </div>
                            )}
                          </>
                        );
                      })()}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* LIVE SUMMARY FOOTER STRIP */}
          <div className={`grid gap-2.5 p-3 rounded-xl bg-surface-secondary/70 border border-divider ${
            summaryMetrics.pendingUnits > 0 ? 'grid-cols-2 sm:grid-cols-5' : 'grid-cols-2 sm:grid-cols-4'
          }`}>
            {/* 1. TOTAL INVOICED */}
            <div className="p-2.5 rounded-lg bg-surface border border-divider">
              <span className="text-[10px] text-content-secondary font-semibold uppercase tracking-wider block">
                Total Invoiced
              </span>
              <span className="text-xs sm:text-sm font-bold font-mono text-content-primary">
                {summaryMetrics.totalInvoicedPallets} Plts • {summaryMetrics.totalInvoicedUnits} Units
              </span>
            </div>

            {/* 2. ENTERING FLOOR STOCK */}
            <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/20">
              <span className="text-[10px] text-emerald-700 font-semibold uppercase tracking-wider block">
                Entering Floor Stock
              </span>
              <span className="text-xs sm:text-sm font-bold font-mono text-emerald-800">
                {summaryMetrics.floorPallets} Plts • {summaryMetrics.floorUnits} Units
              </span>
            </div>

            {/* 3. PENDING ARRIVAL (IN-PROGRESS CARTING) */}
            {summaryMetrics.pendingUnits > 0 && (
              <div className="p-2.5 rounded-lg bg-indigo-500/10 border border-indigo-500/20">
                <span className="text-[10px] text-indigo-700 font-semibold uppercase tracking-wider block">
                  Pending Arrival
                </span>
                <span className="text-xs sm:text-sm font-bold font-mono text-indigo-800">
                  {summaryMetrics.pendingPallets} Plts • {summaryMetrics.pendingUnits} Units
                </span>
              </div>
            )}

            {/* 4. SHORTFALL TO BACKLOG */}
            <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20">
              <span className="text-[10px] text-amber-700 font-semibold uppercase tracking-wider block">
                Shortfall to Backlog
              </span>
              <span className="text-xs sm:text-sm font-bold font-mono text-amber-800">
                {summaryMetrics.shortfallPallets} Plts • {summaryMetrics.shortfallUnits} Units
              </span>
            </div>

            {/* 5. SHORTFILL RECONCILED */}
            <div className="p-2.5 rounded-lg bg-blue-500/10 border border-blue-500/20">
              <span className="text-[10px] text-blue-700 font-semibold uppercase tracking-wider block">
                Shortfill Reconciled
              </span>
              <span className="text-xs sm:text-sm font-bold font-mono text-blue-800">
                {summaryMetrics.shortfillPallets} Plts • {summaryMetrics.shortfillUnits} Units
              </span>
            </div>
          </div>

          {/* Pending Inward Notice */}
          {summaryMetrics.pendingUnits > 0 && (
            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800 text-black text-xs flex items-center space-x-2 shadow-2xs">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span className="text-black">
                <strong className="text-black">Partial Inward In-Progress:</strong> {summaryMetrics.pendingUnits} units ({summaryMetrics.pendingPallets} pallets) are pending arrival in future shipments. This invoice will be marked <strong className="text-black">Pending Inward</strong>. Future deliveries can be logged directly into this invoice anytime.
              </span>
            </div>
          )}
          </fieldset>

          {/* ACTION BUTTONS */}
          <div className="pt-2 border-t border-divider flex items-center justify-end space-x-2.5">
            {isReadOnly ? (
              <button
                type="button"
                onClick={handleClose}
                className="px-5 py-2 rounded-lg bg-surface hover:bg-surface-secondary text-content-primary border border-divider text-xs font-semibold transition-colors cursor-pointer"
              >
                Close View
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={handleClose}
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-lg border border-divider hover:bg-surface-secondary text-content-secondary hover:text-content-primary text-xs font-semibold transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center space-x-1.5 shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>
                    {isSubmitting
                      ? (editingEntry ? 'Updating Inward...' : 'Recording Inward...')
                      : editingEntry
                      ? 'Save & Update Inward'
                      : invoiceTabs.length > 1
                      ? `Confirm All (${invoiceTabs.length} Invoices) into ${inwardRefNo || 'Inward'}`
                      : 'Confirm Stock-Inward'}
                  </span>
                </button>
              </>
            )}
          </div>
        </form>
      </div>

      {/* =========================================================================
          PALLET UNIT TRANSFER MODAL
          ========================================================================= */}
      {transferSourceRow && (
        <div className="fixed inset-0 z-60 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 animate-fade-in">
          <div className="bg-surface border border-divider rounded-2xl shadow-2xl max-w-lg w-full p-5 space-y-4 animate-scale-up">
            <div className="flex items-center justify-between pb-3 border-b border-divider">
              <div className="flex items-center space-x-2">
                <div className="w-8 h-8 rounded-lg bg-brand-primary/10 text-brand-primary flex items-center justify-center">
                  <ArrowRightLeft className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-content-primary">Transfer Pallet Units</h3>
                  <p className="text-[11px] text-content-secondary">
                    Move boxes from PLT #{transferSourceRow.palletNumber} to another pallet and discard source.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setTransferSourceRow(null)}
                className="text-content-muted hover:text-content-primary p-1 rounded-md transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Source Pallet Summary */}
            <div className="p-3 rounded-xl bg-surface-secondary/70 border border-divider flex items-center justify-between text-xs font-mono">
              <div>
                <span className="text-[10px] text-content-muted block uppercase">
                  Source Pallet {transferUnitsInput !== '' && Number(transferUnitsInput) >= (typeof transferSourceRow.billedUnits === 'number' ? transferSourceRow.billedUnits : parseInt(String(transferSourceRow.billedUnits), 10) || 0) ? '(Will be Discarded)' : '(Will be Preserved with Remaining Units)'}
                </span>
                <span className="font-bold text-brand-primary text-sm">PLT #{transferSourceRow.palletNumber}</span>
                <span className="text-content-secondary ml-2 font-sans text-xs">({transferSourceRow.model || 'STANDARD'})</span>
              </div>
              <div className="text-right">
                <span className="text-[10px] text-content-muted block uppercase">Available Units</span>
                <span className="font-bold text-emerald-600 text-sm">
                  {typeof transferSourceRow.billedUnits === 'number' ? transferSourceRow.billedUnits : (parseInt(String(transferSourceRow.billedUnits), 10) || 0)} Units
                </span>
              </div>
            </div>

            {/* Transfer Controls */}
            <div className="space-y-3 text-xs">
              <div>
                <label className="block text-content-secondary font-medium mb-1">
                  1. Select Destination Invoice <span className="text-red-500">*</span>
                </label>
                <select
                  value={transferSelectedInvoiceId}
                  onChange={(e) => {
                    setTransferSelectedInvoiceId(e.target.value);
                    setTransferSelectedTargetKey('');
                  }}
                  className="w-full px-2.5 py-2 rounded-lg bg-input-bg border border-divider text-content-primary text-xs outline-none focus:border-brand-primary cursor-pointer font-sans"
                >
                  <option value="CURRENT">
                    Current Inward ({customInvoiceNo || 'Draft Inward'} • {palletRows.length - 1} other pallets)
                  </option>
                  {existingEntries.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.customInvoiceNo} — {e.customer || 'Customer'} ({e.invoiceDate || e.cartingInDate || 'No Date'} • {e.balancePallets || 0} Plts / {e.balanceBatteries || 0} Units)
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-content-secondary font-medium mb-1">
                  2. Select Destination Pallet <span className="text-red-500">*</span>
                </label>
                {transferSelectedInvoiceId === 'CURRENT' ? (
                  palletRows.filter((r) => r.id !== transferSourceRow.id).length === 0 ? (
                    <p className="text-[11px] text-content-muted p-2 rounded-lg border border-dashed border-divider">
                      No other pallets in this inward. Please select another invoice above.
                    </p>
                  ) : (
                    <select
                      value={transferSelectedTargetKey}
                      onChange={(e) => setTransferSelectedTargetKey(e.target.value)}
                      className="w-full px-2.5 py-2 rounded-lg bg-input-bg border border-divider text-content-primary font-mono text-xs outline-none focus:border-brand-primary cursor-pointer"
                    >
                      <option value="">-- Choose Target Pallet --</option>
                      {palletRows
                        .filter((r) => r.id !== transferSourceRow.id)
                        .map((r) => {
                          const units = typeof r.billedUnits === 'number' ? r.billedUnits : (parseInt(String(r.billedUnits), 10) || 0);
                          return (
                            <option key={r.id} value={r.id}>
                              PLT #{r.palletNumber} — Currently {units} Units ({r.model || 'STANDARD'})
                            </option>
                          );
                        })}
                    </select>
                  )
                ) : (
                  (() => {
                    const selEntry = existingEntries.find((e) => e.id === transferSelectedInvoiceId);
                    const destPallets = (selEntry?.pallets || []).filter((p) => p.status !== 'STUFFED_DISPATCHED');
                    if (destPallets.length === 0) {
                      return (
                        <p className="text-[11px] text-content-muted p-2 rounded-lg border border-dashed border-divider">
                          No available ready pallets found on this selected invoice.
                        </p>
                      );
                    }
                    return (
                      <select
                        value={transferSelectedTargetKey}
                        onChange={(e) => setTransferSelectedTargetKey(e.target.value)}
                        className="w-full px-2.5 py-2 rounded-lg bg-input-bg border border-divider text-content-primary font-mono text-xs outline-none focus:border-brand-primary cursor-pointer"
                      >
                        <option value="">-- Choose Target Pallet --</option>
                        {destPallets.map((p, pIdx) => {
                          const u = p.receivedBatteries || p.invoicedBatteries || 0;
                          const palletKey = p.id || String(p.palletNumber) || `plt_idx_${pIdx}`;
                          return (
                            <option key={palletKey} value={palletKey}>
                              PLT #{p.palletNumber} — Currently {u} Units ({p.model || 'STANDARD'})
                            </option>
                          );
                        })}
                      </select>
                    );
                  })()
                )}
              </div>

              <div>
                <label className="block text-content-secondary font-medium mb-1">
                  3. Units to Transfer <span className="text-red-500">*</span>
                </label>
                <input
                  type="number"
                  min="1"
                  max={typeof transferSourceRow.billedUnits === 'number' ? transferSourceRow.billedUnits : undefined}
                  value={transferUnitsInput}
                  onChange={(e) => {
                    const val = e.target.value === '' ? '' : Math.max(1, parseInt(e.target.value, 10) || 1);
                    setTransferUnitsInput(val);
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-divider text-content-primary font-mono font-bold text-xs outline-none focus:border-brand-primary"
                />
              </div>
            </div>

            {/* Action Buttons */}
            <div className="pt-3 border-t border-divider flex items-center justify-end space-x-2">
              <button
                type="button"
                onClick={() => setTransferSourceRow(null)}
                className="px-4 py-2 rounded-lg border border-divider hover:bg-surface-secondary text-content-secondary hover:text-content-primary text-xs font-semibold transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmTransferUnits}
                disabled={!transferSelectedTargetKey}
                className="px-4 py-2 rounded-lg bg-brand-primary hover:bg-brand-primary-hover disabled:opacity-50 text-white text-xs font-semibold flex items-center space-x-1.5 transition-colors cursor-pointer shadow-xs"
              >
                <ArrowRightLeft className="w-3.5 h-3.5" />
                <span>
                  {transferUnitsInput !== '' && Number(transferUnitsInput) >= (typeof transferSourceRow.billedUnits === 'number' ? transferSourceRow.billedUnits : parseInt(String(transferSourceRow.billedUnits), 10) || 0)
                    ? 'Confirm Transfer & Discard Source'
                    : 'Confirm Partial Transfer'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          ACKNOWLEDGEMENT POPUP
          ========================================================================= */}
      {transferAck && (
        <div className="fixed inset-0 z-70 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 animate-fade-in">
          <div className="bg-surface border border-emerald-300 dark:border-emerald-700/60 rounded-2xl shadow-2xl max-w-sm w-full p-5 space-y-3.5 text-center animate-scale-up">
            <div className="w-12 h-12 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto shadow-xs">
              <Check className="w-6 h-6 stroke-[2.5]" />
            </div>

            <div>
              <h3 className="text-base font-bold text-content-primary">Units Transferred Successfully</h3>
              <p className="text-xs text-content-secondary mt-1">
                <strong>{transferAck.unitsTransferred} units</strong> transferred from{' '}
                <strong className="text-brand-primary">{transferAck.sourcePalletNum}</strong> to{' '}
                <strong className="text-emerald-700 font-bold">{transferAck.targetPalletNum}</strong> on invoice{' '}
                <strong>{transferAck.targetInvoiceNo}</strong>.
              </p>
            </div>

            <div className="p-3 rounded-xl bg-surface-secondary/70 border border-divider text-xs font-mono space-y-1">
              <div className="flex justify-between text-content-secondary">
                <span>Transferred Amount:</span>
                <span className="font-bold text-content-primary">+{transferAck.unitsTransferred} Units</span>
              </div>
              <div className="flex justify-between text-content-secondary">
                <span>New Target Total:</span>
                <span className="font-bold text-emerald-600">{transferAck.newTotalUnits} Units</span>
              </div>
              <div className="flex justify-between text-content-secondary font-sans text-[11px] pt-1 border-t border-divider/60">
                <span>Source Pallet:</span>
                <span className={transferAck.sourceDiscarded ? 'text-amber-700 font-semibold' : 'text-emerald-700 font-semibold'}>
                  {transferAck.sourceDiscarded ? 'Discarded (All Units Moved)' : `Preserved with ${transferAck.remainingSourceUnits} Units`}
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setTransferAck(null)}
              className="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs shadow-xs transition-colors cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      )}

      {/* =========================================================================
          CARTING INVOICE vs FINAL INVOICE COMPARISON MODAL
          ========================================================================= */}
      {showComparisonModal && finalInvoiceData && finalComparisonSummary && (
        <div className="fixed inset-0 z-70 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 animate-fade-in">
          <div className="bg-surface border border-divider rounded-2xl max-w-6xl w-[96vw] max-h-[90vh] flex flex-col shadow-2xl overflow-hidden animate-scale-up font-sans">
            {/* Modal Header */}
            <div className="px-5 py-3.5 border-b border-divider flex flex-wrap items-center justify-between gap-3 bg-surface-secondary/50 shrink-0">
              <div className="flex items-center space-x-3 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-indigo-50 border border-indigo-200 text-indigo-700 flex items-center justify-center shrink-0">
                  <Scale className="w-4.5 h-4.5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm sm:text-base font-bold text-content-primary tracking-tight flex items-center gap-2">
                    <span>Carting Invoice vs. Final Invoice Comparison</span>
                    <span className="px-2 py-0.5 rounded text-xs font-mono font-bold bg-indigo-50 text-indigo-800 border border-indigo-200">
                      #{customInvoiceNo || editingEntry?.customInvoiceNo}
                    </span>
                  </h3>
                  <p className="text-[11px] text-content-secondary font-mono truncate max-w-xl">
                    Final Invoice File: {finalInvoiceData.fileName}
                    {finalInvoiceData.invoiceNo ? ` • Final Inv No: ${finalInvoiceData.invoiceNo}` : ''}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {finalComparisonSummary.totalMissingQty > 0 ? (
                  <span className="px-2.5 py-1 rounded-lg bg-yellow-200 border border-yellow-400 text-yellow-950 text-xs font-bold">
                    Shortfall Detected: -{finalComparisonSummary.totalMissingQty} Units
                  </span>
                ) : (
                  <span className="px-2.5 py-1 rounded-lg bg-emerald-100 border border-emerald-300 text-emerald-900 text-xs font-bold">
                    ✓ Quantities Matched
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setShowComparisonModal(false);
                    setHasClosedComparison(true);
                  }}
                  className="p-1.5 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary transition-colors cursor-pointer"
                  title="Close Comparison"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Summary KPI Strip */}
            <div className="px-5 py-3 bg-surface-secondary/30 border-b border-divider grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs shrink-0">
              <div className="p-2.5 rounded-xl bg-surface border border-divider">
                <span className="text-[10px] font-bold uppercase text-content-secondary block">Pallets</span>
                <div className="font-mono font-bold text-content-primary mt-0.5">
                  {finalComparisonSummary.totalCartingPallets} <span className="text-content-muted font-normal">→</span>{' '}
                  <span className={finalComparisonSummary.totalFinalPallets !== finalComparisonSummary.totalCartingPallets ? 'text-amber-700' : 'text-emerald-700'}>
                    {finalComparisonSummary.totalFinalPallets} Plts
                  </span>
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-surface border border-divider">
                <span className="text-[10px] font-bold uppercase text-content-secondary block">Total Quantity</span>
                <div className="font-mono font-bold text-content-primary mt-0.5">
                  {finalComparisonSummary.totalCartingQty} <span className="text-content-muted font-normal">→</span>{' '}
                  <span className={finalComparisonSummary.totalFinalQty < finalComparisonSummary.totalCartingQty ? 'text-amber-700' : 'text-emerald-700'}>
                    {finalComparisonSummary.totalFinalQty} Units
                  </span>
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-surface border border-divider">
                <span className="text-[10px] font-bold uppercase text-content-secondary block">Total Pallet Wt (Tare)</span>
                <div className="font-mono font-bold text-content-primary mt-0.5">
                  {finalComparisonSummary.totalCartingPalletWtKg} <span className="text-content-muted font-normal">→</span>{' '}
                  <span>{finalComparisonSummary.totalFinalPalletWtKg} kg</span>
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-surface border border-divider">
                <span className="text-[10px] font-bold uppercase text-content-secondary block">Total Gross Weight</span>
                <div className="font-mono font-bold text-content-primary mt-0.5">
                  {finalComparisonSummary.totalCartingGrossKg} <span className="text-content-muted font-normal">→</span>{' '}
                  <span className={Math.abs(finalComparisonSummary.totalFinalGrossKg - finalComparisonSummary.totalCartingGrossKg) > 0.05 ? 'text-indigo-700' : 'text-emerald-700'}>
                    {finalComparisonSummary.totalFinalGrossKg} kg
                  </span>
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-surface border border-divider">
                <span className="text-[10px] font-bold uppercase text-content-secondary block">Total Net Weight</span>
                <div className="font-mono font-bold text-content-primary mt-0.5">
                  {finalComparisonSummary.totalCartingNetKg} <span className="text-content-muted font-normal">→</span>{' '}
                  <span className={Math.abs(finalComparisonSummary.totalFinalNetKg - finalComparisonSummary.totalCartingNetKg) > 0.05 ? 'text-indigo-700' : 'text-emerald-700'}>
                    {finalComparisonSummary.totalFinalNetKg} kg
                  </span>
                </div>
              </div>
            </div>

            {/* Clean Comparison Table */}
            <div className="flex-1 overflow-auto p-4 sm:p-5">
              <div className="bg-surface border border-divider rounded-xl overflow-hidden shadow-2xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs font-mono border-collapse">
                    <thead className="bg-surface-secondary border-b border-divider text-[10px] uppercase tracking-wider text-content-secondary font-sans">
                      <tr>
                        <th className="px-3 py-2.5 text-left border-r border-divider/60 whitespace-nowrap">Pallet No.</th>
                        <th className="px-3 py-2.5 text-left border-r border-divider/60 whitespace-nowrap">Model Number</th>
                        <th className="px-3 py-2.5 text-right border-r border-divider/60 whitespace-nowrap">Carting Qty</th>
                        <th className="px-3 py-2.5 text-right border-r border-divider/60 whitespace-nowrap">Final Qty</th>
                        <th className="px-3 py-2.5 text-right border-r border-divider/60 whitespace-nowrap">Pallet Wt (Cart / Final)</th>
                        <th className="px-3 py-2.5 text-right border-r border-divider/60 whitespace-nowrap">Gross Wt (Cart / Final)</th>
                        <th className="px-3 py-2.5 text-right border-r border-divider/60 whitespace-nowrap">Net Wt (Cart / Final)</th>
                        <th className="px-3 py-2.5 text-center whitespace-nowrap">Comparison Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-divider/60">
                      {finalComparisonSummary.rows.map((compRow, rIdx) => {
                        const isShortfall = compRow.status === 'SHORTFALL';
                        const isExtra = compRow.status === 'EXTRA';
                        const isChanged = compRow.status === 'CHANGED';
                        return (
                          <tr
                            key={`${compRow.palletNumber}-${rIdx}`}
                            className={
                              isShortfall
                                ? 'bg-yellow-50/70 hover:bg-yellow-100/60'
                                : isChanged || isExtra
                                ? 'bg-indigo-50/40 hover:bg-indigo-50/70'
                                : 'hover:bg-surface-secondary/40'
                            }
                          >
                            <td className="px-3 py-2 font-bold text-brand-primary border-r border-divider/40 whitespace-nowrap">
                              PLT #{compRow.palletNumber}
                            </td>
                            <td className="px-3 py-2 text-content-primary border-r border-divider/40 whitespace-nowrap">
                              <span>{compRow.modelNumber}</span>
                              {compRow.finalModelNumber && compRow.finalModelNumber !== compRow.modelNumber && (
                                <span className="ml-1.5 text-[10px] text-indigo-700 font-semibold">
                                  → {compRow.finalModelNumber}
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right text-content-secondary border-r border-divider/40 whitespace-nowrap">
                              {compRow.cartingQty} u
                            </td>
                            <td className="px-3 py-2 text-right font-bold border-r border-divider/40 whitespace-nowrap">
                              <span className={isShortfall ? 'text-amber-800' : 'text-content-primary'}>
                                {compRow.finalQty} u
                              </span>
                              {compRow.qtyDiff !== 0 && (
                                <span className={`ml-1.5 text-[10px] px-1.5 py-0.5 rounded font-bold ${
                                  compRow.qtyDiff < 0
                                    ? 'bg-yellow-200 text-yellow-950 border border-yellow-400'
                                    : 'bg-blue-100 text-blue-900 border border-blue-300'
                                }`}>
                                  {compRow.qtyDiff > 0 ? `+${compRow.qtyDiff}` : compRow.qtyDiff}
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right text-content-secondary border-r border-divider/40 whitespace-nowrap">
                              {compRow.cartingPalletWeightKg} / <strong className="text-content-primary">{compRow.finalPalletWeightKg} kg</strong>
                            </td>
                            <td className="px-3 py-2 text-right text-content-secondary border-r border-divider/40 whitespace-nowrap">
                              {compRow.cartingGrossWeightKg} / <strong className="text-content-primary">{compRow.finalGrossWeightKg} kg</strong>
                            </td>
                            <td className="px-3 py-2 text-right text-content-secondary border-r border-divider/40 whitespace-nowrap">
                              {compRow.cartingNetWeightKg} / <strong className="text-content-primary">{compRow.finalNetWeightKg} kg</strong>
                            </td>
                            <td className="px-3 py-2 text-center whitespace-nowrap font-sans">
                              {isShortfall ? (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-yellow-200 border border-yellow-400 text-yellow-950">
                                  Shortfall (-{compRow.missingQty} u)
                                </span>
                              ) : isExtra ? (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 border border-blue-300 text-blue-900">
                                  Extra (+{compRow.qtyDiff} u)
                                </span>
                              ) : isChanged ? (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-100 border border-indigo-300 text-indigo-900">
                                  Weight / Model Changed
                                </span>
                              ) : (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 border border-emerald-300 text-emerald-900">
                                  Matched
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot className="bg-surface-secondary border-t-2 border-divider font-bold text-content-primary">
                      <tr>
                        <td className="px-3 py-2.5 border-r border-divider/60 font-sans">TOTALS</td>
                        <td className="px-3 py-2.5 border-r border-divider/60 text-content-secondary text-[11px] font-sans">
                          {finalComparisonSummary.totalCartingPallets} Carting / {finalComparisonSummary.totalFinalPallets} Final
                        </td>
                        <td className="px-3 py-2.5 text-right border-r border-divider/60">
                          {finalComparisonSummary.totalCartingQty} u
                        </td>
                        <td className="px-3 py-2.5 text-right border-r border-divider/60">
                          {finalComparisonSummary.totalFinalQty} u
                        </td>
                        <td className="px-3 py-2.5 text-right border-r border-divider/60 whitespace-nowrap">
                          {finalComparisonSummary.totalCartingPalletWtKg} / {finalComparisonSummary.totalFinalPalletWtKg} kg
                        </td>
                        <td className="px-3 py-2.5 text-right border-r border-divider/60 whitespace-nowrap">
                          {finalComparisonSummary.totalCartingGrossKg} / {finalComparisonSummary.totalFinalGrossKg} kg
                        </td>
                        <td className="px-3 py-2.5 text-right border-r border-divider/60 whitespace-nowrap">
                          {finalComparisonSummary.totalCartingNetKg} / {finalComparisonSummary.totalFinalNetKg} kg
                        </td>
                        <td className="px-3 py-2.5 text-center font-sans">
                          {finalComparisonSummary.totalMissingQty > 0 ? (
                            <span className="text-xs font-bold text-amber-800">
                              {finalComparisonSummary.missingPalletNumbers.length} Pallets Missing Qty
                            </span>
                          ) : (
                            <span className="text-xs font-bold text-emerald-700">100% Reconciled</span>
                          )}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="px-5 py-3.5 border-t border-divider bg-surface-secondary/40 flex flex-wrap items-center justify-between gap-3 shrink-0">
              <p className="text-xs text-content-secondary">
                {finalComparisonSummary.totalMissingQty > 0
                  ? 'Closing this comparison highlights affected rows with a yellow Shortfall pill next to Receipt Status so you can manually mark Shortfall before saving.'
                  : 'All quantities between Carting Invoice and Final Invoice match. Close comparison and Save & Update Inward to mark Ready to Dispatch.'}
              </p>
              <button
                type="button"
                onClick={() => {
                  setShowComparisonModal(false);
                  setHasClosedComparison(true);
                }}
                className="px-5 py-2 rounded-lg bg-brand-primary hover:bg-brand-primary-hover text-white text-xs font-semibold shadow-xs transition-colors cursor-pointer"
              >
                Close Comparison
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Missing Pallet Number Blocker Pop-up for Final Invoice Upload */}
      {showMissingPalletPopup && (
        <div className="fixed inset-0 z-[70] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-surface border border-rose-300 rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-3.5 animate-scale-in">
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-xl bg-rose-100 text-rose-700 shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-bold text-content-primary">
                  Missing Pallet Number
                </h3>
                <p className="text-xs text-content-secondary leading-relaxed">
                  The pallet number is missing. Please update the missing pallet number before proceeding forward.
                </p>
              </div>
            </div>
            <div className="flex justify-end pt-2 border-t border-divider">
              <button
                type="button"
                onClick={() => setShowMissingPalletPopup(false)}
                className="px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold cursor-pointer transition-colors"
              >
                OK, Update Pallet No.
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
