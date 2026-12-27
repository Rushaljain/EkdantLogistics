// Aqua Total Logistics — Dispatched Containers Registry & Vault Document Regenerator
// Tracks every dispatched container, reconciles legacy dispatched ledger entries,
// and lets operators edit Shipping Bill No(s)/Dates post-dispatch to regenerate DG & BL
// and replace existing versions in Docs Vault.

import type {
  CFSLedgerEntry,
  ExtractedPallet,
  ExtractedShipmentJSON
} from '../types/index.ts';
import {
  addOrUpdateCFSEntry,
  buildShipmentFromStockPallets,
  getCFSLedgerEntries,
  toExactWeight
} from './inventoryStore.ts';
import {
  buildContainerScopedShipment,
  buildMappedManifest,
  buildSafeContainerOverrides
} from './manifestMatcher.ts';
import {
  DEFAULT_BL_FORMAT,
  DEFAULT_DG_FORMAT,
  getSavedFormats
} from './formatParser.ts';
import { detectRecommendedDgTemplate } from './dgTemplates.ts';
import { generateManifestHtml } from './documentExporter.ts';
import { archiveGeneratedManifestToVault, getVaultIndex } from './documentVault.ts';
import {
  parseShippingBillPairs,
  type ShippingBillPair
} from './containerPlanHelpers.ts';
import { logAppActivity } from './activityLogger.ts';
import {
  createPostgresRealtimeSubscriber,
  hydrateItemsFromPostgresOrFallback,
  upsertItemToPostgresOrFallback,
  type PostgresTableSyncConfig
} from './postgresTableSync.ts';
import { safeWriteLocalStorageWithRetention } from './retentionPolicy.ts';

export const DISPATCHED_CONTAINERS_KEY = 'ekdant_dispatched_containers_v1';
const DISPATCHED_CONTAINERS_DELETED_KEY = 'ekdant_dispatched_containers_deleted_v1';
const DISPATCHED_CONTAINERS_CLOUD_PATH = '__sync__/dispatched_containers_v1.json';

export interface DispatchedContainerRecord {
  id: string;
  containerNumber: string;
  sealNumber: string;
  tareWeightKg: number;
  carrierName: string;
  vesselName: string;
  voyageNumber: string;
  bookingNumber: string;
  shippingBillNumbers: string;
  shippingBillDate: string;
  shippingBillEntries: ShippingBillPair[];
  stuffingDate: string;
  portGateInDate: string;
  dispatchedAt: string;
  updatedAt: string;
  consigneeName: string;
  invoiceNumbers: string[];
  sourceLedgerIds: string[];
  pallets: ExtractedPallet[];
  palletCount: number;
  totalUnits: number;
  totalGrossKg: number;
  totalNetKg: number;
  /** Full shipment snapshot stored cleanly for direct BL/DG regeneration or Workspace launch */
  shipmentSnapshot: ExtractedShipmentJSON;
}

const normalizeContKey = (contNo?: string): string => (contNo || '').trim().toUpperCase();

