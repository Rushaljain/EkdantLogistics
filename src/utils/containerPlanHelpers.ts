// Aqua Total Logistics — Container Plan Helpers & Incremental Draft Store
// Supports invoice-grouped pallet selection, in-place Ready Invoice pulling,
// persistent Saved Container Plans, and safe per-container dispatch slicing.

import type {
  CFSLedgerEntry,
  ContainerAllocation,
  ExtractedPallet,
  ExtractedShipmentJSON,
  PalletStockUnit
} from '../types/index.ts';
import { CONTAINER_SPECS } from '../types/index.ts';
import { COMPANY_DEFAULTS } from '../config/companyDefaults.ts';
import {
  buildShipmentFromInventoryInvoices,
  getCFSLedgerEntries,
  toExactWeight
} from './inventoryStore.ts';
import {
  resolveShipmentBrandsLabel,
  formatIntegerToWordsUpper,
  sanitizeLegacyUnNumber
} from './manifestKeywordReference.ts';
import { cleanTechnicalName } from './dgTemplates.ts';
import {
  readDeletedTombstones,
  writeDeletedTombstones
} from './cloudJsonSync.ts';
import {
  createPostgresRealtimeSubscriber,
  deleteItemFromPostgresOrFallback,
  hydrateItemsFromPostgresOrFallback,
  upsertItemToPostgresOrFallback,
  type PostgresTableSyncConfig
} from './postgresTableSync.ts';

export const SAVED_CONTAINER_PLANS_KEY = 'ekdant_saved_container_plans_v1';
const SAVED_CONTAINER_PLANS_DELETED_KEY = 'ekdant_saved_container_plans_deleted_v1';
const SAVED_CONTAINER_PLANS_CLOUD_PATH = '__sync__/saved_container_plans_v1.json';
export const SAVED_PLANS_UPDATED_EVENT = 'ekdant-saved-plans-updated';

const SAVED_PLANS_SYNC_CONFIG: PostgresTableSyncConfig<SavedContainerPlan> = {
  table: 'cfs_saved_container_plans',
  channelName: 'ekdant-saved-plans-live-sync',
  itemsStorageKey: SAVED_CONTAINER_PLANS_KEY,
  deletedStorageKey: SAVED_CONTAINER_PLANS_DELETED_KEY,
  legacyRemotePath: SAVED_CONTAINER_PLANS_CLOUD_PATH,
  eventName: SAVED_PLANS_UPDATED_EVENT,
  maxLocalItems: 30,
  getTimestamp: (p) => p.updatedAt || '',
  isActiveForRetention: () => true,
  buildRowColumns: (p) => ({
    title: p.title || '',
    customer: p.customer || ''
  })
};

/**
 * Subscribes to live Supabase Realtime updates for Saved Container Plans across PCs.
 */
export const subscribeSavedContainerPlansRealtime = createPostgresRealtimeSubscriber(
  SAVED_PLANS_SYNC_CONFIG
);

export interface SavedContainerPlan {
  id: string;
  title: string;
  customer: string;
  updatedAt: string;
  activeContainerId: string;
  shipmentJson: ExtractedShipmentJSON;
  palletAllocationMap: Record<string, string>;
  containerCount: number;
  readyContainerCount: number;
  totalAllocatedPallets: number;
  reservedLedgerPalletIds: string[];
  dgCustomOverrides?: Record<string, string>;
  blCustomOverrides?: Record<string, string>;
  selectedDgFormatId?: string;
  selectedBlFormatId?: string;
}

export interface InvoicePalletGroup {
  invoiceNumber: string;
  brandLabel: string;
  pallets: ExtractedPallet[];
  totalBoxes: number;
  totalGrossKg: number;
  totalNetKg: number;
  allocatedToActiveCount: number;
  allocatedAnywhereCount: number;
  unallocatedCount: number;
}

export interface ReadyWarehouseInvoiceItem {
  entry: CFSLedgerEntry;
  availablePallets: PalletStockUnit[];
  totalUnits: number;
  totalGrossKg: number;
  totalNetKg: number;
  reservedByPlanTitle?: string;
}

const GP_SPECS = CONTAINER_SPECS['20GP'];

const isBlankSpec = (val?: string, disallowContainerPrefix = false): boolean => {
  const s = (val || '').trim();
  if (!s || s === '---') return true;
  if (disallowContainerPrefix && /^Container\s+\d+$/i.test(s)) return true;
  return false;
};

/**
 * Checks whether a single container has allocated pallets + Container No. + Seal No.
 */
export function isContainerItemSpecsReady(
  cont: Pick<ContainerAllocation, 'id' | 'containerNumber' | 'sealNumber'> & { containerNumber?: string; sealNumber?: string },
  allocatedPalletCount: number
): boolean {
  if (allocatedPalletCount <= 0) return false;
  return !isBlankSpec(cont.containerNumber, true) && !isBlankSpec(cont.sealNumber);
}

/**
 * Resolves the canonical invoice number for a pallet card consistently.
 */
export function resolvePalletInvoiceNumber(
  pallet: ExtractedPallet,
  shipmentJson: Pick<ExtractedShipmentJSON, 'invoiceNumbers'>
): string {
  const direct = (pallet.invoiceNumber || '').trim();
  if (direct) return direct;

  const invs = shipmentJson.invoiceNumbers || [];
  if (invs.length === 1 && invs[0]?.trim()) return invs[0].trim();

  if (invs.length > 1 && pallet.sourceFile) {
    const sfLower = pallet.sourceFile.toLowerCase();
    const matched = invs.find((inv) => inv && sfLower.includes(inv.toLowerCase()));
    if (matched) return matched.trim();
  }

  return invs[0]?.trim() || 'UNASSIGNED';
}

