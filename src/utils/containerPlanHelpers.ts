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
import {
  buildShipmentFromInventoryInvoices,
  getCFSLedgerEntries,
  toExactWeight
} from './inventoryStore.ts';
import { resolveShipmentBrandsLabel } from './manifestKeywordReference.ts';

export const SAVED_CONTAINER_PLANS_KEY = 'ekdant_saved_container_plans_v1';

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
  } catch (err) {
    console.warn('[containerPlanHelpers] Failed saving container plan:', err);
  }
  return next;
}

/**
 * Deletes a SavedContainerPlan by ID.
 */
export function deleteSavedContainerPlan(planId: string): SavedContainerPlan[] {
  if (typeof window === 'undefined') return [];
  const existing = getSavedContainerPlans();
  const next = existing.filter((p) => p.id !== planId);
  try {
    window.localStorage.setItem(SAVED_CONTAINER_PLANS_KEY, JSON.stringify(next));
  } catch (err) {
    console.warn('[containerPlanHelpers] Failed deleting saved container plan:', err);
  }
  return next;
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