function loadStoredRecords(): DispatchedContainerRecord[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(DISPATCHED_CONTAINERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const DISPATCHED_CONTAINERS_SYNC_CONFIG: PostgresTableSyncConfig<DispatchedContainerRecord> = {
  table: 'cfs_dispatched_containers',
  channelName: 'ekdant-dispatched-containers-live-sync',
  itemsStorageKey: DISPATCHED_CONTAINERS_KEY,
  deletedStorageKey: DISPATCHED_CONTAINERS_DELETED_KEY,
  legacyRemotePath: DISPATCHED_CONTAINERS_CLOUD_PATH,
  eventName: 'ekdant-dispatched-containers-updated',
  maxLocalItems: 150,
  getTimestamp: (r) => r.updatedAt || r.dispatchedAt || '',
  isActiveForRetention: () => false,
  buildRowColumns: (r) => ({
    container_number: r.containerNumber || '',
    consignee_name: r.consigneeName || '',
    stuffing_date: r.stuffingDate || ''
  })
};

/**
 * Subscribes to live Supabase Realtime updates for Dispatched Containers across PCs.
 */
export const subscribeDispatchedContainersRealtime = createPostgresRealtimeSubscriber(
  DISPATCHED_CONTAINERS_SYNC_CONFIG
);

function saveStoredRecords(
  records: DispatchedContainerRecord[],
  changedRecords?: DispatchedContainerRecord[]
): void {
  if (typeof window === 'undefined') return;
  const trimmed = records.slice(0, 150);
  try {
    safeWriteLocalStorageWithRetention(DISPATCHED_CONTAINERS_KEY, trimmed, {
      isActive: () => false,
      getDate: (r) => r.stuffingDate || r.updatedAt || r.dispatchedAt
    });
    window.dispatchEvent(new Event('ekdant-dispatched-containers-updated'));
  } catch (err) {
    console.warn('[dispatchedContainersStore] Failed saving records:', err);
  }
  const toPush = changedRecords && changedRecords.length > 0 ? changedRecords : trimmed.slice(0, 5);
  toPush.forEach((rec) => {
    void upsertItemToPostgresOrFallback(DISPATCHED_CONTAINERS_SYNC_CONFIG, rec, trimmed);
  });
}

/**
 * Pulls and merges Dispatched Container records from Supabase Postgres (or legacy Storage fallback).
 */
export async function hydrateDispatchedContainersFromCloud(
  options: { silent?: boolean } = {}
): Promise<DispatchedContainerRecord[]> {
  return hydrateItemsFromPostgresOrFallback(DISPATCHED_CONTAINERS_SYNC_CONFIG, options);
}

/**
 * Records all containers from a freshly dispatched shipment payload.
 * Creates one rich DispatchedContainerRecord per container (replaces same containerNo if updated).
 */
export function saveDispatchedContainersFromShipment(
  dispatchedShipment: ExtractedShipmentJSON
): DispatchedContainerRecord[] {
  const containers = dispatchedShipment.containers && dispatchedShipment.containers.length > 0
    ? dispatchedShipment.containers
    : [{
        id: 'container-1',
        label: 'Container 1',
        containerNumber: dispatchedShipment.containerNumber || '',
        sealNumber: dispatchedShipment.sealNumber || '',
        containerType: '20GP' as const,
        tareWeightKg: dispatchedShipment.tareWeightKg || 2150,
        bookingNumber: dispatchedShipment.bookingNumber || '',
        palletIndices: (dispatchedShipment.pallets || []).map((_, idx) => idx),
        pallets: [],
        assignedPalletIds: (dispatchedShipment.pallets || []).map((p) => p.palletNumber),
        totalGrossWeightKg: dispatchedShipment.grossWeightKg || 0,
        totalNetWeightKg: dispatchedShipment.netWeightKg || 0,
        totalPackages: dispatchedShipment.totalBoxes || 0,
        maxPayloadKg: 25000,
        isOverweight: false,
        hasDangerousGoods: true
      }];

  const nowIso = dispatchedShipment.dispatchedAt || new Date().toISOString();
  const pairs = parseShippingBillPairs(
    dispatchedShipment.shippingBillNumbers,
    dispatchedShipment.shippingBillDate,
    dispatchedShipment.shippingBillEntries
  );

  const existing = loadStoredRecords();
  const nextByCont = new Map<string, DispatchedContainerRecord>();
  existing.forEach((rec) => {
    const k = normalizeContKey(rec.containerNumber);
    if (k) nextByCont.set(k, rec);
  });

  const changedRecords: DispatchedContainerRecord[] = [];
  containers.forEach((cont, cIdx) => {
    const contNo = (cont.containerNumber || dispatchedShipment.containerNumber || `CONTAINER-${cIdx + 1}`).trim().toUpperCase();
    const scoped = containers.length > 1
      ? buildContainerScopedShipment(dispatchedShipment, cont.id)
      : { ...dispatchedShipment };
    const contPallets = scoped.pallets || [];
    const totalGrossKg = toExactWeight(contPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0));
    const totalNetKg = toExactWeight(contPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0));
    const totalUnits = contPallets.reduce((s, p) => s + (p.boxCount || 0), 0);

    const record: DispatchedContainerRecord = {
      id: `dcont_${contNo.replace(/[^A-Z0-9]/g, '_')}`,
      containerNumber: contNo,
      sealNumber: (cont.sealNumber || dispatchedShipment.sealNumber || '').trim(),
      tareWeightKg: cont.tareWeightKg || 2150,
      carrierName: (dispatchedShipment.carrierName || '').trim(),
      vesselName: (dispatchedShipment.vesselName || '').trim(),
      voyageNumber: (dispatchedShipment.voyageNumber || '').trim(),
      bookingNumber: (dispatchedShipment.bookingNumber || cont.bookingNumber || '').trim(),
      shippingBillNumbers: (dispatchedShipment.shippingBillNumbers || '').trim(),
      shippingBillDate: (dispatchedShipment.shippingBillDate || '').trim(),
      shippingBillEntries: pairs,
      stuffingDate: (dispatchedShipment.stuffingDate || '').trim(),
      portGateInDate: (dispatchedShipment.portGateInDate || '').trim(),
      dispatchedAt: nowIso,
      updatedAt: nowIso,
      consigneeName: (dispatchedShipment.consigneeName || '').trim(),
      invoiceNumbers: Array.from(
        new Set([
          ...(scoped.invoiceNumbers || []),
          ...contPallets.map((p) => (p.invoiceNumber || '').trim()).filter(Boolean)
        ])
      ),
      sourceLedgerIds: dispatchedShipment.sourceLedgerIds || [],
      pallets: contPallets,
      palletCount: contPallets.length,
      totalUnits,
      totalGrossKg,
      totalNetKg,
      shipmentSnapshot: JSON.parse(JSON.stringify(dispatchedShipment))
    };

    nextByCont.set(contNo, record);
    changedRecords.push(record);
  });

  const merged = Array.from(nextByCont.values()).sort((a, b) =>
    (b.updatedAt || b.dispatchedAt || '').localeCompare(a.updatedAt || a.dispatchedAt || '')
  );
  saveStoredRecords(merged, changedRecords);
  return merged;
}