/**
 * Groups workspace pallets by Invoice # with live counts & weights relative to the active container.
 */
export function groupPalletsByInvoice(
  pallets: ExtractedPallet[],
  shipmentJson: Pick<ExtractedShipmentJSON, 'invoiceNumbers' | 'brandName'>,
  palletAllocationMap: Record<string, string>,
  activeContainerId: string,
  validContainerIds?: Set<string>
): InvoicePalletGroup[] {
  const groupMap = new Map<string, {
    invoiceNumber: string;
    brands: Set<string>;
    pallets: ExtractedPallet[];
    totalBoxes: number;
    totalGrossKg: number;
    totalNetKg: number;
    allocatedToActiveCount: number;
    allocatedAnywhereCount: number;
    unallocatedCount: number;
  }>();

  // Preserve shipment invoice ordering when possible
  (shipmentJson.invoiceNumbers || []).forEach((inv) => {
    const clean = (inv || '').trim();
    if (clean && !groupMap.has(clean)) {
      groupMap.set(clean, {
        invoiceNumber: clean,
        brands: new Set<string>(),
        pallets: [],
        totalBoxes: 0,
        totalGrossKg: 0,
        totalNetKg: 0,
        allocatedToActiveCount: 0,
        allocatedAnywhereCount: 0,
        unallocatedCount: 0
      });
    }
  });

  pallets.forEach((p) => {
    const invKey = resolvePalletInvoiceNumber(p, shipmentJson);
    let grp = groupMap.get(invKey);
    if (!grp) {
      grp = {
        invoiceNumber: invKey,
        brands: new Set<string>(),
        pallets: [],
        totalBoxes: 0,
        totalGrossKg: 0,
        totalNetKg: 0,
        allocatedToActiveCount: 0,
        allocatedAnywhereCount: 0,
        unallocatedCount: 0
      };
      groupMap.set(invKey, grp);
    }

    const brandStr = (p.brand || shipmentJson.brandName || '').trim();
    if (brandStr) grp.brands.add(brandStr);

    grp.pallets.push(p);
    grp.totalBoxes += p.boxCount || 0;
    grp.totalGrossKg = toExactWeight(grp.totalGrossKg + (p.grossWeightKg || 0));
    grp.totalNetKg = toExactWeight(grp.totalNetKg + (p.netWeightKg || 0));

    const rawContId = palletAllocationMap[p.palletNumber];
    const assignedCont = rawContId && (!validContainerIds || validContainerIds.has(rawContId))
      ? rawContId
      : undefined;
    if (assignedCont) {
      grp.allocatedAnywhereCount += 1;
      if (assignedCont === activeContainerId) {
        grp.allocatedToActiveCount += 1;
      }
    } else {
      grp.unallocatedCount += 1;
    }
  });

  return Array.from(groupMap.values())
    .filter((g) => g.pallets.length > 0)
    .map((g) => ({
      invoiceNumber: g.invoiceNumber,
      brandLabel: Array.from(g.brands).join(' / '),
      pallets: g.pallets,
      totalBoxes: g.totalBoxes,
      totalGrossKg: g.totalGrossKg,
      totalNetKg: g.totalNetKg,
      allocatedToActiveCount: g.allocatedToActiveCount,
      allocatedAnywhereCount: g.allocatedAnywhereCount,
      unallocatedCount: g.unallocatedCount
    }));
}

/**
 * Loads persisted Saved Container Plans from localStorage (newest first).
 */
export function getSavedContainerPlans(): SavedContainerPlan[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(SAVED_CONTAINER_PLANS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn('[containerPlanHelpers] Failed reading saved container plans:', err);
    return [];
  }
}

/**
 * Persists a SavedContainerPlan (upsert by id), capping at 30 recent plans.
 */
export function upsertSavedContainerPlan(plan: SavedContainerPlan): SavedContainerPlan[] {
  if (typeof window === 'undefined') return [plan];
  const existing = getSavedContainerPlans();
  const next = [plan, ...existing.filter((p) => p.id !== plan.id)].slice(0, 30);
  try {
    window.localStorage.setItem(SAVED_CONTAINER_PLANS_KEY, JSON.stringify(next));
    const deleted = readDeletedTombstones(SAVED_CONTAINER_PLANS_DELETED_KEY);
    if (deleted[plan.id]) {
      delete deleted[plan.id];
      writeDeletedTombstones(SAVED_CONTAINER_PLANS_DELETED_KEY, deleted);
    }
    window.dispatchEvent(new Event(SAVED_PLANS_UPDATED_EVENT));
  } catch (err) {
    console.warn('[containerPlanHelpers] Failed saving container plan:', err);
  }
  void upsertItemToPostgresOrFallback(SAVED_PLANS_SYNC_CONFIG, plan, next);
  return next;
}

/**
 * Deletes a SavedContainerPlan by ID and propagates deletion to cloud sync.
 */
export function deleteSavedContainerPlan(planId: string): SavedContainerPlan[] {
  if (typeof window === 'undefined') return [];
  const existing = getSavedContainerPlans();
  const next = existing.filter((p) => p.id !== planId);
  try {
    window.localStorage.setItem(SAVED_CONTAINER_PLANS_KEY, JSON.stringify(next));
    const deleted = readDeletedTombstones(SAVED_CONTAINER_PLANS_DELETED_KEY);
    deleted[planId] = new Date().toISOString();
    writeDeletedTombstones(SAVED_CONTAINER_PLANS_DELETED_KEY, deleted);
    window.dispatchEvent(new Event(SAVED_PLANS_UPDATED_EVENT));
  } catch (err) {
    console.warn('[containerPlanHelpers] Failed deleting saved container plan:', err);
  }
  void deleteItemFromPostgresOrFallback(SAVED_PLANS_SYNC_CONFIG, planId, next);
  return next;
}

