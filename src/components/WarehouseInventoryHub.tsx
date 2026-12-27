// Ekdant Logistics - Warehouse Inventory
// Clean, simplified operator UI: 3 KPI Cards + Section Dropdown (Inventory, Monthly Live Reports, Inventory Logs)

import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  Boxes,
  CheckCircle2,
  ArrowRight,
  Search,
  X,
  History,
  Plus,
  Trash2,
  AlertTriangle,
  Package,
  Pencil,
  ChevronDown,
  RotateCcw,
  Layers,
  FileSpreadsheet,
  Eye,
  Info
} from 'lucide-react';
import { AccountMenuButton } from './AccountMenuButton.tsx';
import { BrandLogo } from './BrandLogo.tsx';
import { parseDateToTimestamp } from '../utils/dateUtils.ts';
import { DispatchedContainersView } from './DispatchedContainersView.tsx';
import { CfsRentsView } from './CfsRentsView.tsx';
import { getDispatchedContainers } from '../utils/dispatchedContainersStore.ts';
import {
  CONTAINER_SPECS,
  type CFSLedgerEntry,
  type ExtractedShipmentJSON,
  type PalletStockUnit,
  type ShortfallRecord,
  type TrashBinItem,
  type FloorStockItem
} from '../types/index.ts';
import {
  type CFSMonth,
  CFS_MONTHS,
  getCFSLedgerEntries,
  deleteCFSEntry,
  deletePalletFromCFSEntry,
  deletePalletsFromCFS,
  confirmFullGateIn,
  buildShipmentFromStockPallets,
  buildShipmentFromInventoryInvoices,
  prepareShipmentWithLooseAllocations,
  type LooseStockSplitAllocation,
  getFloorStockItems,
  importCFSExcel,
  formatToDDMMYYYY,
  getDerivedInventoryMovements,
  getPersistedMovementLogs,
  deleteMovementLog,
  recordMovementLog,
  hydrateInventoryFromSupabase,
  updateLedgerEntryInvoiceNotes,
  toExactWeight,
  getShortfallStatusForMonth,
  markLedgerDocumentCreated,
  getCFSTrashBinEntries,
  restoreDeletedCFSEntry,
  permanentlyDeleteCFSEntry,
  emptyCFSTrashBin,
  restoreDispatchedRecord,
  buildUndoDispatchPreview,
  type UndoDispatchPreview,
  getSuppliedShortFillsForInvoice,
  convertPendingInwardToShortfall,
  getInvoiceMissingUnits,
  getInvoiceCartingStatus,
  getEntryInvoiceMonth
} from '../utils/inventoryStore.ts';
import {
  buildMasterReportRows,
  exportCFSMasterReportXlsx
} from '../utils/inventoryExcelExporters.ts';
import { ManualInwardModal } from './ManualInwardModal.tsx';
import { CompactInvoiceBlock } from './CompactInvoiceBlock.tsx';
import { hydrateVaultFromSupabase } from '../utils/documentVault.ts';
import { isAdminOrITActive } from '../utils/authStore.ts';
import { WAREHOUSE_UI_STATE_KEY } from '../utils/storageReset.ts';
import {
  findSavedPlanOverlapForShipment,
  type SavedContainerPlan,
  type SavedPlanOverlapMatch
} from '../utils/containerPlanHelpers.ts';

interface WarehouseInventoryHubProps {
  onLoadShipmentIntoWorkspace: (shipment: ExtractedShipmentJSON) => void;
  onLoadSavedPlanIntoWorkspace?: (plan: SavedContainerPlan) => void;
  onNavigateToWorkspace: () => void;
  onOpenDocs?: () => void;
  onOpenActivityLogs?: () => void;
  activeShipmentJson?: ExtractedShipmentJSON;
}

// Helper to parse dates into timestamp for filtering
const parseDateStrToTime = parseDateToTimestamp;

/**
 * Computes exact shortfall metrics directly from entry.shortfalls (created in SHORT_FALL mode),
 * evaluated via getShortfallStatusForMonth when a targetMonth is active.
 * Falls back to legacy entry.shortfallPallets / entry.shortfallBatteries if shortfalls array is missing.
 */
function getEntryShortfallStats(entry: CFSLedgerEntry, targetMonth?: string) {
  if (entry.shortfalls && entry.shortfalls.length > 0) {
    const list = entry.shortfalls.filter((sf) => {
      if (targetMonth && targetMonth !== 'ALL') {
        const monthStatus = getShortfallStatusForMonth(sf, targetMonth);
        return monthStatus !== 'NOT_OPEN';
      }
      return true;
    });

    const shortPlt = list.filter((sf) => sf.mode === 'PALLET').length;
    const remainingPlt = list.filter((sf) => sf.mode === 'PALLET' && sf.status !== 'CLEARED' && sf.status !== 'FULFILLED' && (sf.remainingShortfallUnits ?? sf.shortfallUnits) > 0).length;
    const shortBat = list.reduce((sum, sf) => sum + (sf.shortfallUnits || 0), 0);
    const remainingBat = list.reduce((sum, sf) => sum + (sf.remainingShortfallUnits ?? sf.shortfallUnits), 0);

    return {
      shortPlt,
      remainingPlt,
      shortBat,
      remainingBat,
      records: list
    };
  }

  // If entry is actively carting in (pending inward), unreceived units are NOT a shortfall until explicitly shifted
  const isPendingCarting = entry.inwardStatus === 'PENDING_INWARD' ||
    (entry.pendingInwardBatteries || 0) > 0 ||
    Boolean(entry.pallets && entry.pallets.some((p) => p.receiptStatus === 'NOT_RECEIVED' || p.receiptStatus === 'PARTIALLY_RECEIVED'));

  if (isPendingCarting) {
    return {
      shortPlt: 0,
      remainingPlt: 0,
      shortBat: 0,
      remainingBat: 0,
      records: []
    };
  }

  // Fallback for legacy records or cleared entries without `shortfalls` array
  const legacyRemainingPlt = entry.shortfallPallets || 0;
  const legacyRemainingBat = entry.shortfallBatteries || 0;
  const legacyRecordedPlt = Math.max(
    legacyRemainingPlt,
    Math.max(0, (entry.invoicedPallets || 0) - (entry.actualReceivedPallets ?? entry.invoicedPallets ?? 0))
  );
  const legacyRecordedBat = Math.max(
    legacyRemainingBat,
    Math.max(0, (entry.invoicedBatteries || 0) - (entry.actualReceivedBatteries ?? entry.invoicedBatteries ?? 0))
  );
  return {
    shortPlt: legacyRecordedPlt,
    remainingPlt: legacyRemainingPlt,
    shortBat: legacyRecordedBat,
    remainingBat: legacyRemainingBat,
    records: []
  };
}

// 5 Operator Sections:
// 1. inventory (Strictly available floor stock)
// 2. status_logs (Consolidated Status Logs with Expandable Chronological Timeline & Reconciliation)
// 3. stock_ledgers (Shortfall & Shortfill Lifecycle & Part tracking)
// 4. reports (Monthly Live Reports & 25-Col Master Export)
// 5. dispatched (Dispatched Containers & Post-Dispatch SB / DG / BL Regeneration)
export type HubSection = 'inventory' | 'dispatched' | 'status_logs' | 'stock_ledgers' | 'reports' | 'cfs_rents';

interface PersistedWarehouseUiState {
  activeSection?: HubSection;
  searchQuery?: string;
  customerFilter?: string;
  selectedMonth?: CFSMonth;
  dateFrom?: string;
  dateTo?: string;
  selectedPalletIds?: string[];
  selectedDispatchCustomer?: string;
  expandedInventoryInvoiceIds?: string[];
  collapsedInwardBatchIds?: string[];
  inventoryStatusFilter?: 'ALL' | 'IN_WAREHOUSE' | 'PARTIALLY_RECEIVED' | 'NOT_RECEIVED' | 'SHORTFILL' | 'SHORTFALL';
  statusLogFilter?: 'ALL' | 'IN_WAREHOUSE' | 'PARTIAL_DISPATCH' | 'DISPATCHED' | 'SHORTFALL' | 'SHORTFILL';
  expandedStatusLogInvoiceIds?: string[];
  shortfallLedgerFilter?: 'ALL' | 'OPEN' | 'CLEARED';
}

function getAvailablePalletIdSet(entries: CFSLedgerEntry[]): Set<string> {
  const valid = new Set<string>();
  entries.forEach((e) => {
    (e.pallets || []).forEach((p) => {
      if (p.status === 'IN_WAREHOUSE' && (p.remainingUnits ?? p.receivedBatteries) > 0) {
        valid.add(p.id);
      }
    });
  });
  return valid;
}

function loadPersistedWarehouseUiState(initialEntries: CFSLedgerEntry[]): PersistedWarehouseUiState {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.sessionStorage.getItem(WAREHOUSE_UI_STATE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as PersistedWarehouseUiState;
    const validIds = getAvailablePalletIdSet(initialEntries);
    const filteredSelected = (parsed.selectedPalletIds || []).filter((id) => validIds.has(id));
    return {
      ...parsed,
      selectedPalletIds: filteredSelected,
      selectedDispatchCustomer: filteredSelected.length > 0 ? (parsed.selectedDispatchCustomer || '') : ''
    };
  } catch {
    return {};
  }
}