/**
 * Returns all dispatched containers sorted newest first, automatically synthesizing records
 * for any historical STUFFED_DISPATCHED ledger containers not yet in DISPATCHED_CONTAINERS_KEY.
 */
export function getDispatchedContainers(): DispatchedContainerRecord[] {
  const stored = loadStoredRecords();
  const byContKey = new Map<string, DispatchedContainerRecord>();
  stored.forEach((r) => {
    const k = normalizeContKey(r.containerNumber);
    if (k) byContKey.set(k, r);
  });

  const entries = getCFSLedgerEntries();
  const ledgerByCont = new Map<
    string,
    {
      containerNo: string;
      sealNo: string;
      entries: CFSLedgerEntry[];
      pallets: ExtractedPallet[];
      invoiceNos: Set<string>;
      ledgerIds: Set<string>;
      shippingBillNo: string;
      shippingBillDate: string;
      stuffingDate: string;
      portGateInDate: string;
      consigneeName: string;
      dispatchedAt: string;
    }
  >();

  entries.forEach((entry) => {
    const dispatchedPallets = (entry.pallets || []).filter((p) => p.status === 'STUFFED_DISPATCHED');
    if (dispatchedPallets.length === 0) return;

    dispatchedPallets.forEach((sp, idx) => {
      const cNo = (sp.containerNo || entry.containerNo || '').trim().toUpperCase();
      if (!cNo) return;
      let grp = ledgerByCont.get(cNo);
      if (!grp) {
        grp = {
          containerNo: cNo,
          sealNo: (entry.sealNo || '').trim(),
          entries: [],
          pallets: [],
          invoiceNos: new Set(),
          ledgerIds: new Set(),
          shippingBillNo: (entry.shippingBillNo || '').trim(),
          shippingBillDate: (entry.shippingBillDate || '').trim(),
          stuffingDate: (sp.stuffedDate || entry.stuffingDate || '').trim(),
          portGateInDate: (entry.portGateInDate || '').trim(),
          consigneeName: (entry.customer || '').trim(),
          dispatchedAt: entry.updatedAt || entry.createdAt || new Date().toISOString()
        };
        ledgerByCont.set(cNo, grp);
      }

      if (!grp.ledgerIds.has(entry.id)) {
        grp.ledgerIds.add(entry.id);
        grp.entries.push(entry);
      }
      if (entry.customInvoiceNo) grp.invoiceNos.add(entry.customInvoiceNo.trim());
      if (!grp.shippingBillNo && entry.shippingBillNo) grp.shippingBillNo = entry.shippingBillNo.trim();
      if (!grp.shippingBillDate && entry.shippingBillDate) grp.shippingBillDate = entry.shippingBillDate.trim();
      if (!grp.sealNo && entry.sealNo) grp.sealNo = entry.sealNo.trim();

      grp.pallets.push({
        id: sp.id || `dplt_${cNo}_${idx}`,
        palletNumber: String(sp.palletNumber),
        modelCode: sp.model || 'STANDARD',
        brand: sp.brand || '',
        invoiceNumber: sp.invoiceNumber || entry.customInvoiceNo || '',
        boxCount: sp.receivedBatteries || 0,
        grossWeightKg: sp.grossWeightKg || 0,
        netWeightKg: sp.netWeightKg || 0,
        sourceFile: 'CFS_WAREHOUSE'
      });
    });
  });

  // Backfill containers missing from explicit snapshot store or sync container ledger removals (e.g. Undo Dispatch)
  const reconciled: DispatchedContainerRecord[] = [];
  const seenKeys = new Set<string>();

  stored.forEach((rec) => {
    const k = normalizeContKey(rec.containerNumber);
    if (!k || !ledgerByCont.has(k)) {
      // Container was undone back to floor stock in ledger -> skip cleanly
      return;
    }
    seenKeys.add(k);
    reconciled.push(rec);
  });

  ledgerByCont.forEach((grp, key) => {
    if (seenKeys.has(key)) return;
    const stockUnits = grp.entries.flatMap((e) =>
      (e.pallets || []).filter(
        (p) => p.status === 'STUFFED_DISPATCHED' && normalizeContKey(p.containerNo || e.containerNo) === key
      )
    );
    const firstEntry = grp.entries[0];
    const sourceTruth = firstEntry?.finalInvoice?.sourceShipmentJson || firstEntry?.sourceShipmentJson;
    const synthesized = stockUnits.length > 0
      ? buildShipmentFromStockPallets(
          stockUnits.map((su) => ({ ...su, status: 'IN_WAREHOUSE' as const })),
          grp.consigneeName,
          firstEntry?.pod || '',
          firstEntry?.exporterShipper || ''
        )
      : sourceTruth || ({
          invoiceNumbers: Array.from(grp.invoiceNos),
          consigneeName: grp.consigneeName,
          pallets: grp.pallets
        } as unknown as ExtractedShipmentJSON);

    const pairs = parseShippingBillPairs(grp.shippingBillNo, grp.shippingBillDate);
    const totalGrossKg = toExactWeight(grp.pallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0));
    const totalNetKg = toExactWeight(grp.pallets.reduce((s, p) => s + (p.netWeightKg || 0), 0));
    const totalUnits = grp.pallets.reduce((s, p) => s + (p.boxCount || 0), 0);

    const snapshot: ExtractedShipmentJSON = {
      ...synthesized,
      isDispatched: true,
      dispatchedAt: grp.dispatchedAt,
      containerNumber: grp.containerNo,
      sealNumber: grp.sealNo,
      shippingBillNumbers: grp.shippingBillNo,
      shippingBillDate: grp.shippingBillDate,
      shippingBillEntries: pairs,
      stuffingDate: grp.stuffingDate,
      portGateInDate: grp.portGateInDate,
      invoiceNumbers: Array.from(grp.invoiceNos),
      sourceLedgerIds: Array.from(grp.ledgerIds),
      pallets: grp.pallets,
      totalPallets: grp.pallets.length,
      totalBoxes: totalUnits,
      grossWeightKg: totalGrossKg,
      netWeightKg: totalNetKg
    };

    reconciled.push({
      id: `dcont_${key.replace(/[^A-Z0-9]/g, '_')}`,
      containerNumber: grp.containerNo,
      sealNumber: grp.sealNo,
      tareWeightKg: snapshot.tareWeightKg || 2150,
      carrierName: snapshot.carrierName || '',
      vesselName: snapshot.vesselName || '',
      voyageNumber: snapshot.voyageNumber || '',
      bookingNumber: snapshot.bookingNumber || '',
      shippingBillNumbers: grp.shippingBillNo,
      shippingBillDate: grp.shippingBillDate,
      shippingBillEntries: pairs,
      stuffingDate: grp.stuffingDate,
      portGateInDate: grp.portGateInDate,
      dispatchedAt: grp.dispatchedAt,
      updatedAt: grp.dispatchedAt,
      consigneeName: grp.consigneeName,
      invoiceNumbers: Array.from(grp.invoiceNos),
      sourceLedgerIds: Array.from(grp.ledgerIds),
      pallets: grp.pallets,
      palletCount: grp.pallets.length,
      totalUnits,
      totalGrossKg,
      totalNetKg,
      shipmentSnapshot: snapshot
    });
  });

  return reconciled.sort((a, b) =>
    (b.updatedAt || b.dispatchedAt || '').localeCompare(a.updatedAt || a.dispatchedAt || '')
  );
}