/**
 * Pulls and merges Saved Container Plans from Supabase Postgres (or legacy Storage fallback).
 */
export async function hydrateSavedContainerPlansFromCloud(
  options: { silent?: boolean } = {}
): Promise<SavedContainerPlan[]> {
  return hydrateItemsFromPostgresOrFallback(SAVED_PLANS_SYNC_CONFIG, options);
}

/**
 * Lists Ready-to-Dispatch warehouse invoices available to pull into Container Plan,
 * excluding pallets already loaded into the current workspace shipment and annotating
 * pallets reserved in other Saved Container Plans.
 */
export function getReadyWarehouseInvoicesForPlan(
  currentShipment: ExtractedShipmentJSON,
  options: {
    currentPlanId?: string | null;
    includeOtherCustomers?: boolean;
  } = {}
): ReadyWarehouseInvoiceItem[] {
  const entries = getCFSLedgerEntries();
  const currentCustomerKey = (currentShipment.consigneeName || '').trim().toUpperCase();

  // Pallets already in workspace keyed by ledger pallet id or (invoice::palletNumber)
  const loadedLedgerPalletIds = new Set(currentShipment.selectedPalletIds || []);
  const loadedInvPltKeys = new Set<string>();
  (currentShipment.pallets || []).forEach((p) => {
    if (p.id) loadedLedgerPalletIds.add(p.id);
    const inv = resolvePalletInvoiceNumber(p, currentShipment).trim().toUpperCase();
    const pNum = String(p.palletNumber || '').trim().toUpperCase();
    if (pNum) loadedInvPltKeys.add(`${inv}::${pNum}`);
  });

  // Collect pallet reservations from OTHER saved container plans
  const reservedPalletToPlanTitle = new Map<string, string>();
  getSavedContainerPlans().forEach((plan) => {
    if (options.currentPlanId && plan.id === options.currentPlanId) return;
    (plan.reservedLedgerPalletIds || []).forEach((pid) => {
      if (pid && !reservedPalletToPlanTitle.has(pid)) {
        reservedPalletToPlanTitle.set(pid, plan.title);
      }
    });
  });

  const results: ReadyWarehouseInvoiceItem[] = [];

  entries.forEach((entry) => {
    if (!entry.finalInvoiceUploaded) return;
    const entryCustKey = (entry.customer || '').trim().toUpperCase();
    if (!options.includeOtherCustomers && currentCustomerKey && entryCustKey && entryCustKey !== currentCustomerKey) {
      return;
    }

    const invKey = (entry.customInvoiceNo || '').trim().toUpperCase();
    const availablePallets = (entry.pallets || []).filter((p) => {
      if (p.status !== 'IN_WAREHOUSE' || (p.receivedBatteries || 0) <= 0) return false;
      if (loadedLedgerPalletIds.has(p.id)) return false;
      const pNumKey = String(p.palletNumber || '').trim().toUpperCase();
      if (invKey && pNumKey && loadedInvPltKeys.has(`${invKey}::${pNumKey}`)) return false;
      return true;
    });

    if (availablePallets.length === 0) return;

    const totalUnits = availablePallets.reduce((sum, p) => sum + (p.receivedBatteries || 0), 0);
    const totalGrossKg = toExactWeight(availablePallets.reduce((sum, p) => sum + (p.grossWeightKg || 0), 0));
    const totalNetKg = toExactWeight(availablePallets.reduce((sum, p) => sum + (p.netWeightKg || 0), 0));
    const reservedMatch = availablePallets.find((p) => reservedPalletToPlanTitle.has(p.id));

    results.push({
      entry,
      availablePallets,
      totalUnits,
      totalGrossKg,
      totalNetKg,
      reservedByPlanTitle: reservedMatch ? reservedPalletToPlanTitle.get(reservedMatch.id) : undefined
    });
  });

  return results;
}

/**
 * Merges newly selected Warehouse invoice pallets into an active ExtractedShipmentJSON
 * WITHOUT discarding existing container allocations or user-entered DG/BL/Container specs.
 * Newly pulled pallets start unallocated (left panel) or can be assigned straight into activeContainerId.
 */