export function WarehouseInventoryHub({
  onLoadShipmentIntoWorkspace,
  onLoadSavedPlanIntoWorkspace,
  onNavigateToWorkspace,
  onOpenDocs,
  onOpenActivityLogs,
  activeShipmentJson: _activeShipmentJson
}: WarehouseInventoryHubProps): React.JSX.Element {
  const [entries, setEntries] = useState<CFSLedgerEntry[]>(() => getCFSLedgerEntries());
  const [initialUi] = useState<PersistedWarehouseUiState>(() => loadPersistedWarehouseUiState(entries));
  const [trashBinItems, setTrashBinItems] = useState<TrashBinItem[]>(() => getCFSTrashBinEntries());

  const [activeSection, setActiveSection] = useState<HubSection>(() => initialUi.activeSection || 'inventory');

  // Filters
  const [searchQuery, setSearchQuery] = useState<string>(() => initialUi.searchQuery || '');
  const [customerFilter, setCustomerFilter] = useState<string>(() => initialUi.customerFilter || 'ALL');
  const [selectedMonth, setSelectedMonth] = useState<CFSMonth>(() => initialUi.selectedMonth || 'ALL');
  const [dateFrom, setDateFrom] = useState<string>(() => initialUi.dateFrom || '');
  const [dateTo, setDateTo] = useState<string>(() => initialUi.dateTo || '');

  // 1. Inventory States (Strictly Available Stock)
  const [selectedPalletIds, setSelectedPalletIds] = useState<Set<string>>(() => new Set(initialUi.selectedPalletIds || []));
  const [selectedDispatchCustomer, setSelectedDispatchCustomer] = useState<string>(() => initialUi.selectedDispatchCustomer || '');
  const [expandedInventoryInvoiceIds, setExpandedInventoryInvoiceIds] = useState<Set<string>>(
    () => new Set(initialUi.expandedInventoryInvoiceIds || [])
  );
  const [collapsedInwardBatchIds, setCollapsedInwardBatchIds] = useState<Set<string>>(
    () => new Set(initialUi.collapsedInwardBatchIds || [])
  );
  const [inventoryStatusFilter, setInventoryStatusFilter] = useState<
    'ALL' | 'IN_WAREHOUSE' | 'PARTIALLY_RECEIVED' | 'NOT_RECEIVED' | 'SHORTFILL' | 'SHORTFALL'
  >(() => initialUi.inventoryStatusFilter || 'ALL');

  // 2. Status Logs States (Consolidated Status Tracker + Chronological Activity Tracks)
  const [statusLogFilter, setStatusLogFilter] = useState<
    'ALL' | 'IN_WAREHOUSE' | 'PARTIAL_DISPATCH' | 'DISPATCHED' | 'SHORTFALL' | 'SHORTFILL'
  >(() => initialUi.statusLogFilter || 'ALL');
  const [expandedStatusLogInvoiceIds, setExpandedStatusLogInvoiceIds] = useState<Set<string>>(
    () => new Set(initialUi.expandedStatusLogInvoiceIds || [])
  );
  const [expandedContainerCellIds, setExpandedContainerCellIds] = useState<Set<string>>(() => new Set());
  const toggleContainerCellExpand = (invId: string) => {
    setExpandedContainerCellIds((prev) => {
      const next = new Set(prev);
      if (next.has(invId)) next.delete(invId);
      else next.add(invId);
      return next;
    });
  };

  // 3. Stock Ledgers (Shortfall & Shortfill Tracking) States
  const [shortfallLedgerFilter, setShortfallLedgerFilter] = useState<'ALL' | 'OPEN' | 'CLEARED'>(
    () => initialUi.shortfallLedgerFilter || 'ALL'
  );
  const [canAdminActions, setCanAdminActions] = useState<boolean>(() => isAdminOrITActive());
  const [duplicatePlanPrompt, setDuplicatePlanPrompt] = useState<{
    match: SavedPlanOverlapMatch;
  } | null>(null);

  const dispatchShipmentToWorkspace = (shipment: ExtractedShipmentJSON, toastMsg?: string) => {
    const overlap = findSavedPlanOverlapForShipment(shipment);
    if (overlap) {
      setDuplicatePlanPrompt({ match: overlap });
      return;
    }
    onLoadShipmentIntoWorkspace(shipment);
    if (toastMsg) {
      showToast(toastMsg);
    }
    onNavigateToWorkspace();
  };

  const pruneSelectedPalletsForEntries = (latestEntries: CFSLedgerEntry[]) => {
    const validIds = getAvailablePalletIdSet(latestEntries);
    let emptied = false;
    setSelectedPalletIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      });
      if (!changed) return prev;
      if (next.size === 0) emptied = true;
      return next;
    });
    if (emptied) setSelectedDispatchCustomer('');
  };

  useEffect(() => {
    // Stale-While-Revalidate Cloud Hydration on mount
    hydrateInventoryFromSupabase().then(() => {
      const latest = getCFSLedgerEntries();
      setEntries(latest);
      pruneSelectedPalletsForEntries(latest);
    });
    void hydrateVaultFromSupabase();

    const handleStorageOrLedgerChange = () => {
      const latest = getCFSLedgerEntries();
      setEntries(latest);
      setTrashBinItems(getCFSTrashBinEntries());
      pruneSelectedPalletsForEntries(latest);
    };

    const handleAuthRoleChange = () => setCanAdminActions(isAdminOrITActive());

    window.addEventListener('storage', handleStorageOrLedgerChange);
    window.addEventListener('cfs_ledger_updated', handleStorageOrLedgerChange);
    window.addEventListener('ekdant-dispatched-containers-updated', handleStorageOrLedgerChange);
    window.addEventListener('ekdant-auth-updated', handleAuthRoleChange);
    return () => {
      window.removeEventListener('storage', handleStorageOrLedgerChange);
      window.removeEventListener('cfs_ledger_updated', handleStorageOrLedgerChange);
      window.removeEventListener('ekdant-dispatched-containers-updated', handleStorageOrLedgerChange);
      window.removeEventListener('ekdant-auth-updated', handleAuthRoleChange);
    };
  }, []);

  const toggleStatusLogExpand = (invId: string) => {
    setExpandedStatusLogInvoiceIds((prev) => {
      const next = new Set(prev);
      if (next.has(invId)) next.delete(invId);
      else next.add(invId);
      return next;
    });
  };

  // Preserve active filters, section tab, and picked pallet selection across page switches & refreshes
  useEffect(() => {
    try {
      const stateToSave: PersistedWarehouseUiState = {
        activeSection,
        searchQuery,
        customerFilter,
        selectedMonth,
        dateFrom,
        dateTo,
        selectedPalletIds: Array.from(selectedPalletIds),
        selectedDispatchCustomer,
        expandedInventoryInvoiceIds: Array.from(expandedInventoryInvoiceIds),
        collapsedInwardBatchIds: Array.from(collapsedInwardBatchIds),
        inventoryStatusFilter,
        statusLogFilter,
        expandedStatusLogInvoiceIds: Array.from(expandedStatusLogInvoiceIds),
        shortfallLedgerFilter
      };
      window.sessionStorage.setItem(WAREHOUSE_UI_STATE_KEY, JSON.stringify(stateToSave));
    } catch {
      // non-fatal
    }
  }, [
    activeSection,
    searchQuery,
    customerFilter,
    selectedMonth,
    dateFrom,
    dateTo,
    selectedPalletIds,
    selectedDispatchCustomer,
    expandedInventoryInvoiceIds,
    collapsedInwardBatchIds,
    inventoryStatusFilter,
    statusLogFilter,
    expandedStatusLogInvoiceIds,
    shortfallLedgerFilter
  ]);

  // Stuffing & Dispatch Modal State
  const [showManualInwardModal, setShowManualInwardModal] = useState<boolean>(false);
  const [editingInwardEntry, setEditingInwardEntry] = useState<CFSLedgerEntry | null>(null);
  const [shortfallTargetInvoiceNo, setShortfallTargetInvoiceNo] = useState<string | undefined>(undefined);
  const [showVarianceModal, setShowVarianceModal] = useState<boolean>(false);
  const [showShortfillsModal, setShowShortfillsModal] = useState<boolean>(false);
  const [showFloorStockModal, setShowFloorStockModal] = useState<boolean>(false);
  const [floorStockSearch, setFloorStockSearch] = useState<string>('');
  const [palletUnitMap, setPalletUnitMap] = useState<Record<string, number>>({});

  const handleUpdatePalletUnits = (palletId: string, count: number) => {
    setPalletUnitMap((prev) => ({
      ...prev,
      [palletId]: count
    }));
  };

  const floorStockItems = useMemo(() => getFloorStockItems(entries), [entries]);
  const floorStockStats = useMemo(() => {
    const totalUnits = floorStockItems.reduce((s, i) => s + i.looseUnits, 0);
    const totalPallets = floorStockItems.length;
    const totalKg = toExactWeight(floorStockItems.reduce((s, i) => s + (i.grossWeightKg || 0), 0));
    return { totalUnits, totalPallets, totalKg };
  }, [floorStockItems]);

  const filteredFloorStockItems = useMemo(() => {
    if (!floorStockSearch.trim()) return floorStockItems;
    const q = floorStockSearch.toLowerCase();
    return floorStockItems.filter(
      (item) =>
        item.invoiceNo.toLowerCase().includes(q) ||
        item.customer.toLowerCase().includes(q) ||
        String(item.palletNumber).toLowerCase().includes(q) ||
        (item.parentPalletNumber && String(item.parentPalletNumber).toLowerCase().includes(q)) ||
        item.model.toLowerCase().includes(q)
    );
  }, [floorStockItems, floorStockSearch]);
  const [pendingInwardActionPrompt, setPendingInwardActionPrompt] = useState<{
    entry: CFSLedgerEntry;
    pendingEntries?: CFSLedgerEntry[];
    pallets: PalletStockUnit[];
    selections?: { entry: CFSLedgerEntry; palletIds: string[] }[];
    actionType: 'DG_BL' | 'DISPATCH_TOOL';
  } | null>(null);

  // Loose Floor Stock Split & Pallet Target Allocation Prompt before opening Dispatch Tool
  const [looseStockPrompt, setLooseStockPrompt] = useState<{
    selections: { entry: CFSLedgerEntry; palletIds: string[] }[];
    looseItems: Array<{
      entryId: string;
      invoiceNo: string;
      palletId: string;
      palletNumber: string;
      parentPalletNumber?: string;
      model: string;
      totalUnits: number;
      grossWeightKg: number;
    }>;
    candidateTargets: Array<{
      key: string; // `${entryId}::${palletId}`
      entryId: string;
      invoiceNo: string;
      palletId: string;
      palletNumber: string;
      model: string;
      currentUnits: number;
      grossWeightKg: number;
      fromSelection: boolean;
    }>;
    splitsByLooseId: Record<string, Array<{ rowId: string; unitsStr: string; targetPalletKey: string }>>;
  } | null>(null);

  // File import ref & toast
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  const reloadEntries = () => {
    const loaded = getCFSLedgerEntries();
    setEntries(loaded);
    setTrashBinItems(getCFSTrashBinEntries());
    pruneSelectedPalletsForEntries(loaded);
  };

  // Customer Summaries for Customer Dropdown
  const customerDropdownData = useMemo(() => {
    const map = new Map<string, { pallets: number; batteries: number }>();
    entries.forEach((e) => {
      const cust = e.customer?.trim();
      if (!cust) return;
      const cur = map.get(cust) || { pallets: 0, batteries: 0 };
      cur.pallets += e.balancePallets || 0;
      cur.batteries += e.balanceBatteries || 0;
      map.set(cust, cur);
    });
    return Array.from(map.entries())
      .map(([cust, stats]) => ({
        customer: cust,
        ...stats
      }))
      .sort((a, b) => a.customer.localeCompare(b.customer));
  }, [entries]);

  // ALL Shortfall & Shortfill Incidents (both open and fulfilled) for Section 3: Stock Ledgers
  const allShortfallIncidents = useMemo(() => {
    const list: {
      invoiceId: string;
      customInvoiceNo: string;
      customer: string;
      month: string;
      invoiceDate: string;
      shortfall: ShortfallRecord;
    }[] = [];

    entries.forEach((entry) => {
      if (entry.shortfalls && entry.shortfalls.length > 0) {
        entry.shortfalls.forEach((sf) => {
          list.push({
            invoiceId: entry.id,
            customInvoiceNo: entry.customInvoiceNo,
            customer: entry.customer,
            invoiceDate: entry.invoiceDate || entry.cartingInDate || '',
            month: entry.month || sf.openedMonth || 'OCT',
            shortfall: sf
          });
        });
      } else if ((entry.shortfallBatteries || 0) > 0 || (entry.shortfallPallets || 0) > 0) {
        list.push({
          invoiceId: entry.id,
          customInvoiceNo: entry.customInvoiceNo,
          customer: entry.customer,
          invoiceDate: entry.invoiceDate || entry.cartingInDate || '',
          month: entry.month || 'OCT',
          shortfall: {
            id: `legacy_${entry.id}`,
            mode: (entry.shortfallPallets || 0) > 0 ? 'PALLET' : 'UNITS',
            palletNumber: (entry.shortfallPallets || 0) > 0 ? 'ALL' : '1',
            billedUnits: entry.invoicedBatteries,
            shortfallUnits: entry.shortfallBatteries || 0,
            remainingShortfallUnits: entry.shortfallBatteries || 0,
            openedDate: entry.cartingInDate || entry.invoiceDate || '',
            openedMonth: entry.month || 'OCT',
            status: 'OPEN',
            linkedShortFills: []
          }
        });
      }
    });

    return list;
  }, [entries]);

  const filteredShortfallIncidents = useMemo(() => {
    return allShortfallIncidents.filter((item) => {
      const sf = item.shortfall;
      const isCleared = sf.status === 'CLEARED' || sf.status === 'FULFILLED' || sf.remainingShortfallUnits === 0;
      if (shortfallLedgerFilter === 'OPEN' && isCleared) return false;
      if (shortfallLedgerFilter === 'CLEARED' && !isCleared) return false;
      if (customerFilter !== 'ALL' && item.customer.trim().toUpperCase() !== customerFilter.toUpperCase()) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const match =
          item.customInvoiceNo.toLowerCase().includes(q) ||
          item.customer.toLowerCase().includes(q) ||
          String(sf.palletNumber).toLowerCase().includes(q) ||
          (sf.linkedShortFills || []).some((lsf) => (lsf.shortFillInvoiceNo || '').toLowerCase().includes(q));
        if (!match) return false;
      }
      return true;
    });
  }, [allShortfallIncidents, shortfallLedgerFilter, customerFilter, searchQuery]);

  // Clean KPI Totals
  const kpis = useMemo(() => {
    const totalBalancePallets = entries.reduce((s, e) => s + (e.balancePallets || 0), 0);
    const totalBalanceBatteries = entries.reduce((s, e) => s + (e.balanceBatteries || 0), 0);
    const totalBalanceGrossKg = entries.reduce((s, e) => {
      if (e.invoicedPallets > 0 && e.balancePallets > 0) {
        const gross = e.actualGrossWeightKg ?? e.invoicedGrossWeightKg;
        return toExactWeight(s + (gross / e.invoicedPallets) * e.balancePallets);
      }
      return s;
    }, 0);

    const totalInvoicedPallets = entries.reduce((s, e) => s + (e.invoicedPallets || 0), 0);
    const totalReceivedPallets = entries.reduce((s, e) => s + (e.actualReceivedPallets || 0), 0);
    const pendingGateInCount = entries.filter((e) => (e.actualReceivedPallets || 0) < e.invoicedPallets).length;

    const totalStuffedPallets = entries.reduce((s, e) => s + (e.actualStuffedPallets || 0), 0);
    const totalStuffedBatteries = entries.reduce((s, e) => s + (e.actualStuffedBatteries || 0), 0);

    // Match DispatchedContainersView: only count containers that were actually Stock-Out dispatched,
    // never draft containerNo values synced onto ledger entries before dispatch.
    const dispatchedContainersCount = getDispatchedContainers().length;

    // Invoices with variance between Invoiced vs Actual Received Quantity or recorded shortfalls
    const varianceEntries = entries.filter((e) => {
      const isPendingCarting = e.inwardStatus === 'PENDING_INWARD' ||
        (e.pendingInwardBatteries || 0) > 0 ||
        Boolean(e.pallets && e.pallets.some((p) => p.receiptStatus === 'NOT_RECEIVED' || p.receiptStatus === 'PARTIALLY_RECEIVED'));
      const sfStats = getEntryShortfallStats(e);
      if (isPendingCarting) {
        return sfStats.shortPlt > 0 || sfStats.shortBat > 0;
      }
      const palletDiff = Math.abs((e.invoicedPallets || 0) - (e.actualReceivedPallets || 0));
      const batteryDiff = Math.abs((e.invoicedBatteries || 0) - (e.actualReceivedBatteries || 0));
      return (palletDiff > 0 || batteryDiff > 0 || sfStats.shortPlt > 0 || sfStats.shortBat > 0);
    });

    const totalShortfallPallets = entries.reduce((s, e) => s + getEntryShortfallStats(e).remainingPlt, 0);
    const totalShortfallBatteries = entries.reduce((s, e) => s + getEntryShortfallStats(e).remainingBat, 0);

    // Carting Multi-Part Inward Tracking
    const pendingInwardInvoices = entries.filter((e) => {
      const pendingBat = (e.pendingInwardBatteries !== undefined)
        ? e.pendingInwardBatteries
        : (e.pallets?.reduce((sum, p) => sum + (p.pendingUnits || 0), 0) || 0);
      return e.inwardStatus === 'PENDING_INWARD' || pendingBat > 0;
    });
    const cartingPendingInvoicesCount = pendingInwardInvoices.length;
    const cartingPendingPalletsCount = pendingInwardInvoices.reduce((s, e) => {
      if (e.pendingInwardPallets !== undefined) return s + e.pendingInwardPallets;
      return s + (e.pallets?.filter((p) => (p.pendingUnits || 0) > 0 || p.status === 'PENDING_GATE_IN').length || 0);
    }, 0);
    const cartingPendingUnitsCount = pendingInwardInvoices.reduce((s, e) => {
      if (e.pendingInwardBatteries !== undefined) return s + e.pendingInwardBatteries;
      return s + (e.pallets?.reduce((sum, p) => sum + (p.pendingUnits || 0), 0) || 0);
    }, 0);

    // Low Stock (< 34 Pallets, i.e., partial 20' GP load) and Nil Stock (0 Balance)
    const max20GpPallets = CONTAINER_SPECS['20GP'].maxPallets;
    const lowStockEntries = entries.filter((e) => (e.balancePallets || 0) > 0 && (e.balancePallets || 0) < max20GpPallets);
    const nilStockEntries = entries.filter((e) => (e.balancePallets || 0) === 0 && (e.invoicedPallets || 0) > 0);
    const lowNilStockEntries = entries.filter((e) => (e.balancePallets || 0) < max20GpPallets);

    return {
      totalBalancePallets,
      totalBalanceBatteries,
      totalBalanceGrossKg,
      totalInvoicedPallets,
      totalReceivedPallets,
      pendingGateInCount,
      totalStuffedPallets,
      totalStuffedBatteries,
      dispatchedContainersCount,
      varianceEntries,
      varianceCount: varianceEntries.length,
      totalShortfallPallets,
      totalShortfallBatteries,
      cartingPendingInvoicesCount,
      cartingPendingPalletsCount,
      cartingPendingUnitsCount,
      lowStockEntries,
      lowStockCount: lowStockEntries.length,
      nilStockEntries,
      nilStockCount: nilStockEntries.length,
      lowNilStockEntries
    };
  }, [entries]);

  // 4. Shortfill Availability Metrics & Inventory in Warehouse
  const shortfillAvailability = useMemo(() => {
    interface AvailableShortfillItem {
      id: string;
      targetInvoiceNo: string;
      targetCustomer: string;
      targetPalletNumber: string | number;
      shortfallUnits: number;
      remainingShortfallUnits: number;
      shortFillInvoiceNo: string;
      shortFillLedgerId?: string;
      arrivedPalletNumber: string | number;
      unitsAvailable: number;
      date: string;
      isFullyAvailable: boolean;
      status: string;
    }

    const items: AvailableShortfillItem[] = [];
    const fullyAvailableInvoices = new Set<string>();

    entries.forEach((targetEntry) => {
      const sfs = targetEntry.shortfalls || [];

      // Check explicit shortfalls
      sfs.forEach((sf) => {
        const linked = sf.linkedShortFills || [];
        const unitsFromWarehouse = linked.reduce((sum, lsf) => {
          if (lsf.dispatched) return sum;
          const supplierEntry = entries.find(
            (e) => e.id === lsf.shortFillLedgerId || e.customInvoiceNo === lsf.shortFillInvoiceNo
          );
          const inWarehouse = supplierEntry
            ? (supplierEntry.balancePallets || 0) > 0 || (supplierEntry.balanceBatteries || 0) > 0
            : true;
          return inWarehouse ? sum + (lsf.unitsFilled || 0) : sum;
        }, 0);

        const isFully = sf.shortfallUnits > 0 && (unitsFromWarehouse >= sf.shortfallUnits || sf.remainingShortfallUnits === 0);
        if (isFully && unitsFromWarehouse > 0) {
          fullyAvailableInvoices.add(targetEntry.customInvoiceNo);
        }

        linked.forEach((lsf, idx) => {
          if (lsf.dispatched) return;
          const supplierEntry = entries.find(
            (e) => e.id === lsf.shortFillLedgerId || e.customInvoiceNo === lsf.shortFillInvoiceNo
          );
          const inWarehouse = supplierEntry
            ? (supplierEntry.balancePallets || 0) > 0 || (supplierEntry.balanceBatteries || 0) > 0
            : true;

          if (inWarehouse) {
            items.push({
              id: `${targetEntry.id}_${sf.id}_${idx}`,
              targetInvoiceNo: targetEntry.customInvoiceNo,
              targetCustomer: targetEntry.customer,
              targetPalletNumber: sf.palletNumber,
              shortfallUnits: sf.shortfallUnits,
              remainingShortfallUnits: sf.remainingShortfallUnits,
              shortFillInvoiceNo: lsf.shortFillInvoiceNo,
              shortFillLedgerId: lsf.shortFillLedgerId,
              arrivedPalletNumber: lsf.arrivedPalletNumber || sf.palletNumber,
              unitsAvailable: lsf.unitsFilled,
              date: lsf.filledDate || targetEntry.invoiceDate || '',
              isFullyAvailable: isFully,
              status: isFully ? 'Fully Available in Warehouse' : 'Partially Available on Floor'
            });
          }
        });
      });

      // Also scan if any supplier entry has shortFillLinks referencing this target entry
      entries.forEach((supplierEntry) => {
        (supplierEntry.shortFillLinks || []).forEach((link, lIdx) => {
          const isMatch =
            link.priorShortfallInvoiceNo?.toUpperCase() === targetEntry.customInvoiceNo?.toUpperCase() ||
            link.priorShortfallLedgerId === targetEntry.id;

          if (isMatch) {
            const alreadyAdded = items.some(
              (it) => it.shortFillInvoiceNo === supplierEntry.customInvoiceNo && it.targetInvoiceNo === targetEntry.customInvoiceNo
            );
            if (!alreadyAdded) {
              const inWarehouse = (supplierEntry.balancePallets || 0) > 0 || (supplierEntry.balanceBatteries || 0) > 0;
              if (inWarehouse) {
                const origUnits = targetEntry.shortfallBatteries || link.unitsFilled;
                const isFully = (link.unitsFilled || 0) >= origUnits;
                if (isFully) fullyAvailableInvoices.add(targetEntry.customInvoiceNo);

                items.push({
                  id: `supp_${supplierEntry.id}_${lIdx}`,
                  targetInvoiceNo: targetEntry.customInvoiceNo,
                  targetCustomer: targetEntry.customer,
                  targetPalletNumber: link.palletNumber || '1',
                  shortfallUnits: origUnits,
                  remainingShortfallUnits: Math.max(0, origUnits - link.unitsFilled),
                  shortFillInvoiceNo: supplierEntry.customInvoiceNo,
                  shortFillLedgerId: supplierEntry.id,
                  arrivedPalletNumber: link.arrivedPalletNumber || link.palletNumber || '1',
                  unitsAvailable: link.unitsFilled,
                  date: supplierEntry.invoiceDate || supplierEntry.cartingInDate || '',
                  isFullyAvailable: isFully,
                  status: isFully ? 'Fully Available in Warehouse' : 'Partially Available on Floor'
                });
              }
            }
          }
        });
      });
    });

    const totalAvailableUnits = items.reduce((s, it) => s + (it.unitsAvailable || 0), 0);
    const fullyAvailableCount = fullyAvailableInvoices.size;

    return {
      items,
      totalAvailableUnits,
      fullyAvailableCount,
      fullyAvailableInvoices: Array.from(fullyAvailableInvoices)
    };
  }, [entries]);

  // Filtered Entries for Tables and Inventory
  const filteredEntries = useMemo(() => {
    const fromTime = dateFrom ? new Date(`${dateFrom}T00:00:00`).getTime() : null;
    const toTime = dateTo ? new Date(`${dateTo}T23:59:59`).getTime() : null;

    return entries.filter((e) => {
      if (selectedMonth !== 'ALL' && getEntryInvoiceMonth(e).toUpperCase() !== selectedMonth.toUpperCase()) {
        return false;
      }
      if (customerFilter !== 'ALL' && e.customer?.trim().toUpperCase() !== customerFilter.toUpperCase()) {
        return false;
      }
      if (fromTime !== null || toTime !== null) {
        const entryDates = [
          parseDateStrToTime(e.cartingInDate),
          parseDateStrToTime(e.lastPltRecdDate),
          parseDateStrToTime(e.stuffingDate),
          parseDateStrToTime(e.createdAt)
        ].filter((t): t is number => t !== null);

        if (entryDates.length > 0) {
          const checkTime = entryDates[0];
          if (fromTime !== null && checkTime < fromTime) return false;
          if (toTime !== null && checkTime > toTime) return false;
        }
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const match =
          (e.customer || '').toLowerCase().includes(q) ||
          (e.customInvoiceNo || '').toLowerCase().includes(q) ||
          (e.containerNo || '').toLowerCase().includes(q) ||
          (e.shippingBillNo || '').toLowerCase().includes(q) ||
          (e.pod || '').toLowerCase().includes(q) ||
          (e.vehicleNo || '').toLowerCase().includes(q);
        if (!match) return false;
      }
      return true;
    });
  }, [entries, selectedMonth, customerFilter, dateFrom, dateTo, searchQuery]);

  // Active Floor Stock Invoices (Strictly showing what is available on floor)
  const activeStockInvoices = useMemo(() => {
    return filteredEntries.filter((e) => {
      // If actively searching for an invoice or viewing reference, always show match
      if (searchQuery.trim()) {
        return true;
      }
      if (inventoryStatusFilter === 'ALL') {
        const sfStats = getEntryShortfallStats(e, selectedMonth);
        const hasOpenShortfall = sfStats.remainingPlt > 0 || sfStats.remainingBat > 0;
        return (e.balancePallets || 0) > 0 || hasOpenShortfall;
      }
      const cStatus = getInvoiceCartingStatus(e, entries);
      if (inventoryStatusFilter === 'IN_WAREHOUSE') {
        return cStatus === 'Fully Received';
      }
      if (inventoryStatusFilter === 'PARTIALLY_RECEIVED') {
        return cStatus === 'Partially Received';
      }
      if (inventoryStatusFilter === 'NOT_RECEIVED') {
        return cStatus === 'Not Received';
      }
      if (inventoryStatusFilter === 'SHORTFILL') {
        return cStatus === 'Shortfill';
      }
      if (inventoryStatusFilter === 'SHORTFALL') {
        return cStatus === 'Shortfall';
      }
      return true;
    });
  }, [filteredEntries, inventoryStatusFilter, selectedMonth, searchQuery, entries]);

  // Group Active Stock Invoices by Inward Batch (Inward -> Invoices -> Pallets)
  const groupedActiveStock = useMemo(() => {
    interface InwardBatchGroup {
      batchId: string;
      inwardRefNo: string;
      isGroupedBatch: boolean;
      customer: string;
      vehicleNo: string;
      cartingInDate: string;
      entries: CFSLedgerEntry[];
      readyPalletIds: string[];
      totalReadyUnits: number;
      totalInvoicedPallets: number;
      totalInvoicedUnits: number;
    }

    const groups: InwardBatchGroup[] = [];
    const batchMap = new Map<string, InwardBatchGroup>();

    activeStockInvoices.forEach((entry) => {
      const hasBatch = Boolean(entry.inwardBatchId);
      const key = hasBatch ? entry.inwardBatchId! : `single_${entry.id}`;
      const readyPallets = (entry.pallets || []).filter(
        (p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0
      );
      const readyIds = entry.finalInvoiceUploaded ? readyPallets.map((p) => p.id) : [];
      const readyUnits = readyPallets.reduce((s, p) => s + (p.receivedBatteries || 0), 0);

      const existing = batchMap.get(key);
      if (existing) {
        existing.entries.push(entry);
        existing.readyPalletIds.push(...readyIds);
        existing.totalReadyUnits += readyUnits;
        existing.totalInvoicedPallets += entry.invoicedPallets || 0;
        existing.totalInvoicedUnits += entry.invoicedBatteries || 0;
        if (!existing.vehicleNo && entry.vehicleNo) existing.vehicleNo = entry.vehicleNo;
      } else {
        const group: InwardBatchGroup = {
          batchId: key,
          inwardRefNo: entry.inwardRefNo || 'INW',
          isGroupedBatch: hasBatch,
          customer: entry.customer || 'Consignee',
          vehicleNo: entry.vehicleNo || '',
          cartingInDate: entry.cartingInDate || entry.truckReportingDate || '',
          entries: [entry],
          readyPalletIds: [...readyIds],
          totalReadyUnits: readyUnits,
          totalInvoicedPallets: entry.invoicedPallets || 0,
          totalInvoicedUnits: entry.invoicedBatteries || 0
        };
        batchMap.set(key, group);
        groups.push(group);
      }
    });

    return groups;
  }, [activeStockInvoices]);

  // Master Invoices Status Logs Tracking for Section 2: Status Logs
  const filteredStatusLogInvoices = useMemo(() => {
    return filteredEntries.filter((inv) => {
      const balPlt = inv.balancePallets || 0;
      const isFullyDispatched = balPlt === 0 && (inv.actualStuffedPallets || 0) > 0;
      const isPartialDispatch = balPlt > 0 && (inv.actualStuffedPallets || 0) > 0;
      const hasShortfall = (inv.shortfallBatteries || 0) > 0 || (inv.shortfallPallets || 0) > 0;
      const hasShortfill = getSuppliedShortFillsForInvoice(inv, entries).length > 0;

      if (statusLogFilter === 'IN_WAREHOUSE') return balPlt > 0;
      if (statusLogFilter === 'PARTIAL_DISPATCH') return isPartialDispatch;
      if (statusLogFilter === 'DISPATCHED') return isFullyDispatched;
      if (statusLogFilter === 'SHORTFALL') return hasShortfall;
      if (statusLogFilter === 'SHORTFILL') return hasShortfill;
      return true;
    });
  }, [filteredEntries, statusLogFilter, entries]);

  // Available Pallet Units for Picking
  const availablePalletUnits = useMemo(() => {
    const list: { pallet: PalletStockUnit; entry: CFSLedgerEntry }[] = [];
    filteredEntries.forEach((e) => {
      if (selectedDispatchCustomer && e.customer?.trim().toUpperCase() !== selectedDispatchCustomer.toUpperCase()) {
        return;
      }
      (e.pallets || []).forEach((p) => {
        if (p.status === 'IN_WAREHOUSE') {
          list.push({ pallet: p, entry: e });
        }
      });
    });
    return list;
  }, [filteredEntries, selectedDispatchCustomer]);

  // Selected Pallets Stats
  const selectedPalletsStats = useMemo(() => {
    let count = 0;
    let batteries = 0;
    let grossKg = 0;
    let invoiceCount = 0;
    const palletList: PalletStockUnit[] = [];

    entries.forEach((e) => {
      let entryHasSelected = false;
      (e.pallets || []).forEach((p) => {
        if (selectedPalletIds.has(p.id)) {
          entryHasSelected = true;
          count++;
          const maxBat = p.receivedBatteries || p.invoicedBatteries || 0;
          const u = palletUnitMap[p.id] !== undefined ? palletUnitMap[p.id] : maxBat;
          const ratio = maxBat > 0 ? u / maxBat : 1;
          batteries += u;
          grossKg += (p.grossWeightKg || 0) * ratio;
          palletList.push(p);
        }
      });
      if (entryHasSelected) invoiceCount++;
    });

    const gpSpecs = CONTAINER_SPECS['20GP'];
    const required20GP =
      count === 0
        ? 0
        : Math.max(Math.ceil(count / gpSpecs.maxPallets), Math.ceil(grossKg / gpSpecs.maxPayloadKg));
    return { count, batteries, grossKg: toExactWeight(grossKg), required20GP, palletList, invoiceCount };
  }, [selectedPalletIds, entries, palletUnitMap]);

  // Toggle Pallet Selection
  const togglePalletSelection = (palletId: string, customer: string) => {
    const normCustomer = customer.trim().toUpperCase();
    setSelectedPalletIds((prev) => {
      const next = new Set(prev);
      if (next.has(palletId)) {
        next.delete(palletId);
        if (next.size === 0) {
          setSelectedDispatchCustomer('');
        }
      } else {
        if (!selectedDispatchCustomer) {
          setSelectedDispatchCustomer(customer);
        } else if (selectedDispatchCustomer.trim().toUpperCase() !== normCustomer) {
          showToast(`Selection locked to customer: ${selectedDispatchCustomer}. Clear selection to pick another customer.`);
          return prev;
        }
        next.add(palletId);
      }
      return next;
    });
  };

  // Intercept Dispatch Tool launch if any selected invoice lacks Final Invoice or has loose floor stock
  const proceedOrInterceptLooseStock = (
    selections: { entry: CFSLedgerEntry; palletIds: string[] }[],
    customToastMsg?: string
  ) => {
    const missingFinalEntries = selections
      .map((s) => s.entry)
      .filter((e) => !e.finalInvoiceUploaded);
    if (missingFinalEntries.length > 0) {
      const invList = missingFinalEntries.map((e) => `#${e.customInvoiceNo}`).join(', ');
      showToast(`Upload Final Invoice first before dispatching: ${invList}`);
      return;
    }

    const looseItems: Array<{
      entryId: string;
      invoiceNo: string;
      palletId: string;
      palletNumber: string;
      parentPalletNumber?: string;
      model: string;
      totalUnits: number;
      grossWeightKg: number;
    }> = [];
    const selectedTargets: Array<{
      key: string;
      entryId: string;
      invoiceNo: string;
      palletId: string;
      palletNumber: string;
      model: string;
      currentUnits: number;
      grossWeightKg: number;
      fromSelection: boolean;
    }> = [];

    const selectedEntryIds = new Set<string>();
    const selectedCustomerKeys = new Set<string>();

    selections.forEach(({ entry, palletIds }) => {
      selectedEntryIds.add(entry.id);
      if (entry.customer?.trim()) selectedCustomerKeys.add(entry.customer.trim().toUpperCase());
      const idSet = new Set(palletIds);
      (entry.pallets || []).forEach((p) => {
        if (!idSet.has(p.id) || p.status !== 'IN_WAREHOUSE' || (p.receivedBatteries || 0) <= 0) return;
        const availUnits = palletUnitMap[p.id] && palletUnitMap[p.id] > 0
          ? Math.min(p.receivedBatteries || 0, palletUnitMap[p.id])
          : (p.receivedBatteries || 0);
        const isLoose = Boolean(p.isFloorStock || p.id.includes('_floor_'));
        if (isLoose) {
          looseItems.push({
            entryId: entry.id,
            invoiceNo: entry.customInvoiceNo,
            palletId: p.id,
            palletNumber: String(p.palletNumber),
            parentPalletNumber: p.parentPalletNumber ? String(p.parentPalletNumber) : undefined,
            model: p.model || 'STANDARD',
            totalUnits: availUnits,
            grossWeightKg: p.grossWeightKg || 0
          });
        } else {
          selectedTargets.push({
            key: `${entry.id}::${p.id}`,
            entryId: entry.id,
            invoiceNo: entry.customInvoiceNo,
            palletId: p.id,
            palletNumber: String(p.palletNumber),
            model: p.model || 'STANDARD',
            currentUnits: availUnits,
            grossWeightKg: p.grossWeightKg || 0,
            fromSelection: true
          });
        }
      });
    });

    if (looseItems.length > 0) {
      let candidateTargets = selectedTargets;
      if (candidateTargets.length === 0) {
        entries.forEach((e) => {
          const custKey = e.customer?.trim().toUpperCase() || '';
          if (!selectedEntryIds.has(e.id) && !selectedCustomerKeys.has(custKey)) return;
          (e.pallets || []).forEach((p) => {
            if (p.status !== 'IN_WAREHOUSE' || (p.receivedBatteries || 0) <= 0) return;
            if (p.isFloorStock || p.id.includes('_floor_')) return;
            candidateTargets.push({
              key: `${e.id}::${p.id}`,
              entryId: e.id,
              invoiceNo: e.customInvoiceNo,
              palletId: p.id,
              palletNumber: String(p.palletNumber),
              model: p.model || 'STANDARD',
              currentUnits: p.receivedBatteries || 0,
              grossWeightKg: p.grossWeightKg || 0,
              fromSelection: false
            });
          });
        });
      }

      const initialSplits: Record<string, Array<{ rowId: string; unitsStr: string; targetPalletKey: string }>> = {};
      looseItems.forEach((item, idx) => {
        initialSplits[item.palletId] = [
          {
            rowId: `lsplit_${Date.now()}_${idx}_0`,
            unitsStr: '',
            targetPalletKey: ''
          }
        ];
      });
      setLooseStockPrompt({
        selections,
        looseItems,
        candidateTargets,
        splitsByLooseId: initialSplits
      });
      return;
    }

    const totalPlts = selections.reduce((s, sel) => s + sel.palletIds.length, 0);
    const truthJson = buildShipmentFromInventoryInvoices(selections, palletUnitMap);
    dispatchShipmentToWorkspace(
      truthJson,
      customToastMsg || `Loaded ${totalPlts} pallets across ${selections.length || 1} invoice(s) into Dispatch Tool.`
    );
  };

  // Action: Load into 20' GP & Navigate to Workspace
  const handleLoadSelectedIntoWorkspace = () => {
    if (selectedPalletsStats.palletList.length === 0) {
      showToast("Select at least 1 pallet to load.");
      return;
    }

    const selections: { entry: CFSLedgerEntry; palletIds: string[] }[] = [];
    entries.forEach((e) => {
      const pickedIds = (e.pallets || [])
        .filter((p) => selectedPalletIds.has(p.id) && p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0)
        .map((p) => p.id);
      if (pickedIds.length > 0) {
        selections.push({ entry: e, palletIds: pickedIds });
      }
    });

    if (selections.length === 0) {
      showToast('No arrived floor pallets selected (Not Received / Pending Gate-In stock cannot be dispatched).');
      return;
    }

    // Require Final Invoice before proceeding to Dispatch Tool
    const missingFinal = selections
      .map((s) => s.entry)
      .filter((e) => !e.finalInvoiceUploaded);
    if (missingFinal.length > 0) {
      const invList = missingFinal.map((e) => `#${e.customInvoiceNo}`).join(', ');
      showToast(`Final Invoice required before dispatch for ${invList}. Open Edit Inward to upload.`);
      return;
    }

    // Intercept if any selected invoice still has pending inward or missing stock
    const pendingEntries = selections
      .map((s) => s.entry)
      .filter((e) => {
        const missing = getInvoiceMissingUnits(e);
        return missing.hasMissingStock || e.inwardStatus === 'PENDING_INWARD';
      });

    if (pendingEntries.length > 0) {
      setPendingInwardActionPrompt({
        entry: pendingEntries[0],
        pendingEntries,
        pallets: selectedPalletsStats.palletList,
        selections,
        actionType: 'DISPATCH_TOOL'
      });
      return;
    }

    proceedOrInterceptLooseStock(
      selections,
      `Loaded ${selectedPalletsStats.count} pallets across ${selections.length || 1} invoice(s) into Dispatch Tool.`
    );
  };

  // Action: Confirm Full Gate-In
  const handleConfirmFullGateIn = (entryId: string) => {
    const updated = confirmFullGateIn(entryId);
    if (updated) {
      showToast(`Confirmed receipt for ${updated.customInvoiceNo}`);
      reloadEntries();
    }
  };

  // Action: Open and navigate directly to an invoice row in the inventory section
  const handleViewInvoiceInInventory = (invoiceNo: string) => {
    setShowShortfillsModal(false);
    setShowVarianceModal(false);
    setActiveSection('inventory');

    const cleanNo = (invoiceNo || '').trim().replace(/^#/, '');
    setSearchQuery(cleanNo);

    const target = entries.find(
      (e) => (e.customInvoiceNo || '').trim().toLowerCase() === cleanNo.toLowerCase()
    );

    if (target) {
      setExpandedInventoryInvoiceIds((prev) => new Set(prev).add(target.id));

      if (selectedMonth !== 'ALL' && getEntryInvoiceMonth(target).toUpperCase() !== selectedMonth.toUpperCase()) {
        setSelectedMonth('ALL');
      }
      if (customerFilter !== 'ALL' && target.customer && target.customer.toUpperCase() !== customerFilter.toUpperCase()) {
        setCustomerFilter('ALL');
      }
      setDateFrom('');
      setDateTo('');
      setInventoryStatusFilter('ALL');

      setTimeout(() => {
        const el = document.getElementById(`invoice-row-${target.customInvoiceNo}`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 150);
    }
  };

  // Undo Dispatch: State for Loose Floor Stock Prompt Modal
  const [undoFloorStockPrompt, setUndoFloorStockPrompt] = useState<{
    act: {
      id: string;
      customInvoiceNo: string;
      receivedPallets?: number;
      invoicedPallets?: number;
      receivedUnits?: number;
      invoicedUnits?: number;
      ledgerEntry?: CFSLedgerEntry;
      shortfillUnits?: number;
    };
    entry: CFSLedgerEntry;
    floorStockPallets: PalletStockUnit[];
    totalLooseUnits: number;
    recombineOption: boolean;
  } | null>(null);

  const [undoDispatchConfirmPrompt, setUndoDispatchConfirmPrompt] = useState<{
    act: {
      id: string;
      customInvoiceNo: string;
      receivedPallets?: number;
      invoicedPallets?: number;
      receivedUnits?: number;
      invoicedUnits?: number;
      ledgerEntry?: CFSLedgerEntry;
      shortfillUnits?: number;
      containerNo?: string;
    };
    preview: UndoDispatchPreview;
    recombineFloorStock: boolean;
  } | null>(null);

  const executeUndoDispatch = (
    act: {
      id: string;
      customInvoiceNo: string;
      receivedPallets?: number;
      invoicedPallets?: number;
      receivedUnits?: number;
      invoicedUnits?: number;
      ledgerEntry?: CFSLedgerEntry;
      shortfillUnits?: number;
      containerNo?: string;
    },
    recombineFloorStock: boolean = true,
    previewOverride?: UndoDispatchPreview
  ) => {
    const preview =
      previewOverride ||
      buildUndoDispatchPreview(entries, {
        customInvoiceNo: act.customInvoiceNo,
        ledgerEntryId: act.ledgerEntry?.id,
        containerNo: act.containerNo
      });

    const targets = preview.items.length > 0
      ? preview.items
      : [
          {
            entryId: act.ledgerEntry?.id || '',
            customInvoiceNo: act.customInvoiceNo,
            customer: act.ledgerEntry?.customer || '',
            containerNos: act.containerNo ? [act.containerNo] : [],
            palletNumbers: [],
            palletCount: act.receivedPallets || act.invoicedPallets || 0,
            unitCount: act.receivedUnits || act.invoicedUnits || 0
          }
        ];

    let totalRestoredPlts = 0;
    let totalRestoredUnits = 0;
    let totalRecombinedUnits = 0;
    let succeededCount = 0;
    let lastError = '';

    targets.forEach((item) => {
      const logId = item.entryId === act.ledgerEntry?.id ? act.id : item.entryId;
      const res = restoreDispatchedRecord(logId, item.customInvoiceNo, item.entryId, recombineFloorStock);
      if (res.success) {
        succeededCount += 1;
        totalRestoredPlts += res.restoredPallets ?? item.palletCount;
        totalRestoredUnits += res.restoredBatteries ?? item.unitCount;
        totalRecombinedUnits += res.recombinedFloorUnits || 0;
      } else if (res.error) {
        lastError = res.error;
      }
    });

    if (succeededCount > 0) {
      const invSummary = targets.map((t) => `#${t.customInvoiceNo}`).join(', ');
      if (recombineFloorStock && totalRecombinedUnits > 0) {
        showToast(
          `Dispatch undone for ${invSummary}! Restored ${totalRestoredPlts} pallet(s) (${totalRestoredUnits.toLocaleString()} units) and merged ${totalRecombinedUnits} loose units back into pallet stock.`
        );
      } else {
        showToast(
          `Dispatch undone for ${invSummary}! Restored ${totalRestoredPlts} pallet(s) (${totalRestoredUnits.toLocaleString()} units) to active floor stock.`
        );
      }
      reloadEntries();
    } else {
      showToast(lastError || 'Failed to undo dispatch.');
    }
  };

  // Action: Undo Dispatch & Restore Stock to Active Warehouse Floor
  const handleUndoDispatch = (act: {
    id: string;
    customInvoiceNo: string;
    receivedPallets?: number;
    invoicedPallets?: number;
    receivedUnits?: number;
    invoicedUnits?: number;
    ledgerEntry?: CFSLedgerEntry;
    shortfillUnits?: number;
    containerNo?: string;
  }) => {
    const targetEntry =
      entries.find(
        (e) =>
          (act.ledgerEntry?.id && e.id === act.ledgerEntry.id) ||
          (act.customInvoiceNo && e.customInvoiceNo?.trim().toUpperCase() === act.customInvoiceNo.trim().toUpperCase())
      ) || act.ledgerEntry;

    // Check if there is active loose floor stock associated with this invoice / partial dispatch
    const floorStockPallets = (targetEntry?.pallets || []).filter(
      (p) =>
        (p.isFloorStock || p.id.includes('_floor_') || p.parentPalletNumber !== undefined) &&
        p.status === 'IN_WAREHOUSE' &&
        (p.receivedBatteries || p.invoicedBatteries || 0) > 0
    );
    const totalLooseUnits = floorStockPallets.reduce((s, p) => s + (p.receivedBatteries || p.invoicedBatteries || 0), 0);

    if (floorStockPallets.length > 0 && targetEntry) {
      setUndoFloorStockPrompt({
        act,
        entry: targetEntry,
        floorStockPallets,
        totalLooseUnits,
        recombineOption: true
      });
      return;
    }

    const preview = buildUndoDispatchPreview(entries, {
      customInvoiceNo: act.customInvoiceNo,
      ledgerEntryId: act.ledgerEntry?.id,
      containerNo: act.containerNo
    });

    setUndoDispatchConfirmPrompt({
      act,
      preview,
      recombineFloorStock: false
    });
  };

  // Trash Bin Modal State & Handlers
  const [showTrashBinModal, setShowTrashBinModal] = useState(false);
  const [confirmEmptyBin, setConfirmEmptyBin] = useState(false);

  // Deletion Confirmation Modal State & Handlers
  const [itemToDelete, setItemToDelete] = useState<{
    type: 'invoice' | 'pallet' | 'selected_pallets' | 'log';
    id?: string;
    palletId?: string;
    logId?: string;
    title: string;
    description: string;
  } | null>(null);

  const promptDeleteInvoice = (entry: CFSLedgerEntry) => {
    if (!isAdminOrITActive()) {
      showToast('Only Admin / IT can delete warehouse invoices.');
      return;
    }
    let warningNotes = '';
    const suppliedFills = getSuppliedShortFillsForInvoice(entry, entries);
    if (suppliedFills.length > 0) {
      const summaryList = suppliedFills
        .map((l) => `${l.unitsFilled} units on #${l.priorShortfallInvoiceNo}`)
        .join(', ');
      warningNotes += `\n\n⚠️ SHORTFALL ROLLBACK NOTICE: This inward fulfilled prior shortfalls (${summaryList}). Deleting this inward will automatically roll back those fulfilled units and restore the open shortfall on the original invoice(s).`;
    }
    if (entry.shortfalls && entry.shortfalls.length > 0) {
      const openSf = entry.shortfalls.reduce((sum, s) => sum + s.remainingShortfallUnits, 0);
      if (openSf > 0) {
        warningNotes += `\n\nℹ️ This invoice has ${openSf} open shortfall units recorded.`;
      }
    }

    setItemToDelete({
      type: 'invoice',
      id: entry.id,
      title: `Delete Invoice ${entry.customInvoiceNo}?`,
      description: `This will move invoice ${entry.customInvoiceNo} and its ${entry.pallets?.length || entry.invoicedPallets} pallets for ${entry.customer} into the Recycle Bin.${warningNotes}\n\nYou can recover this inward from the Recycle Bin at any time.`
    });
  };

  const promptDeletePallet = (entry: CFSLedgerEntry, pallet: PalletStockUnit) => {
    if (!isAdminOrITActive()) {
      showToast('Only Admin / IT can delete warehouse pallets.');
      return;
    }
    setItemToDelete({
      type: 'pallet',
      id: entry.id,
      palletId: pallet.id,
      title: `Delete Pallet #${pallet.palletNumber}?`,
      description: `This will remove pallet #${pallet.palletNumber} (${pallet.receivedBatteries || pallet.invoicedBatteries} units, ${pallet.grossWeightKg} kg) from invoice ${entry.customInvoiceNo}.`
    });
  };

  const handleConfirmDelete = () => {
    if (!itemToDelete) return;
    if (!isAdminOrITActive()) {
      setItemToDelete(null);
      showToast('Only Admin / IT can delete warehouse records.');
      return;
    }
    if (itemToDelete.type === 'invoice' && itemToDelete.id) {
      const entryId = itemToDelete.id;
      const deletedEntry = entries.find((e) => e.id === entryId);
      deleteCFSEntry(entryId);
      if (deletedEntry) {
        setSelectedPalletIds((prev) => {
          const next = new Set(prev);
          (deletedEntry.pallets || []).forEach((p) => next.delete(p.id));
          if (next.size === 0) setSelectedDispatchCustomer('');
          return next;
        });
      }
      showToast('Invoice moved to Recycle Bin. Prior shortfalls rolled back.');
    } else if (itemToDelete.type === 'pallet' && itemToDelete.id && itemToDelete.palletId) {
      deletePalletFromCFSEntry(itemToDelete.id, itemToDelete.palletId);
      setSelectedPalletIds((prev) => {
        const next = new Set(prev);
        next.delete(itemToDelete.palletId!);
        if (next.size === 0) setSelectedDispatchCustomer('');
        return next;
      });
      showToast('Pallet deleted from inventory.');
    } else if (itemToDelete.type === 'selected_pallets') {
      const ids = Array.from(selectedPalletIds);
      deletePalletsFromCFS(ids);
      setSelectedPalletIds(new Set());
      setSelectedDispatchCustomer('');
      showToast(`Deleted ${ids.length} pallets from inventory.`);
    } else if (itemToDelete.type === 'log' && itemToDelete.logId) {
      deleteMovementLog(itemToDelete.logId);
      if (itemToDelete.id) {
        setSelectedPalletIds((prev) => {
          const next = new Set(prev);
          const deletedEntry = entries.find((e) => e.id === itemToDelete.id);
          if (deletedEntry?.pallets) {
            deletedEntry.pallets.forEach((p) => next.delete(p.id));
          }
          if (next.size === 0) setSelectedDispatchCustomer('');
          return next;
        });
      }
      showToast('Movement log deleted successfully.');
    }
    setItemToDelete(null);
    reloadEntries();
  };

  // Action: Excel Import
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0) return;
    const file = e.target.files[0];
    const res = await importCFSExcel(file);
    if (res.importedCount > 0) {
      showToast(`Imported ${res.importedCount} records from ${file.name}`);
      reloadEntries();
    } else {
      showToast(`0 records imported. ${res.errors.join(' ')}`);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  // Detailed chronological movement logs per invoice (all persisted events + derived summary fallback)
  const persistedMovementRecords = useMemo(() => {
    const persisted = getPersistedMovementLogs();
    if (persisted.length > 0) return persisted;
    return getDerivedInventoryMovements(entries);
  }, [entries]);

  // Clear all filters
  const hasActiveFilters = searchQuery || customerFilter !== 'ALL' || selectedMonth !== 'ALL' || dateFrom || dateTo;
  const handleClearFilters = () => {
    setSearchQuery('');
    setCustomerFilter('ALL');
    setSelectedMonth('ALL');
    setDateFrom('');
    setDateTo('');
  };

  return (
    <div className="flex-1 flex flex-col h-full bg-app text-content-primary overflow-hidden font-sans select-none">
      {/* Toast Alert */}
      {toastMessage && (
        <div className="fixed bottom-6 right-6 z-50 bg-emerald-600 text-white px-3.5 py-2 rounded-lg shadow-xl text-xs font-semibold flex items-center space-x-2 animate-fade-in border border-emerald-400">
          <CheckCircle2 className="w-4 h-4 text-white" />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Hidden CFS Excel File Input */}
      <input
        type="file"
        ref={fileInputRef}
        onChange={handleFileUpload}
        accept=".xlsx,.xls"
        className="hidden"
      />

      {/* TOP HEADER */}
      <header className="bg-surface border-b border-divider shrink-0 z-20 shadow-xs">

        <div className="h-12 px-4 sm:px-6 flex items-center justify-between border-b border-divider/60">
          <div className="flex items-center space-x-3">
            {/* Aqua Total Logistics Brand */}
            <BrandLogo />

            <div className="h-4 w-px bg-divider" />

            {/* Navigation Dropdown: Warehouse / Dispatch Tool / Docs */}
            <div className="relative">
              <select
                value="inventory"
                onChange={(e) => {
                  if (e.target.value === 'workspace') {
                    onNavigateToWorkspace();
                  } else if (e.target.value === 'docs' && onOpenDocs) {
                    onOpenDocs();
                  } else if (e.target.value === 'activity' && onOpenActivityLogs) {
                    onOpenActivityLogs();
                  }
                }}
                className="pl-3 pr-8 py-1.5 bg-surface border border-divider rounded-lg font-bold text-xs sm:text-sm text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer appearance-none shadow-2xs hover:bg-surface-secondary transition-colors"
                aria-label="Navigation selector"
              >
                <option value="inventory">Warehouse</option>
                <option value="workspace">Dispatch Tool</option>
                <option value="docs">Docs Vault</option>
                {onOpenActivityLogs && <option value="activity">Activity Logs</option>}
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>

          <div className="flex items-center space-x-2">
            {/* Recycle Bin Button (Admin / IT only) */}
            {canAdminActions && trashBinItems.length > 0 && (
              <button
                data-testid="recycle-bin-trigger"
                onClick={() => setShowTrashBinModal(true)}
                className="px-3 py-1.5 rounded-lg border border-divider hover:bg-slate-100 text-content-secondary hover:text-content-primary text-xs font-semibold flex items-center space-x-1.5 transition-colors cursor-pointer shadow-2xs"
                title="View and recover deleted invoices"
              >
                <Trash2 className="w-3.5 h-3.5 text-rose-500" />
                <span>Recycle Bin ({trashBinItems.length})</span>
              </button>
            )}

            {/* Primary Manual Inward Button */}
            <button
              onClick={() => setShowManualInwardModal(true)}
              className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center space-x-1.5 shadow-xs transition-colors cursor-pointer"
              title="Record direct manual stock-inward with exact weights, shortfall, or short-fill reconciliation"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Inward</span>
            </button>

            <AccountMenuButton />
          </div>
        </div>

        {/* REFINED CLEAN STATS DECK (1:1 with Master Design) */}
        <div className="p-4 sm:p-5 bg-white dark:bg-surface border-b border-divider">
          <div className="flex flex-col lg:flex-row items-stretch divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-divider gap-4 lg:gap-0 font-sans">
            {/* Column 1: Carting (Multi-Part Inward Progress) */}
            <div className="flex-1 lg:pr-5 flex flex-col justify-between">
              <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-content-primary tracking-tight mb-2.5">
                Carting
              </h3>
              <div className="flex items-center divide-x divide-slate-200 dark:divide-divider pt-0.5">
                <div className="pr-3 sm:pr-4">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    PENDING INVOICES
                  </span>
                  <span className={`text-xl sm:text-2xl font-bold leading-none ${
                    kpis.cartingPendingInvoicesCount > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-900 dark:text-content-primary'
                  }`}>
                    {kpis.cartingPendingInvoicesCount}
                  </span>
                </div>
                <div className="px-3 sm:px-4">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    PALLETS PENDING
                  </span>
                  <span className={`text-xl sm:text-2xl font-bold leading-none ${
                    kpis.cartingPendingPalletsCount > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-900 dark:text-content-primary'
                  }`}>
                    {kpis.cartingPendingPalletsCount}
                  </span>
                </div>
                <div className="pl-3 sm:pl-4">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    UNITS PENDING
                  </span>
                  <span className={`text-xl sm:text-2xl font-bold leading-none ${
                    kpis.cartingPendingUnitsCount > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-900 dark:text-content-primary'
                  }`}>
                    {kpis.cartingPendingUnitsCount.toLocaleString()}
                  </span>
                </div>
              </div>
            </div>

            {/* Column 2: Available Stock */}
            <div className="flex-1 pt-4 lg:pt-0 lg:px-5 flex flex-col justify-between">
              <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-content-primary tracking-tight mb-2.5">
                Available Stock
              </h3>
              <div className="flex items-center divide-x divide-slate-200 dark:divide-divider pt-0.5">
                <div className="pr-3 sm:pr-4">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    PALLETS
                  </span>
                  <span className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-content-primary leading-none">
                    {kpis.totalBalancePallets.toLocaleString()}
                  </span>
                </div>
                <div className="px-3 sm:px-4">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    UNITS
                  </span>
                  <span className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-content-primary leading-none">
                    {kpis.totalBalanceBatteries.toLocaleString()}
                  </span>
                </div>
                <div className="pl-3 sm:pl-4">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    WEIGHT (KG)
                  </span>
                  <span className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-content-primary leading-none whitespace-nowrap" title={`${kpis.totalBalanceGrossKg.toLocaleString()} kg`}>
                    {kpis.totalBalanceGrossKg > 0 ? kpis.totalBalanceGrossKg.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '0'}
                  </span>
                </div>
              </div>
            </div>

            {/* Column 3: Dispatched (Interactive Drilldown) */}
            <div
              onClick={() => setActiveSection('dispatched')}
              data-testid="kpi-dispatched-card"
              className="flex-1 pt-4 lg:pt-0 lg:px-5 flex flex-col justify-between cursor-pointer group select-none"
              title="Click to inspect Dispatched Containers, edit Shipping Bill numbers/dates & regenerate DG/BL"
            >
              <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-content-primary tracking-tight mb-2.5 group-hover:text-emerald-600 transition-colors">
                Dispatched
              </h3>
              <div className="flex items-center divide-x divide-slate-200 dark:divide-divider pt-0.5">
                <div className="pr-4 sm:pr-5">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    PALLETS
                  </span>
                  <span className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-content-primary leading-none">
                    {kpis.totalStuffedPallets.toLocaleString()}
                  </span>
                </div>
                <div className="px-4 sm:px-5">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    UNITS
                  </span>
                  <span className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-content-primary leading-none">
                    {kpis.totalStuffedBatteries.toLocaleString()}
                  </span>
                </div>
                <div className="pl-4 sm:pl-5">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    CONTAINERS
                  </span>
                  <span className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-content-primary leading-none whitespace-nowrap">
                    {kpis.dispatchedContainersCount} <span className="text-sm font-normal text-slate-500">cntr</span>
                  </span>
                </div>
              </div>
            </div>

            {/* Column 3: Shortfall (Interactive Drilldown) */}
            <div
              onClick={() => setShowVarianceModal(true)}
              className="flex-1 pt-4 lg:pt-0 lg:px-6 flex flex-col justify-between cursor-pointer group select-none"
              title="Click to view list of invoices with shortfall/variance between Invoiced and Actual Received quantities"
            >
              <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-content-primary tracking-tight mb-2.5 group-hover:text-amber-600 transition-colors">
                Shortfall
              </h3>
              <div className="flex items-center divide-x divide-slate-200 dark:divide-divider pt-0.5">
                <div className="pr-4 sm:pr-5">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    PALLET DIFF
                  </span>
                  <span className={`text-xl sm:text-2xl font-bold leading-none ${
                    kpis.totalShortfallPallets > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-900 dark:text-content-primary'
                  }`}>
                    {kpis.totalShortfallPallets > 0 ? `${kpis.totalShortfallPallets}` : '0'}
                  </span>
                </div>
                <div className="pl-4 sm:pl-5">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    UNITS DIFF
                  </span>
                  <span className={`text-xl sm:text-2xl font-bold leading-none ${
                    kpis.totalShortfallBatteries > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-900 dark:text-content-primary'
                  }`}>
                    {kpis.totalShortfallBatteries > 0 ? `${kpis.totalShortfallBatteries.toLocaleString()}` : '0'}
                  </span>
                </div>
              </div>
            </div>

            {/* Column 4: Short Fill (Interactive Drilldown) */}
            <div
              onClick={() => setShowShortfillsModal(true)}
              className="flex-1 pt-4 lg:pt-0 lg:pl-6 flex flex-col justify-between cursor-pointer group select-none"
              title="Click to view all shortfills available in warehouse ready to fulfill customer shortfalls"
            >
              <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-content-primary tracking-tight mb-2.5 group-hover:text-purple-600 transition-colors">
                Short Fill
              </h3>
              <div className="flex items-center divide-x divide-slate-200 dark:divide-divider pt-0.5">
                <div className="pr-4 sm:pr-5">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    FULLY AVAILABLE
                  </span>
                  <span className={`text-xl sm:text-2xl font-bold leading-none ${
                    shortfillAvailability.fullyAvailableCount > 0
                      ? 'text-purple-600 dark:text-purple-400'
                      : 'text-slate-900 dark:text-content-primary'
                  }`}>
                    {shortfillAvailability.fullyAvailableCount}
                  </span>
                </div>
                <div className="pl-4 sm:pl-5">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    FLOOR UNITS
                  </span>
                  <span className={`text-xl sm:text-2xl font-bold leading-none ${
                    shortfillAvailability.totalAvailableUnits > 0
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-slate-900 dark:text-content-primary'
                  }`}>
                    {shortfillAvailability.totalAvailableUnits > 0
                      ? shortfillAvailability.totalAvailableUnits.toLocaleString()
                      : '0'}
                  </span>
                </div>
              </div>
            </div>

            {/* Column 5: Floor Stock (Loose Units Interactive Drilldown) */}
            <div
              onClick={() => setShowFloorStockModal(true)}
              className="flex-1 pt-4 lg:pt-0 lg:pl-6 flex flex-col justify-between cursor-pointer group select-none"
              title="Click to view Floor Stock (Loose units & residual pallets from partial dispatches with parent invoice references)"
            >
              <div className="flex items-center space-x-1.5 mb-2.5">
                <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-content-primary tracking-tight group-hover:text-amber-600 transition-colors">
                  Floor Stock
                </h3>
              </div>
              <div className="flex items-center divide-x divide-slate-200 dark:divide-divider pt-0.5">
                <div className="pr-4 sm:pr-5">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    LOOSE UNITS
                  </span>
                  <span className={`text-xl sm:text-2xl font-bold leading-none ${
                    floorStockStats.totalUnits > 0
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-slate-900 dark:text-content-primary'
                  }`}>
                    {floorStockStats.totalUnits.toLocaleString()}
                  </span>
                </div>
                <div className="pl-4 sm:pl-5">
                  <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-400 uppercase tracking-wider block mb-1">
                    PALLETS
                  </span>
                  <span className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-content-primary leading-none">
                    {floorStockStats.totalPallets}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* CONTROLS BAR: SEARCH (FIRST OPTION) + SECTION DROPDOWN + CUSTOMER DROPDOWN + STATUS (FOR INVENTORY / LOGS) */}
        {activeSection !== 'cfs_rents' && (
        <div className="px-4 sm:px-6 py-2.5 bg-surface border-t border-divider flex flex-wrap items-center justify-between gap-2.5 sm:gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
            {/* Search Input - FIRST OPTION in row */}
            <div className="relative w-48 sm:w-56 shrink-0">
              <Search className="w-3.5 h-3.5 text-content-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search invoice, container, vehicle..."
                className="w-full pl-8 pr-7 py-1.5 bg-surface-secondary/50 border border-divider rounded-lg text-xs text-content-primary placeholder-content-muted focus:outline-none focus:border-brand-primary"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-content-muted hover:text-content-primary cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Section Dropdown (Replaced horizontal 4 tabs with clean dropdown as requested) */}
            <div className="flex items-center space-x-1.5 shrink-0">
              <label htmlFor="section-select" className="text-content-secondary font-medium shrink-0">
                Section:
              </label>
              <div className="relative">
                <select
                  id="section-select"
                  value={activeSection}
                  onChange={(e) => setActiveSection(e.target.value as HubSection)}
                  className="pl-3 pr-8 py-1.5 bg-surface-secondary border border-divider rounded-lg font-medium text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer text-xs appearance-none shadow-2xs"
                >
                  <option value="inventory">1. Inventory ({availablePalletUnits.length}p)</option>
                  <option value="status_logs">2. Status Logs ({filteredStatusLogInvoices.length})</option>
                  <option value="stock_ledgers">3. Stock Ledgers ({allShortfallIncidents.length})</option>
                  <option value="reports">4. Monthly Live ({filteredEntries.length})</option>
                  <option value="dispatched">5. Dispatched Containers ({kpis.dispatchedContainersCount})</option>
                  <option value="cfs_rents">6. CFS Rents ({filteredEntries.length})</option>
                </select>
                <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            </div>

            {/* Customer Dropdown */}
            <div className="flex items-center space-x-1.5 shrink-0">
              <label htmlFor="customer-select" className="text-content-secondary font-medium shrink-0">Customer:</label>
              <div className="relative">
                <select
                  id="customer-select"
                  value={customerFilter}
                  onChange={(e) => setCustomerFilter(e.target.value)}
                  className="pl-3 pr-8 py-1.5 bg-surface-secondary border border-divider rounded-lg font-medium text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer text-xs max-w-[190px] truncate appearance-none shadow-2xs"
                >
                  <option value="ALL">All Customers ({kpis.totalBalancePallets}p)</option>
                  {customerDropdownData.map((c) => (
                    <option key={c.customer} value={c.customer}>
                      {c.customer} ({c.pallets}p)
                    </option>
                  ))}
                </select>
                <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            </div>

            {/* Status Filter for Section 1: Inventory */}
            {activeSection === 'inventory' && (
              <div className="flex items-center space-x-1.5 text-xs shrink-0">
                <label htmlFor="status-filter-select" className="text-content-secondary font-medium shrink-0">
                  Stock Status:
                </label>
                <div className="relative">
                  <select
                    id="status-filter-select"
                    value={inventoryStatusFilter}
                    onChange={(e) => setInventoryStatusFilter(e.target.value as any)}
                    className="pl-3 pr-8 py-1.5 bg-surface-secondary border border-divider rounded-lg font-medium text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer text-xs appearance-none shadow-2xs"
                  >
                    <option value="ALL">All Stocks</option>
                    <option value="IN_WAREHOUSE">Fully Received</option>
                    <option value="PARTIALLY_RECEIVED">Partially Received</option>
                    <option value="NOT_RECEIVED">Not Received</option>
                    <option value="SHORTFILL">Shortfill</option>
                    <option value="SHORTFALL">Shortfall</option>
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>
            )}

            {/* Status Filter for Section 2: Status Logs */}
            {activeSection === 'status_logs' && (
              <div className="flex items-center space-x-1.5 text-xs shrink-0">
                <label htmlFor="status-logs-filter-select" className="text-content-secondary font-medium shrink-0">
                  Status:
                </label>
                <div className="relative">
                  <select
                    id="status-logs-filter-select"
                    value={statusLogFilter}
                    onChange={(e) => setStatusLogFilter(e.target.value as any)}
                    className="pl-3 pr-8 py-1.5 bg-surface-secondary border border-divider rounded-lg font-medium text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer text-xs appearance-none shadow-2xs"
                  >
                    <option value="ALL">All Invoices ({filteredEntries.length})</option>
                    <option value="IN_WAREHOUSE">In Warehouse ({filteredEntries.filter((e) => (e.balancePallets || 0) > 0).length})</option>
                    <option value="PARTIAL_DISPATCH">Partial Dispatch ({filteredEntries.filter((e) => (e.balancePallets || 0) > 0 && (e.actualStuffedPallets || 0) > 0).length})</option>
                    <option value="DISPATCHED">Fully Dispatched ({filteredEntries.filter((e) => (e.balancePallets || 0) === 0 && (e.actualStuffedPallets || 0) > 0).length})</option>
                    <option value="SHORTFALL">Shortfall Recorded ({filteredEntries.filter((e) => (e.shortfallBatteries || 0) > 0 || (e.shortfallPallets || 0) > 0).length})</option>
                    <option value="SHORTFILL">Shortfill Linked ({filteredEntries.filter((e) => getSuppliedShortFillsForInvoice(e, entries).length > 0).length})</option>
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>
            )}

            {/* In-line Export Action for Section 2: Status Logs (synced with Monthly Live Master Report) */}
            {activeSection === 'status_logs' && (
              <button
                type="button"
                onClick={() => exportCFSMasterReportXlsx(filteredEntries, selectedMonth)}
                className="px-2.5 py-1.5 rounded-lg bg-surface hover:bg-surface-secondary text-content-primary border border-divider text-xs font-semibold flex items-center space-x-1.5 transition-colors shadow-xs cursor-pointer shrink-0"
                title="Export Unified 26-Column Master Report (synced with Monthly Live)"
              >
                <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                <span>Export Status Logs (.xlsx)</span>
              </button>
            )}

            {/* Status Filter for Section 3: Stock Ledgers */}
            {activeSection === 'stock_ledgers' && (
              <div className="flex items-center space-x-1.5 text-xs shrink-0">
                <label htmlFor="sf-ledger-select" className="text-content-secondary font-medium shrink-0">
                  Status:
                </label>
                <div className="relative">
                  <select
                    id="sf-ledger-select"
                    value={shortfallLedgerFilter}
                    onChange={(e) => setShortfallLedgerFilter(e.target.value as any)}
                    className="pl-3 pr-8 py-1.5 bg-surface-secondary border border-divider rounded-lg font-medium text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer text-xs appearance-none shadow-2xs"
                  >
                    <option value="ALL">All Incidents ({allShortfallIncidents.length})</option>
                    <option value="OPEN">Open / Pending Backlog</option>
                    <option value="CLEARED">Cleared / Fulfilled</option>
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>
            )}

            {/* Month Filter (segregated by Invoice Date) for Inventory, Status Logs, and Monthly Reports */}
            {(activeSection === 'inventory' || activeSection === 'status_logs' || activeSection === 'reports') && (
              <div className="flex items-center space-x-1.5 text-xs shrink-0">
                <label htmlFor="month-select" className="text-content-secondary font-medium shrink-0">
                  Month:
                </label>
                <div className="relative">
                  <select
                    id="month-select"
                    data-testid="month-filter-select"
                    value={selectedMonth}
                    onChange={(e) => setSelectedMonth(e.target.value as CFSMonth)}
                    className="pl-3 pr-8 py-1.5 bg-surface-secondary border border-divider rounded-lg font-medium text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer text-xs appearance-none shadow-2xs"
                    title="Filter monthly items based on Invoice Date"
                  >
                    <option value="ALL">All Months</option>
                    {CFS_MONTHS.filter((m) => m !== 'ALL').map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>
            )}

            {/* Date Range Filter merged directly into the single bar for 4. Monthly Live */}
            {activeSection === 'reports' && (
              <div className="flex items-center space-x-1.5 font-mono text-xs shrink-0">
                <span className="text-content-secondary font-sans text-xs shrink-0 font-medium">Dates:</span>
                <input
                  type="date"
                  value={dateFrom}
                  onChange={(e) => setDateFrom(e.target.value)}
                  className="px-2 py-1 rounded-lg bg-surface-secondary/50 border border-divider text-xs text-content-primary focus:outline-none focus:border-brand-primary"
                  title="From Date"
                />
                <span className="text-content-muted">–</span>
                <input
                  type="date"
                  value={dateTo}
                  onChange={(e) => setDateTo(e.target.value)}
                  className="px-2 py-1 rounded-lg bg-surface-secondary/50 border border-divider text-xs text-content-primary focus:outline-none focus:border-brand-primary"
                  title="To Date"
                />
                {(dateFrom || dateTo) && (
                  <button
                    type="button"
                    onClick={() => {
                      setDateFrom('');
                      setDateTo('');
                    }}
                    className="text-xs text-rose-600 hover:underline font-sans font-medium cursor-pointer ml-1"
                  >
                    Clear
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Right Actions */}
          <div className="flex items-center space-x-2 shrink-0">
            {activeSection === 'reports' && (
              <button
                type="button"
                onClick={() => exportCFSMasterReportXlsx(filteredEntries, selectedMonth)}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold flex items-center space-x-1.5 shadow-xs transition-colors cursor-pointer text-xs shrink-0"
                title="Export unified Master Report with live Excel formulas and zero row loss"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                <span>Export Master Report (.xlsx)</span>
              </button>
            )}
            {activeSection === 'inventory' && selectedPalletsStats.count > 0 && (
              <div className="flex items-center space-x-2 shrink-0 animate-in fade-in duration-150">
                <div className="flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg bg-brand-primary/5 border border-brand-primary/30 text-content-primary text-xs font-mono font-medium shadow-2xs">
                  <span>
                    Selected: <strong>{selectedPalletsStats.invoiceCount}</strong> Inv •{' '}
                    <strong>{selectedPalletsStats.count}</strong> Plts •{' '}
                    <strong>{selectedPalletsStats.batteries.toLocaleString()}</strong> u
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedPalletIds(new Set());
                      setSelectedDispatchCustomer('');
                      setPalletUnitMap({});
                    }}
                    className="p-0.5 rounded hover:bg-rose-100 text-content-muted hover:text-rose-600 transition-colors cursor-pointer"
                    title="Clear all selections"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={handleLoadSelectedIntoWorkspace}
                  className="px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center space-x-1.5 transition-colors shadow-2xs bg-brand-primary hover:bg-brand-primary-hover text-white cursor-pointer"
                  title="Open Workspace Dispatch Tool with selected pallets/invoices"
                >
                  <span>Dispatch Tool</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {hasActiveFilters && (
              <button
                onClick={handleClearFilters}
                className="px-2 py-1 rounded bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-medium flex items-center space-x-1 transition-colors cursor-pointer"
                title="Reset filters"
              >
                <X className="w-3 h-3" />
                <span>Clear Filters</span>
              </button>
            )}
          </div>
        </div>
        )}
      </header>

      {/* MAIN CONTENT AREA: OCCUPIES 100% FULL WIDTH (GRID REMOVED) */}
      <main className="flex-1 overflow-auto p-4 sm:p-5 relative">
        {/* =====================================================================
            SECTION 1: INVENTORY (FLOOR STOCK & PALLET PICKING)
            ===================================================================== */}
        {activeSection === 'inventory' && (
          <div className="space-y-4 pb-24">
            {/* Inward Batches & Invoices List */}
            {activeStockInvoices.length === 0 ? (
              <div className="text-center py-20 bg-surface border border-dashed border-divider rounded-xl p-8">
                <Boxes className="w-10 h-10 text-content-muted mx-auto mb-2 opacity-60" />
                <h3 className="text-xs font-semibold text-content-secondary">No active stock matching selected filters</h3>
                <p className="text-xs text-content-muted mt-1">Try adjusting your customer filter or search query</p>
              </div>
            ) : (
              <div className="space-y-4">
                {(() => {
                  const renderInvoiceTableHeader = () => (
                    <thead className="bg-surface-secondary/70 border-b border-divider text-left text-[11px] font-semibold text-content-secondary select-none">
                      <tr>
                        <th rowSpan={2} className="p-3 w-10 text-center border-r border-divider/50 align-middle" title="Select Invoices / Ready Pallets">
                          Pick
                        </th>
                        <th rowSpan={2} className="p-3 border-r border-divider/50 whitespace-nowrap align-middle">Invoice #</th>
                        <th rowSpan={2} className="p-3 border-r border-divider/50 whitespace-nowrap min-w-[200px] align-middle">Product / Description</th>
                        <th rowSpan={2} className="p-3 border-r border-divider/50 whitespace-nowrap align-middle">POD</th>
                        <th rowSpan={2} className="p-3 border-r border-divider/50 whitespace-nowrap align-middle">Invoice Date</th>
                        <th rowSpan={2} className="p-3 border-r border-divider/50 whitespace-nowrap align-middle">Carting / Gate-In</th>
                        <th rowSpan={2} className="p-3 border-r border-divider/50 whitespace-nowrap align-middle">Ageing</th>
                        <th colSpan={2} className="p-2 border-r border-divider/50 text-center font-semibold whitespace-nowrap">Status</th>
                        <th rowSpan={2} className="p-3 w-10 text-center align-middle"></th>
                      </tr>
                      <tr className="border-t border-divider/60 text-[10px]">
                        <th className="px-3 py-1.5 border-r border-divider/50 text-center whitespace-nowrap font-medium min-w-[135px]">Carting Status</th>
                        <th className="px-3 py-1.5 border-r border-divider/50 text-center whitespace-nowrap font-medium min-w-[145px]">Stock Status</th>
                      </tr>
                    </thead>
                  );

                  const renderInvoiceBlock = (entry: CFSLedgerEntry) => {
                    const isExpanded = expandedInventoryInvoiceIds.has(entry.id);
                    return (
                      <CompactInvoiceBlock
                        key={entry.id}
                        entry={entry}
                        isExpanded={isExpanded}
                        onToggleExpand={() => {
                          setExpandedInventoryInvoiceIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(entry.id)) next.delete(entry.id);
                            else next.add(entry.id);
                            return next;
                          });
                        }}
                        selectedPalletIds={selectedPalletIds}
                        onTogglePallet={(palletId, customer) => {
                          togglePalletSelection(palletId, customer);
                        }}
                        onSelectAllPallets={(palletIds, customer) => {
                          if (palletIds.length === 0) return;
                          const normCust = customer.trim().toUpperCase();
                          if (selectedDispatchCustomer && selectedDispatchCustomer.trim().toUpperCase() !== normCust) {
                            showToast(`Selection locked to customer: ${selectedDispatchCustomer}. Clear selection to pick another customer.`);
                            return;
                          }
                          setSelectedDispatchCustomer(customer);
                          setSelectedPalletIds((prev) => {
                            const next = new Set(prev);
                            palletIds.forEach((id) => next.add(id));
                            return next;
                          });
                        }}
                        onDeselectAllPallets={(palletIds) => {
                          setSelectedPalletIds((prev) => {
                            const next = new Set(prev);
                            palletIds.forEach((id) => next.delete(id));
                            if (next.size === 0) setSelectedDispatchCustomer('');
                            return next;
                          });
                        }}
                        onConfirmFullGateIn={(entryId) => handleConfirmFullGateIn(entryId)}
                        onLoadDispatchTool={(invEntry) => {
                          if (!invEntry.finalInvoiceUploaded) {
                            showToast(`Final Invoice required for #${invEntry.customInvoiceNo} before dispatch. Opening Edit Inward...`);
                            setEditingInwardEntry(invEntry);
                            setShowManualInwardModal(true);
                            return;
                          }
                          const missing = getInvoiceMissingUnits(invEntry);
                          const isPendingInward = invEntry.inwardStatus === 'PENDING_INWARD' || missing.hasMissingStock || missing.missingBatteries > 0;

                          if (isPendingInward) {
                            setPendingInwardActionPrompt({
                              entry: invEntry,
                              pallets: [],
                              actionType: 'DISPATCH_TOOL'
                            });
                            return;
                          }

                          const targetPallets = (invEntry.pallets || []).filter((p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0);
                          if (targetPallets.length === 0) {
                            showToast('No ready pallets available to load into container planner.');
                            return;
                          }
                          proceedOrInterceptLooseStock(
                            [{ entry: invEntry, palletIds: targetPallets.map((p) => p.id) }],
                            `Loaded ${targetPallets.length} ready pallets from #${invEntry.customInvoiceNo} into Dispatch Tool.`
                          );
                        }}
                        onLoadCheckedIntoWorkspace={(pallets) => {
                          if (!entry.finalInvoiceUploaded) {
                            showToast(`Final Invoice required for #${entry.customInvoiceNo} before dispatch. Opening Edit Inward...`);
                            setEditingInwardEntry(entry);
                            setShowManualInwardModal(true);
                            return;
                          }
                          const missing = getInvoiceMissingUnits(entry);
                          const isPendingInward = entry.inwardStatus === 'PENDING_INWARD' || missing.hasMissingStock || missing.missingBatteries > 0;

                          if (isPendingInward) {
                            setPendingInwardActionPrompt({
                              entry,
                              pallets,
                              actionType: 'DISPATCH_TOOL'
                            });
                            return;
                          }

                          const targetPallets = pallets.length > 0 ? pallets : (entry.pallets || []).filter((p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0);
                          if (targetPallets.length === 0) {
                            showToast('No ready pallets available to load into container planner.');
                            return;
                          }
                          proceedOrInterceptLooseStock([{ entry, palletIds: targetPallets.map((p) => p.id) }]);
                        }}
                        onGenerateDgBl={(invEntry, pallets) => {
                          const missing = getInvoiceMissingUnits(invEntry);
                          const isPendingInward = invEntry.inwardStatus === 'PENDING_INWARD' || missing.hasMissingStock || missing.missingBatteries > 0;

                          if (isPendingInward) {
                            setPendingInwardActionPrompt({ entry: invEntry, pendingEntries: [invEntry], pallets, actionType: 'DG_BL' });
                            return;
                          }

                          const targetPallets = pallets.length > 0 ? pallets : (invEntry.pallets || []).filter((p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0);
                          if (targetPallets.length === 0) {
                            showToast('No ready pallets available for document generation.');
                            return;
                          }
                          markLedgerDocumentCreated([invEntry.id], 'DG');
                          markLedgerDocumentCreated([invEntry.id], 'BL');
                          reloadEntries();
                          const shipment = buildShipmentFromInventoryInvoices([{ entry: invEntry, palletIds: targetPallets.map((p) => p.id) }], palletUnitMap);
                          dispatchShipmentToWorkspace(
                            shipment,
                            `DG Manifest & BL generated for #${invEntry.customInvoiceNo}!`
                          );
                        }}
                        onRecordShortFill={(invEntry) => {
                          setEditingInwardEntry(null);
                          setShortfallTargetInvoiceNo(invEntry.customInvoiceNo);
                          setShowManualInwardModal(true);
                        }}
                        onDeleteInvoice={canAdminActions ? (invEntry) => promptDeleteInvoice(invEntry) : undefined}
                        onDeletePallet={canAdminActions ? (invEntry, pallet) => promptDeletePallet(invEntry, pallet) : undefined}
                        onEditInward={(invEntry) => {
                          setEditingInwardEntry(invEntry);
                          setShowManualInwardModal(true);
                        }}
                        palletUnitMap={palletUnitMap}
                        onUpdateInvoiceNotes={(invEntry, nextNotes) => {
                          setEntries(updateLedgerEntryInvoiceNotes(invEntry.id, nextNotes));
                        }}
                        onUpdatePalletUnits={handleUpdatePalletUnits}
                      />
                    );
                  };

                  return groupedActiveStock.map((group) => {
                    if (!group.isGroupedBatch) {
                      return (
                        <div key={group.batchId} className="bg-surface border border-divider rounded-xl shadow-xs overflow-hidden">
                          <div className="overflow-x-auto">
                            <table className="w-full text-xs font-mono border-collapse select-text">
                              {renderInvoiceTableHeader()}
                              {group.entries.map((entry) => renderInvoiceBlock(entry))}
                            </table>
                          </div>
                        </div>
                      );
                    }

                    const isCollapsed = collapsedInwardBatchIds.has(group.batchId);
                    const batchSelectedCount = group.readyPalletIds.filter((id) => selectedPalletIds.has(id)).length;
                    const areAllBatchSelected = group.readyPalletIds.length > 0 && batchSelectedCount === group.readyPalletIds.length;
                    const isBatchPartialSelected = batchSelectedCount > 0 && !areAllBatchSelected;

                    return (
                      <div key={group.batchId} className="bg-surface border border-divider rounded-xl shadow-xs overflow-hidden">
                        {/* INWARD BATCH HEADER ROW */}
                        <div
                          onClick={() => {
                            setCollapsedInwardBatchIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(group.batchId)) next.delete(group.batchId);
                              else next.add(group.batchId);
                              return next;
                            });
                          }}
                          className={`px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 cursor-pointer select-none border-b transition-colors ${
                            areAllBatchSelected || isBatchPartialSelected
                              ? 'bg-brand-primary-soft/60 border-brand-primary/30'
                              : 'bg-surface-secondary border-divider hover:bg-slate-100/70'
                          }`}
                        >
                          <div className="flex items-center space-x-3 min-w-0">
                            {/* Inward-Level Checkbox */}
                            <div
                              onClick={(e) => e.stopPropagation()}
                              className="flex items-center justify-center"
                            >
                              <input
                                type="checkbox"
                                disabled={group.readyPalletIds.length === 0}
                                checked={areAllBatchSelected}
                                ref={(el) => {
                                  if (el) el.indeterminate = isBatchPartialSelected;
                                }}
                                onChange={() => {
                                  if (areAllBatchSelected) {
                                    setSelectedPalletIds((prev) => {
                                      const next = new Set(prev);
                                      group.readyPalletIds.forEach((id) => next.delete(id));
                                      if (next.size === 0) setSelectedDispatchCustomer('');
                                      return next;
                                    });
                                  } else {
                                    const normCust = group.customer.trim().toUpperCase();
                                    if (selectedDispatchCustomer && selectedDispatchCustomer.trim().toUpperCase() !== normCust) {
                                      showToast(`Selection locked to customer: ${selectedDispatchCustomer}. Clear selection to pick another customer.`);
                                      return;
                                    }
                                    setSelectedDispatchCustomer(group.customer);
                                    setSelectedPalletIds((prev) => {
                                      const next = new Set(prev);
                                      group.readyPalletIds.forEach((id) => next.add(id));
                                      return next;
                                    });
                                  }
                                }}
                                className="rounded border-divider text-brand-primary focus:ring-brand-primary cursor-pointer w-4 h-4 disabled:opacity-40 disabled:cursor-not-allowed"
                                title={
                                  group.readyPalletIds.length === 0
                                    ? 'No ready floor stock in this Inward'
                                    : areAllBatchSelected
                                    ? `Deselect all ${group.readyPalletIds.length} ready pallets in ${group.inwardRefNo}`
                                    : `Select all ${group.readyPalletIds.length} ready pallets across ${group.entries.length} invoice(s) in ${group.inwardRefNo}`
                                }
                              />
                            </div>

                            <span className="px-2.5 py-0.5 rounded-md bg-brand-primary-soft text-brand-primary border border-brand-primary/30 font-mono text-[11px] font-bold tracking-wide shrink-0">
                              {group.inwardRefNo}
                            </span>

                            <span className="px-2 py-0.5 rounded-md bg-surface border border-divider text-content-secondary font-mono text-[11px] font-semibold shrink-0">
                              {group.entries.length} Invoice{group.entries.length !== 1 ? 's' : ''}
                            </span>

                            <span className="font-semibold text-xs text-content-primary truncate max-w-[260px]" title={group.customer}>
                              {group.customer}
                            </span>

                            {group.vehicleNo && (
                              <span className="text-[11px] font-mono text-content-secondary px-2 py-0.5 rounded bg-surface border border-divider shrink-0">
                                Truck: {group.vehicleNo}
                              </span>
                            )}
                            {group.cartingInDate && (
                              <span className="text-[11px] font-mono text-content-muted shrink-0">
                                Gate-In: {group.cartingInDate}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center space-x-3 shrink-0 text-xs font-mono">
                            <span className="text-emerald-700 font-semibold">
                              Ready: {group.readyPalletIds.length} Plts / {group.totalReadyUnits.toLocaleString()} u
                            </span>
                            <ChevronDown
                              className={`w-4 h-4 text-content-muted transition-transform duration-150 ${
                                isCollapsed ? '-rotate-90' : ''
                              }`}
                            />
                          </div>
                        </div>

                        {/* NESTED INVOICES TABLE INSIDE THIS INWARD */}
                        {!isCollapsed && (
                          <div className="overflow-x-auto">
                            <table className="w-full text-xs font-mono border-collapse select-text">
                              {renderInvoiceTableHeader()}
                              {group.entries.map((entry) => renderInvoiceBlock(entry))}
                            </table>
                          </div>
                        )}
                      </div>
                    );
                  });
                })()}
              </div>
            )}
          </div>
        )}

        {/* =====================================================================
            SECTION 3: STOCK LEDGERS (SHORTFALL & SHORTFILL LIFECYCLE & MULTI-PART)
            ===================================================================== */}
        {activeSection === 'stock_ledgers' && (
          <div className="space-y-4 pb-24 font-sans">
            {/* Shortfalls & Shortfills Table */}
            {filteredShortfallIncidents.length === 0 ? (
              <div className="text-center py-20 bg-surface border border-dashed border-divider rounded-xl p-8">
                <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto mb-2 opacity-80" />
                <h3 className="text-xs font-semibold text-content-secondary">No Shortfall Incidents Found</h3>
                <p className="text-xs text-content-muted mt-1">All invoices are clean and accounted for matching selected filter</p>
              </div>
            ) : (
              <div className="bg-surface border border-divider rounded-xl overflow-hidden shadow-xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs font-mono border-collapse select-text">
                    <thead className="bg-surface-secondary/70 border-b border-divider text-left text-[11px] font-semibold text-content-secondary">
                      <tr>
                        <th className="p-3 border-r border-divider">Mode</th>
                        <th className="p-3 border-r border-divider">Shortfall Invoice</th>
                        <th className="p-3 border-r border-divider">Customer</th>
                        <th className="p-3 border-r border-divider text-center">Shortfall Pallet #</th>
                        <th className="p-3 border-r border-divider text-right">Billed Units</th>
                        <th className="p-3 border-r border-divider text-right text-rose-700 font-bold">Short Units</th>
                        <th className="p-3 border-r border-divider text-right text-amber-700 font-bold">Remaining Short</th>
                        <th className="p-3 border-r border-divider">Opened Date</th>
                        <th className="p-3 border-r border-divider min-w-[280px]">Shortfill Recovery History (Multi-Part)</th>
                        <th className="p-3 border-r border-divider text-center">Status</th>
                        <th className="p-3 text-center">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-divider/60 tabular-nums">
                      {filteredShortfallIncidents.map((item) => {
                        const sf = item.shortfall;
                        const isCleared = sf.status === 'CLEARED' || sf.status === 'FULFILLED' || sf.remainingShortfallUnits === 0;

                        return (
                          <tr key={sf.id} className="hover:bg-slate-50/70 transition-colors">
                            {/* Mode */}
                            <td className="p-3 border-r border-divider whitespace-nowrap">
                              <span
                                className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                                  sf.mode === 'PALLET'
                                    ? 'bg-purple-100 text-purple-800 border border-purple-200'
                                    : 'bg-blue-100 text-blue-800 border border-blue-200'
                                }`}
                              >
                                {sf.mode === 'PALLET' ? 'Full Pallet' : 'Partial Units'}
                              </span>
                            </td>

                            {/* Shortfall Invoice No */}
                            <td className="p-3 border-r border-divider whitespace-nowrap font-bold text-brand-primary">
                              #{item.customInvoiceNo}
                            </td>

                            {/* Customer */}
                            <td className="p-3 border-r border-divider font-sans font-medium text-content-primary">
                              {item.customer}
                            </td>

                            {/* Pallet # */}
                            <td className="p-3 border-r border-divider text-center font-bold">
                              PLT #{sf.palletNumber}
                            </td>

                            {/* Billed Units */}
                            <td className="p-3 border-r border-divider text-right">
                              {sf.billedUnits} Units
                            </td>

                            {/* Short Units */}
                            <td className="p-3 border-r border-divider text-right font-bold text-rose-600">
                              {sf.shortfallUnits} Units
                            </td>

                            {/* Remaining Short */}
                            <td className="p-3 border-r border-divider text-right font-bold text-amber-600">
                              {sf.remainingShortfallUnits} Units
                            </td>

                            {/* Opened Date */}
                            <td className="p-3 border-r border-divider whitespace-nowrap text-content-secondary">
                              {sf.openedDate || '—'}
                            </td>

                            {/* Multi-Part Shortfill Tracking */}
                            <td className="p-3 border-r border-divider text-[11px] text-content-secondary">
                              {(sf.linkedShortFills || []).length > 0 ? (
                                <div className="space-y-1.5">
                                  {sf.linkedShortFills.map((lsf, i) => {
                                    const partNum = i + 1;
                                    const isRenumbered = lsf.arrivedPalletNumber && String(lsf.arrivedPalletNumber) !== String(sf.palletNumber);

                                    return (
                                      <div
                                        key={i}
                                        className="p-1.5 rounded bg-surface border border-divider/60 text-content-primary text-xs"
                                      >
                                        <div className="flex items-center justify-between font-semibold">
                                          <span className="text-purple-700">Part {partNum}: +{lsf.unitsFilled} units</span>
                                          <span className="text-content-muted font-normal">{lsf.filledDate || '—'}</span>
                                        </div>

                                        <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[10px]">
                                          <span className="text-content-secondary">
                                            Inward Invoice: <strong className="font-mono text-brand-primary">#{lsf.shortFillInvoiceNo}</strong>
                                          </span>

                                          {isRenumbered ? (
                                            <span className="px-1.5 py-0.2 rounded bg-amber-50 text-amber-800 border border-amber-200 font-mono">
                                              Renumbered to PLT #{lsf.arrivedPalletNumber}
                                            </span>
                                          ) : (
                                            <span className="px-1.5 py-0.2 rounded bg-slate-100 text-slate-700 border border-slate-200 font-mono">
                                              On PLT #{lsf.palletNumber}
                                            </span>
                                          )}

                                          {lsf.dispatched ? (
                                            <span className="px-1.5 py-0.2 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 font-bold uppercase">
                                              Dispatched {lsf.dispatchContainerNo ? `(${lsf.dispatchContainerNo})` : ''}
                                            </span>
                                          ) : (
                                            <span className="px-1.5 py-0.2 rounded bg-blue-50 text-blue-800 border border-blue-200 font-medium">
                                              In Warehouse Floor Stock
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              ) : (
                                <div className="text-content-muted italic">
                                  Awaiting factory shortfill shipment
                                </div>
                              )}
                            </td>

                            {/* Status */}
                            <td className="p-3 border-r border-divider text-center whitespace-nowrap">
                              <span
                                className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                                  isCleared
                                    ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                                    : sf.status === 'PARTIAL_FILL'
                                    ? 'bg-amber-100 text-amber-800 border border-amber-200'
                                    : 'bg-rose-100 text-rose-800 border border-rose-200'
                                }`}
                              >
                                {isCleared ? 'CLEARED' : sf.status}
                              </span>
                            </td>

                            {/* Action */}
                            <td className="p-3 text-center whitespace-nowrap">
                              {!isCleared && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingInwardEntry(null);
                                    setShortfallTargetInvoiceNo(item.customInvoiceNo);
                                    setShowManualInwardModal(true);
                                  }}
                                  className="px-2.5 py-1 rounded-md bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 text-xs font-semibold transition-colors cursor-pointer"
                                  title="Record incoming shortfill for this item"
                                >
                                  Record Shortfill
                                </button>
                              )}
                            </td>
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


        {/* =====================================================================
            SECTION 2: STATUS LOGS (CONSOLIDATED MASTER INVOICES & CHRONOLOGICAL TRACKS)
            ===================================================================== */}
        {activeSection === 'status_logs' && (
          <div className="space-y-4 pb-20 font-sans">
            {/* Status Logs Table */}
            <div className="bg-surface border border-divider rounded-xl shadow-xs overflow-hidden">
              <div className="overflow-y-auto overflow-x-auto max-h-[720px]">
                <table className="w-full table-fixed text-[11px] font-mono border-collapse select-text">
                  <colgroup>
                    <col className="w-[7.5%]" />
                    <col className="w-[6.5%]" />
                    <col className="w-[10%]" />
                    <col className="w-[3.5%]" />
                    <col className="w-[4.5%]" />
                    <col className="w-[3.5%]" />
                    <col className="w-[4.5%]" />
                    <col className="w-[3.5%]" />
                    <col className="w-[4.5%]" />
                    <col className="w-[3.5%]" />
                    <col className="w-[4.5%]" />
                    <col className="w-[3.5%]" />
                    <col className="w-[4.5%]" />
                    <col className="w-[9.5%]" />
                    <col className="w-[8.5%]" />
                    <col className="w-[9%]" />
                    <col className="w-[9%]" />
                  </colgroup>
                  <thead className="bg-surface-secondary sticky top-0 z-10 border-b border-divider text-left text-[10px] font-semibold text-content-secondary">
                    {/* Row 1 Headers matching Master Reference */}
                    <tr>
                      <th rowSpan={2} className="px-1.5 py-2 border-r border-divider leading-tight">Invoice No.</th>
                      <th rowSpan={2} className="px-1.5 py-2 border-r border-divider leading-tight">Date</th>
                      <th rowSpan={2} className="px-1.5 py-2 border-r border-divider leading-tight">Consignee</th>
                      <th colSpan={2} className="px-1 py-1.5 border-r border-divider text-center font-semibold leading-tight">Invoiced</th>
                      <th colSpan={2} className="px-1 py-1.5 border-r border-divider text-center font-semibold leading-tight">Received</th>
                      <th colSpan={2} className="px-1 py-1.5 border-r border-divider text-center font-semibold leading-tight">SF / Fill</th>
                      <th colSpan={2} className="px-1 py-1.5 border-r border-divider text-center font-semibold leading-tight">Floor Bal.</th>
                      <th colSpan={2} className="px-1 py-1.5 border-r border-divider text-center font-semibold leading-tight">Dispatched</th>
                      <th rowSpan={2} className="px-1.5 py-2 border-r border-divider leading-tight">References</th>
                      <th rowSpan={2} className="px-1.5 py-2 border-r border-divider leading-tight">Container Nos</th>
                      <th rowSpan={2} className="px-1.5 py-2 border-r border-divider text-center leading-tight">Status</th>
                      <th rowSpan={2} className="px-1.5 py-2 text-center leading-tight">Action</th>
                    </tr>
                    {/* Row 2 Sub-Headers: Plts / Units */}
                    <tr className="border-t border-divider/60 text-[9.5px]">
                      <th className="px-1 py-1 border-r border-divider text-right font-medium text-content-secondary">Plts</th>
                      <th className="px-1 py-1 border-r border-divider text-right font-medium text-content-secondary">Units</th>
                      <th className="px-1 py-1 border-r border-divider text-right font-medium text-content-secondary">Plts</th>
                      <th className="px-1 py-1 border-r border-divider text-right font-medium text-content-secondary">Units</th>
                      <th className="px-1 py-1 border-r border-divider text-right font-medium text-content-secondary">Plts</th>
                      <th className="px-1 py-1 border-r border-divider text-right font-medium text-content-secondary">Units</th>
                      <th className="px-1 py-1 border-r border-divider text-right font-medium text-content-secondary">Plts</th>
                      <th className="px-1 py-1 border-r border-divider text-right font-medium text-content-secondary">Units</th>
                      <th className="px-1 py-1 border-r border-divider text-right font-medium text-content-secondary">Plts</th>
                      <th className="px-1 py-1 border-r border-divider text-right font-medium text-content-secondary">Units</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-divider/60 tabular-nums">
                    {filteredStatusLogInvoices.length === 0 ? (
                      <tr>
                        <td colSpan={17} className="p-12 text-center text-content-muted">
                          <History className="w-8 h-8 mx-auto mb-2 opacity-50" />
                          <p>No invoices match the selected filter criteria.</p>
                        </td>
                      </tr>
                    ) : (
                      filteredStatusLogInvoices.map((inv) => {
                        const balPlt = inv.balancePallets || 0;
                        const balBat = inv.balanceBatteries || 0;
                        const actualStuffedPlts = inv.actualStuffedPallets || 0;
                        const actualStuffedUnits = inv.actualStuffedBatteries || 0;
                        const isFullyDispatched = balPlt === 0 && actualStuffedPlts > 0;
                        const isPartialDispatch = balPlt > 0 && actualStuffedPlts > 0;

                        const sfPlts = (inv.shortfalls && inv.shortfalls.length > 0)
                          ? inv.shortfalls.filter((s) => s.mode === 'PALLET').length
                          : (inv.shortfallPallets || 0);
                        const sfUnits = (inv.shortfalls && inv.shortfalls.length > 0)
                          ? inv.shortfalls.reduce((sum, s) => sum + (s.shortfallUnits || 0), 0)
                          : (inv.shortfallBatteries || 0);
                        const suppliedFills = getSuppliedShortFillsForInvoice(inv, entries);
                        const sfillUnits = suppliedFills.reduce((sum, s) => sum + (s.unitsFilled || 0), 0);
                        const hasShortfall = sfUnits > 0 || sfPlts > 0;
                        const hasShortfill = sfillUnits > 0;
                        const isPendingInward = inv.inwardStatus === 'PENDING_INWARD' || (inv.pendingInwardBatteries || 0) > 0;
                        const isExpanded = expandedStatusLogInvoiceIds.has(inv.id);

                        // Collect unique containers for this invoice
                        const containerList: string[] = [];
                        if (inv.containerNo && inv.containerNo.trim()) {
                          containerList.push(inv.containerNo.trim());
                        }
                        (inv.pallets || []).forEach((p) => {
                          if (p.containerNo && p.containerNo.trim() && !containerList.includes(p.containerNo.trim())) {
                            containerList.push(p.containerNo.trim());
                          }
                        });

                        return (
                          <React.Fragment key={inv.id}>
                            <tr
                              onClick={() => toggleStatusLogExpand(inv.id)}
                              className={`cursor-pointer transition-colors ${
                                isExpanded
                                  ? 'bg-surface-secondary/70'
                                  : 'hover:bg-surface-secondary/40'
                              }`}
                              title="Click to expand/collapse chronological activity tracks & shortfall reconciliation"
                            >
                              {/* 1. Invoice No. + Expand button */}
                              <td className="px-1.5 py-2 border-r border-divider font-bold text-brand-primary truncate" title={`#${inv.customInvoiceNo}`}>
                                <div className="flex items-center space-x-1 min-w-0">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      toggleStatusLogExpand(inv.id);
                                    }}
                                    className="p-0.5 hover:bg-surface-secondary rounded transition-colors text-content-muted hover:text-content-primary shrink-0"
                                    title={isExpanded ? 'Collapse activity history' : 'Expand activity history'}
                                  >
                                    <ChevronDown className={`w-3.5 h-3.5 transition-transform duration-200 ${isExpanded ? 'rotate-180 text-brand-primary' : ''}`} />
                                  </button>
                                  <span className="truncate">#{inv.customInvoiceNo}</span>
                                </div>
                              </td>

                              {/* 2. Date */}
                              <td className="px-1 py-2 border-r border-divider text-[10.5px] text-content-secondary truncate" title={inv.invoiceDate || inv.cartingInDate || '—'}>
                                {inv.invoiceDate || inv.cartingInDate || '—'}
                              </td>

                              {/* 3. Consignee */}
                              <td className="px-1.5 py-2 border-r border-divider font-sans font-medium text-content-primary truncate" title={inv.customer}>
                                {inv.customer}
                              </td>

                              {/* 4. Invoiced (Plts, Units) */}
                              <td className="px-1 py-2 border-r border-divider text-right text-content-secondary font-medium">
                                {inv.invoicedPallets}
                              </td>
                              <td className="px-1 py-2 border-r border-divider text-right text-content-secondary">
                                {inv.invoicedBatteries.toLocaleString()}
                              </td>

                              {/* 5. Received (Plts, Units) */}
                              <td className="px-1 py-2 border-r border-divider text-right font-semibold text-content-primary">
                                {inv.actualReceivedPallets !== undefined ? inv.actualReceivedPallets : inv.invoicedPallets}
                              </td>
                              <td className="px-1 py-2 border-r border-divider text-right font-semibold text-content-primary">
                                {(inv.actualReceivedBatteries !== undefined ? inv.actualReceivedBatteries : inv.invoicedBatteries).toLocaleString()}
                              </td>

                              {/* 6. Shortfall / Shortfill (Plts, Units) */}
                              <td className="px-1 py-2 border-r border-divider text-right">
                                {sfPlts > 0 ? (
                                  <span className="text-rose-600 font-bold">-{sfPlts}</span>
                                ) : (
                                  <span className="text-content-muted">0</span>
                                )}
                              </td>
                              <td className="px-1 py-2 border-r border-divider text-right">
                                {sfUnits > 0 ? (
                                  <span className="text-rose-600 font-bold">-{sfUnits.toLocaleString()}</span>
                                ) : sfillUnits > 0 ? (
                                  <span className="text-purple-600 font-bold">+{sfillUnits.toLocaleString()}</span>
                                ) : (
                                  <span className="text-content-muted">0</span>
                                )}
                              </td>

                              {/* 7. Floor Balance (Plts, Units) */}
                              <td className="px-1 py-2 border-r border-divider text-right font-medium">
                                {balPlt > 0 ? (
                                  <span className="text-content-primary font-bold">{balPlt}</span>
                                ) : (
                                  <span className="text-content-muted">0</span>
                                )}
                              </td>
                              <td className="px-1 py-2 border-r border-divider text-right font-medium">
                                {balBat > 0 ? (
                                  <span className="text-content-primary font-bold">{balBat.toLocaleString()}</span>
                                ) : (
                                  <span className="text-content-muted">0</span>
                                )}
                              </td>

                              {/* 8. Dispatched (Plts, Units) */}
                              <td className="px-1 py-2 border-r border-divider text-right text-content-secondary font-medium">
                                {actualStuffedPlts > 0 ? (
                                  <span className="text-content-primary font-semibold">{actualStuffedPlts}</span>
                                ) : (
                                  <span className="text-content-muted">0</span>
                                )}
                              </td>
                              <td className="px-1 py-2 border-r border-divider text-right text-content-secondary">
                                {actualStuffedUnits > 0 ? (
                                  <span className="text-content-primary font-semibold">{actualStuffedUnits.toLocaleString()}</span>
                                ) : (
                                  <span className="text-content-muted">0</span>
                                )}
                              </td>

                              {/* 10. References */}
                              <td
                                className="px-1.5 py-2 border-r border-divider font-mono text-[10.5px] text-content-secondary truncate"
                                title={inv.vehicleNo ? `Truck: ${inv.vehicleNo}` : inv.shippingBillNo ? `SB: ${inv.shippingBillNo}` : inv.pod ? `POD: ${inv.pod}` : ''}
                              >
                                {inv.vehicleNo ? (
                                  <span className="truncate block">Truck: {inv.vehicleNo}</span>
                                ) : inv.shippingBillNo ? (
                                  <span className="truncate block">SB: {inv.shippingBillNo}</span>
                                ) : inv.pod ? (
                                  <span className="truncate block">POD: {inv.pod}</span>
                                ) : (
                                  <span className="text-content-muted">—</span>
                                )}
                              </td>

                              {/* 11. Container Nos */}
                              <td
                                className={`px-1.5 py-2 border-r border-divider font-mono text-[10.5px] align-top ${
                                  expandedContainerCellIds.has(inv.id) ? 'whitespace-normal' : 'truncate'
                                }`}
                                title={containerList.length > 0 ? containerList.join(', ') : ''}
                              >
                                {containerList.length > 0 ? (
                                  expandedContainerCellIds.has(inv.id) ? (
                                    <span
                                      role="button"
                                      tabIndex={0}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        toggleContainerCellExpand(inv.id);
                                      }}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          toggleContainerCellExpand(inv.id);
                                        }
                                      }}
                                      className="inline-block font-semibold text-brand-primary cursor-pointer hover:underline space-y-0.5 break-all leading-snug"
                                      title="Click to collapse container numbers"
                                    >
                                      {containerList.map((cn, cnIdx) => (
                                        <span key={cnIdx} className="block">
                                          {cn}
                                        </span>
                                      ))}
                                    </span>
                                  ) : (
                                    <span
                                      role="button"
                                      tabIndex={0}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        toggleContainerCellExpand(inv.id);
                                      }}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          toggleContainerCellExpand(inv.id);
                                        }
                                      }}
                                      className="font-semibold text-content-primary hover:text-brand-primary truncate inline-block max-w-full align-bottom cursor-pointer"
                                      title={`${containerList.join(', ')} (Click to expand)`}
                                    >
                                      {containerList.join(', ')}
                                    </span>
                                  )
                                ) : (
                                  <span className="text-content-muted">—</span>
                                )}
                              </td>

                              {/* 12. Status */}
                              <td className="px-1 py-2 border-r border-divider text-center">
                                <div className="flex flex-col items-center gap-0.5">
                                  {isPendingInward ? (
                                    <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-100 text-amber-800 border border-amber-300 uppercase tracking-tight leading-tight" title="Multi-part inward: Remaining pallets/units pending arrival">
                                      PENDING INWARD
                                    </span>
                                  ) : isFullyDispatched ? (
                                    <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 uppercase leading-tight">
                                      DISPATCHED
                                    </span>
                                  ) : isPartialDispatch ? (
                                    <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-50 text-amber-800 border border-amber-200 uppercase leading-tight">
                                      PARTIAL
                                    </span>
                                  ) : (
                                    <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-blue-50 text-blue-800 border border-blue-200 uppercase leading-tight">
                                      IN WAREHOUSE
                                    </span>
                                  )}

                                  {hasShortfall && (
                                    <span className="px-1 py-0.2 rounded text-[8.5px] font-semibold bg-rose-50 text-rose-700 border border-rose-200">
                                      Shortfall
                                    </span>
                                  )}

                                  {hasShortfill && (
                                    <span className="px-1 py-0.2 rounded text-[8.5px] font-semibold bg-purple-50 text-purple-700 border border-purple-200">
                                      Shortfill
                                    </span>
                                  )}
                                </div>
                              </td>

                              {/* 13. Action */}
                              <td className="px-1 py-2 text-center">
                                <div className="flex items-center justify-center">
                                  {isFullyDispatched ? (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setEditingInwardEntry(inv);
                                        setShowManualInwardModal(true);
                                      }}
                                      className="px-1.5 py-1 rounded bg-surface hover:bg-surface-secondary text-content-primary border border-divider text-[10.5px] font-semibold flex items-center space-x-1 transition-colors cursor-pointer"
                                      title={`View Inward Details for Invoice #${inv.customInvoiceNo} (Dispatched - Locked)`}
                                    >
                                      <Eye className="w-3 h-3 text-content-secondary shrink-0" />
                                      <span>View</span>
                                    </button>
                                  ) : isPendingInward ? (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setEditingInwardEntry(inv);
                                        setShowManualInwardModal(true);
                                      }}
                                      className="px-1.5 py-1 rounded bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 text-[10px] font-semibold flex items-center space-x-1 transition-colors cursor-pointer shadow-2xs"
                                      title={`Receive subsequent pending stock for Invoice #${inv.customInvoiceNo}`}
                                    >
                                      <Plus className="w-3 h-3 text-amber-700 shrink-0" />
                                      <span>Receive</span>
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setEditingInwardEntry(inv);
                                        setShowManualInwardModal(true);
                                      }}
                                      className="px-1.5 py-1 rounded bg-surface hover:bg-surface-secondary text-brand-primary border border-divider text-[10.5px] font-semibold flex items-center space-x-1 transition-colors cursor-pointer"
                                      title={`Edit Inward for Invoice #${inv.customInvoiceNo}`}
                                    >
                                      <Pencil className="w-3 h-3 shrink-0" />
                                      <span>Edit</span>
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>

                            {/* DROPDOWN SUB-TABLE: Chronological Tracks (Latest First) & Shortfall/Shortfill Details */}
                            {isExpanded && (
                              <tr className="bg-surface-secondary/40 border-b border-divider">
                                <td colSpan={17} className="p-4">
                                  {(() => {
                                    // Generate chronological tracks for this invoice
                                    const cleanDateStr = (d?: string | null): string => {
                                      if (!d) return '';
                                      const s = String(d).trim();
                                      if (s === '-' || s === '—' || s === 'N/A' || s === 'null' || s === 'undefined' || s === '0' || s === 'false') return '';
                                      return s;
                                    };

                                    const tracks: {
                                      id: string;
                                      type: 'INWARD' | 'SPLIT_INTAKE' | 'DISPATCH' | 'UNIT_DISPATCH' | 'TRANSFER' | 'SHORTFALL' | 'SHORTFILL' | 'INWARD_EDIT' | 'FLOOR_STOCK';
                                      date: string;
                                      timestamp: number;
                                      pallets: number;
                                      batteries: number;
                                      containerNo?: string;
                                      sealNo?: string;
                                      vehicleNo?: string;
                                      shippingBillNo?: string;
                                      remainingBalPlt: number;
                                      remainingBalBat: number;
                                      remarks?: string;
                                      operator?: string;
                                      rawRecord?: any;
                                    }[] = [];

                                    const invMovements = persistedMovementRecords.filter(
                                      (m) =>
                                        m.sourceLedgerId === inv.id ||
                                        (m.customInvoiceNo &&
                                          inv.customInvoiceNo &&
                                          m.customInvoiceNo.trim().toUpperCase() === inv.customInvoiceNo.trim().toUpperCase())
                                    );

                                    invMovements.forEach((m, mIdx) => {
                                      const remarksLower = (m.remarks || '').toLowerCase();
                                      const modelLower = (m.modelDescription || '').toLowerCase();
                                      const isTransfer =
                                        remarksLower.includes('transfer') ||
                                        modelLower.includes('transfer') ||
                                        modelLower.includes('loose stock merged') ||
                                        remarksLower.includes('merged +');
                                      const isFloorStock =
                                        !isTransfer &&
                                        (remarksLower.includes('floor stock staged') ||
                                          remarksLower.includes('floor stock selected') ||
                                          modelLower.includes('floor stock'));
                                      const isUnitDispatch =
                                        remarksLower.includes('units mode') ||
                                        remarksLower.includes('units mode dispatch');
                                      const isShortfall =
                                        modelLower.includes('shortfall') ||
                                        remarksLower.includes('shortfall');
                                      const isShortfill =
                                        modelLower.includes('shortfill') ||
                                        remarksLower.includes('shortfill');
                                      const isEdit =
                                        modelLower.includes('inward edited') ||
                                        remarksLower.includes('inward edited');
                                      const isSplitIntake =
                                        modelLower.includes('split intake') ||
                                        remarksLower.includes('partially received');
                                      const isDispatch =
                                        !isTransfer &&
                                        !isFloorStock &&
                                        !isShortfall &&
                                        !isShortfill &&
                                        (m.status === 'DISPATCHED' ||
                                          m.status === 'PARTIAL_DISPATCHED' ||
                                          m.direction === 'STOCK_OUT');

                                      let trackType: 'INWARD' | 'SPLIT_INTAKE' | 'DISPATCH' | 'UNIT_DISPATCH' | 'TRANSFER' | 'SHORTFALL' | 'SHORTFILL' | 'INWARD_EDIT' | 'FLOOR_STOCK' = 'INWARD';
                                      if (isTransfer) trackType = 'TRANSFER';
                                      else if (isFloorStock) trackType = 'FLOOR_STOCK';
                                      else if (isUnitDispatch) trackType = 'UNIT_DISPATCH';
                                      else if (isShortfall) trackType = 'SHORTFALL';
                                      else if (isShortfill) trackType = 'SHORTFILL';
                                      else if (isEdit) trackType = 'INWARD_EDIT';
                                      else if (isDispatch) trackType = 'DISPATCH';
                                      else if (isSplitIntake) trackType = 'SPLIT_INTAKE';

                                      const dateStr = cleanDateStr(m.dispatchedDate) || cleanDateStr(m.movementDate) || cleanDateStr(m.receivedDate) || cleanDateStr(formatToDDMMYYYY(m.createdAt)) || '—';
                                      tracks.push({
                                        id: m.id,
                                        type: trackType,
                                        date: dateStr,
                                        timestamp: parseDateStrToTime(dateStr) || new Date(m.createdAt).getTime(),
                                        pallets: isDispatch && (inv.actualStuffedPallets || 0) > 0 && m.pallets > (inv.actualStuffedPallets || 0)
                                          ? (inv.actualStuffedPallets || 0)
                                          : m.pallets,
                                        batteries: isDispatch && (inv.actualStuffedBatteries || 0) > 0 && m.batteries > (inv.actualStuffedBatteries || 0)
                                          ? (inv.actualStuffedBatteries || 0)
                                          : m.batteries,
                                        containerNo: m.containerNo,
                                        sealNo: m.sealNo,
                                        vehicleNo: m.vehicleNo,
                                        shippingBillNo: m.shippingBillNo,
                                        remainingBalPlt: m.remainingBalancePallets,
                                        remainingBalBat: m.remainingBalanceBatteries,
                                        remarks: m.remarks,
                                        operator: m.operator,
                                        rawRecord: { ...m, _persistedOrder: mIdx }
                                      });
                                    });

                                    // Extract pallet-level partial arrival intake logs (preserving batch truck & carting date)
                                    const palletPartialIntakes: {
                                      arrivalDate: string;
                                      cartingDate: string;
                                      vehicleNo: string;
                                      palletNumber: string | number;
                                      unitsReceived: number;
                                      recordedAt: string;
                                      notes?: string;
                                    }[] = [];

                                    (inv.pallets || []).forEach((p) => {
                                      (p.partialReceipts || []).forEach((pr) => {
                                        const pDate = cleanDateStr(pr.arrivalDate) || cleanDateStr(pr.cartingDate) || cleanDateStr(p.cartingInDate);
                                        if (pDate) {
                                          palletPartialIntakes.push({
                                            arrivalDate: pDate,
                                            cartingDate: cleanDateStr(pr.cartingDate) || cleanDateStr(p.cartingInDate) || pDate,
                                            vehicleNo: (pr.vehicleNo || p.vehicleNo || inv.vehicleNo || '').trim().toUpperCase(),
                                            palletNumber: p.palletNumber,
                                            unitsReceived: pr.unitsReceived,
                                            recordedAt: pr.recordedAt,
                                            notes: pr.notes
                                          });
                                        }
                                      });
                                    });

                                    if (palletPartialIntakes.length > 0) {
                                      const groupedIntakes: Record<string, {
                                        arrivalDate: string;
                                        cartingDate: string;
                                        vehicleNo: string;
                                        palletsCount: number;
                                        unitsReceived: number;
                                        palletNumbers: (string | number)[];
                                        recordedAt: string;
                                      }> = {};

                                      palletPartialIntakes.forEach((pr) => {
                                        const groupKey = `${pr.arrivalDate}__${pr.cartingDate}__${pr.vehicleNo}`;
                                        if (!groupedIntakes[groupKey]) {
                                          groupedIntakes[groupKey] = {
                                            arrivalDate: pr.arrivalDate,
                                            cartingDate: pr.cartingDate,
                                            vehicleNo: pr.vehicleNo,
                                            palletsCount: 0,
                                            unitsReceived: 0,
                                            palletNumbers: [],
                                            recordedAt: pr.recordedAt
                                          };
                                        }
                                        groupedIntakes[groupKey].unitsReceived += pr.unitsReceived;
                                        if (!groupedIntakes[groupKey].palletNumbers.includes(pr.palletNumber)) {
                                          groupedIntakes[groupKey].palletNumbers.push(pr.palletNumber);
                                          groupedIntakes[groupKey].palletsCount += 1;
                                        }
                                      });

                                      Object.values(groupedIntakes).forEach((group, gIdx) => {
                                        const alreadyTracked = tracks.some(
                                          (t) =>
                                            t.type === 'SPLIT_INTAKE' &&
                                            t.date === group.arrivalDate &&
                                            (t.vehicleNo || '').toUpperCase() === group.vehicleNo
                                        );
                                        if (!alreadyTracked) {
                                          const cartingNote =
                                            group.cartingDate && group.cartingDate !== group.arrivalDate
                                              ? ` • Carting: ${group.cartingDate}`
                                              : '';
                                          tracks.push({
                                            id: `partial_intake_${inv.id}_${gIdx}`,
                                            type: 'SPLIT_INTAKE',
                                            date: group.arrivalDate,
                                            timestamp: parseDateStrToTime(group.arrivalDate) || (group.recordedAt ? new Date(group.recordedAt).getTime() : Date.now()),
                                            pallets: group.palletsCount,
                                            batteries: group.unitsReceived,
                                            vehicleNo: group.vehicleNo || inv.vehicleNo,
                                            remainingBalPlt: inv.actualReceivedPallets !== undefined ? inv.actualReceivedPallets : inv.invoicedPallets,
                                            remainingBalBat: inv.actualReceivedBatteries !== undefined ? inv.actualReceivedBatteries : inv.invoicedBatteries,
                                            remarks: `Intake Batch: +${group.unitsReceived} units across ${group.palletsCount} pallet(s) (PLT #${group.palletNumbers.slice(0, 5).join(', #')}${group.palletNumbers.length > 5 ? '...' : ''})${cartingNote}`,
                                            rawRecord: inv
                                          });
                                        }
                                      });
                                    }

                                    // Second Delivery Vehicle Track
                                    const secVehDate = cleanDateStr(inv.secondVehicleDate);
                                    if (secVehDate && !tracks.some((t) => t.date === secVehDate)) {
                                      tracks.push({
                                        id: `second_veh_${inv.id}`,
                                        type: 'SPLIT_INTAKE',
                                        date: secVehDate,
                                        timestamp: parseDateStrToTime(secVehDate) || Date.now(),
                                        pallets: 0,
                                        batteries: 0,
                                        vehicleNo: inv.secondVehicleNo || inv.vehicleNo,
                                        remainingBalPlt: inv.balancePallets || 0,
                                        remainingBalBat: inv.balanceBatteries || 0,
                                        remarks: `Second Delivery Vehicle Arrived: Truck ${inv.secondVehicleNo || inv.vehicleNo || 'Partial Delivery'}`,
                                        rawRecord: inv
                                      });
                                    }

                                    // Last Pallet Received Date Track
                                    const lastRecdDate = cleanDateStr(inv.lastPltRecdDate);
                                    const initialInwDate = cleanDateStr(inv.cartingInDate);
                                    if (lastRecdDate && lastRecdDate !== initialInwDate && !tracks.some((t) => t.date === lastRecdDate)) {
                                      tracks.push({
                                        id: `last_plt_${inv.id}`,
                                        type: 'SPLIT_INTAKE',
                                        date: lastRecdDate,
                                        timestamp: parseDateStrToTime(lastRecdDate) || Date.now(),
                                        pallets: 0,
                                        batteries: 0,
                                        vehicleNo: inv.vehicleNo,
                                        remainingBalPlt: inv.balancePallets || 0,
                                        remainingBalBat: inv.balanceBatteries || 0,
                                        remarks: `Final Pallet Delivery Received (Completed Inward Delivery)`,
                                        rawRecord: inv
                                      });
                                    }

                                    // If no dispatch record in movements but invoice has stuffed quantity, add synthesized dispatch
                                    const hasDispatchTrack = tracks.some((t) => t.type === 'DISPATCH' || t.type === 'UNIT_DISPATCH');
                                    if (!hasDispatchTrack && (inv.actualStuffedPallets || 0) > 0) {
                                      const dispDate = cleanDateStr(inv.stuffingDate) || cleanDateStr(inv.portGateInDate) || cleanDateStr(inv.pickupDate) || cleanDateStr(formatToDDMMYYYY(inv.updatedAt || inv.createdAt)) || '—';
                                      tracks.push({
                                        id: `disp_synth_${inv.id}`,
                                        type: 'DISPATCH',
                                        date: dispDate,
                                        timestamp: parseDateStrToTime(dispDate) || new Date(inv.updatedAt || inv.createdAt).getTime(),
                                        pallets: inv.actualStuffedPallets || 0,
                                        batteries: inv.actualStuffedBatteries || 0,
                                        containerNo: inv.containerNo,
                                        sealNo: inv.sealNo,
                                        vehicleNo: inv.vehicleNo,
                                        shippingBillNo: inv.shippingBillNo,
                                        remainingBalPlt: inv.balancePallets || 0,
                                        remainingBalBat: inv.balanceBatteries || 0,
                                        remarks: `Dispatched container stuffing • SB: ${inv.shippingBillNo || '—'}`,
                                        rawRecord: inv
                                      });
                                    }

                                    // Ensure inward track exists
                                    if (!tracks.some((t) => t.type === 'INWARD')) {
                                      let inwDate = cleanDateStr(inv.cartingInDate) ||
                                                    cleanDateStr(inv.truckReportingDate) ||
                                                    cleanDateStr(inv.invoiceDate) ||
                                                    cleanDateStr(inv.lastPltRecdDate);

                                      if (!inwDate && palletPartialIntakes.length > 0) {
                                        inwDate = palletPartialIntakes[0].arrivalDate;
                                      }
                                      if (!inwDate) {
                                        inwDate = cleanDateStr(formatToDDMMYYYY(inv.createdAt)) || formatToDDMMYYYY(new Date());
                                      }

                                      tracks.push({
                                        id: `inw_synth_${inv.id}`,
                                        type: 'INWARD',
                                        date: inwDate,
                                        timestamp: parseDateStrToTime(inwDate) || new Date(inv.createdAt).getTime(),
                                        pallets: inv.actualReceivedPallets !== undefined ? inv.actualReceivedPallets : inv.invoicedPallets,
                                        batteries: inv.actualReceivedBatteries !== undefined ? inv.actualReceivedBatteries : inv.invoicedBatteries,
                                        vehicleNo: inv.vehicleNo,
                                        remainingBalPlt: inv.actualReceivedPallets !== undefined ? inv.actualReceivedPallets : inv.invoicedPallets,
                                        remainingBalBat: inv.actualReceivedBatteries !== undefined ? inv.actualReceivedBatteries : inv.invoicedBatteries,
                                        remarks: (inv.shortfallBatteries || 0) > 0 ? 'Inward received with recorded shortfall' : 'Initial Inward Gate-In',
                                        rawRecord: inv
                                      });
                                    }

                                    // Sort latest event first (with tie-breaker for events on the same date / millisecond)
                                    tracks.sort((a, b) => {
                                      if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp;
                                      const bCreated = b.rawRecord?.createdAt ? new Date(b.rawRecord.createdAt).getTime() : 0;
                                      const aCreated = a.rawRecord?.createdAt ? new Date(a.rawRecord.createdAt).getTime() : 0;
                                      if (bCreated !== aCreated) return bCreated - aCreated;
                                      const aOrd = a.rawRecord?._persistedOrder ?? 9999;
                                      const bOrd = b.rawRecord?._persistedOrder ?? 9999;
                                      return aOrd - bOrd;
                                    });

                                    return (
                                      <div className="space-y-4 bg-surface rounded-xl p-4 border border-divider shadow-inner font-sans">
                                        {/* Header bar */}
                                        <div className="flex items-center justify-between pb-2 border-b border-divider">
                                          <div className="flex items-center space-x-2">
                                            <History className="w-4 h-4 text-brand-primary" />
                                            <h4 className="text-xs font-bold text-content-primary">
                                              Activity Tracks & History for Invoice #{inv.customInvoiceNo}
                                            </h4>
                                            <span className="text-[10px] text-content-muted font-mono">
                                              ({tracks.length} recorded {tracks.length === 1 ? 'event' : 'events'}, Latest First)
                                            </span>
                                          </div>
                                          <div className="text-[11px] text-content-secondary font-mono">
                                            Consignee: <span className="font-bold text-content-primary">{inv.customer}</span>
                                          </div>
                                        </div>

                                        {/* 1. Chronological Tracks Table */}
                                        <div className="overflow-x-auto rounded-lg border border-divider">
                                          <table className="w-full text-xs font-mono border-collapse">
                                            <thead className="bg-surface-secondary border-b border-divider text-[10px] text-content-secondary font-semibold">
                                              <tr>
                                                <th className="p-2 border-r border-divider text-left">Event Type</th>
                                                <th className="p-2 border-r border-divider text-left">Date & Time</th>
                                                <th className="p-2 border-r border-divider text-right">Plts Moved</th>
                                                <th className="p-2 border-r border-divider text-right">Units Moved</th>
                                                <th className="p-2 border-r border-divider text-right text-emerald-700">Floor Balance After</th>
                                                <th className="p-2 border-r border-divider text-left">Container / Vehicle</th>
                                                <th className="p-2 border-r border-divider text-left">Shipping Bill / Ref</th>
                                                <th className="p-2 border-r border-divider text-left">Remarks</th>
                                                <th className="p-2 text-center">Action</th>
                                              </tr>
                                            </thead>
                                            <tbody className="divide-y divide-divider/50">
                                              {tracks.map((t) => (
                                                <tr key={t.id} className="hover:bg-surface-secondary/40 transition-colors">
                                                  <td className="p-2 border-r border-divider whitespace-nowrap">
                                                    {t.type === 'TRANSFER' && (
                                                      <span className="px-2 py-0.5 rounded text-[9px] font-bold font-mono tracking-wider bg-amber-50 text-amber-800 border border-amber-300">
                                                        ⇄ MERGE / TRANSFER
                                                      </span>
                                                    )}
                                                    {t.type === 'UNIT_DISPATCH' && (
                                                      <span className="px-2 py-0.5 rounded text-[9px] font-bold font-mono tracking-wider bg-indigo-50 text-indigo-800 border border-indigo-200">
                                                        → UNIT DISPATCH
                                                      </span>
                                                    )}
                                                    {t.type === 'DISPATCH' && (
                                                      <span className="px-2 py-0.5 rounded text-[9px] font-bold font-mono tracking-wider bg-blue-50 text-blue-800 border border-blue-200">
                                                        → DISPATCH
                                                      </span>
                                                    )}
                                                    {t.type === 'SHORTFALL' && (
                                                      <span className="px-2 py-0.5 rounded text-[9px] font-bold font-mono tracking-wider bg-rose-50 text-rose-800 border border-rose-200">
                                                        ⚠ SHORTFALL
                                                      </span>
                                                    )}
                                                    {t.type === 'SHORTFILL' && (
                                                      <span className="px-2 py-0.5 rounded text-[9px] font-bold font-mono tracking-wider bg-purple-50 text-purple-800 border border-purple-200">
                                                        ★ SHORTFILL
                                                      </span>
                                                    )}
                                                    {t.type === 'SPLIT_INTAKE' && (
                                                      <span className="px-2 py-0.5 rounded text-[9px] font-bold font-mono tracking-wider bg-teal-50 text-teal-800 border border-teal-200">
                                                        + SPLIT INTAKE
                                                      </span>
                                                    )}
                                                    {t.type === 'INWARD' && (
                                                      <span className="px-2 py-0.5 rounded text-[9px] font-bold font-mono tracking-wider bg-emerald-50 text-emerald-800 border border-emerald-200">
                                                        + INWARD GATE-IN
                                                      </span>
                                                    )}
                                                    {t.type === 'INWARD_EDIT' && (
                                                      <span className="px-2 py-0.5 rounded text-[9px] font-bold font-mono tracking-wider bg-slate-100 text-slate-800 border border-slate-300">
                                                        ✎ INWARD EDIT
                                                      </span>
                                                    )}
                                                    {t.type === 'FLOOR_STOCK' && (
                                                      <span className="px-2 py-0.5 rounded text-[9px] font-bold font-mono tracking-wider bg-amber-50 text-amber-900 border border-amber-300">
                                                        ⬡ FLOOR STOCK
                                                      </span>
                                                    )}
                                                  </td>
                                                  <td className="p-2 border-r border-divider whitespace-nowrap font-medium text-content-primary">
                                                    {cleanDateStr(t.date) || cleanDateStr(inv.cartingInDate) || cleanDateStr(inv.truckReportingDate) || cleanDateStr(formatToDDMMYYYY(inv.createdAt)) || '—'}
                                                  </td>
                                                  <td className="p-2 border-r border-divider text-right font-semibold">
                                                    {t.pallets} Plt
                                                  </td>
                                                  <td className="p-2 border-r border-divider text-right font-semibold">
                                                    {t.batteries.toLocaleString()} u
                                                  </td>
                                                  <td className="p-2 border-r border-divider text-right font-bold text-emerald-700">
                                                    {t.remainingBalPlt} Plt / {t.remainingBalBat.toLocaleString()} u
                                                  </td>
                                                  <td className="p-2 border-r border-divider whitespace-nowrap text-[11px]">
                                                    {t.containerNo ? (
                                                      <span className="font-semibold text-content-primary">Cont: {t.containerNo} {t.sealNo ? `(Seal: ${t.sealNo})` : ''}</span>
                                                    ) : t.vehicleNo ? (
                                                      <span>Truck: {t.vehicleNo}</span>
                                                    ) : (
                                                      <span className="text-content-muted">—</span>
                                                    )}
                                                  </td>
                                                  <td className="p-2 border-r border-divider whitespace-nowrap text-[11px] text-content-secondary">
                                                    {t.shippingBillNo ? `SB: ${t.shippingBillNo}` : '—'}
                                                  </td>
                                                  <td className="p-2 border-r border-divider text-[11px] text-content-muted max-w-[200px]" title={`${t.remarks || '—'}${t.operator && t.operator.trim().toLowerCase() !== 'rushal' ? ` • Operator: ${t.operator}` : ''}`}>
                                                    <div className="flex flex-col">
                                                      <span className="truncate">{t.remarks || '—'}</span>
                                                      {t.operator && t.operator.trim().toLowerCase() !== 'rushal' && (
                                                        <span className="text-[9px] text-content-muted/80">by {t.operator}</span>
                                                      )}
                                                    </div>
                                                  </td>
                                                  <td className="p-2 text-center whitespace-nowrap">
                                                    {t.type === 'DISPATCH' || t.type === 'UNIT_DISPATCH' ? (
                                                      <button
                                                        type="button"
                                                        onClick={() => handleUndoDispatch({
                                                          id: t.rawRecord?.id || inv.id,
                                                          customInvoiceNo: inv.customInvoiceNo,
                                                          receivedPallets: t.pallets,
                                                          receivedUnits: t.batteries,
                                                          ledgerEntry: inv,
                                                          containerNo: t.containerNo
                                                        })}
                                                        className="px-2 py-0.5 rounded bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-semibold flex items-center space-x-1 mx-auto transition-colors cursor-pointer"
                                                        title="Undo this dispatch and restore stock to floor"
                                                      >
                                                        <RotateCcw className="w-2.5 h-2.5" />
                                                        <span>Undo</span>
                                                      </button>
                                                    ) : (
                                                      <span className="text-content-muted text-[10px]">—</span>
                                                    )}
                                                  </td>
                                                </tr>
                                              ))}
                                            </tbody>
                                          </table>
                                        </div>

                                        {/* 2. Shortfall & Shortfill Reconciliation Panel */}
                                        <div className="rounded-lg border border-divider p-3 bg-surface-secondary/20 space-y-2">
                                          <div className="flex items-center space-x-2">
                                            <AlertTriangle className={`w-3.5 h-3.5 ${hasShortfall ? 'text-amber-600' : hasShortfill ? 'text-purple-600' : 'text-emerald-600'}`} />
                                            <span className="text-xs font-bold text-content-primary">Shortfall & Shortfill Reconciliation</span>
                                          </div>

                                          {/* Shortfalls Recorded on this Invoice */}
                                          {inv.shortfalls && inv.shortfalls.length > 0 ? (
                                            <div className="space-y-1.5">
                                              <span className="text-[10px] font-semibold text-content-secondary uppercase tracking-wider block">Shortfall Incidents Recorded:</span>
                                              {inv.shortfalls.map((sf, idx) => {
                                                const isCleared = sf.status === 'CLEARED' || sf.status === 'FULFILLED' || sf.remainingShortfallUnits === 0;
                                                return (
                                                  <div key={sf.id || idx} className="p-2 rounded bg-surface border border-divider text-xs flex flex-wrap items-center justify-between gap-2">
                                                    <div className="flex items-center space-x-2">
                                                      <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                                                        isCleared ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-rose-50 text-rose-700 border border-rose-200'
                                                      }`}>
                                                        {isCleared ? 'RESOLVED / FULFILLED' : 'OPEN BACKLOG'}
                                                      </span>
                                                      <span className="font-semibold text-content-primary">
                                                        Pallet #{sf.palletNumber}:
                                                      </span>
                                                      <span className="text-content-secondary">
                                                        Billed {sf.billedUnits} u • Shortfall: <span className="font-bold text-rose-600">-{sf.shortfallUnits} u</span>
                                                        {sf.remainingShortfallUnits > 0 && sf.remainingShortfallUnits !== sf.shortfallUnits && (
                                                          <span> (Remaining: <span className="font-bold text-amber-600">{sf.remainingShortfallUnits} u</span>)</span>
                                                        )}
                                                      </span>
                                                    </div>

                                                    {/* Resolution shipment tracking */}
                                                    {sf.linkedShortFills && sf.linkedShortFills.length > 0 ? (
                                                      <div className="text-[11px] font-medium text-purple-700 flex items-center space-x-1">
                                                        <span>✓ Fulfilled via:</span>
                                                        {sf.linkedShortFills.map((lsf, lIdx) => (
                                                          <span key={lIdx} className="bg-purple-50 px-1.5 py-0.5 rounded border border-purple-200">
                                                            +{lsf.unitsFilled}u from Inward #{lsf.shortFillInvoiceNo} (Plt #{lsf.arrivedPalletNumber || lsf.palletNumber}) on {lsf.filledDate || '—'}
                                                          </span>
                                                        ))}
                                                      </div>
                                                    ) : (
                                                      <span className="text-[10px] text-content-muted italic">Awaiting shortfill resolution stock</span>
                                                    )}
                                                  </div>
                                                );
                                              })}
                                            </div>
                                          ) : (inv.shortfallBatteries || 0) > 0 ? (
                                            <div className="p-2 rounded bg-surface border border-divider text-xs flex items-center justify-between">
                                              <span className="text-rose-700 font-semibold">Legacy Shortfall: -{inv.shortfallBatteries} units</span>
                                              <span className="text-content-muted text-[11px]">Recorded at carting</span>
                                            </div>
                                          ) : null}

                                          {/* Shortfills Supplied from this Invoice to Prior Shipments */}
                                          {(() => {
                                            const suppliedFills = getSuppliedShortFillsForInvoice(inv, entries);
                                            if (suppliedFills.length === 0) return null;
                                            return (
                                              <div className="space-y-1.5 pt-1">
                                                <span className="text-[10px] font-semibold text-content-secondary uppercase tracking-wider block">
                                                  Stock Diverted for Shortfall Fulfillment:
                                                </span>
                                                {suppliedFills.map((link, lIdx) => (
                                                  <div key={lIdx} className="p-2 rounded bg-purple-50/50 border border-purple-200 text-xs flex items-center justify-between">
                                                    <span className="text-purple-800 font-medium">
                                                      → <span className="font-bold">+{link.unitsFilled} units</span> from this inward were allocated to resolve shortfall on <span className="font-bold">Invoice #{link.priorShortfallInvoiceNo}</span> (Pallet #{link.palletNumber})
                                                      {(link.filledDate || link.date) && (
                                                        <span className="text-purple-600 font-normal ml-1.5 text-[11px]">on {link.filledDate || link.date}</span>
                                                      )}
                                                    </span>
                                                    <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${link.dispatched ? 'bg-blue-100 text-blue-800' : 'bg-emerald-100 text-emerald-800'}`}>
                                                      {link.dispatched ? 'Dispatched with Target' : 'On Active Floor'}
                                                    </span>
                                                  </div>
                                                ))}
                                              </div>
                                            );
                                          })()}

                                          {/* No Shortfall / Shortfill clean notice */}
                                          {!hasShortfall && !hasShortfill && (
                                            <div className="text-[11px] text-emerald-700 font-medium flex items-center space-x-1.5">
                                              <CheckCircle2 className="w-3.5 h-3.5" />
                                              <span>100% Inward Quantity Matched: No shortfalls or stock diversions recorded for this invoice.</span>
                                            </div>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })()}
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* =====================================================================
            SECTION 5: DISPATCHED CONTAINERS & POST-DISPATCH SB REGENERATION
            ===================================================================== */}
        {activeSection === 'dispatched' && (
          <DispatchedContainersView
            searchQuery={searchQuery}
            customerFilter={customerFilter}
            onEntriesUpdated={() => setEntries(getCFSLedgerEntries())}
            onOpenDocs={() => onOpenDocs?.()}
            onLoadIntoWorkspace={(ship) => {
              onLoadShipmentIntoWorkspace(ship);
              onNavigateToWorkspace();
            }}
            onShowToast={showToast}
          />
        )}

        {/* =====================================================================
            SECTION 6: CFS RENTS & CARTING CHARGES MIS REPORT
            ===================================================================== */}
        {activeSection === 'cfs_rents' && (
          <CfsRentsView
            entries={filteredEntries}
            selectedMonth={selectedMonth}
            onSelectMonth={setSelectedMonth}
            onEntriesUpdated={() => setEntries(getCFSLedgerEntries())}
            toolbarPrefix={
              <>
                <div className="relative w-44 sm:w-52 shrink-0">
                  <Search className="w-3.5 h-3.5 text-content-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search invoice, container, vehicle..."
                    className="w-full pl-8 pr-7 py-1.5 bg-surface-secondary/50 border border-divider rounded-lg text-xs text-content-primary placeholder-content-muted focus:outline-none focus:border-brand-primary"
                  />
                  {searchQuery && (
                    <button
                      onClick={() => setSearchQuery('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-content-muted hover:text-content-primary cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <div className="flex items-center space-x-1.5 shrink-0">
                  <label htmlFor="section-select-rents" className="text-content-secondary font-medium shrink-0">
                    Section:
                  </label>
                  <div className="relative">
                    <select
                      id="section-select-rents"
                      value={activeSection}
                      onChange={(e) => setActiveSection(e.target.value as HubSection)}
                      className="pl-3 pr-8 py-1.5 bg-surface-secondary border border-divider rounded-lg font-medium text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer text-xs appearance-none shadow-2xs"
                    >
                      <option value="inventory">1. Inventory ({availablePalletUnits.length}p)</option>
                      <option value="status_logs">2. Status Logs ({filteredStatusLogInvoices.length})</option>
                      <option value="stock_ledgers">3. Stock Ledgers ({allShortfallIncidents.length})</option>
                      <option value="reports">4. Monthly Live ({filteredEntries.length})</option>
                      <option value="dispatched">5. Dispatched Containers ({kpis.dispatchedContainersCount})</option>
                      <option value="cfs_rents">6. CFS Rents ({filteredEntries.length})</option>
                    </select>
                    <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  </div>
                </div>

                <div className="flex items-center space-x-1.5 shrink-0">
                  <label htmlFor="customer-select-rents" className="text-content-secondary font-medium shrink-0">
                    Customer:
                  </label>
                  <div className="relative">
                    <select
                      id="customer-select-rents"
                      value={customerFilter}
                      onChange={(e) => setCustomerFilter(e.target.value)}
                      className="pl-3 pr-8 py-1.5 bg-surface-secondary border border-divider rounded-lg font-medium text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer text-xs max-w-[180px] truncate appearance-none shadow-2xs"
                    >
                      <option value="ALL">All Customers ({kpis.totalBalancePallets}p)</option>
                      {customerDropdownData.map((c) => (
                        <option key={c.customer} value={c.customer}>
                          {c.customer} ({c.pallets}p)
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  </div>
                </div>
              </>
            }
          />
        )}

        {/* =====================================================================
            SECTION 5: MONTHLY LIVE REPORTS & EXPORTS
            ===================================================================== */}
        {activeSection === 'reports' && (
          <div className="space-y-3 pb-20 font-sans">
            {/* Unified 26-Column Master Report Table (100% synced with Excel download) */}
            <div className="bg-surface border border-divider rounded-xl shadow-xs overflow-hidden">
              <div className="overflow-x-auto max-h-[720px]">
                <table className="w-full text-xs font-mono border-collapse select-text">
                  <thead className="bg-surface-secondary sticky top-0 z-10 border-b border-divider text-left text-[11px] font-semibold text-content-secondary">
                    {/* Row 1: Merged Group Headers (26 Columns — matches Excel exactly) */}
                    <tr className="border-b border-divider/60">
                      <th colSpan={5} className="py-2 px-2.5 border-r border-divider text-center font-semibold bg-slate-100/80 text-content-primary">Shipment Identity</th>
                      <th colSpan={2} className="py-2 px-2.5 border-r border-divider text-center font-semibold bg-slate-100/80 text-content-primary">EIL Invoiced Qty</th>
                      <th colSpan={6} className="py-2 px-2.5 border-r border-divider text-center font-semibold bg-blue-50/70 text-blue-900">Gate-In &amp; Carting Details</th>
                      <th colSpan={2} className="py-2 px-2.5 border-r border-divider text-center font-semibold bg-rose-50 text-rose-800">Factory Shortfall</th>
                      <th colSpan={7} className="py-2 px-2.5 border-r border-divider text-center font-semibold bg-indigo-50/70 text-indigo-900">Dispatch &amp; Stuffing</th>
                      <th colSpan={4} className="py-2 px-2.5 text-center font-semibold bg-emerald-50 text-emerald-800">Live Balance &amp; Ageing</th>
                    </tr>
                    {/* Row 2: Exact 26 Column Headers */}
                    <tr className="border-b border-divider">
                      <th className="py-1.5 px-2.5 border-r border-divider text-center whitespace-nowrap font-medium text-[10px]">Sr. No.</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">Custom Invoice No.</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">Invoice Date</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">Customer / Buyer</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">Destination / POD</th>
                      <th className="py-1.5 px-2.5 border-r border-divider text-right whitespace-nowrap font-medium text-[10px]">Invoiced Pallets</th>
                      <th className="py-1.5 px-2.5 border-r border-divider text-right whitespace-nowrap font-medium text-[10px]">Invoiced Batteries</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">Truck Reporting Date</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">Carting In Date</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">Vehicle / Truck No.</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">Carting Slip / Gate Pass No.</th>
                      <th className="py-1.5 px-2.5 border-r border-divider text-right whitespace-nowrap font-medium text-[10px]">Actual Received Pallets</th>
                      <th className="py-1.5 px-2.5 border-r border-divider text-right whitespace-nowrap font-medium text-[10px]">Actual Received Batteries</th>
                      <th className="py-1.5 px-2.5 border-r border-divider text-right whitespace-nowrap font-medium text-[10px] text-rose-700">Shortfall Pallets</th>
                      <th className="py-1.5 px-2.5 border-r border-divider text-right whitespace-nowrap font-medium text-[10px] text-rose-700">Shortfall Batteries</th>
                      <th className="py-1.5 px-2.5 border-r border-divider text-right whitespace-nowrap font-medium text-[10px]">Stuffed Pallets</th>
                      <th className="py-1.5 px-2.5 border-r border-divider text-right whitespace-nowrap font-medium text-[10px]">Stuffed Batteries</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">Stuffing Date</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">Container No.</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">Seal No.</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">Shipping Bill No.</th>
                      <th className="py-1.5 px-2.5 border-r border-divider whitespace-nowrap font-medium text-[10px]">SB Date</th>
                      <th className="py-1.5 px-2.5 border-r border-divider text-right whitespace-nowrap font-medium text-[10px] text-emerald-700">Balance Pallets</th>
                      <th className="py-1.5 px-2.5 border-r border-divider text-right whitespace-nowrap font-medium text-[10px] text-emerald-700">Balance Batteries</th>
                      <th className="py-1.5 px-2.5 border-r border-divider text-center whitespace-nowrap font-medium text-[10px]">Days in CFS</th>
                      <th className="py-1.5 px-2.5 whitespace-nowrap font-medium text-[10px]">Remarks</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-divider/60 tabular-nums">
                    {filteredEntries.length === 0 ? (
                      <tr>
                        <td colSpan={26} className="p-12 text-center text-content-muted">
                          <Package className="w-8 h-8 mx-auto mb-2 opacity-50" />
                          <p>No invoices match the selected monthly report criteria.</p>
                        </td>
                      </tr>
                    ) : (
                      buildMasterReportRows(filteredEntries).map((row) => (
                        <tr key={row.entryId} className="hover:bg-slate-50/80 transition-colors">
                          <td className="py-2 px-2.5 border-r border-divider text-center text-content-secondary">{row.srNo}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap font-bold text-brand-primary">{row.customInvoiceNo}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap">{row.invoiceDate || ''}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap font-sans font-medium text-content-primary">{row.customer}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap font-sans text-content-secondary">{row.pod}</td>
                          <td className="py-2 px-2.5 border-r border-divider text-right">{row.invoicedPallets}</td>
                          <td className="py-2 px-2.5 border-r border-divider text-right">{row.invoicedBatteries}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap">{row.truckReportingDate}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap">{row.cartingInDate}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap">{row.vehicleNo}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap">{row.cartingSlipNo}</td>
                          <td className="py-2 px-2.5 border-r border-divider text-right font-semibold text-emerald-800">{row.actualReceivedPallets}</td>
                          <td className="py-2 px-2.5 border-r border-divider text-right font-semibold text-emerald-800">{row.actualReceivedBatteries}</td>
                          <td className="py-2 px-2.5 border-r border-divider text-right text-rose-700 font-semibold">{row.shortfallPallets}</td>
                          <td className="py-2 px-2.5 border-r border-divider text-right text-rose-700 font-semibold">{row.shortfallBatteries}</td>
                          <td className="py-2 px-2.5 border-r border-divider text-right">{row.stuffedPallets}</td>
                          <td className="py-2 px-2.5 border-r border-divider text-right">{row.stuffedBatteries}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap">{row.stuffingDate}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap font-medium text-content-primary">{row.containerNo}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap">{row.sealNo}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap">{row.shippingBillNo}</td>
                          <td className="py-2 px-2.5 border-r border-divider whitespace-nowrap">{row.shippingBillDate}</td>
                          <td className="py-2 px-2.5 border-r border-divider text-right font-bold text-emerald-700">{row.balancePallets}</td>
                          <td className="py-2 px-2.5 border-r border-divider text-right font-medium text-content-primary">{row.balanceBatteries}</td>
                          <td className="py-2 px-2.5 border-r border-divider text-center">{row.daysInCFS}</td>
                          <td className="py-2 px-2.5 whitespace-nowrap text-content-secondary">{row.remarks}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </main>

      {/* Invoiced vs Actual Received Variance Breakdown Modal */}
      {showVarianceModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-surface border border-divider rounded-2xl max-w-4xl w-full max-h-[90vh] flex flex-col shadow-2xl animate-scale-in overflow-hidden">
            <div className="p-4 sm:p-5 border-b border-divider flex items-center justify-between">
              <div className="flex items-center space-x-3">
                <div className="p-2 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-600">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-content-primary">
                    Invoiced vs. Actual Received Discrepancy Breakdown
                  </h3>
                  <p className="text-xs text-content-secondary mt-0.5">
                    {kpis.varianceEntries.length} invoice(s) with differences between invoiced and physically received quantities
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowVarianceModal(false)}
                className="p-1.5 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-4">
              {kpis.varianceEntries.length === 0 ? (
                <div className="p-8 text-center bg-surface-secondary/40 border border-dashed border-divider rounded-xl">
                  <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto mb-2" />
                  <p className="text-xs font-semibold text-content-primary">Zero Discrepancies</p>
                  <p className="text-xs text-content-muted mt-1">All invoices match 100% between invoiced and actual received factory quantities.</p>
                </div>
              ) : (
                <div className="border border-divider rounded-xl overflow-hidden shadow-xs">
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs text-left border-collapse">
                      <thead className="bg-surface-secondary/80 border-b border-divider font-semibold text-content-secondary uppercase text-[10px] tracking-wider font-mono">
                        <tr>
                          <th className="py-2.5 px-3 border-r border-divider">Customer</th>
                          <th className="py-2.5 px-3 border-r border-divider">Custom Invoice No</th>
                          <th className="py-2.5 px-3 border-r border-divider text-right">Invoiced (Plt / Units)</th>
                          <th className="py-2.5 px-3 border-r border-divider text-right">Actual Received (Plt / Units)</th>
                          <th className="py-2.5 px-3 border-r border-divider text-right text-amber-600 font-bold">Variance / Shortfall</th>
                          <th className="py-2.5 px-3 border-r border-divider">Status / Vehicle</th>
                          <th className="py-2.5 px-3 text-center">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-divider font-mono">
                        {kpis.varianceEntries.map((e) => {
                          const sfStats = getEntryShortfallStats(e);
                          const rawPltDiff = (e.actualReceivedPallets || 0) - (e.invoicedPallets || 0);
                          const rawUnitDiff = (e.actualReceivedBatteries || 0) - (e.invoicedBatteries || 0);
                          const pltDiff = rawPltDiff !== 0 ? rawPltDiff : (sfStats.shortPlt > 0 ? -sfStats.shortPlt : 0);
                          const unitDiff = rawUnitDiff !== 0 ? rawUnitDiff : (sfStats.shortBat > 0 ? -sfStats.shortBat : 0);
                          return (
                            <tr key={e.id} className="hover:bg-surface-secondary/40 transition-colors">
                              <td className="py-2.5 px-3 border-r border-divider font-sans font-semibold text-content-primary">
                                {e.customer || '—'}
                              </td>
                              <td className="py-2.5 px-3 border-r border-divider font-bold text-brand-primary">
                                {e.customInvoiceNo}
                              </td>
                              <td className="py-2.5 px-3 border-r border-divider text-right text-content-secondary">
                                {e.invoicedPallets} plt / {e.invoicedBatteries.toLocaleString()} units
                              </td>
                              <td className="py-2.5 px-3 border-r border-divider text-right text-content-primary font-semibold">
                                {e.actualReceivedPallets || 0} plt / {(e.actualReceivedBatteries || 0).toLocaleString()} units
                              </td>
                              <td className="py-2.5 px-3 border-r border-divider text-right">
                                <span className={`inline-block px-2 py-0.5 rounded text-[11px] font-bold ${
                                  pltDiff < 0 || unitDiff < 0
                                    ? 'bg-amber-500/10 text-amber-600 border border-amber-500/20'
                                    : 'bg-emerald-500/10 text-emerald-600 border border-emerald-500/20'
                                }`}>
                                  {pltDiff > 0 ? `+${pltDiff}` : pltDiff} plt / {unitDiff > 0 ? `+${unitDiff}` : unitDiff} units
                                </span>
                              </td>
                              <td className="py-2.5 px-3 border-r border-divider font-sans text-content-secondary text-[11px]">
                                {e.vehicleNo ? (
                                  <span>Veh: <strong className="font-mono text-content-primary">{e.vehicleNo}</strong></span>
                                ) : (
                                  <span className="italic text-content-muted">Pending Gate-In</span>
                                )}
                              </td>
                              <td className="py-2.5 px-3 text-center font-sans">
                                <button
                                  type="button"
                                  onClick={() => handleViewInvoiceInInventory(e.customInvoiceNo)}
                                  className="px-2.5 py-1 text-[11px] font-semibold text-brand-primary hover:text-white hover:bg-brand-primary rounded border border-brand-primary/40 transition-colors cursor-pointer"
                                  title={`View invoice #${e.customInvoiceNo} with shortfall in inventory`}
                                >
                                  View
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
            </div>

            <div className="p-3 sm:p-4 bg-surface-secondary/40 border-t border-divider flex items-center justify-between">
              <span className="text-xs text-content-secondary font-mono">
                Total Shortfall: <strong className="text-amber-600 font-bold">{kpis.totalShortfallPallets} pallets</strong> / <strong className="text-amber-600 font-bold">{kpis.totalShortfallBatteries.toLocaleString()} units</strong>
              </span>
              <button
                type="button"
                onClick={() => setShowVarianceModal(false)}
                className="px-4 py-1.5 rounded-lg bg-surface hover:bg-surface-secondary text-content-primary border border-divider text-xs font-semibold shadow-2xs transition-colors cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Shortfills Available in Warehouse Modal */}
      {showShortfillsModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 animate-fade-in font-sans">
          <div className="bg-surface border border-divider rounded-2xl max-w-5xl w-full max-h-[85vh] flex flex-col shadow-2xl overflow-hidden animate-scale-in">
            {/* Modal Header */}
            <div className="p-4 sm:p-5 border-b border-divider flex items-center justify-between bg-surface-secondary/40">
              <div className="flex items-center space-x-3">
                <div className="p-2 rounded-xl bg-purple-500/10 border border-purple-500/20 text-purple-700 dark:text-purple-400">
                  <Layers className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-content-primary flex items-center space-x-2">
                    <span>Shortfills Available in Warehouse</span>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-purple-100 text-purple-800 border border-purple-200">
                      {shortfillAvailability.fullyAvailableCount} Fully Covered
                    </span>
                  </h3>
                  <p className="text-xs text-content-secondary mt-0.5">
                    Inbound shortfill stock received and currently in floor warehouse inventory available to fulfill customer shortfalls.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowShortfillsModal(false)}
                className="p-1.5 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary transition-colors cursor-pointer"
                title="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Quick Summary Pill Bar */}
            <div className="px-4 py-2.5 bg-surface border-b border-divider flex flex-wrap items-center gap-2 text-xs font-mono">
              <div className="flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-purple-50 text-purple-900 border border-purple-200 font-medium">
                <span>Shortfalls Fully Available:</span>
                <strong className="font-bold">{shortfillAvailability.fullyAvailableCount}</strong>
              </div>
              <div className="flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-900 border border-emerald-200 font-medium">
                <span>Floor Shortfill Units Available:</span>
                <strong className="font-bold">{shortfillAvailability.totalAvailableUnits.toLocaleString()} Units</strong>
              </div>
              <div className="flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-surface-secondary text-content-secondary border border-divider font-medium">
                <span>Inward Receipts:</span>
                <strong className="font-bold">{shortfillAvailability.items.length}</strong>
              </div>
            </div>

            {/* Content Table / Empty State */}
            <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-4">
              {shortfillAvailability.items.length === 0 ? (
                <div className="p-12 text-center bg-surface-secondary/30 border border-dashed border-divider rounded-xl">
                  <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto mb-2 opacity-80" />
                  <p className="text-xs font-semibold text-content-primary">No Shortfill Floor Stock Currently in Warehouse</p>
                  <p className="text-xs text-content-muted mt-1 max-w-md mx-auto font-sans">
                    When a factory shortfill is recorded through the Inward Entry modal, the received units will be tracked here in real-time as available floor stock.
                  </p>
                </div>
              ) : (
                <div className="border border-divider rounded-xl overflow-hidden shadow-xs">
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs text-left border-collapse select-text">
                      <thead className="bg-surface-secondary/80 border-b border-divider font-semibold text-content-secondary uppercase text-[10px] tracking-wider font-mono">
                        <tr>
                          <th className="py-2.5 px-3 border-r border-divider">Target Shortfall Invoice</th>
                          <th className="py-2.5 px-3 border-r border-divider">Customer</th>
                          <th className="py-2.5 px-3 border-r border-divider text-center">Shortfall Pallet</th>
                          <th className="py-2.5 px-3 border-r border-divider">Shortfill Inward</th>
                          <th className="py-2.5 px-3 border-r border-divider text-center">Floor Pallet</th>
                          <th className="py-2.5 px-3 border-r border-divider text-right font-bold">Available in Warehouse</th>
                          <th className="py-2.5 px-3 border-r border-divider text-center">Coverage</th>
                          <th className="py-2.5 px-3 text-center">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-divider font-mono">
                        {shortfillAvailability.items.map((it) => (
                          <tr key={it.id} className="hover:bg-surface-secondary/40 transition-colors">
                            <td className="py-2.5 px-3 border-r border-divider font-bold text-brand-primary">
                              #{it.targetInvoiceNo}
                              <div className="text-[10px] text-content-muted font-normal">
                                Short: {it.shortfallUnits} Units
                              </div>
                            </td>
                            <td className="py-2.5 px-3 border-r border-divider font-sans font-medium text-content-primary max-w-[160px] truncate" title={it.targetCustomer}>
                              {it.targetCustomer || '—'}
                            </td>
                            <td className="py-2.5 px-3 border-r border-divider text-center font-bold text-rose-600">
                              PLT #{it.targetPalletNumber}
                            </td>
                            <td className="py-2.5 px-3 border-r border-divider">
                              <span className="font-bold text-purple-700">#{it.shortFillInvoiceNo}</span>
                              <div className="text-[10px] text-content-muted font-normal">{it.date || '—'}</div>
                            </td>
                            <td className="py-2.5 px-3 border-r border-divider text-center font-bold text-content-primary">
                              PLT #{it.arrivedPalletNumber}
                            </td>
                            <td className="py-2.5 px-3 border-r border-divider text-right font-bold text-emerald-700">
                              {it.unitsAvailable} Units
                            </td>
                            <td className="py-2.5 px-3 border-r border-divider text-center">
                              <span className={`inline-block px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider ${
                                it.isFullyAvailable
                                  ? 'bg-purple-100 text-purple-800 border border-purple-300'
                                  : 'bg-blue-50 text-blue-800 border border-blue-200'
                              }`}>
                                {it.isFullyAvailable ? '100% Available' : 'Partially Available'}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 text-center font-sans">
                              <button
                                type="button"
                                onClick={() => handleViewInvoiceInInventory(it.targetInvoiceNo)}
                                className="px-2.5 py-1 text-[11px] font-semibold text-brand-primary hover:text-white hover:bg-brand-primary rounded border border-brand-primary/40 transition-colors cursor-pointer"
                                title={`Find invoice #${it.targetInvoiceNo} in inventory`}
                              >
                                View
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="p-3 sm:p-4 bg-surface-secondary/40 border-t border-divider flex items-center justify-between">
              <span className="text-xs text-content-secondary font-mono">
                Total Shortfills in Floor Stock: <strong className="text-content-primary font-bold">{shortfillAvailability.totalAvailableUnits} Units</strong>
              </span>
              <button
                type="button"
                onClick={() => setShowShortfillsModal(false)}
                className="px-4 py-1.5 rounded-lg bg-surface hover:bg-surface-secondary text-content-primary border border-divider text-xs font-semibold shadow-2xs transition-colors cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floor Stock (Loose Stock) Management Modal */}
      {showFloorStockModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 animate-fade-in font-sans">
          <div className="bg-surface border border-divider rounded-2xl max-w-5xl w-full max-h-[85vh] flex flex-col shadow-2xl overflow-hidden animate-scale-in">
            {/* Modal Header */}
            <div className="p-4 sm:p-5 border-b border-divider flex items-center justify-between bg-surface-secondary/40">
              <div className="flex items-center space-x-3">
                <div className="p-2 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-700 dark:text-amber-400">
                  <Package className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-content-primary flex items-center space-x-2">
                    <span>Floor Stock &amp; Loose Units</span>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-amber-100 text-amber-800 border border-amber-300">
                      {floorStockStats.totalUnits.toLocaleString()} Loose Units ({floorStockStats.totalPallets} Plts)
                    </span>
                  </h3>
                  <p className="text-xs text-content-secondary mt-0.5">
                    Unselected residual units retained in warehouse from partial dispatches. Full parent reference (Invoice # and Pallet #) maintained for live tracking.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowFloorStockModal(false)}
                className="p-1.5 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary transition-colors cursor-pointer"
                title="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Quick Summary Pill Bar */}
            <div className="px-4 py-2.5 bg-surface border-b border-divider flex flex-wrap items-center justify-between gap-3 text-xs font-mono">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-amber-50 text-amber-900 border border-amber-200 font-medium">
                  <span>Total Loose Units:</span>
                  <strong className="font-bold">{floorStockStats.totalUnits.toLocaleString()} u</strong>
                </div>
                <div className="flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-800 border border-slate-200 font-medium">
                  <span>Loose Pallets:</span>
                  <strong className="font-bold">{floorStockStats.totalPallets} Plt</strong>
                </div>
                <div className="flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-surface-secondary text-content-secondary border border-divider font-medium">
                  <span>Gross Weight:</span>
                  <strong className="font-bold">{floorStockStats.totalKg.toLocaleString()} kg</strong>
                </div>
              </div>

              {/* Filter search */}
              <div className="relative w-64 shrink-0">
                <Search className="w-3.5 h-3.5 text-content-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={floorStockSearch}
                  onChange={(e) => setFloorStockSearch(e.target.value)}
                  placeholder="Filter by invoice, pallet, model..."
                  className="w-full pl-8 pr-7 py-1 bg-surface-secondary/60 border border-divider rounded-lg text-xs text-content-primary placeholder-content-muted focus:outline-none focus:border-brand-primary"
                />
                {floorStockSearch && (
                  <button
                    type="button"
                    onClick={() => setFloorStockSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-content-muted hover:text-content-primary"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>

            {/* Table Content */}
            <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-4">
              {filteredFloorStockItems.length === 0 ? (
                <div className="p-12 text-center bg-surface-secondary/30 border border-dashed border-divider rounded-xl">
                  <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto mb-2 opacity-80" />
                  <p className="text-xs font-semibold text-content-primary">
                    {floorStockItems.length === 0 ? 'No Loose Floor Stock in Warehouse' : 'No floor stock matches your filter'}
                  </p>
                  <p className="text-xs text-content-muted mt-1 max-w-md mx-auto font-sans">
                    {floorStockItems.length === 0
                      ? 'When partial units are selected for dispatch (e.g. 50 out of 100 boxes), the pending boxes will be retained on the floor with their parent invoice and parent pallet references.'
                      : 'Try clearing the search filter above.'}
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto rounded-xl border border-divider bg-surface shadow-xs">
                  <table className="w-full text-xs font-mono border-collapse">
                    <thead className="bg-surface-secondary border-b border-divider text-[10px] text-content-secondary uppercase font-semibold">
                      <tr>
                        <th className="py-2.5 px-3 border-r border-divider text-left">Parent Invoice &amp; Date</th>
                        <th className="py-2.5 px-3 border-r border-divider text-left">Consignee</th>
                        <th className="py-2.5 px-3 border-r border-divider text-center">Floor Pallet &amp; Origin</th>
                        <th className="py-2.5 px-3 border-r border-divider text-left">Model / SKU</th>
                        <th className="py-2.5 px-3 border-r border-divider text-right font-bold text-amber-700">Loose Units</th>
                        <th className="py-2.5 px-3 border-r border-divider text-right">Gross (kg)</th>
                        <th className="py-2.5 px-3 border-r border-divider text-left">POD</th>
                        <th className="py-2.5 px-3 text-center">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-divider/50">
                      {filteredFloorStockItems.map((item: FloorStockItem) => (
                        <tr key={item.id} className="hover:bg-surface-secondary/50 transition-colors">
                          <td className="py-2 px-3 border-r border-divider whitespace-nowrap">
                            <div className="font-bold text-brand-primary">#{item.invoiceNo}</div>
                            <div className="text-[10px] text-content-muted">{item.invoiceDate}</div>
                          </td>
                          <td className="py-2 px-3 border-r border-divider text-content-primary max-w-[150px] truncate" title={item.customer}>
                            {item.customer}
                          </td>
                          <td className="py-2 px-3 border-r border-divider text-center whitespace-nowrap">
                            <span className="font-bold text-content-primary">PLT #{item.palletNumber}</span>
                            <div className="inline-flex items-center px-1.5 py-0.2 rounded text-[9px] font-bold bg-amber-100 text-amber-800 border border-amber-300 mt-0.5">
                              Ex-PLT #{item.parentPalletNumber || item.palletNumber}
                            </div>
                          </td>
                          <td className="py-2 px-3 border-r border-divider text-content-primary max-w-[160px] truncate" title={`${item.model} (${item.brand})`}>
                            <div className="font-semibold">{item.model}</div>
                            <div className="text-[10px] text-content-muted">{item.brand}</div>
                          </td>
                          <td className="py-2 px-3 border-r border-divider text-right whitespace-nowrap">
                            <span className="font-bold text-amber-700 text-sm">{item.looseUnits.toLocaleString()}</span>
                            <span className="text-[10px] text-content-muted ml-1">/ {item.invoicedUnits.toLocaleString()} u</span>
                          </td>
                          <td className="py-2 px-3 border-r border-divider text-right font-medium">
                            {item.grossWeightKg.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} kg
                          </td>
                          <td className="py-2 px-3 border-r border-divider whitespace-nowrap text-content-secondary">
                            {item.pod || '—'}
                          </td>
                          <td className="py-2 px-3 text-center whitespace-nowrap">
                            <div className="flex items-center justify-center space-x-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  setShowFloorStockModal(false);
                                  togglePalletSelection(item.pallet.id, item.customer);
                                  handleViewInvoiceInInventory(item.invoiceNo);
                                  showToast(`Selected loose pallet from #${item.invoiceNo} for dispatch.`);
                                }}
                                className="px-2 py-1 rounded-md text-[11px] font-semibold bg-brand-primary text-white hover:bg-brand-primary-hover shadow-2xs transition-colors cursor-pointer"
                                title="Select this floor pallet for warehouse dispatch"
                              >
                                Select for Dispatch
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setShowFloorStockModal(false);
                                  recordMovementLog({
                                    sourceLedgerId: item.entryId,
                                    receivedDate: item.landedDate || formatToDDMMYYYY(new Date()),
                                    status: 'IN_STOCK',
                                    direction: 'STOCK_OUT',
                                    customer: item.customer,
                                    customInvoiceNo: item.invoiceNo,
                                    modelDescription: 'Floor Stock Selected',
                                    pallets: 0,
                                    batteries: item.looseUnits,
                                    grossWeightKg: item.grossWeightKg || 0,
                                    remainingBalancePallets: 0,
                                    remainingBalanceBatteries: 0,
                                    remarks: `Floor Stock Selected: Loaded ${item.looseUnits} loose units from PLT #${item.parentPalletNumber || item.palletNumber} into Container Planner`
                                  });
                                  const shipment = buildShipmentFromStockPallets(
                                    [item.pallet],
                                    item.customer,
                                    item.pod
                                  );
                                  dispatchShipmentToWorkspace(
                                    shipment,
                                    `Loaded floor stock from #${item.invoiceNo} into Container Planner.`
                                  );
                                }}
                                className="px-2 py-1 rounded-md text-[11px] font-semibold bg-surface border border-divider hover:bg-surface-secondary text-content-primary shadow-2xs transition-colors cursor-pointer"
                                title="Load this loose pallet directly into Container Planner"
                              >
                                Container Plan →
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="p-3 sm:p-4 border-t border-divider bg-surface-secondary/30 flex items-center justify-between text-xs font-mono text-content-secondary">
              <div>
                Showing <strong>{filteredFloorStockItems.length}</strong> of <strong>{floorStockItems.length}</strong> loose floor stock items
              </div>
              <button
                type="button"
                onClick={() => setShowFloorStockModal(false)}
                className="px-4 py-1.5 rounded-lg border border-divider bg-surface hover:bg-surface-secondary font-medium transition-colors cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {itemToDelete && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-surface border border-divider rounded-xl max-w-md w-full p-5 shadow-2xl space-y-4 animate-scale-in">
            <div className="flex items-center space-x-3 text-rose-600">
              <div className="p-2 rounded-lg bg-rose-50 border border-rose-200">
                <Trash2 className="w-5 h-5 text-rose-600" />
              </div>
              <h3 className="text-sm font-bold text-content-primary">
                {itemToDelete.title}
              </h3>
            </div>

            <p className="text-xs text-content-secondary leading-relaxed whitespace-pre-line">
              {itemToDelete.description}
            </p>

            <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-800 flex items-start space-x-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600 mt-0.5" />
              <span>
                {itemToDelete.type === 'invoice'
                  ? 'Invoices are stored in the Recycle Bin and can be restored at any time. Any fulfilled shortfalls are automatically rolled back.'
                  : 'This action will permanently delete these items from warehouse inventory and cannot be undone.'}
              </span>
            </div>

            <div className="flex justify-end space-x-2 pt-2 border-t border-divider">
              <button
                type="button"
                onClick={() => setItemToDelete(null)}
                className="px-3 py-1.5 rounded-lg bg-surface hover:bg-surface-secondary text-content-primary border border-divider text-xs font-medium transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold shadow-xs transition-colors cursor-pointer flex items-center space-x-1.5"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Confirm Delete</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Undo Dispatch: Loose Floor Stock Prompt Modal */}
      {undoFloorStockPrompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-150">
          <div className="bg-surface rounded-2xl shadow-2xl border border-divider max-w-xl w-full overflow-hidden flex flex-col">
            {/* Modal Header */}
            <div className="p-4 sm:p-5 border-b border-divider flex items-center justify-between bg-surface">
              <div className="flex items-center space-x-3">
                <div className="w-10 h-10 rounded-xl bg-brand-primary-soft border border-brand-primary/30 flex items-center justify-center text-brand-primary shrink-0">
                  <RotateCcw className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm sm:text-base font-bold text-content-primary flex items-center space-x-2">
                    <span>Undo Dispatch & Floor Stock Prompt</span>
                    <span className="text-xs px-2 py-0.5 rounded-md bg-surface-secondary border border-divider text-brand-primary font-mono font-bold">
                      #{undoFloorStockPrompt.entry.customInvoiceNo}
                    </span>
                  </h3>
                  <p className="text-xs text-content-secondary mt-0.5">
                    Loose Floor Stock units were detected from a previous units-mode dispatch.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setUndoFloorStockPrompt(null)}
                className="p-1.5 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary transition-colors cursor-pointer"
                title="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 space-y-4 text-xs bg-surface">
              {/* Clean Info Box */}
              <div className="p-3.5 rounded-xl bg-sky-50 border border-sky-200 flex items-start space-x-3 text-content-secondary text-xs leading-relaxed">
                <Info className="w-4 h-4 text-sky-600 mt-0.5 shrink-0" />
                <div>
                  Invoice <strong className="text-content-primary font-bold">#{undoFloorStockPrompt.entry.customInvoiceNo}</strong> currently has{' '}
                  <span className="font-bold text-sky-800 bg-sky-100 px-1.5 py-0.5 rounded border border-sky-300">
                    {undoFloorStockPrompt.totalLooseUnits} loose units
                  </span>{' '}
                  across <strong className="text-content-primary font-bold">{undoFloorStockPrompt.floorStockPallets.length} pallet record(s)</strong> in active Floor Stock.
                  <div className="mt-1 text-content-secondary">
                    How would you like to handle these loose units during this dispatch undo?
                  </div>
                </div>
              </div>

              {/* Selectable Options */}
              <div className="space-y-3">
                {/* Option 1: Recombine */}
                <label
                  onClick={() => setUndoFloorStockPrompt({ ...undoFloorStockPrompt, recombineOption: true })}
                  className={`flex items-start space-x-3.5 p-4 rounded-xl border-2 cursor-pointer transition-all ${
                    undoFloorStockPrompt.recombineOption
                      ? 'border-emerald-500 bg-emerald-50/70 shadow-xs'
                      : 'border-divider hover:border-slate-300 bg-surface'
                  }`}
                >
                  <input
                    type="radio"
                    name="undoFloorStockOption"
                    checked={undoFloorStockPrompt.recombineOption === true}
                    onChange={() => setUndoFloorStockPrompt({ ...undoFloorStockPrompt, recombineOption: true })}
                    className="mt-1 w-4 h-4 text-emerald-600 focus:ring-emerald-500 cursor-pointer"
                  />
                  <div className="space-y-1 flex-1">
                    <div className="flex items-center space-x-2">
                      <span className="font-bold text-[13px] text-content-primary">
                        Include Loose Stock back to Pallet (Recombine)
                      </span>
                      <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-600 text-white shadow-2xs tracking-wide">
                        Recommended
                      </span>
                    </div>
                    <p className="text-xs text-content-secondary leading-normal">
                      Merges the <strong className="text-content-primary font-semibold">{undoFloorStockPrompt.totalLooseUnits} loose units</strong> back into the restored parent pallet(s).
                      Restores original full pallet quantities and clears loose units from the Floor Stock metric card.
                    </p>
                  </div>
                </label>

                {/* Option 2: Keep Loose Stock */}
                <label
                  onClick={() => setUndoFloorStockPrompt({ ...undoFloorStockPrompt, recombineOption: false })}
                  className={`flex items-start space-x-3.5 p-4 rounded-xl border-2 cursor-pointer transition-all ${
                    !undoFloorStockPrompt.recombineOption
                      ? 'border-brand-primary bg-brand-primary-soft/60 shadow-xs'
                      : 'border-divider hover:border-slate-300 bg-surface'
                  }`}
                >
                  <input
                    type="radio"
                    name="undoFloorStockOption"
                    checked={undoFloorStockPrompt.recombineOption === false}
                    onChange={() => setUndoFloorStockPrompt({ ...undoFloorStockPrompt, recombineOption: false })}
                    className="mt-1 w-4 h-4 text-brand-primary focus:ring-brand-primary cursor-pointer"
                  />
                  <div className="space-y-1 flex-1">
                    <span className="font-bold text-[13px] text-content-primary">
                      Keep Loose Stock as Separate Floor Units
                    </span>
                    <p className="text-xs text-content-secondary leading-normal">
                      Restores only the dispatched units back to warehouse floor stock.
                      Leaves the <strong className="text-content-primary font-semibold">{undoFloorStockPrompt.totalLooseUnits} loose units</strong> as independent Floor Stock pallets.
                    </p>
                  </div>
                </label>
              </div>
            </div>

            {/* Modal Footer */}
            <div className="p-4 bg-surface-secondary border-t border-divider flex items-center justify-end space-x-3">
              <button
                type="button"
                onClick={() => setUndoFloorStockPrompt(null)}
                className="px-4 py-2 rounded-xl border border-divider bg-surface text-content-primary hover:bg-surface-secondary text-xs font-semibold transition-colors cursor-pointer shadow-2xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const act = undoFloorStockPrompt.act;
                  const recombine = undoFloorStockPrompt.recombineOption;
                  setUndoFloorStockPrompt(null);
                  executeUndoDispatch(act, recombine);
                }}
                className={`px-5 py-2.5 rounded-xl text-xs font-bold text-white shadow-sm flex items-center space-x-1.5 transition-all cursor-pointer ${
                  undoFloorStockPrompt.recombineOption
                    ? 'bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800'
                    : 'bg-brand-primary hover:bg-brand-primary-hover'
                }`}
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Confirm & Undo Dispatch</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Recycle Bin (Soft Delete & Recovery) Modal */}
      {showTrashBinModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-150">
          <div className="bg-surface rounded-2xl shadow-2xl border border-divider max-w-2xl w-full overflow-hidden flex flex-col max-h-[85vh]">
            <div className="p-4 border-b border-divider flex items-center justify-between bg-slate-50">
              <div className="flex items-center space-x-2.5">
                <div className="w-8 h-8 rounded-lg bg-rose-100 border border-rose-200 flex items-center justify-center text-rose-600">
                  <Trash2 className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-content-primary">
                    Recycle Bin ({trashBinItems.length})
                  </h3>
                  <p className="text-[11px] text-content-secondary">
                    Recover deleted invoices. Restoring a shortfill automatically re-applies shortfall fulfillment.
                  </p>
                </div>
              </div>
              <div className="flex items-center space-x-2">
                {canAdminActions && trashBinItems.length > 0 && (
                  confirmEmptyBin ? (
                    <div className="flex items-center space-x-1.5">
                      <button
                        data-testid="confirm-empty-bin-btn"
                        onClick={() => {
                          if (!isAdminOrITActive()) return;
                          emptyCFSTrashBin();
                          setTrashBinItems([]);
                          setConfirmEmptyBin(false);
                          showToast('Recycle Bin emptied.');
                        }}
                        className="px-2.5 py-1 text-[11px] font-bold text-white bg-rose-600 hover:bg-rose-700 rounded transition-colors cursor-pointer"
                      >
                        Confirm Empty
                      </button>
                      <button
                        onClick={() => setConfirmEmptyBin(false)}
                        className="px-2 py-1 text-[11px] font-semibold text-content-secondary hover:bg-slate-200/70 rounded transition-colors cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      data-testid="empty-bin-btn"
                      onClick={() => {
                        if (!isAdminOrITActive()) return;
                        setConfirmEmptyBin(true);
                      }}
                      className="px-2.5 py-1 text-[11px] font-semibold text-rose-600 hover:text-rose-700 hover:bg-rose-50 rounded border border-rose-200 transition-colors cursor-pointer"
                    >
                      Empty Bin
                    </button>
                  )
                )}
                <button
                  onClick={() => {
                    setConfirmEmptyBin(false);
                    setShowTrashBinModal(false);
                  }}
                  className="p-1.5 text-content-muted hover:text-content-primary rounded-lg hover:bg-slate-200/60 transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="p-4 overflow-y-auto space-y-2 flex-1">
              {trashBinItems.length === 0 ? (
                <div className="py-12 text-center text-content-muted text-xs">
                  The Recycle Bin is empty.
                </div>
              ) : (
                trashBinItems.map((item) => {
                  const entry = item.entry;
                  const suppliedFills = getSuppliedShortFillsForInvoice(entry, entries);
                  const hasShortFill = suppliedFills.length > 0;
                  const hasShortfall = (entry.shortfalls || []).length > 0;

                  return (
                    <div
                      key={item.id}
                      className="p-3 rounded-xl border border-divider hover:border-slate-300 bg-surface flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center space-x-2">
                          <span className="font-mono font-bold text-brand-primary">
                            #{entry.customInvoiceNo}
                          </span>
                          {hasShortFill && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-purple-100 text-purple-800 border border-purple-200">
                              Shortfill Inward
                            </span>
                          )}
                          {hasShortfall && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-200">
                              Has Shortfall
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-content-secondary">
                          <span className="font-medium text-content-primary">{entry.customer}</span> •{' '}
                          {entry.invoicedPallets} Plt ({entry.invoicedBatteries.toLocaleString()} Units) • Deleted on{' '}
                          {new Date(item.deletedAt).toLocaleString()}
                        </div>
                        {hasShortFill && (
                          <div className="text-[10px] text-purple-700 font-mono">
                            Filled: {suppliedFills.map((l) => `${l.unitsFilled} Units on #${l.priorShortfallInvoiceNo}`).join(', ')}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center space-x-2 shrink-0">
                        <button
                          onClick={() => {
                            const restored = restoreDeletedCFSEntry(item.id);
                            if (restored) {
                              setEntries(getCFSLedgerEntries());
                              setTrashBinItems(getCFSTrashBinEntries());
                              showToast(`Invoice #${restored.customInvoiceNo} restored successfully!`);
                            }
                          }}
                          className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs transition-colors cursor-pointer flex items-center space-x-1"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>Restore</span>
                        </button>
                        {canAdminActions && (
                          <button
                            data-testid="perm-delete-bin-btn"
                            onClick={() => {
                              if (!isAdminOrITActive()) return;
                              permanentlyDeleteCFSEntry(item.id);
                              setTrashBinItems(getCFSTrashBinEntries());
                              showToast('Permanently deleted from Recycle Bin.');
                            }}
                            className="p-1.5 text-content-muted hover:text-rose-600 rounded-lg hover:bg-rose-50 transition-colors cursor-pointer"
                            title="Delete permanently"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
      {/* Material Inward Incomplete / Dispatch & DG Interception Modal */}
      {pendingInwardActionPrompt && (() => {
        const pEntry = pendingInwardActionPrompt.entry;
        const pendingList = pendingInwardActionPrompt.pendingEntries && pendingInwardActionPrompt.pendingEntries.length > 0
          ? pendingInwardActionPrompt.pendingEntries
          : [pEntry];
        const actionType = pendingInwardActionPrompt.actionType;
        const pendBat = pendingList.reduce((sum, e) => sum + getInvoiceMissingUnits(e).missingBatteries, 0);
        const pendPlt = pendingList.reduce((sum, e) => sum + getInvoiceMissingUnits(e).missingPallets, 0);

        const isDgBl = actionType === 'DG_BL';
        const isDispatchTool = actionType === 'DISPATCH_TOOL';

        const modalTitle = isDgBl
          ? 'Material Inward Incomplete'
          : 'Material Inward Incomplete — Carting In Progress';

        const invSummaryLabel = pendingList.length > 1
          ? `${pendingList.length} invoices (#${pendingList.map((e) => e.customInvoiceNo).join(', #')})`
          : `Invoice #${pEntry.customInvoiceNo}`;
        const modalSubtitle = `${invSummaryLabel} has ${pendBat} pending units (${pendPlt} pallets unreceived)`;

        const promptPallets = pendingInwardActionPrompt.pallets;
        const promptPalletIds = new Set(promptPallets.map((sp) => sp.id));

        const targetSelections: { entry: CFSLedgerEntry; palletIds: string[] }[] =
          pendingInwardActionPrompt.selections && pendingInwardActionPrompt.selections.length > 0
            ? pendingInwardActionPrompt.selections
            : (() => {
                const readyPallets = (pEntry.pallets || []).filter(
                  (p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0
                );
                const scoped = promptPallets.length > 0
                  ? readyPallets.filter((p) => promptPalletIds.has(p.id))
                  : readyPallets;
                const finalPallets = scoped.length > 0 ? scoped : readyPallets;
                return finalPallets.length > 0
                  ? [{ entry: pEntry, palletIds: finalPallets.map((p) => p.id) }]
                  : [];
              })();

        const palletsToLoadCount = targetSelections.reduce((s, sel) => s + sel.palletIds.length, 0);

        return (
          <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in font-sans">
            <div className="bg-surface border border-divider rounded-2xl max-w-lg w-full p-5 space-y-4 shadow-2xl">
              <div className="flex items-center space-x-3 pb-3 border-b border-divider">
                <div className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-300">
                  <AlertTriangle className="w-5 h-5 text-amber-600" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-content-primary">{modalTitle}</h3>
                  <p className="text-xs text-content-secondary font-mono">{modalSubtitle}</p>
                </div>
              </div>

              <div className="space-y-2.5 text-xs text-content-secondary leading-relaxed">
                <p>
                  <strong className="text-brand-primary">{invSummaryLabel}</strong> has{' '}
                  <strong className="text-amber-700 font-mono font-bold">{pendBat} units</strong> ({pendPlt} pallets) that have not yet arrived in the warehouse.
                </p>

                <div className="p-3 rounded-lg bg-surface-secondary/70 border border-divider text-content-primary space-y-1.5">
                  <div className="font-semibold text-xs flex items-center space-x-1.5">
                    <span>Operational Options:</span>
                  </div>
                  <ul className="text-[11px] text-content-secondary space-y-1 list-disc pl-4">
                    <li>
                      <strong className="text-emerald-700">Proceed with Arrived Stock:</strong> Loads only the arrived {palletsToLoadCount} floor pallet(s) into Dispatch Tool. The {pendBat} missing units remain safely pending arrival on future deliveries.
                    </li>
                    <li>
                      <strong className="text-amber-700">Declare Shortfall:</strong> Factory confirmed remaining goods will not arrive; records missing units into the Shortfall reconciliation ledger.
                    </li>
                  </ul>
                </div>
              </div>

              <div className="pt-3 border-t border-divider flex flex-col sm:flex-row items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPendingInwardActionPrompt(null)}
                  className="w-full sm:w-auto px-3.5 py-2 rounded-lg border border-divider hover:bg-surface-secondary text-content-secondary text-xs font-semibold transition-colors cursor-pointer"
                >
                  Cancel
                </button>

                <button
                  type="button"
                  onClick={() => {
                    pendingList.forEach((pe) => {
                      convertPendingInwardToShortfall(pe.id, 'Shortfall - Factory Pending');
                    });
                    reloadEntries();
                    const freshById = new Map(getCFSLedgerEntries().map((e) => [e.id, e]));
                    const refreshedSelections = targetSelections
                      .map((sel) => {
                        const freshEntry = freshById.get(sel.entry.id) || sel.entry;
                        const readyIds = new Set(
                          (freshEntry.pallets || [])
                            .filter((p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0)
                            .map((p) => p.id)
                        );
                        const validIds = sel.palletIds.filter((id) => readyIds.has(id));
                        return { entry: freshEntry, palletIds: validIds.length > 0 ? validIds : Array.from(readyIds) };
                      })
                      .filter((sel) => sel.palletIds.length > 0);

                    const totalPlts = refreshedSelections.reduce((s, sel) => s + sel.palletIds.length, 0);

                    if (isDgBl) {
                      const updatedEntry = freshById.get(pEntry.id) || pEntry;
                      markLedgerDocumentCreated([updatedEntry.id], 'DG');
                      markLedgerDocumentCreated([updatedEntry.id], 'BL');
                      if (refreshedSelections.length > 0) {
                        const shipment = buildShipmentFromInventoryInvoices(refreshedSelections, palletUnitMap);
                        dispatchShipmentToWorkspace(
                          shipment,
                          `Recorded ${pendBat} units as Shortfall. DG & BL generated.`
                        );
                      } else {
                        showToast(`Recorded ${pendBat} units as Shortfall. DG & BL generated.`);
                      }
                    } else if (isDispatchTool) {
                      if (refreshedSelections.length === 0) {
                        showToast('All units recorded as Shortfall. No floor stock to load.');
                      } else {
                        setPendingInwardActionPrompt(null);
                        proceedOrInterceptLooseStock(
                          refreshedSelections,
                          `Recorded ${pendBat} units as Shortfall. Loaded ${totalPlts} pallets into Dispatch Tool.`
                        );
                        return;
                      }
                    }
                    setPendingInwardActionPrompt(null);
                  }}
                  className="w-full sm:w-auto px-3.5 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold shadow-xs transition-colors flex items-center justify-center space-x-1.5 cursor-pointer"
                >
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>Declare Shortfall &amp; Proceed</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (isDgBl) {
                      markLedgerDocumentCreated([pEntry.id], 'DG');
                      markLedgerDocumentCreated([pEntry.id], 'BL');
                      reloadEntries();
                      if (targetSelections.length > 0) {
                        const shipment = buildShipmentFromInventoryInvoices(targetSelections, palletUnitMap);
                        dispatchShipmentToWorkspace(
                          shipment,
                          `Proceeded with arrived stock. DG & BL ready! (${pendBat} units remain pending arrival).`
                        );
                      } else {
                        showToast(`Proceeded with arrived stock. DG & BL ready! (${pendBat} units remain pending arrival).`);
                      }
                    } else if (isDispatchTool) {
                      if (targetSelections.length === 0) {
                        showToast('No arrived floor pallets available to load.');
                      } else {
                        setPendingInwardActionPrompt(null);
                        proceedOrInterceptLooseStock(
                          targetSelections,
                          `Loaded ${palletsToLoadCount} arrived pallets across ${targetSelections.length} invoice(s) into Dispatch Tool.`
                        );
                        return;
                      }
                    }
                    setPendingInwardActionPrompt(null);
                  }}
                  className="w-full sm:w-auto px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-xs transition-colors flex items-center justify-center space-x-1.5 cursor-pointer"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Proceed with Arrived Stock</span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Loose Floor Stock Split & Pallet Allocation Modal */}
      {looseStockPrompt && (() => {
        const { looseItems, candidateTargets, splitsByLooseId, selections } = looseStockPrompt;
        const targetByKey = new Map(candidateTargets.map((t) => [t.key, t]));

        const syncRowsForItem = (
          palletId: string,
          totalUnits: number,
          rawNextRows: Array<{ rowId: string; unitsStr: string; targetPalletKey: string }>
        ) => {
          const cleaned: Array<{ rowId: string; unitsStr: string; targetPalletKey: string }> = [];
          rawNextRows.forEach((r, idx) => {
            const u = parseInt(r.unitsStr, 10) || 0;
            const isLast = idx === rawNextRows.length - 1;
            if (u > 0 || r.targetPalletKey || idx === 0 || !isLast) {
              cleaned.push(r);
            }
          });
          if (cleaned.length === 0) {
            cleaned.push({ rowId: `lsplit_${Date.now()}_0`, unitsStr: '', targetPalletKey: '' });
          }
          const assignedSum = cleaned.reduce((s, r) => s + (parseInt(r.unitsStr, 10) || 0), 0);
          const remaining = Math.max(0, totalUnits - assignedSum);
          const lastRow = cleaned[cleaned.length - 1];
          const lastUnits = parseInt(lastRow.unitsStr, 10) || 0;

          if (remaining > 0 && lastUnits > 0) {
            cleaned.push({
              rowId: `lsplit_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
              unitsStr: '',
              targetPalletKey: ''
            });
          } else if (remaining === 0 && cleaned.length > 1) {
            while (
              cleaned.length > 1 &&
              !(parseInt(cleaned[cleaned.length - 1].unitsStr, 10) > 0) &&
              !cleaned[cleaned.length - 1].targetPalletKey
            ) {
              cleaned.pop();
            }
          }

          setLooseStockPrompt((prev) =>
            prev
              ? {
                  ...prev,
                  splitsByLooseId: {
                    ...prev.splitsByLooseId,
                    [palletId]: cleaned
                  }
                }
              : prev
          );
        };

        const itemStatuses = looseItems.map((item) => {
          const rows = splitsByLooseId[item.palletId] || [];
          const activeRows = rows.filter((r) => (parseInt(r.unitsStr, 10) || 0) > 0 || Boolean(r.targetPalletKey));
          const assigned = rows.reduce((s, r) => s + (parseInt(r.unitsStr, 10) || 0), 0);
          const remaining = Math.max(0, item.totalUnits - assigned);
          const isComplete =
            assigned === item.totalUnits &&
            activeRows.length > 0 &&
            activeRows.every((r) => (parseInt(r.unitsStr, 10) || 0) > 0 && Boolean(r.targetPalletKey));
          return { item, rows, activeRows, assigned, remaining, isComplete };
        });

        const allItemsReady =
          candidateTargets.length > 0 &&
          itemStatuses.every((st) => st.isComplete);

        const handleConfirmLooseAllocations = () => {
          if (!allItemsReady) return;
          const allocations: LooseStockSplitAllocation[] = [];
          itemStatuses.forEach(({ item, activeRows }) => {
            activeRows.forEach((r) => {
              const units = parseInt(r.unitsStr, 10) || 0;
              const tgt = targetByKey.get(r.targetPalletKey);
              if (units > 0 && tgt) {
                allocations.push({
                  sourceEntryId: item.entryId,
                  sourcePalletId: item.palletId,
                  targetEntryId: tgt.entryId,
                  targetPalletId: tgt.palletId,
                  units
                });
              }
            });
          });

          const { shipment, resolvedPalletIds } = prepareShipmentWithLooseAllocations(
            selections,
            allocations,
            palletUnitMap
          );
          reloadEntries();
          setSelectedPalletIds(new Set(resolvedPalletIds));
          setLooseStockPrompt(null);
          dispatchShipmentToWorkspace(
            shipment,
            'Loose stock added to target pallet(s) & moved to Dispatch Tool.'
          );
        };

        return (
          <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in font-sans">
            <div className="bg-surface border border-divider rounded-2xl max-w-2xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
              {/* Header */}
              <div className="p-4 sm:p-5 border-b border-divider flex items-start justify-between gap-3 bg-surface shrink-0">
                <div className="flex items-start space-x-3">
                  <div className="w-10 h-10 rounded-xl bg-amber-50 border border-amber-200 text-amber-600 flex items-center justify-center shrink-0">
                    <Boxes className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-content-primary">
                      Loose Stock Found in Selection
                    </h3>
                    <p className="text-xs text-content-secondary mt-0.5">
                      Loose stock found in the selection &mdash; please select pallet(s) for the same before moving to Dispatch Tool.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setLooseStockPrompt(null)}
                  className="p-1 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary cursor-pointer transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Body */}
              <div className="overflow-y-auto p-4 sm:p-5 space-y-4 flex-1 bg-surface-secondary/30">
                {candidateTargets.length === 0 && (
                  <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs space-y-2">
                    <p>
                      <strong>No regular target pallets found</strong> in the current selection or active invoices to add these loose units onto.
                    </p>
                    <p className="text-[11px] text-amber-800">
                      Select at least one non-loose pallet along with the loose stock, or open the Dispatch Tool directly as-is.
                    </p>
                  </div>
                )}

                {itemStatuses.map(({ item, rows, activeRows, assigned, remaining, isComplete }) => {
                  const baseDisplayNum = item.parentPalletNumber || item.palletNumber;
                  return (
                    <div
                      key={item.palletId}
                      className={`rounded-xl border p-4 bg-surface shadow-2xs space-y-3 transition-colors ${
                        isComplete ? 'border-emerald-300' : 'border-divider'
                      }`}
                    >
                      {/* Loose Stock Item Header + Total Units */}
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-divider">
                        <div className="flex items-center flex-wrap gap-2">
                          <span className="px-2 py-0.5 rounded bg-amber-50 border border-amber-300 text-amber-800 font-mono text-[11px] font-bold">
                            FLOOR STOCK (EX-PLT #{baseDisplayNum})
                          </span>
                          <span className="text-xs font-mono font-bold text-brand-primary">
                            #{item.invoiceNo}
                          </span>
                          <span className="text-[11px] font-mono text-content-secondary px-1.5 py-0.5 rounded bg-surface-secondary border border-divider">
                            {item.model}
                          </span>
                        </div>

                        <div className="flex items-center space-x-2 text-xs font-mono">
                          <span className="px-2.5 py-1 rounded-md bg-surface-secondary border border-divider text-content-primary font-bold">
                            Total Units: {item.totalUnits}
                          </span>
                          {isComplete ? (
                            <span className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-md bg-emerald-50 border border-emerald-300 text-emerald-700 font-bold">
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                              <span>{assigned} / {item.totalUnits} Added</span>
                            </span>
                          ) : (
                            <span className="px-2.5 py-1 rounded-md bg-amber-50 border border-amber-200 text-amber-800 font-semibold">
                              Remaining: {remaining} Units
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Split Input Rows */}
                      {candidateTargets.length > 0 && (
                        <div className="space-y-2.5">
                          {rows.map((row, rIdx) => {
                            const rowUnits = parseInt(row.unitsStr, 10) || 0;
                            const maxForRow = remaining + rowUnits;
                            const isRowFilled = rowUnits > 0 && Boolean(row.targetPalletKey);

                            return (
                              <div
                                key={row.rowId}
                                className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-end p-2.5 rounded-lg bg-surface-secondary/50 border border-divider"
                              >
                                <div className="sm:col-span-4">
                                  <div className="flex items-center justify-between mb-1">
                                    <label className="text-[11px] font-semibold text-content-secondary">
                                      Unit Quantity {rows.length > 1 ? `#${rIdx + 1}` : ''}
                                    </label>
                                    {remaining > 0 && !row.unitsStr && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          const nextRows = rows.map((r) =>
                                            r.rowId === row.rowId ? { ...r, unitsStr: String(remaining) } : r
                                          );
                                          syncRowsForItem(item.palletId, item.totalUnits, nextRows);
                                        }}
                                        className="text-[10px] font-semibold text-brand-primary hover:underline cursor-pointer"
                                      >
                                        Use all ({remaining})
                                      </button>
                                    )}
                                  </div>
                                  <input
                                    type="number"
                                    min={1}
                                    max={maxForRow}
                                    value={row.unitsStr}
                                    placeholder={remaining > 0 ? `Max ${maxForRow}` : '0'}
                                    onChange={(e) => {
                                      const rawVal = e.target.value;
                                      let nextStr = rawVal;
                                      if (rawVal !== '') {
                                        const parsed = parseInt(rawVal, 10);
                                        if (isNaN(parsed) || parsed <= 0) {
                                          nextStr = '';
                                        } else if (parsed > maxForRow) {
                                          nextStr = String(maxForRow);
                                        } else {
                                          nextStr = String(parsed);
                                        }
                                      }
                                      const nextRows = rows.map((r) =>
                                        r.rowId === row.rowId ? { ...r, unitsStr: nextStr } : r
                                      );
                                      syncRowsForItem(item.palletId, item.totalUnits, nextRows);
                                    }}
                                    className="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-divider text-content-primary font-mono text-xs font-bold focus:outline-none focus:border-brand-primary"
                                  />
                                </div>

                                <div className="sm:col-span-7">
                                  <label className="block text-[11px] font-semibold text-content-secondary mb-1">
                                    Select Target Pallet (Add Units Here)
                                  </label>
                                  <select
                                    value={row.targetPalletKey}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      const nextRows = rows.map((r) =>
                                        r.rowId === row.rowId ? { ...r, targetPalletKey: val } : r
                                      );
                                      syncRowsForItem(item.palletId, item.totalUnits, nextRows);
                                    }}
                                    className="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-divider text-content-primary font-mono text-xs focus:outline-none focus:border-brand-primary cursor-pointer"
                                  >
                                    <option value="">-- Select Pallet from Selection --</option>
                                    {candidateTargets.map((t) => (
                                      <option key={t.key} value={t.key}>
                                        PLT #{t.palletNumber} ({t.currentUnits} u • {t.model} • #{t.invoiceNo})
                                      </option>
                                    ))}
                                  </select>
                                </div>

                                <div className="sm:col-span-1 flex items-center justify-end pb-1">
                                  {isRowFilled ? (
                                    <span title="Units & pallet selected">
                                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                                    </span>
                                  ) : rows.length > 1 ? (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const nextRows = rows.filter((r) => r.rowId !== row.rowId);
                                        syncRowsForItem(item.palletId, item.totalUnits, nextRows);
                                      }}
                                      className="p-1 rounded text-content-muted hover:text-rose-600 cursor-pointer"
                                      title="Remove split row"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  ) : null}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Completed / Added Summary with Green Tick */}
                      {activeRows.some((r) => (parseInt(r.unitsStr, 10) || 0) > 0 && Boolean(r.targetPalletKey)) && (
                        <div className={`rounded-lg border p-2.5 space-y-1.5 ${
                          isComplete
                            ? 'bg-emerald-50 border-emerald-200'
                            : 'bg-surface-secondary border-divider'
                        }`}>
                          <div className="text-[11px] font-semibold text-content-secondary flex items-center justify-between">
                            <span>Units Added to Pallet(s):</span>
                            {isComplete && (
                              <span className="inline-flex items-center space-x-1 text-emerald-700 font-bold">
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                                <span>All {item.totalUnits} units allocated</span>
                              </span>
                            )}
                          </div>
                          {activeRows.map((r) => {
                            const u = parseInt(r.unitsStr, 10) || 0;
                            const tgt = targetByKey.get(r.targetPalletKey);
                            if (u <= 0 || !tgt) return null;
                            return (
                              <div key={`${r.rowId}_summary`} className="flex items-center space-x-2 text-xs font-mono text-emerald-800">
                                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                                <span>
                                  <strong>+{u} Units</strong> added to <strong>PLT #{tgt.palletNumber}</strong>{' '}
                                  <span className="text-content-secondary">(Inv #{tgt.invoiceNo} • New total: {tgt.currentUnits + u} Units)</span>
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Footer */}
              <div className="p-4 border-t border-divider bg-surface flex flex-wrap items-center justify-between gap-2 shrink-0">
                <span className="text-xs text-content-secondary">
                  {allItemsReady ? (
                    <span className="inline-flex items-center space-x-1.5 text-emerald-700 font-semibold">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                      <span>All loose units assigned &mdash; ready to move to Dispatch Tool.</span>
                    </span>
                  ) : candidateTargets.length === 0 ? (
                    <span>No regular target pallets found for this customer.</span>
                  ) : (
                    <span>Allocate all remaining loose unit(s) into target pallet(s) above to continue.</span>
                  )}
                </span>

                <div className="flex items-center space-x-2">
                  <button
                    type="button"
                    onClick={() => setLooseStockPrompt(null)}
                    className="px-3.5 py-2 rounded-lg border border-divider bg-surface hover:bg-surface-secondary text-content-secondary text-xs font-semibold cursor-pointer transition-colors"
                  >
                    Cancel
                  </button>
                  {candidateTargets.length === 0 ? (
                    <button
                      type="button"
                      onClick={() => {
                        const shipment = buildShipmentFromInventoryInvoices(selections, palletUnitMap);
                        setLooseStockPrompt(null);
                        dispatchShipmentToWorkspace(shipment);
                      }}
                      className="px-4 py-2 rounded-lg bg-brand-primary hover:bg-brand-primary-hover text-white text-xs font-semibold flex items-center space-x-1.5 shadow-sm cursor-pointer transition-colors"
                    >
                      <span>Open Dispatch Tool As-Is</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={!allItemsReady}
                      onClick={handleConfirmLooseAllocations}
                      className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 disabled:text-slate-500 disabled:cursor-not-allowed text-white text-xs font-semibold flex items-center space-x-1.5 shadow-sm cursor-pointer transition-colors"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Move to Dispatch Tool</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {duplicatePlanPrompt && (() => {
        const { match } = duplicatePlanPrompt;
        const { plan, matchedPalletCount, matchedPalletNumbers, matchedInvoices } = match;
        const previewPallets = matchedPalletNumbers.slice(0, 6).join(', ');
        const extraPallets = matchedPalletNumbers.length > 6 ? ` (+${matchedPalletNumbers.length - 6} more)` : '';
        return (
          <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in font-sans">
            <div className="bg-surface border border-divider rounded-2xl max-w-lg w-full shadow-2xl overflow-hidden">
              <div className="p-4 sm:p-5 border-b border-divider flex items-start justify-between gap-3 bg-surface">
                <div className="flex items-start space-x-3">
                  <div className="w-10 h-10 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center shrink-0">
                    <AlertTriangle className="w-5 h-5 text-amber-600" />
                  </div>
                  <div>
                    <h3 className="text-sm sm:text-base font-bold text-content-primary">
                      Already Exists Inside Dispatch Tool
                    </h3>
                    <p className="text-xs text-content-secondary mt-0.5">
                      Selected pallets/invoice are already saved in a Dispatch Tool plan.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setDuplicatePlanPrompt(null)}
                  className="p-1.5 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-4 sm:p-5 space-y-3 text-xs">
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 space-y-1.5">
                  <div className="font-bold text-content-primary">
                    Saved Plan: {plan.title}
                  </div>
                  {plan.customer && (
                    <div className="text-content-secondary">
                      Customer: <span className="font-medium text-content-primary">{plan.customer}</span>
                    </div>
                  )}
                  {matchedInvoices.length > 0 && (
                    <div className="text-content-secondary">
                      Invoice(s): <span className="font-mono font-semibold text-content-primary">{matchedInvoices.join(', ')}</span>
                    </div>
                  )}
                  {matchedPalletCount > 0 && (
                    <div className="text-content-secondary">
                      Matching Pallets ({matchedPalletCount}):{' '}
                      <span className="font-mono font-semibold text-content-primary">
                        {previewPallets}{extraPallets}
                      </span>
                    </div>
                  )}
                </div>
                <p className="text-content-secondary leading-relaxed">
                  To avoid duplicating pallets inside saved container plans, please reload this plan directly from the Dispatch Tool.
                </p>
              </div>

              <div className="p-4 border-t border-divider bg-surface-secondary/40 flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setDuplicatePlanPrompt(null)}
                  className="px-3.5 py-2 rounded-lg border border-divider bg-surface hover:bg-surface-secondary text-content-secondary text-xs font-semibold cursor-pointer transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDuplicatePlanPrompt(null);
                    if (onLoadSavedPlanIntoWorkspace) {
                      onLoadSavedPlanIntoWorkspace(plan);
                    } else {
                      onLoadShipmentIntoWorkspace(plan.shipmentJson);
                      onNavigateToWorkspace();
                    }
                    showToast(`Reloaded "${plan.title}" from Dispatch Tool.`);
                  }}
                  className="px-4 py-2 rounded-lg bg-brand-primary hover:bg-brand-primary-hover text-white text-xs font-semibold flex items-center space-x-1.5 shadow-sm cursor-pointer transition-colors"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Reload from Dispatch Tool</span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {undoDispatchConfirmPrompt && (() => {
        const { act, preview, recombineFloorStock } = undoDispatchConfirmPrompt;
        return (
          <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in font-sans">
            <div className="bg-surface border border-divider rounded-2xl max-w-2xl w-full shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
              <div className="p-4 sm:p-5 border-b border-divider flex items-start justify-between gap-3 bg-surface shrink-0">
                <div className="flex items-start space-x-3">
                  <div className="w-10 h-10 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center shrink-0">
                    <RotateCcw className="w-5 h-5 text-amber-600" />
                  </div>
                  <div>
                    <h3 className="text-sm sm:text-base font-bold text-content-primary">
                      Undo Dispatch &amp; Restore Container Stock
                    </h3>
                    <p className="text-xs text-content-secondary mt-0.5">
                      Undoing this dispatch will undo the dispatch for the following pallets in the following invoices:
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setUndoDispatchConfirmPrompt(null)}
                  className="p-1.5 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-4 sm:p-5 overflow-y-auto space-y-3 text-xs">
                {preview.containerNos.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-content-secondary">Container(s):</span>
                    {preview.containerNos.map((c) => (
                      <span
                        key={c}
                        className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 font-mono font-bold"
                      >
                        {c}
                      </span>
                    ))}
                  </div>
                )}

                <div className="border border-divider rounded-xl overflow-hidden">
                  <table className="w-full text-left border-collapse">
                    <thead className="bg-surface-secondary text-[11px] font-bold text-content-secondary uppercase">
                      <tr className="border-b border-divider">
                        <th className="py-2 px-3">Invoice No.</th>
                        <th className="py-2 px-3">Pallets Restored</th>
                        <th className="py-2 px-3 text-right">Qty</th>
                        <th className="py-2 px-3 text-right">Units</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-divider">
                      {preview.items.map((item) => (
                        <tr key={item.entryId} className="bg-surface">
                          <td className="py-2.5 px-3 font-mono font-bold text-brand-primary whitespace-nowrap">
                            #{item.customInvoiceNo}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-content-primary">
                            {item.palletNumbers.length > 0 ? item.palletNumbers.join(', ') : `${item.palletCount} pallet(s)`}
                          </td>
                          <td className="py-2.5 px-3 text-right font-semibold whitespace-nowrap">
                            {item.palletCount} Plt
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap">
                            {item.unitCount.toLocaleString()} u
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot className="bg-surface-secondary/60 border-t border-divider font-bold">
                      <tr>
                        <td className="py-2 px-3" colSpan={2}>
                          Total ({preview.items.length} {preview.items.length === 1 ? 'Invoice' : 'Invoices'})
                        </td>
                        <td className="py-2 px-3 text-right">{preview.totalPallets} Plt</td>
                        <td className="py-2 px-3 text-right font-mono">{preview.totalUnits.toLocaleString()} u</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>

                <p className="text-[11px] text-content-secondary">
                  All listed pallets will return to active warehouse floor stock (`IN_WAREHOUSE`) and their container details will be cleared.
                </p>
              </div>

              <div className="p-4 border-t border-divider bg-surface-secondary/40 flex items-center justify-end gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setUndoDispatchConfirmPrompt(null)}
                  className="px-3.5 py-2 rounded-lg border border-divider bg-surface hover:bg-surface-secondary text-content-secondary text-xs font-semibold cursor-pointer transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setUndoDispatchConfirmPrompt(null);
                    executeUndoDispatch(act, recombineFloorStock, preview);
                  }}
                  className="px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold flex items-center space-x-1.5 shadow-sm cursor-pointer transition-colors"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>OK — Undo Dispatch</span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {showManualInwardModal && (
        <ManualInwardModal
          key={`${editingInwardEntry?.id || 'new'}_${shortfallTargetInvoiceNo || ''}`}
          isOpen={showManualInwardModal}
          onClose={() => {
            setShowManualInwardModal(false);
            setEditingInwardEntry(null);
            setShortfallTargetInvoiceNo(undefined);
          }}
          editingEntry={editingInwardEntry}
          initialShortfallInvoiceNo={shortfallTargetInvoiceNo}
          onSuccess={(newEntry) => {
            reloadEntries();
            showToast(
              editingInwardEntry
                ? `Inward updated: #${newEntry.customInvoiceNo} (${newEntry.actualReceivedPallets} Plts, ${newEntry.actualReceivedBatteries} Units)`
                : `Inward recorded: #${newEntry.customInvoiceNo} (${newEntry.actualReceivedPallets} Plts, ${newEntry.actualReceivedBatteries} Units)`
            );
            setEditingInwardEntry(null);
            setShortfallTargetInvoiceNo(undefined);
          }}
        />
      )}
    </div>
  );
}
