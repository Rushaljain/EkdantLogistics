import type {
  CFSLedgerEntry,
  InvoiceNoteEntry,
  ExtractedShipmentJSON,
  PalletRowReceiptStatus,
  PartialReceiptLog,
  FinalInvoiceSnapshot
} from '../types/index.ts';
import {
  cleanInvoiceNumber,
  cleanPalletNumber,
  toExactWeight,
  scalePalletWeightsKeepingTare,
  getNextInwardRefNo
} from './inventoryStore.ts';
import { mergeDuplicatePalletsWithinInvoice } from './manifestKeywordReference.ts';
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

export function createEmptyTabDraft(overrides?: Partial<InwardInvoiceTabDraft>): InwardInvoiceTabDraft {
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

export function computeDraftMetrics(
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

export function splitShipmentIntoTabDrafts(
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

export function generateRuntimeToken(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
}

export function getPriorRemainingShortfallUnits(e: CFSLedgerEntry): number {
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

export function sortPriorInvoicesByOpenShortfall(entries: CFSLedgerEntry[]): CFSLedgerEntry[] {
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

export function computeOpenPalletsForInvoice(priorInvoices: CFSLedgerEntry[], invNo?: string) {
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

export function buildInitialModalValues(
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