export function mergeReadyInvoicesIntoShipment(
  currentShipment: ExtractedShipmentJSON,
  selections: Array<{ entry: CFSLedgerEntry; palletIds: string[] }>,
  options: {
    assignToContainerId?: string;
    currentAllocatedCountInTarget?: number;
    currentAllocatedGrossInTarget?: number;
  } = {}
): {
  updatedShipment: ExtractedShipmentJSON;
  addedPallets: ExtractedPallet[];
  assignedCount: number;
  overflowCount: number;
} {
  if (selections.length === 0) {
    return {
      updatedShipment: currentShipment,
      addedPallets: [],
      assignedCount: 0,
      overflowCount: 0
    };
  }

  const incomingTruth = buildShipmentFromInventoryInvoices(selections);

  // Build exact lookup from (invoiceNumber::palletNumber) -> ledger PalletStockUnit.id
  const ledgerIdLookup = new Map<string, string>();
  const addedLedgerIds: string[] = [];
  selections.forEach(({ entry, palletIds }) => {
    const idSet = new Set(palletIds);
    const invKey = (entry.customInvoiceNo || '').trim().toUpperCase();
    (entry.pallets || []).forEach((sp) => {
      if (idSet.has(sp.id)) {
        addedLedgerIds.push(sp.id);
        const pNumKey = String(sp.palletNumber || '').trim().toUpperCase();
        ledgerIdLookup.set(`${invKey}::${pNumKey}`, sp.id);
        if (!ledgerIdLookup.has(pNumKey)) ledgerIdLookup.set(pNumKey, sp.id);
      }
    });
  });

  const existingPallets = [...(currentShipment.pallets || [])];
  const existingKeys = new Set(
    existingPallets.map((p) => {
      const inv = resolvePalletInvoiceNumber(p, currentShipment).trim().toUpperCase();
      return `${inv}::${String(p.palletNumber || '').trim().toUpperCase()}`;
    })
  );

  const newlyAddedPallets: ExtractedPallet[] = [];
  (incomingTruth.pallets || []).forEach((p, idx) => {
    const inv = resolvePalletInvoiceNumber(p, incomingTruth).trim().toUpperCase();
    const pNumKey = String(p.palletNumber || '').trim().toUpperCase();
    const composite = `${inv}::${pNumKey}`;
    if (existingKeys.has(composite)) return;
    existingKeys.add(composite);
    const matchedLedgerId = ledgerIdLookup.get(composite) || ledgerIdLookup.get(pNumKey);
    newlyAddedPallets.push({
      ...p,
      id: p.id || matchedLedgerId || `plt_${p.palletNumber}_pull_${Date.now()}_${idx}`,
      invoiceNumber: p.invoiceNumber || (inv !== 'UNASSIGNED' ? inv : undefined)
    });
  });

  const mergedPallets = [...existingPallets, ...newlyAddedPallets];
  const mergedInvoiceNos = Array.from(
    new Set([
      ...(currentShipment.invoiceNumbers || []),
      ...(incomingTruth.invoiceNumbers || []),
      ...selections.map((s) => s.entry.customInvoiceNo).filter(Boolean)
    ].map((s) => s.trim()).filter(Boolean))
  );
  const mergedInvoiceDates = Array.from(
    new Set([
      ...(currentShipment.invoiceDates || []),
      ...(incomingTruth.invoiceDates || []),
      ...selections.map((s) => s.entry.invoiceDate || '').filter(Boolean)
    ].map((s) => s.trim()).filter(Boolean))
  );
  const mergedSourceLedgerIds = Array.from(
    new Set([...(currentShipment.sourceLedgerIds || []), ...selections.map((s) => s.entry.id)])
  );
  const mergedSelectedPalletIds = Array.from(
    new Set([
      ...(currentShipment.selectedPalletIds || []),
      ...(incomingTruth.selectedPalletIds || []),
      ...addedLedgerIds
    ])
  );

  // Optionally place newly added pallets into active container within 20' GP limits
  let updatedContainers = [...(currentShipment.containers || [])];
  let assignedCount = 0;
  let overflowCount = 0;

  if (options.assignToContainerId && newlyAddedPallets.length > 0 && updatedContainers.length > 0) {
    let runningCount = options.currentAllocatedCountInTarget ?? 0;
    let runningGross = options.currentAllocatedGrossInTarget ?? 0;
    const assignedIndices: number[] = [];
    const startIdx = existingPallets.length;

    newlyAddedPallets.forEach((p, offset) => {
      if (runningCount + 1 <= GP_SPECS.maxPallets && runningGross + (p.grossWeightKg || 0) <= GP_SPECS.maxPayloadKg) {
        assignedIndices.push(startIdx + offset);
        runningCount += 1;
        runningGross += p.grossWeightKg || 0;
        assignedCount += 1;
      } else {
        overflowCount += 1;
      }
    });

    if (assignedIndices.length > 0) {
      updatedContainers = updatedContainers.map((c) => {
        if (c.id !== options.assignToContainerId) return c;
        const mergedIdxSet = Array.from(new Set([...(c.palletIndices || []), ...assignedIndices]));
        const cPallets = mergedIdxSet.map((i) => mergedPallets[i]).filter(Boolean);
        return {
          ...c,
          palletIndices: mergedIdxSet,
          assignedPalletIds: cPallets.map((p) => p.palletNumber),
          pallets: cPallets as any,
          totalPallets: cPallets.length,
          totalPackages: cPallets.reduce((s, p) => s + (p.boxCount || 0), 0),
          totalGrossWeightKg: toExactWeight(cPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0)),
          totalNetWeightKg: toExactWeight(cPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0))
        };
      });
    }
  }

  const combinedBrand = resolveShipmentBrandsLabel({
    ...currentShipment,
    brandName: [currentShipment.brandName, incomingTruth.brandName].filter(Boolean).join(' / '),
    pallets: mergedPallets
  });

  const updatedShipment: ExtractedShipmentJSON = {
    ...currentShipment,
    uploadMode: mergedInvoiceNos.length > 1 ? 'MULTI_INVOICE' : currentShipment.uploadMode,
    invoiceNumbers: mergedInvoiceNos,
    invoiceDates: mergedInvoiceDates,
    brandName: combinedBrand || currentShipment.brandName,
    pallets: mergedPallets,
    containers: updatedContainers,
    sourceLedgerIds: mergedSourceLedgerIds,
    selectedPalletIds: mergedSelectedPalletIds,
    shipperReference: mergedInvoiceNos.join(', ') || currentShipment.shipperReference
  };

  return {
    updatedShipment,
    addedPallets: newlyAddedPallets,
    assignedCount,
    overflowCount
  };
}

/**
 * Resolves exact CFS ledger pallet IDs belonging to a subset of workspace pallets
 * so partial-container Stock-Out only deducts pallets actually stuffed in ready containers.
 */