/**
 * Updates Shipping Bill No(s), Dates, Seal, Vessel, Booking on a Dispatched Container,
 * syncs changes back into Warehouse CFS Ledger entries, regenerates DG & BL HTML manifests,
 * and replaces the previous DG & BL entries inside Docs Vault cleanly.
 */
export function regenerateDispatchedContainerDocuments(
  containerRecord: DispatchedContainerRecord,
  patch: {
    sealNumber: string;
    bookingNumber: string;
    carrierName: string;
    vesselName: string;
    voyageNumber: string;
    shippingBillNumbers: string;
    shippingBillDate: string;
    shippingBillEntries: ShippingBillPair[];
    stuffingDate: string;
    portGateInDate: string;
  }
): {
  updatedRecord: DispatchedContainerRecord;
  updatedShipment: ExtractedShipmentJSON;
  dgReplaced: boolean;
  blReplaced: boolean;
} {
  const nowIso = new Date().toISOString();
  const baseSnap = containerRecord.shipmentSnapshot;

  // Update the container inside full shipment snapshot (supporting single or multi-container snapshots)
  const updatedContainers = (baseSnap.containers && baseSnap.containers.length > 0)
    ? baseSnap.containers.map((c) => {
        if (normalizeContKey(c.containerNumber) === normalizeContKey(containerRecord.containerNumber)) {
          return {
            ...c,
            sealNumber: patch.sealNumber.trim(),
            bookingNumber: patch.bookingNumber.trim()
          };
        }
        return c;
      })
    : undefined;

  const isMultiCont = Boolean(updatedContainers && updatedContainers.length > 1);
  const fullCombinedContainers = updatedContainers
    ? updatedContainers.map((c) => c.containerNumber.trim()).filter(Boolean).join(', ')
    : containerRecord.containerNumber;
  const fullCombinedSeals = updatedContainers
    ? updatedContainers.map((c) => c.sealNumber.trim()).filter(Boolean).join(', ')
    : patch.sealNumber.trim();

  const updatedFullShipment: ExtractedShipmentJSON = {
    ...baseSnap,
    containerNumber: isMultiCont ? fullCombinedContainers : containerRecord.containerNumber,
    sealNumber: isMultiCont ? fullCombinedSeals : patch.sealNumber.trim(),
    bookingNumber: patch.bookingNumber.trim(),
    carrierName: patch.carrierName.trim(),
    vesselName: patch.vesselName.trim(),
    voyageNumber: patch.voyageNumber.trim(),
    shippingBillNumbers: patch.shippingBillNumbers.trim(),
    shippingBillDate: patch.shippingBillDate.trim(),
    shippingBillEntries: patch.shippingBillEntries,
    stuffingDate: patch.stuffingDate.trim(),
    portGateInDate: patch.portGateInDate.trim(),
    ...(updatedContainers ? { containers: updatedContainers } : {})
  };

  // Resolve DG and BL formats from user's Format Library
  const formats = getSavedFormats();
  const dgFormats = formats.filter((f) => f.documentType === 'DG');
  const blFormats = formats.filter((f) => f.documentType === 'BL');
  const recommendedDgId = patch.carrierName ? detectRecommendedDgTemplate(patch.carrierName) : DEFAULT_DG_FORMAT.formatId;
  const dgFormat = dgFormats.find((f) => f.formatId === recommendedDgId) || dgFormats[0] || DEFAULT_DG_FORMAT;
  const blFormat = blFormats[0] || DEFAULT_BL_FORMAT;

  // Build container-scoped DG payload for THIS container specifically
  const matchingCont = updatedContainers?.find(
    (c) => normalizeContKey(c.containerNumber) === normalizeContKey(containerRecord.containerNumber)
  );
  const scopedDgShipment: ExtractedShipmentJSON = matchingCont && updatedContainers && updatedContainers.length > 1
    ? buildContainerScopedShipment(updatedFullShipment, matchingCont.id)
    : {
        ...updatedFullShipment,
        containerNumber: containerRecord.containerNumber,
        sealNumber: patch.sealNumber.trim()
      };

  const dgFields = buildMappedManifest(
    scopedDgShipment,
    dgFormat,
    buildSafeContainerOverrides({}, isMultiCont)
  );
  const dgHtml = generateManifestHtml(scopedDgShipment, dgFormat, dgFields);
  archiveGeneratedManifestToVault('DG', scopedDgShipment, dgHtml, isMultiCont);

  const blFields = buildMappedManifest(updatedFullShipment, blFormat, {});
  const blHtml = generateManifestHtml(updatedFullShipment, blFormat, blFields);
  archiveGeneratedManifestToVault('BL', updatedFullShipment, blHtml);

  // Sync updated SB No(s) & Dates into linked Warehouse CFS Ledger rows
  const targetLedgerIds = new Set(containerRecord.sourceLedgerIds || []);
  const targetInvs = new Set(containerRecord.invoiceNumbers.map((i) => i.trim().toUpperCase()));
  const contKey = normalizeContKey(containerRecord.containerNumber);

  getCFSLedgerEntries().forEach((entry) => {
    const matchesEntry =
      targetLedgerIds.has(entry.id) ||
      targetInvs.has((entry.customInvoiceNo || '').trim().toUpperCase()) ||
      normalizeContKey(entry.containerNo) === contKey ||
      (entry.pallets || []).some((p) => normalizeContKey(p.containerNo) === contKey);

    if (!matchesEntry) return;

    addOrUpdateCFSEntry({
      ...entry,
      shippingBillNo: patch.shippingBillNumbers.trim(),
      shippingBillDate: patch.shippingBillDate.trim(),
      sealNo: isMultiCont ? fullCombinedSeals : patch.sealNumber.trim(),
      stuffingDate: patch.stuffingDate.trim() || entry.stuffingDate,
      portGateInDate: patch.portGateInDate.trim() || entry.portGateInDate,
      sourceShipmentJson: entry.sourceShipmentJson
        ? {
            ...entry.sourceShipmentJson,
            shippingBillNumbers: patch.shippingBillNumbers.trim(),
            shippingBillDate: patch.shippingBillDate.trim(),
            shippingBillEntries: patch.shippingBillEntries,
            bookingNumber: patch.bookingNumber.trim(),
            carrierName: patch.carrierName.trim(),
            vesselName: patch.vesselName.trim(),
            voyageNumber: patch.voyageNumber.trim()
          }
        : undefined,
      updatedAt: nowIso
    });
  });

  // Update persisted Dispatched Container Record + any sibling containers sharing the same shipmentSnapshot
  const updatedRecord: DispatchedContainerRecord = {
    ...containerRecord,
    sealNumber: patch.sealNumber.trim(),
    bookingNumber: patch.bookingNumber.trim(),
    carrierName: patch.carrierName.trim(),
    vesselName: patch.vesselName.trim(),
    voyageNumber: patch.voyageNumber.trim(),
    shippingBillNumbers: patch.shippingBillNumbers.trim(),
    shippingBillDate: patch.shippingBillDate.trim(),
    shippingBillEntries: patch.shippingBillEntries,
    stuffingDate: patch.stuffingDate.trim(),
    portGateInDate: patch.portGateInDate.trim(),
    updatedAt: nowIso,
    shipmentSnapshot: updatedFullShipment
  };

  const allStored = loadStoredRecords();
  const nextStored = allStored.some((r) => normalizeContKey(r.containerNumber) === contKey)
    ? allStored.map((r) => (normalizeContKey(r.containerNumber) === contKey ? updatedRecord : r))
    : [updatedRecord, ...allStored];
  saveStoredRecords(nextStored, [updatedRecord]);

  logAppActivity({
    category: 'DISPATCH',
    action: 'Regenerated Dispatched Docs (SB Update)',
    summary: `Updated SB [${patch.shippingBillNumbers || '—'}] on dispatched container ${containerRecord.containerNumber} & replaced DG/BL in Docs Vault`,
    containerNo: containerRecord.containerNumber,
    invoiceNo: containerRecord.invoiceNumbers.join(', '),
    customer: containerRecord.consigneeName,
    details: {
      shippingBillNumbers: patch.shippingBillNumbers,
      shippingBillDate: patch.shippingBillDate
    }
  });

  return {
    updatedRecord,
    updatedShipment: scopedDgShipment,
    dgReplaced: true,
    blReplaced: true
  };
}

export function getVaultDocsForDispatchedContainer(record: DispatchedContainerRecord) {
  const vault = getVaultIndex();
  const cKey = normalizeContKey(record.containerNumber);
  const invKeys = new Set(record.invoiceNumbers.map((i) => i.trim().toUpperCase()));

  const dgDoc = vault.find(
    (d) =>
      d.slot === 'DG_DECLARATION' &&
      (normalizeContKey(d.containerNo) === cKey ||
        invKeys.has((d.invoiceNo || '').trim().toUpperCase()))
  );
  const blDoc = vault.find(
    (d) =>
      d.slot === 'BILL_OF_LADING' &&
      (normalizeContKey(d.containerNo) === cKey ||
        invKeys.has((d.invoiceNo || '').trim().toUpperCase()) ||
        (d.linkedInvoiceNos || []).some((li) => invKeys.has(li.trim().toUpperCase())))
  );

  return { dgDoc, blDoc };
}