export function resolveLedgerPalletIdsForWorkspacePallets(
  targetPallets: ExtractedPallet[],
  shipmentJson: Pick<ExtractedShipmentJSON, 'sourceLedgerIds' | 'invoiceNumbers'>
): { ledgerPalletIds: string[]; ledgerIds: string[]; invoiceNumbers: string[] } {
  const entries = getCFSLedgerEntries();
  const sourceLedgerSet = new Set(shipmentJson.sourceLedgerIds || []);
  const targetInvSet = new Set(
    targetPallets
      .map((p) => resolvePalletInvoiceNumber(p, shipmentJson).trim().toUpperCase())
      .filter((inv) => inv && inv !== 'UNASSIGNED')
  );

  const exactIdSet = new Set<string>(
    targetPallets.map((p) => p.id || '').filter((id) => Boolean(id) && !id.startsWith('plt_'))
  );
  const targetCompositeKeys = new Set(
    targetPallets.map((p) => {
      const inv = resolvePalletInvoiceNumber(p, shipmentJson).trim().toUpperCase();
      return `${inv}::${String(p.palletNumber || '').trim().toUpperCase()}`;
    })
  );
  const targetPalletNums = new Set(
    targetPallets.map((p) => String(p.palletNumber || '').trim().toUpperCase()).filter(Boolean)
  );

  const matchedPalletIds: string[] = [];
  const matchedLedgerIds: string[] = [];
  const matchedInvoices: string[] = [];

  entries.forEach((entry) => {
    const entryInvUpper = (entry.customInvoiceNo || '').trim().toUpperCase();
    const matchesEntry =
      (sourceLedgerSet.size > 0 && sourceLedgerSet.has(entry.id)) ||
      (targetInvSet.size > 0 && targetInvSet.has(entryInvUpper));
    if (!matchesEntry) return;

    let entryUsed = false;
    (entry.pallets || []).forEach((sp) => {
      if (sp.status !== 'IN_WAREHOUSE' || (sp.receivedBatteries || 0) <= 0) return;
      const pNumUpper = String(sp.palletNumber || '').trim().toUpperCase();
      const matched =
        exactIdSet.has(sp.id) ||
        targetCompositeKeys.has(`${entryInvUpper}::${pNumUpper}`) ||
        (targetInvSet.size === 0 && targetPalletNums.has(pNumUpper));

      if (matched) {
        matchedPalletIds.push(sp.id);
        entryUsed = true;
      }
    });

    if (entryUsed) {
      matchedLedgerIds.push(entry.id);
      if (entry.customInvoiceNo) matchedInvoices.push(entry.customInvoiceNo);
    }
  });

  return {
    ledgerPalletIds: Array.from(new Set(matchedPalletIds)),
    ledgerIds: Array.from(new Set(matchedLedgerIds)),
    invoiceNumbers: Array.from(new Set(matchedInvoices))
  };
}

/**
 * Splits a multi-container workspace into:
 * - readyContainers: have >=1 pallet AND valid Container No. + Seal No.
 * - draftContainers: empty OR missing Container/Seal No.
 */
export function partitionContainersByReadiness(shipment: ExtractedShipmentJSON): {
  readyContainers: ContainerAllocation[];
  draftContainers: ContainerAllocation[];
  readyPallets: ExtractedPallet[];
  remainingPallets: ExtractedPallet[];
} {
  const containers = shipment.containers || [];
  const pallets = shipment.pallets || [];

  const readyContainers: ContainerAllocation[] = [];
  const draftContainers: ContainerAllocation[] = [];
  const readyIdxSet = new Set<number>();
  const readyNumSet = new Set<string>();

  containers.forEach((c) => {
    const indices = c.palletIndices || [];
    const assignedNums = c.assignedPalletIds || [];
    const count = Math.max(indices.length, assignedNums.length);
    if (isContainerItemSpecsReady(c, count)) {
      readyContainers.push(c);
      indices.forEach((i) => readyIdxSet.add(i));
      assignedNums.forEach((n) => readyNumSet.add(String(n).trim()));
    } else {
      draftContainers.push(c);
    }
  });

  const readyPallets: ExtractedPallet[] = [];
  const remainingPallets: ExtractedPallet[] = [];
  pallets.forEach((p, idx) => {
    if (readyIdxSet.has(idx) || readyNumSet.has(String(p.palletNumber).trim())) {
      readyPallets.push(p);
    } else {
      remainingPallets.push(p);
    }
  });

  return { readyContainers, draftContainers, readyPallets, remainingPallets };
}

export interface PlanContainerShape {
  id: string;
  label: string;
  containerNumber: string;
  sealNumber: string;
  containerType: '20GP' | '40GP' | '40HC' | '45HC';
  tareWeightKg: number;
  bookingNumber?: string;
  palletIndices?: number[];
}

/**
 * Allocates target pallets across containers using Invoice-First Bin-Packing with strict 25,000 kg / 34-pallet caps:
 * - Same-invoice pallets are placed together in one container whenever they fit (<= 25,000 kg and <= 34 pallets).
 * - If an invoice would breach 25,000 kg or 34 pallets in existing containers, a new 20' GP container is spawned.
 * - If a single invoice exceeds 25,000 kg or 34 pallets on its own, overflow pallets spill cleanly into new containers.
 */
export function allocatePalletsInvoiceFirst(
  allPallets: ExtractedPallet[],
  targetPalletNumbers: Set<string>,
  existingContainers: PlanContainerShape[],
  existingAllocationMap: Record<string, string>,
  shipmentContext: Pick<ExtractedShipmentJSON, 'invoiceNumbers'>,
  options: {
    preferredContainerId?: string;
    bookingNumber?: string;
    redistributeAll?: boolean;
  } = {}
): {
  nextContainers: PlanContainerShape[];
  nextAllocationMap: Record<string, string>;
  createdContainerCount: number;
  lastTargetContainerId: string;
} {
  const maxPallets = GP_SPECS.maxPallets;
  const maxPayloadKg = GP_SPECS.maxPayloadKg;
  const defaultTareKg = GP_SPECS.tareWeightKg;

  const baseContainers: PlanContainerShape[] = existingContainers.length > 0
    ? existingContainers.map((c) => ({ ...c }))
    : [{
        id: 'container-1',
        label: 'Container 1',
        containerNumber: '',
        sealNumber: '',
        containerType: '20GP',
        tareWeightKg: defaultTareKg,
        bookingNumber: options.bookingNumber || '',
        palletIndices: []
      }];

  const nextMap: Record<string, string> = options.redistributeAll ? {} : { ...existingAllocationMap };
  if (!options.redistributeAll) {
    // Unallocate target pallets first so they can be cleanly co-placed by invoice
    targetPalletNumbers.forEach((pNum) => {
      delete nextMap[pNum];
    });
  }

  // Track live capacity metrics per container ID
  const containerStats = new Map<string, { count: number; grossKg: number }>();
  baseContainers.forEach((c) => containerStats.set(c.id, { count: 0, grossKg: 0 }));

  allPallets.forEach((p) => {
    const cId = nextMap[p.palletNumber];
    if (cId && containerStats.has(cId)) {
      const stat = containerStats.get(cId)!;
      stat.count += 1;
      stat.grossKg += p.grossWeightKg || 0;
    }
  });

  const getNextNum = () => {
    const maxExisting = baseContainers.reduce((max, c) => {
      const m = c.id.match(/(\d+)$/);
      return Math.max(max, m ? Number(m[1]) : 0);
    }, baseContainers.length);
    return maxExisting + 1;
  };

  let createdCount = 0;
  let lastAssignedContId = options.preferredContainerId || baseContainers[0].id;

  const spawnNewContainer = (): PlanContainerShape => {
    const n = getNextNum();
    const newCont: PlanContainerShape = {
      id: `container-${n}`,
      label: `Container ${n}`,
      containerNumber: '',
      sealNumber: '',
      containerType: '20GP',
      tareWeightKg: defaultTareKg,
      bookingNumber: options.bookingNumber || '',
      palletIndices: []
    };
    baseContainers.push(newCont);
    containerStats.set(newCont.id, { count: 0, grossKg: 0 });
    createdCount += 1;
    return newCont;
  };

  // Ordered candidate search starting with preferredContainerId
  const getOrderedContainers = (): PlanContainerShape[] => {
    if (!options.preferredContainerId) return baseContainers;
    const pref = baseContainers.find((c) => c.id === options.preferredContainerId);
    if (!pref) return baseContainers;
    return [pref, ...baseContainers.filter((c) => c.id !== options.preferredContainerId)];
  };

  // Group target pallets by invoiceNumber preserving encounter order
  const targetPallets = allPallets.filter((p) => targetPalletNumbers.has(p.palletNumber));
  const grouped: Array<{ inv: string; pallets: ExtractedPallet[]; totalGross: number }> = [];
  const grpIdxMap = new Map<string, number>();

  targetPallets.forEach((p) => {
    const inv = resolvePalletInvoiceNumber(p, shipmentContext).toUpperCase();
    let idx = grpIdxMap.get(inv);
    if (idx === undefined) {
      idx = grouped.length;
      grpIdxMap.set(inv, idx);
      grouped.push({ inv, pallets: [], totalGross: 0 });
    }
    grouped[idx].pallets.push(p);
    grouped[idx].totalGross += p.grossWeightKg || 0;
  });

  for (const grp of grouped) {
    const fitsWhollyInOne = grp.pallets.length <= maxPallets && grp.totalGross <= maxPayloadKg;
    if (fitsWhollyInOne) {
      const fittingCont = getOrderedContainers().find((c) => {
        const st = containerStats.get(c.id)!;
        return st.count + grp.pallets.length <= maxPallets && st.grossKg + grp.totalGross <= maxPayloadKg;
      });
      const destCont = fittingCont || spawnNewContainer();
      const destStat = containerStats.get(destCont.id)!;
      grp.pallets.forEach((p) => {
        nextMap[p.palletNumber] = destCont.id;
        destStat.count += 1;
        destStat.grossKg += p.grossWeightKg || 0;
      });
      lastAssignedContId = destCont.id;
      continue;
    }

    // Group alone exceeds 25,000 kg or 34 pallets -> fill current/empty container up to caps and spawn new ones for overflow
    for (const p of grp.pallets) {
      const pGross = p.grossWeightKg || 0;
      let destCont = getOrderedContainers().find((c) => {
        const st = containerStats.get(c.id)!;
        return st.count === 0 || (st.count + 1 <= maxPallets && st.grossKg + pGross <= maxPayloadKg);
      });
      if (!destCont) {
        destCont = spawnNewContainer();
      }
      const st = containerStats.get(destCont.id)!;
      nextMap[p.palletNumber] = destCont.id;
      st.count += 1;
      st.grossKg += pGross;
      lastAssignedContId = destCont.id;
    }
  }

  return {
    nextContainers: baseContainers,
    nextAllocationMap: nextMap,
    createdContainerCount: createdCount,
    lastTargetContainerId: lastAssignedContId
  };
}

export interface ShippingBillPair {
  number: string;
  date: string;
  invoiceNo?: string;
}

/**
 * Cleans a single raw Shipping Bill token: strips repeated "SB NO." prefixes
 * and extracts any inline "DT. DD/MM/YYYY" date into { number, date }.
 */
function cleanSingleShippingBillToken(rawToken: string): { number: string; inlineDate: string } {
  let token = (rawToken || '').trim();
  let inlineDate = '';
  const dtMatch = token.match(/\b(?:DT\.?|DATE)\s*[:.-]?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/i);
  if (dtMatch) {
    inlineDate = dtMatch[1].trim();
    token = token.replace(dtMatch[0], '').trim();
  }
  token = token.replace(/^(?:SB\.?\s*(?:NO\.?)?\s*[:.-]?\s*)+/i, '').trim();
  // A bare date token (e.g. "08/12/2026") is a date, never a Shipping Bill number
  if (/^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(token)) {
    if (!inlineDate) inlineDate = token;
    token = '';
  }
  return { number: token, inlineDate };
}

/**
 * Parses comma/newline-separated shippingBillNumbers & shippingBillDate (or explicit shippingBillEntries)
 * into clean 1:1 paired rows for UI editing and document formatting without splitting DD/MM/YYYY dates on "/".
 */
export function parseShippingBillPairs(
  sbNumbers?: string,
  sbDates?: string,
  sbEntries?: Array<{ number: string; date: string; invoiceNo?: string }>,
  defaultDate = ''
): ShippingBillPair[] {
  if (sbEntries && sbEntries.length > 0) {
    return sbEntries
      .map((e, idx) => {
        const cleaned = cleanSingleShippingBillToken(e.number || '');
        const dt = (e.date || cleaned.inlineDate || (idx === 0 && cleaned.number ? defaultDate : '')).trim();
        const inv = (e.invoiceNo || '').trim();
        return {
          number: cleaned.number,
          date: dt,
          ...(inv ? { invoiceNo: inv } : {})
        };
      })
      .filter((p) => p.number || p.date || p.invoiceNo);
  }

  const rawTokens = (sbNumbers || '')
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const rawDates = (sbDates || '')
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);

  const cleanedTokens = rawTokens.map((t) => cleanSingleShippingBillToken(t));
  const numItems = cleanedTokens.filter((c) => Boolean(c.number));
  const leakedDatesFromNums = cleanedTokens.filter((c) => !c.number && Boolean(c.inlineDate)).map((c) => c.inlineDate);
  const poolDates = rawDates.length > 0 ? rawDates : leakedDatesFromNums;

  if (numItems.length === 0 && poolDates.length === 0) {
    return [{ number: '', date: defaultDate }];
  }

  const count = Math.max(1, numItems.length);
  const pairs: ShippingBillPair[] = [];
  for (let i = 0; i < count; i++) {
    const item = numItems[i];
    const dt = (
      item?.inlineDate ||
      poolDates[i] ||
      (poolDates.length === 1 ? poolDates[0] : '') ||
      (i === 0 && item?.number ? defaultDate : '')
    ).trim();
    pairs.push({ number: item?.number || '', date: dt });
  }
  return pairs;
}

/**
 * Serializes paired Shipping Bill rows back into comma-separated strings + explicit array.
 */
export function serializeShippingBillPairs(pairs: ShippingBillPair[]): {
  shippingBillNumbers: string;
  shippingBillDate: string;
  shippingBillEntries: ShippingBillPair[];
} {
  const safePairs = pairs.length > 0 ? pairs : [{ number: '', date: '' }];
  return {
    shippingBillNumbers: safePairs.map((p) => p.number.trim()).filter(Boolean).join(', '),
    shippingBillDate: safePairs.map((p) => p.date.trim()).filter(Boolean).join(', '),
    shippingBillEntries: safePairs.map((p) => ({
      number: p.number,
      date: p.date,
      ...(p.invoiceNo?.trim() ? { invoiceNo: p.invoiceNo.trim() } : {})
    }))
  };
}

/**
 * Formats paired Shipping Bill Numbers + Dates cleanly for manifests (e.g. "5622160 DT. 16.10.2026, 5622161 DT. 17.10.2026").
 */
export function formatPairedShippingBillsForDoc(
  sbNumbers?: string,
  sbDates?: string,
  sbEntries?: Array<{ number: string; date: string }>
): string {
  const pairs = parseShippingBillPairs(sbNumbers, sbDates, sbEntries).filter((p) => p.number.trim());
  if (pairs.length === 0) return '';
  return pairs
    .map((p) => (p.date.trim() ? `${p.number.trim()} DT. ${p.date.trim()}` : p.number.trim()))
    .join(', ');
}

/**
 * Shared Bill of Lading Description of Goods builder used by both WYSIWYG preview and DOCX/HTML export.
 */
export function buildStandardBlCargoDescription(s: ExtractedShipmentJSON): string {
  const contCount = s.containers && s.containers.length > 0 ? s.containers.length : 1;
  const pCount = s.pallets?.length || s.totalPallets || 0;
  const brand = resolveShipmentBrandsLabel(s);

  const sections: string[] = [];

  const rawType = (s.containerType || '').toUpperCase();
  const contType = rawType.includes('40') ? "40' FCL" : "20' FCL";
  const headerLines = [`${contCount} X ${contType} SAID TO CONTAIN`];
  if (pCount > 0) {
    headerLines.push(`TOTAL ${pCount} PALLETS`);
    headerLines.push(`(TOTAL ${formatIntegerToWordsUpper(pCount)} PALLETS ONLY)`);
  }
  sections.push(headerLines.join('\n'));

  sections.push(cleanTechnicalName(s.productDescription) || COMPANY_DEFAULTS.technicalName);

  if (brand) {
    sections.push(`BRAND: ${brand}`);
  }
  const hs = s.hsnCode || (s as any).hsCode || COMPANY_DEFAULTS.hsnCode;
  if (hs) {
    sections.push(`H.S. CODE NO. ${hs}`);
  }

  const sbPairs = parseShippingBillPairs(
    s.shippingBillNumbers,
    s.shippingBillDate,
    s.shippingBillEntries
  ).filter((p) => p.number.trim());
  if (sbPairs.length > 0) {
    const sbLines = sbPairs.map((p) => {
      const num = p.number.trim().replace(/^SB\.?\s*NO\.?\s*/i, '');
      const dt = p.date.trim();
      return dt ? `SB.NO. ${num} DT.${dt}` : `SB.NO. ${num}`;
    });
    sections.push(sbLines.join('\n'));
  }

  const un = sanitizeLegacyUnNumber(s.unNumber, s.properShippingName, s.productDescription);
  const imo = s.imoClass ? s.imoClass : COMPANY_DEFAULTS.imoClass;
  const pg = s.packingGroup ? s.packingGroup : COMPANY_DEFAULTS.packingGroup;
  sections.push(`UN NO. ${un}\nIMCO CLASS: ${imo}\nPG: ${pg}`);

  const rawFreight = s.freightTerms ? s.freightTerms.replace(/freight\s*/i, '').trim().toUpperCase() : 'COLLECT';
  sections.push(`FREIGHT ${rawFreight}`);

  const freeTime = (s.freeTimeClause || COMPANY_DEFAULTS.freeTimeClause)
    .replace(/^["“”']+|["“”']+$/g, '')
    .trim();
  sections.push(`“${freeTime}”`);

  return sections.join('\n\n');
}

export interface SavedPlanOverlapMatch {
  plan: SavedContainerPlan;
  matchedPalletCount: number;
  matchedPalletNumbers: string[];
  matchedInvoices: string[];
}

/**
 * Checks whether any pallets (or invoices when pallet IDs are absent) in a warehouse shipment
 * are already present in a SavedContainerPlan in the Dispatch Tool.
 */
export function findSavedPlanOverlapForShipment(
  shipment: ExtractedShipmentJSON,
  plans?: SavedContainerPlan[]
): SavedPlanOverlapMatch | null {
  const savedPlans = plans ?? getSavedContainerPlans();
  if (!savedPlans || savedPlans.length === 0) return null;

  const targetPalletIds = new Set<string>([
    ...(shipment.selectedPalletIds || []).filter(Boolean),
    ...(shipment.pallets || []).map((p) => p.id).filter((id): id is string => Boolean(id))
  ]);

  const targetPalletKeys = new Set<string>();
  const targetPalletNumberMap = new Map<string, string>();
  (shipment.pallets || []).forEach((p) => {
    const pNum = String(p.palletNumber || '').trim().toUpperCase();
    if (!pNum || pNum === 'NULL') return;
    const inv = (p.invoiceNumber || shipment.invoiceNumbers?.[0] || '').trim().toUpperCase();
    const key = inv ? `${inv}::${pNum}` : pNum;
    targetPalletKeys.add(key);
    targetPalletNumberMap.set(key, String(p.palletNumber || '').trim());
  });

  const targetInvoices = new Set<string>(
    (shipment.invoiceNumbers || [])
      .map((inv) => inv.trim().toUpperCase())
      .filter(Boolean)
  );

  let bestMatch: SavedPlanOverlapMatch | null = null;

  for (const plan of savedPlans) {
    const planPalletIds = new Set<string>([
      ...(plan.reservedLedgerPalletIds || []).filter(Boolean),
      ...(plan.shipmentJson?.selectedPalletIds || []).filter(Boolean),
      ...(plan.shipmentJson?.pallets || []).map((p) => p.id).filter((id): id is string => Boolean(id))
    ]);

    const planPalletKeys = new Set<string>();
    const planPalletNumberById = new Map<string, string>();
    (plan.shipmentJson?.pallets || []).forEach((p) => {
      const pNum = String(p.palletNumber || '').trim();
      const pNumUpper = pNum.toUpperCase();
      if (p.id && pNum) {
        planPalletNumberById.set(p.id, pNum);
      }
      if (!pNumUpper || pNumUpper === 'NULL') return;
      const inv = (p.invoiceNumber || plan.shipmentJson?.invoiceNumbers?.[0] || '').trim().toUpperCase();
      planPalletKeys.add(inv ? `${inv}::${pNumUpper}` : pNumUpper);
    });

    const matchedPalletNumbersSet = new Set<string>();
    targetPalletIds.forEach((id) => {
      if (planPalletIds.has(id)) {
        const label =
          planPalletNumberById.get(id) ||
          (shipment.pallets || []).find((p) => p.id === id)?.palletNumber ||
          id;
        matchedPalletNumbersSet.add(String(label).trim());
      }
    });
    targetPalletKeys.forEach((key) => {
      if (planPalletKeys.has(key)) {
        matchedPalletNumbersSet.add(targetPalletNumberMap.get(key) || key);
      }
    });

    const planInvoices = new Set<string>(
      (plan.shipmentJson?.invoiceNumbers || [])
        .map((inv) => inv.trim().toUpperCase())
        .filter(Boolean)
    );
    const matchedInvoices: string[] = [];
    targetInvoices.forEach((inv) => {
      if (planInvoices.has(inv)) matchedInvoices.push(inv);
    });

    const hasPalletOverlap = matchedPalletNumbersSet.size > 0;
    const hasInvoiceOnlyOverlap = targetPalletIds.size === 0 && targetPalletKeys.size === 0 && matchedInvoices.length > 0;

    if (!hasPalletOverlap && !hasInvoiceOnlyOverlap) continue;

    const candidate: SavedPlanOverlapMatch = {
      plan,
      matchedPalletCount: matchedPalletNumbersSet.size,
      matchedPalletNumbers: Array.from(matchedPalletNumbersSet),
      matchedInvoices
    };

    if (
      !bestMatch ||
      candidate.matchedPalletCount > bestMatch.matchedPalletCount ||
      (candidate.matchedPalletCount === bestMatch.matchedPalletCount &&
        candidate.matchedInvoices.length > bestMatch.matchedInvoices.length)
    ) {
      bestMatch = candidate;
    }
  }

  return bestMatch;
}


