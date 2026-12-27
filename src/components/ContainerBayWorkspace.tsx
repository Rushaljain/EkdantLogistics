import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  Boxes,
  Plus,
  Trash2,
  Scale,
  Edit2,
  X,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Layers,
  GripVertical,
  FileSpreadsheet,
  Download,
  Scissors,
  Undo2,
  Package,
  CheckCircle2,
  Save,
  AlertTriangle,
  FileText,
  Search,
  FolderOpen,
  Clock,
  Check
} from 'lucide-react';
import * as XLSX from 'xlsx';
import type {
  CFSLedgerEntry,
  ExtractedShipmentJSON,
  ExtractedPallet,
  ContainerType,
  ContainerAllocation,
  MergedTransfer,
  FloorStockItem
} from '../types/index.ts';
import { CONTAINER_SPECS } from '../types/index.ts';
import {
  normalizeShippingMarksWithPalletRanges
} from '../utils/manifestKeywordReference.ts';
import { toExactWeight, getFloorStockItems, recordMovementLog, formatToDDMMYYYY, syncStage2FieldsToLedger } from '../utils/inventoryStore.ts';
import { saveDocumentToVault } from '../utils/documentVault.ts';
import {
  formatPairedShippingBillsForDoc,
  groupPalletsByInvoice,
  isContainerItemSpecsReady,
  mergeReadyInvoicesIntoShipment,
  allocatePalletsInvoiceFirst,
  resolvePalletInvoiceNumber,
  resolveLedgerPalletIdsForWorkspacePallets,
  parseShippingBillPairs,
  serializeShippingBillPairs,
  getSavedContainerPlans,
  upsertSavedContainerPlan,
  deleteSavedContainerPlan,
  hydrateSavedContainerPlansFromCloud,
  SAVED_PLANS_UPDATED_EVENT,
  type SavedContainerPlan
} from '../utils/containerPlanHelpers.ts';
import { DateInput } from './DateInput.tsx';
import { ShippingBillPairsEditor } from './ShippingBillPairsEditor.tsx';
import { PullReadyInvoiceModal } from './PullReadyInvoiceModal.tsx';
import { SavedContainerPlansModal } from './SavedContainerPlansModal.tsx';
import { ShippingLineSelect } from './ShippingLineSelect.tsx';

export interface ContainerItem {
  id: string;
  label: string;
  containerNumber: string;
  sealNumber: string;
  containerType: ContainerType;
  tareWeightKg: number;
  bookingNumber?: string;
  shippingBillEntries?: Array<{ number: string; date: string; invoiceNo?: string }>;
  palletIndices?: number[];
}

const GP_SPECS = CONTAINER_SPECS['20GP'];

function createEmptyBaySlots(length = GP_SPECS.maxPallets): (string | null)[] {
  return Array(length).fill(null);
}

interface ContainerBayWorkspaceProps {
  shipmentJson: ExtractedShipmentJSON;
  onUpdateShipment: (updated: ExtractedShipmentJSON) => void;
  onSwitchTab?: (tab: 'dg_manifest' | 'bl_manifest' | 'container_bay') => void;
  registerSyncHandler?: (handler: () => void) => void;
  highlightMissingSpecs?: boolean;
  onClearMissingSpecsHighlight?: () => void;
  dgCustomOverrides?: Record<string, string>;
  blCustomOverrides?: Record<string, string>;
  selectedDgFormatId?: string;
  selectedBlFormatId?: string;
  onRestoreDgBlState?: (state: {
    dgCustomOverrides?: Record<string, string>;
    blCustomOverrides?: Record<string, string>;
    selectedDgFormatId?: string;
    selectedBlFormatId?: string;
  }) => void;
}

function formatLoosePalletNumber(baseNum: string): string {
  return `${baseNum}_loose_${Date.now().toString().slice(-4)}`;
}

function getTodayFormattedDDMMYYYY(): string {
  return formatToDDMMYYYY(new Date());
}

export function ContainerBayWorkspace({
  shipmentJson,
  onUpdateShipment,
  onSwitchTab: _onSwitchTab,
  registerSyncHandler,
  highlightMissingSpecs = false,
  onClearMissingSpecsHighlight,
  dgCustomOverrides,
  blCustomOverrides,
  selectedDgFormatId,
  selectedBlFormatId,
  onRestoreDgBlState
}: ContainerBayWorkspaceProps): React.JSX.Element {
  // Hard-locked 20' GP container type and default tare
  const initialPallets: ExtractedPallet[] = useMemo(() => {
    return (shipmentJson.pallets || []).map((p) => {
      const pBrand = (p.brand || shipmentJson.brandName || '').trim();
      const pInv = (
        p.invoiceNumber ||
        (shipmentJson.invoiceNumbers && shipmentJson.invoiceNumbers.length === 1 ? shipmentJson.invoiceNumbers[0] : undefined) ||
        (shipmentJson.invoiceNumbers && shipmentJson.invoiceNumbers.length > 1 && p.sourceFile
          ? shipmentJson.invoiceNumbers.find((inv) => p.sourceFile?.toLowerCase().includes(inv.toLowerCase()))
          : undefined) ||
        ''
      ).trim();
      return {
        ...p,
        brand: pBrand || undefined,
        invoiceNumber: pInv || undefined
      };
    });
  }, [shipmentJson.pallets, shipmentJson.brandName, shipmentJson.invoiceNumbers]);

  const sanitizeRef = (val?: string): string => {
    if (!val) return '';
    const s = val.trim();
    if (/^CONT-|^SL-|^SEAL-|^BKG-\d+$/i.test(s)) return '';
    return s;
  };

  // Clean-slate manual container initialization:
  // Only load explicit containers from saved plans / dispatched shipments; newly staged stock starts with 0 containers.
  const initialContainers: ContainerItem[] = useMemo(() => {
    if (shipmentJson.containers && shipmentJson.containers.length > 0) {
      const anyContHasSb = shipmentJson.containers.some(
        (c) => Array.isArray(c.shippingBillEntries) && c.shippingBillEntries.length > 0
      );
      const fallbackSbs = !anyContHasSb && (shipmentJson.shippingBillNumbers || (shipmentJson.shippingBillEntries && shipmentJson.shippingBillEntries.length > 0))
        ? parseShippingBillPairs(shipmentJson.shippingBillNumbers, shipmentJson.shippingBillDate || '', shipmentJson.shippingBillEntries)
        : undefined;
      return shipmentJson.containers.map((c, idx) => ({
        id: c.id || `container-${idx + 1}`,
        label: c.label || `Container ${idx + 1}`,
        containerNumber: sanitizeRef(c.containerNumber),
        sealNumber: sanitizeRef(c.sealNumber),
        containerType: '20GP' as ContainerType,
        tareWeightKg: c.tareWeightKg || 0,
        bookingNumber: sanitizeRef(c.bookingNumber || shipmentJson.bookingNumber),
        shippingBillEntries: c.shippingBillEntries && c.shippingBillEntries.length > 0
          ? c.shippingBillEntries
          : (idx === 0 ? fallbackSbs : undefined),
        palletIndices: c.palletIndices || []
      }));
    }
    return [];
  }, [
    shipmentJson.containers,
    shipmentJson.bookingNumber,
    shipmentJson.shippingBillNumbers,
    shipmentJson.shippingBillDate,
    shipmentJson.shippingBillEntries
  ]);

  // Multi-Container State
  const [containers, setContainers] = useState<ContainerItem[]>(() => initialContainers);
  const [activeContainerId, setActiveContainerId] = useState<string>(() => initialContainers[0]?.id || '');
  const hasActiveContainer = containers.length > 0;

  // Active Container and its specs (Locked to 20' GP)
  const activeContainer = containers.find((c) => c.id === activeContainerId) || containers[0] || {
    id: '',
    label: 'No Container',
    containerNumber: '',
    sealNumber: '',
    containerType: '20GP' as ContainerType,
    tareWeightKg: 0
  };
  const specs = CONTAINER_SPECS['20GP'];

  // Update active container fields
  const updateActiveContainer = (partial: Partial<ContainerItem>) => {
    if (!hasActiveContainer || !activeContainer.id) return;
    setContainers((prev) =>
      prev.map((c) => (c.id === activeContainer.id ? { ...c, ...partial } : c))
    );
  };

  // General shipment transport & customs states
  const [carrierName, setCarrierName] = useState<string>(shipmentJson.carrierName || '');
  const [vesselName, setVesselName] = useState<string>(shipmentJson.vesselName || '');
  const [voyageNumber, setVoyageNumber] = useState<string>(shipmentJson.voyageNumber || '');
  const [bookingNumber, setBookingNumber] = useState<string>(sanitizeRef(shipmentJson.bookingNumber));
  const [shippingBillNumbers, setShippingBillNumbers] = useState<string>(shipmentJson.shippingBillNumbers || '');
  const [shippingBillDate, setShippingBillDate] = useState<string>(
    shipmentJson.shippingBillDate || ''
  );
  const [shippingBillEntries, setShippingBillEntries] = useState<Array<{ number: string; date: string; invoiceNo?: string }>>(() => {
    const firstCont = initialContainers[0];
    if (firstCont?.shippingBillEntries && firstCont.shippingBillEntries.length > 0) {
      return firstCont.shippingBillEntries;
    }
    return parseShippingBillPairs(
      shipmentJson.shippingBillNumbers,
      shipmentJson.shippingBillDate || '',
      shipmentJson.shippingBillEntries
    );
  });

  const selectActiveContainer = (nextId: string, overrideContainers?: ContainerItem[]) => {
    const sourceList = overrideContainers || containers;
    const syncedList = activeContainerId
      ? sourceList.map((c) =>
          c.id === activeContainerId ? { ...c, shippingBillEntries } : c
        )
      : sourceList;
    if (!overrideContainers && activeContainerId && nextId !== activeContainerId) {
      setContainers(syncedList);
    }
    const targetCont = syncedList.find((c) => c.id === nextId);
    const nextPairs =
      targetCont?.shippingBillEntries && targetCont.shippingBillEntries.length > 0
        ? targetCont.shippingBillEntries
        : [{ number: '', date: '' }];
    const serialized = serializeShippingBillPairs(nextPairs);
    setShippingBillEntries(serialized.shippingBillEntries);
    setShippingBillNumbers(serialized.shippingBillNumbers);
    setShippingBillDate(serialized.shippingBillDate);
    setActiveContainerId(nextId);
  };
  const [stuffingDate, setStuffingDate] = useState<string>(
    shipmentJson.stuffingDate || getTodayFormattedDDMMYYYY()
  );
  const [portGateInDate, setPortGateInDate] = useState<string>(shipmentJson.portGateInDate || '');

  // Pallet allocation state: maps palletId / palletNumber -> containerId (or undefined if unallocated)
  const [pallets, setPallets] = useState<ExtractedPallet[]>(() =>
    initialPallets.map((p, idx) => ({
      ...p,
      id: p.id || `plt_${p.palletNumber}_${idx}`
    }))
  );
  const [palletAllocationMap, setPalletAllocationMap] = useState<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    const prepared = initialPallets.map((p, idx) => ({
      ...p,
      id: p.id || `plt_${p.palletNumber}_${idx}`
    }));

    initialContainers.forEach((cont) => {
      if (cont.palletIndices && cont.palletIndices.length > 0) {
        cont.palletIndices.forEach((pIdx) => {
          const p = prepared[pIdx];
          if (p) {
            map[p.palletNumber] = cont.id;
          }
        });
      }
    });

    return map;
  });

  // Explicit slot order per container: containerId -> array of (palletId | null) of size specs.maxPallets
  const [containerSlotMap, setContainerSlotMap] = useState<Record<string, (string | null)[]>>(() => {
    const initialSlotState: Record<string, (string | null)[]> = {};
    const prepared = initialPallets.map((p, idx) => ({
      ...p,
      id: p.id || `plt_${p.palletNumber}_${idx}`
    }));

    initialContainers.forEach((cont) => {
      const slots = createEmptyBaySlots(GP_SPECS.maxPallets);
      let slotIdx = 0;
      if (cont.palletIndices && cont.palletIndices.length > 0) {
        cont.palletIndices.forEach((pIdx) => {
          const p = prepared[pIdx];
          if (p && slotIdx < GP_SPECS.maxPallets) {
            slots[slotIdx++] = p.id!;
          }
        });
      }
      initialSlotState[cont.id] = slots;
    });

    return initialSlotState;
  });

  const [savedPlanSignature, setSavedPlanSignature] = useState<string | null>(null);
  const [showAddMenu, setShowAddMenu] = useState<boolean>(false);

  // Invoice-grouped picker, multi-select staging, Pull Ready Invoice & Saved Container Plans state
  const [cargoSearchQuery, setCargoSearchQuery] = useState<string>('');
  const [collapsedInvoices, setCollapsedInvoices] = useState<Set<string>>(() => new Set());
  const [selectedPalletKeys, setSelectedPalletKeys] = useState<Set<string>>(() => new Set());
  const [showPullInvoiceModal, setShowPullInvoiceModal] = useState<boolean>(false);
  const [showSavedPlansModal, setShowSavedPlansModal] = useState<boolean>(false);
  const [savedPlans, setSavedPlans] = useState<SavedContainerPlan[]>(() => getSavedContainerPlans());
  const [activeSavedPlanId, setActiveSavedPlanId] = useState<string>(() => {
    const primaryInv = (shipmentJson.invoiceNumbers?.[0] || '').trim().toUpperCase();
    const existingMatch = getSavedContainerPlans().find((p) =>
      primaryInv && (p.shipmentJson.invoiceNumbers || []).some((inv) => inv.trim().toUpperCase() === primaryInv)
    );
    return existingMatch?.id || `plan_${Date.now()}`;
  });
  const [planNotice, setPlanNotice] = useState<{ text: string; tone: 'info' | 'warning' } | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const leftCargoRef = useRef<HTMLDivElement | null>(null);
  const bayGridRef = useRef<HTMLDivElement | null>(null);
  const specsSectionRef = useRef<HTMLDivElement | null>(null);

  const showPlanNotice = (text: string, tone: 'info' | 'warning' = 'info', durationMs = 4000) => {
    setPlanNotice({ text, tone });
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setPlanNotice(null), durationMs);
  };

  // Pallet Add / Edit modal state
  const [editingPalletIndex, setEditingPalletIndex] = useState<number | null>(null);
  const [palletForm, setPalletForm] = useState<{
    palletNumber: string;
    modelCode: string;
    brand: string;
    invoiceNumber: string;
    boxCount: number;
    grossWeightKg: number;
    netWeightKg: number;
  }>({
    palletNumber: '',
    modelCode: '',
    brand: '',
    invoiceNumber: '',
    boxCount: 0,
    grossWeightKg: 0,
    netWeightKg: 0
  });
  const [showPalletForm, setShowPalletForm] = useState<boolean>(false);

  // Container Add modal state
  const [showContainerForm, setShowContainerForm] = useState<boolean>(false);
  const [containerForm, setContainerForm] = useState<{
    containerNumber: string;
    sealNumber: string;
    containerType: ContainerType;
    tareWeightKg: number;
  }>({
    containerNumber: '',
    sealNumber: '',
    containerType: '20GP',
    tareWeightKg: 0
  });

  // Floor Stock Picker State
  const [showFloorStockPicker, setShowFloorStockPicker] = useState<boolean>(false);
  const floorStockWarehouseItems = useMemo(
    () => (showFloorStockPicker ? getFloorStockItems() : []),
    [showFloorStockPicker]
  );

  const handleAddFloorStockToContainer = (item: FloorStockItem) => {
    const baseNum = String(item.palletNumber).replace(/^PLT\s*#?/i, '');
    const palletNum = pallets.some((p) => String(p.palletNumber) === baseNum)
      ? formatLoosePalletNumber(baseNum)
      : baseNum;

    const newPallet: ExtractedPallet = {
      id: item.id,
      palletNumber: palletNum,
      parentPalletNumber: item.parentPalletNumber || baseNum,
      isSplitPiece: true,
      modelCode: item.model || 'STANDARD',
      brand: item.brand || undefined,
      invoiceNumber: item.invoiceNo || undefined,
      boxCount: item.looseUnits,
      grossWeightKg: item.grossWeightKg || 0,
      netWeightKg: item.netWeightKg || 0,
      sourceFile: `CFS_FLOOR_STOCK_INV_${item.invoiceNo}`
    };

    const nextPallets = [...pallets, newPallet];
    setPallets(nextPallets);
    setPalletAllocationMap((prev) => ({
      ...prev,
      [palletNum]: activeContainer.id
    }));

    const nextInvoiceNumbers = Array.from(new Set([...(shipmentJson.invoiceNumbers || []), item.invoiceNo]));
    onUpdateShipment({
      ...shipmentJson,
      invoiceNumbers: nextInvoiceNumbers,
      pallets: nextPallets.map((p) => ({
        palletNumber: String(p.palletNumber),
        modelCode: p.modelCode,
        brand: p.brand || '',
        boxCount: p.boxCount,
        grossWeightKg: p.grossWeightKg || 0,
        netWeightKg: p.netWeightKg || 0,
        sourceFile: p.sourceFile || 'CFS_WAREHOUSE'
      }))
    });

    recordMovementLog({
      sourceLedgerId: item.entryId,
      receivedDate: item.landedDate || getTodayFormattedDDMMYYYY(),
      status: 'IN_STOCK',
      direction: 'STOCK_OUT',
      customer: item.customer,
      customInvoiceNo: item.invoiceNo,
      modelDescription: 'Floor Stock Staged',
      pallets: 0,
      batteries: item.looseUnits,
      grossWeightKg: item.grossWeightKg || 0,
      containerNo: activeContainer.containerNumber,
      sealNo: activeContainer.sealNumber,
      remainingBalancePallets: 0,
      remainingBalanceBatteries: 0,
      remarks: `Floor Stock Staged: ${item.looseUnits} loose units from PLT #${item.parentPalletNumber || item.palletNumber} staged into Container ${activeContainer.containerNumber || 'Active Container'}`
    });

    setShowFloorStockPicker(false);
  };

  // Split / Move Units State
  const [splitMoveState, setSplitMoveState] = useState<{
    isOpen: boolean;
    sourcePallet: ExtractedPallet | null;
    unitsToMove: number;
    destinationMode: 'SEPARATE_SPLIT' | 'TOP_UP_MERGE';
    targetContainerId: string;
    targetPalletId: string;
    errorMessage?: string;
  }>({
    isOpen: false,
    sourcePallet: null,
    unitsToMove: 1,
    destinationMode: 'SEPARATE_SPLIT',
    targetContainerId: activeContainer.id,
    targetPalletId: '',
    errorMessage: ''
  });

  const handleOpenSplitMove = (pallet: ExtractedPallet) => {
    const otherPallets = pallets.filter((p) => (p.id || p.palletNumber) !== (pallet.id || pallet.palletNumber));
    setSplitMoveState({
      isOpen: true,
      sourcePallet: pallet,
      unitsToMove: Math.max(1, Math.min(Math.floor((pallet.boxCount || 0) / 2) || 1, Math.max(1, (pallet.boxCount || 1) - 1))),
      destinationMode: 'SEPARATE_SPLIT',
      targetContainerId: activeContainer.id,
      targetPalletId: otherPallets[0]?.id || otherPallets[0]?.palletNumber || '',
      errorMessage: ''
    });
  };

  const getNextContainerNum = (list: ContainerItem[]): number => {
    const maxExisting = list.reduce((max, c) => {
      const m = c.id.match(/(\d+)$/);
      return Math.max(max, m ? Number(m[1]) : 0);
    }, list.length);
    return maxExisting + 1;
  };

  const handleExecuteSplitMove = () => {
    if (!splitMoveState.sourcePallet) return;
    const source = splitMoveState.sourcePallet;
    const sourceKey = source.id || source.palletNumber;
    const units = splitMoveState.unitsToMove;

    if (units <= 0 || units >= source.boxCount) {
      setSplitMoveState((prev) => ({
        ...prev,
        errorMessage: `Units to move must be between 1 and ${Math.max(1, source.boxCount - 1)}.`
      }));
      return;
    }

    const origGross = source.grossWeightKg || 0;
    const origNet = source.netWeightKg || 0;
    const deltaGross = toExactWeight((origGross / source.boxCount) * units);
    const deltaNet = toExactWeight((origNet / source.boxCount) * units);

    if (splitMoveState.destinationMode === 'SEPARATE_SPLIT') {
      const baseNum = String(source.parentPalletNumber || source.palletNumber)
        .replace(/-S\d+$/i, '')
        .replace(/-[A-Z]$/i, '');
      const existingSplits = pallets.filter((p) => {
        const pBase = String(p.parentPalletNumber || p.palletNumber)
          .replace(/-S\d+$/i, '')
          .replace(/-[A-Z]$/i, '');
        return pBase === baseNum && p.isSplitPiece;
      });
      const splitSuffix = `-S${existingSplits.length + 1}`;
      const splitPalletNum = `${baseNum}${splitSuffix}`;
      const newSplitId = `plt_${splitPalletNum}_${Date.now()}`;

      const remainingGross = toExactWeight(origGross - deltaGross);
      const remainingNet = toExactWeight(origNet - deltaNet);

      const updatedSource: ExtractedPallet = {
        ...source,
        parentPalletNumber: baseNum,
        isSplitPiece: true,
        boxCount: source.boxCount - units,
        grossWeightKg: remainingGross,
        netWeightKg: remainingNet
      };

      let targetContId = splitMoveState.targetContainerId;
      if (targetContId === '+new') {
        const nextContNum = getNextContainerNum(containers);
        targetContId = `container-${nextContNum}`;
        const newCont: ContainerItem = {
          id: targetContId,
          label: `Container ${nextContNum}`,
          containerNumber: '',
          sealNumber: '',
          containerType: '20GP',
          tareWeightKg: 0,
          bookingNumber
        };
        setContainers((prev) => [...prev, newCont]);
      }

      const newSplitPallet: ExtractedPallet = {
        id: newSplitId,
        palletNumber: splitPalletNum,
        parentPalletNumber: baseNum,
        isSplitPiece: true,
        modelCode: source.modelCode,
        brand: source.brand,
        invoiceNumber: source.invoiceNumber,
        boxCount: units,
        grossWeightKg: deltaGross,
        netWeightKg: deltaNet,
        sourceFile: source.sourceFile || 'CFS_SPLIT'
      };

      setPallets((prev) => {
        const idx = prev.findIndex((p) => (p.id || p.palletNumber) === sourceKey);
        const next = [...prev];
        if (idx !== -1) {
          next[idx] = updatedSource;
          next.splice(idx + 1, 0, newSplitPallet);
        } else {
          next.push(newSplitPallet);
        }
        return next;
      });

      setPalletAllocationMap((prev) => ({
        ...prev,
        [newSplitId]: targetContId,
        [splitPalletNum]: targetContId
      }));

      setContainerSlotMap((prev) => {
        const next = { ...prev };
        const slots = [...(next[targetContId] || createEmptyBaySlots(specs.maxPallets))];
        while (slots.length < specs.maxPallets) slots.push(null);
        const emptyIdx = slots.indexOf(null);
        if (emptyIdx !== -1) {
          slots[emptyIdx] = newSplitId;
          next[targetContId] = slots;
        }
        return next;
      });
    } else {
      const targetKey = splitMoveState.targetPalletId;
      const target = pallets.find((p) => (p.id || p.palletNumber) === targetKey);
      if (!target) {
        setSplitMoveState((prev) => ({
          ...prev,
          errorMessage: 'Please select a valid target pallet to top-up.'
        }));
        return;
      }

      const remainingGross = toExactWeight(origGross - deltaGross);
      const remainingNet = toExactWeight(origNet - deltaNet);

      const updatedSource: ExtractedPallet = {
        ...source,
        boxCount: source.boxCount - units,
        grossWeightKg: remainingGross,
        netWeightKg: remainingNet
      };

      const transferRecord: MergedTransfer = {
        fromPalletId: source.id || source.palletNumber,
        fromPalletNumber: source.palletNumber,
        units,
        grossWeightKg: deltaGross,
        netWeightKg: deltaNet
      };

      const updatedTarget: ExtractedPallet = {
        ...target,
        boxCount: target.boxCount + units,
        grossWeightKg: toExactWeight((target.grossWeightKg || 0) + deltaGross),
        netWeightKg: toExactWeight((target.netWeightKg || 0) + deltaNet),
        mergedTransfers: [...(target.mergedTransfers || []), transferRecord]
      };

      setPallets((prev) => {
        return prev.map((p) => {
          const pk = p.id || p.palletNumber;
          if (pk === sourceKey) return updatedSource;
          if (pk === targetKey) return updatedTarget;
          return p;
        });
      });
    }

    setSplitMoveState({
      isOpen: false,
      sourcePallet: null,
      unitsToMove: 1,
      destinationMode: 'SEPARATE_SPLIT',
      targetContainerId: activeContainer.id,
      targetPalletId: ''
    });
  };

  const handleUndoMergeTransfer = (targetPallet: ExtractedPallet, transferIndex: number) => {
    const transfer = targetPallet.mergedTransfers?.[transferIndex];
    if (!transfer) return;

    const sourcePallet = pallets.find(
      (p) => (p.id || p.palletNumber) === transfer.fromPalletId || p.palletNumber === transfer.fromPalletNumber
    );

    const updatedMergedTransfers = [...(targetPallet.mergedTransfers || [])];
    updatedMergedTransfers.splice(transferIndex, 1);

    const updatedTarget: ExtractedPallet = {
      ...targetPallet,
      boxCount: targetPallet.boxCount - transfer.units,
      grossWeightKg: toExactWeight((targetPallet.grossWeightKg || 0) - transfer.grossWeightKg),
      netWeightKg: toExactWeight((targetPallet.netWeightKg || 0) - transfer.netWeightKg),
      mergedTransfers: updatedMergedTransfers.length > 0 ? updatedMergedTransfers : undefined
    };

    setPallets((prev) => {
      return prev.map((p) => {
        const pk = p.id || p.palletNumber;
        if (pk === (targetPallet.id || targetPallet.palletNumber)) return updatedTarget;
        if (sourcePallet && pk === (sourcePallet.id || sourcePallet.palletNumber)) {
          return {
            ...p,
            boxCount: p.boxCount + transfer.units,
            grossWeightKg: toExactWeight((p.grossWeightKg || 0) + transfer.grossWeightKg),
            netWeightKg: toExactWeight((p.netWeightKg || 0) + transfer.netWeightKg)
          };
        }
        return p;
      });
    });
  };

  const buildSyncedShipment = (
    targetContainers: ContainerItem[],
    targetMap: Record<string, string>,
    targetPallets: ExtractedPallet[],
    baseShipment: ExtractedShipmentJSON = shipmentJson
  ): { updated: ExtractedShipmentJSON; mappedContainers: ContainerAllocation[]; allocatedList: ExtractedPallet[] } => {
    const activeCont = targetContainers.find((c) => c.id === activeContainerId) || targetContainers[0] || activeContainer;
    const allocatedList = targetPallets.filter((p) => Boolean(targetMap[p.palletNumber]));

    const contNums = targetContainers.map((c) => c.containerNumber.trim()).filter(Boolean);
    const sealNums = targetContainers.map((c) => c.sealNumber.trim()).filter(Boolean);
    const primaryContNum = contNums.length > 0 ? contNums.join(', ') : activeCont.containerNumber.trim();
    const primarySealNum = sealNums.length > 0 ? sealNums.join(', ') : activeCont.sealNumber.trim();

    const updatedMarks = normalizeShippingMarksWithPalletRanges(
      baseShipment.shippingMarks || '',
      allocatedList.length > 0 ? allocatedList : targetPallets
    );

    const totalAllGross = allocatedList.reduce((sum, p) => sum + (p.grossWeightKg || 0), 0);
    const totalAllNet = allocatedList.reduce((sum, p) => sum + (p.netWeightKg || 0), 0);
    const totalAllBoxes = allocatedList.reduce((sum, p) => sum + (p.boxCount || 0), 0);
    const totalAllTare = targetContainers.reduce((sum, c) => sum + (Number(c.tareWeightKg) || 0), 0);

    const mappedContainers: ContainerAllocation[] = targetContainers.map((c, cIdx) => {
      const cPallets = targetPallets.filter((p) => targetMap[p.palletNumber] === c.id);
      const palletIndices = cPallets
        .map((cp) => targetPallets.findIndex((p) => p.palletNumber === cp.palletNumber))
        .filter((idx) => idx !== -1);
      const cGross = toExactWeight(cPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0));
      const cNet = toExactWeight(cPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0));
      const cBoxes = cPallets.reduce((s, p) => s + (p.boxCount || 0), 0);
      return {
        id: c.id,
        label: c.label || `Container ${cIdx + 1}`,
        containerNumber: c.containerNumber.trim(),
        sealNumber: c.sealNumber.trim(),
        containerType: '20GP' as const,
        tareWeightKg: Number(c.tareWeightKg) || 0,
        bookingNumber: bookingNumber.trim(),
        palletIndices,
        maxPayloadKg: GP_SPECS.maxPayloadKg,
        maxPallets: GP_SPECS.maxPallets,
        pallets: cPallets as any,
        assignedPalletIds: cPallets.map((p) => p.palletNumber),
        shippingBillEntries: c.shippingBillEntries,
        totalGrossWeightKg: cGross,
        totalNetWeightKg: cNet,
        totalPackages: cBoxes,
        totalPallets: cPallets.length,
        isOverweight: cGross > GP_SPECS.maxPayloadKg,
        isOverCapacity: cPallets.length > GP_SPECS.maxPallets,
        hasDangerousGoods: false
      };
    });

    const mergedSbPairs: Array<{ number: string; date: string; invoiceNo?: string }> = [];
    const seenSbKeys = new Set<string>();
    const addSbPair = (pair: { number?: string; date?: string }) => {
      const num = (pair.number || '').trim();
      if (!num) return;
      const dt = (pair.date || '').trim();
      const key = `${num.toUpperCase()}::${dt}`;
      if (!seenSbKeys.has(key)) {
        seenSbKeys.add(key);
        mergedSbPairs.push({ number: num, date: dt });
      }
    };
    const effectiveContainersForSb = containers.map((c) =>
      c.id === activeContainerId ? { ...c, shippingBillEntries } : c
    );
    effectiveContainersForSb.forEach((c) => {
      (c.shippingBillEntries || []).forEach(addSbPair);
    });

    const resolvedTotalPallets = allocatedList.length > 0 ? allocatedList.length : targetPallets.length;
    const resolvedTotalBoxes = totalAllBoxes > 0 ? totalAllBoxes : (targetPallets.length === 0 ? 0 : baseShipment.totalBoxes);

    const updated: ExtractedShipmentJSON = {
      ...baseShipment,
      containerNumber: primaryContNum,
      sealNumber: primarySealNum,
      containerType: '20GP',
      tareWeightKg: totalAllTare > 0 ? totalAllTare : Number(activeCont.tareWeightKg) || 0,
      carrierName: carrierName.trim(),
      vesselName: vesselName.trim(),
      voyageNumber: voyageNumber.trim(),
      bookingNumber: bookingNumber.trim(),
      shippingBillNumbers: mergedSbPairs.length > 0
        ? mergedSbPairs.map((p) => p.number).join(', ')
        : shippingBillNumbers.trim(),
      shippingBillDate: mergedSbPairs.length > 0
        ? mergedSbPairs.map((p) => p.date).join(', ')
        : shippingBillDate.trim(),
      shippingBillEntries: mergedSbPairs.length > 0
        ? mergedSbPairs
        : shippingBillEntries.map((e) => ({
            number: e.number.trim(),
            date: e.date.trim(),
            ...(e.invoiceNo?.trim() ? { invoiceNo: e.invoiceNo.trim() } : {})
          })),
      stuffingDate: stuffingDate.trim(),
      portGateInDate: portGateInDate.trim(),
      totalPallets: resolvedTotalPallets,
      outerPackagingCount: resolvedTotalPallets,
      totalBoxes: resolvedTotalBoxes,
      totalPackages: resolvedTotalBoxes,
      innerPackageCount: resolvedTotalBoxes,
      grossWeightKg: totalAllGross > 0 ? toExactWeight(totalAllGross) : (targetPallets.length === 0 ? 0 : baseShipment.grossWeightKg),
      netWeightKg: totalAllNet > 0 ? toExactWeight(totalAllNet) : (targetPallets.length === 0 ? 0 : baseShipment.netWeightKg),
      shippingMarks: updatedMarks,
      pallets: targetPallets,
      containers: mappedContainers
    };

    return { updated, mappedContainers, allocatedList };
  };

  // Move a pallet to a specific container (or unallocate) with strict 25,000 kg & 34-pallet cap
  const movePalletToContainer = (palletNumber: string, targetContainerId: string | null) => {
    const nextMap = { ...palletAllocationMap };
    if (!targetContainerId) {
      delete nextMap[palletNumber];
      const matched = pallets.find((p) => p.palletNumber === palletNumber);
      if (matched?.id) delete nextMap[matched.id];
    } else {
      const targetCont = containers.find((c) => c.id === targetContainerId);
      const targetSpecs = CONTAINER_SPECS[targetCont?.containerType || '20GP'] || CONTAINER_SPECS['20GP'];
      const currentInTarget = pallets.filter((p) => nextMap[p.palletNumber] === targetContainerId && p.palletNumber !== palletNumber);
      const currentGross = currentInTarget.reduce((s, p) => s + (p.grossWeightKg || 0), 0);
      const incomingGross = pallets.find((p) => p.palletNumber === palletNumber)?.grossWeightKg || 0;
      if (currentInTarget.length >= targetSpecs.maxPallets) {
        showPlanNotice(`${targetCont?.label || 'Target container'} is already at ${targetSpecs.maxPallets}-pallet capacity.`, 'warning');
        return;
      }
      if (currentInTarget.length > 0 && currentGross + incomingGross > targetSpecs.maxPayloadKg) {
        showPlanNotice(`Cannot load #${palletNumber} into ${targetCont?.label || 'Container'} — would exceed ${targetSpecs.maxPayloadKg.toLocaleString()} kg payload cap.`, 'warning');
        return;
      }
      nextMap[palletNumber] = targetContainerId;
    }

    setPalletAllocationMap(nextMap);

    // Also update containerSlotMap
    setContainerSlotMap((prevSlots) => {
      const nextSlots = { ...prevSlots };
      // Remove pallet from all container slots first
      Object.keys(nextSlots).forEach((cId) => {
        nextSlots[cId] = (nextSlots[cId] || []).map((p) => (p === palletNumber ? null : p));
      });

      if (targetContainerId) {
        const targetCont = containers.find((c) => c.id === targetContainerId);
        const tSpecs = CONTAINER_SPECS[targetCont?.containerType || '20GP'] || GP_SPECS;
        const slots = [...(nextSlots[targetContainerId] || createEmptyBaySlots(tSpecs.maxPallets))];
        while (slots.length < tSpecs.maxPallets) slots.push(null);
        const emptyIdx = slots.indexOf(null);
        if (emptyIdx !== -1) {
          slots[emptyIdx] = palletNumber;
          nextSlots[targetContainerId] = slots;
        }
      }
      return nextSlots;
    });

    const { updated } = buildSyncedShipment(containers, nextMap, pallets);
    onUpdateShipment(updated);
  };

  // Place or swap a pallet directly onto a specific slot in the active container
  const handleDropOnSlot = (targetSlotIdx: number, pNum: string) => {
    if (!hasActiveContainer || !activeContainer.id || !pNum || targetSlotIdx < 0 || targetSlotIdx >= specs.maxPallets) return;
    const targetContId = activeContainer.id;

    const isAlreadyInActive = palletAllocationMap[pNum] === targetContId;
    if (!isAlreadyInActive) {
      const currentInActive = pallets.filter((p) => palletAllocationMap[p.palletNumber] === targetContId);
      const currentGross = currentInActive.reduce((s, p) => s + (p.grossWeightKg || 0), 0);
      const incomingGross = pallets.find((p) => p.palletNumber === pNum)?.grossWeightKg || 0;
      if (
        currentInActive.length >= specs.maxPallets ||
        currentGross + incomingGross > specs.maxPayloadKg
      ) {
        return;
      }
    }

    setPalletAllocationMap((prev) => ({
      ...prev,
      [pNum]: targetContId
    }));

    setContainerSlotMap((prev) => {
      const next = { ...prev };
      // Clean pNum from all containers
      Object.keys(next).forEach((cId) => {
        next[cId] = (next[cId] || []).map((p) => (p === pNum ? null : p));
      });

      const activeSlots = [...(next[targetContId] || createEmptyBaySlots(specs.maxPallets))];
      while (activeSlots.length < specs.maxPallets) activeSlots.push(null);

      // What was in this slot?
      const existingPalletInSlot = activeSlots[targetSlotIdx];

      if (existingPalletInSlot && existingPalletInSlot !== pNum) {
        // Find if pNum had an old slot in active container to swap, otherwise find first empty slot for existingPallet
        const oldSlotIdx = activeSlots.indexOf(pNum);
        if (oldSlotIdx !== -1) {
          activeSlots[oldSlotIdx] = existingPalletInSlot;
        } else {
          const firstEmpty = activeSlots.findIndex((item, i) => item === null && i !== targetSlotIdx);
          if (firstEmpty !== -1) {
            activeSlots[firstEmpty] = existingPalletInSlot;
          }
        }
      }

      activeSlots[targetSlotIdx] = pNum;
      next[targetContId] = activeSlots;
      return next;
    });
  };

  // Drag and drop states
  const [draggedPalletNumber, setDraggedPalletNumber] = useState<string | null>(null);
  const [dragOverContainerId, setDragOverContainerId] = useState<string | null>(null);
  const [dragOverSlotIdx, setDragOverSlotIdx] = useState<number | null>(null);
  const [isDragOverPalletList, setIsDragOverPalletList] = useState<boolean>(false);
  const containerTabsRef = useRef<HTMLDivElement | null>(null);
  const autoScrollTimerRef = useRef<number | null>(null);

  // Carousel navigation handlers
  const activeContainerIndex = useMemo(() => {
    const idx = containers.findIndex((c) => c.id === activeContainer.id);
    return idx >= 0 ? idx : 0;
  }, [containers, activeContainer.id]);

  const handlePrevContainer = () => {
    if (activeContainerIndex > 0) {
      const prevCont = containers[activeContainerIndex - 1];
      if (prevCont) {
        setActiveContainerId(prevCont.id);
        scrollContainerIntoView(prevCont.id);
      }
    }
  };

  const handleNextContainer = () => {
    if (activeContainerIndex < containers.length - 1) {
      const nextCont = containers[activeContainerIndex + 1];
      if (nextCont) {
        setActiveContainerId(nextCont.id);
        scrollContainerIntoView(nextCont.id);
      }
    }
  };

  const scrollContainerIntoView = (contId: string) => {
    if (!containerTabsRef.current) return;
    const tabEl = containerTabsRef.current.querySelector(`[data-container-id="${contId}"]`) as HTMLElement | null;
    if (tabEl) {
      tabEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }
  };

  // Auto-scroll carousel during drag near edges
  const handleDragOverCarousel = (e: React.DragEvent) => {
    e.preventDefault();
    if (!containerTabsRef.current) return;
    const rect = containerTabsRef.current.getBoundingClientRect();
    const mouseX = e.clientX;
    const edgeThreshold = 60;

    if (autoScrollTimerRef.current) {
      window.clearInterval(autoScrollTimerRef.current);
      autoScrollTimerRef.current = null;
    }

    if (mouseX < rect.left + edgeThreshold) {
      // Near left edge -> scroll left and show previous container
      autoScrollTimerRef.current = window.setInterval(() => {
        if (containerTabsRef.current) {
          containerTabsRef.current.scrollLeft -= 15;
        }
      }, 30);
    } else if (mouseX > rect.right - edgeThreshold) {
      // Near right edge -> scroll right and show next container
      autoScrollTimerRef.current = window.setInterval(() => {
        if (containerTabsRef.current) {
          containerTabsRef.current.scrollLeft += 15;
        }
      }, 30);
    }
  };

  const handleDragLeaveCarousel = () => {
    if (autoScrollTimerRef.current) {
      window.clearInterval(autoScrollTimerRef.current);
      autoScrollTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      if (autoScrollTimerRef.current) {
        window.clearInterval(autoScrollTimerRef.current);
      }
    };
  }, []);

  // Toggle allocation of a pallet to the active container (with auto-spill & auto-spawn under 25,000 kg cap)
  const togglePalletAllocation = (palletNumber: string) => {
    if (!hasActiveContainer || !activeContainer.id) {
      showPlanNotice('Click + New Container first to add a container before loading pallets.', 'warning');
      return;
    }
    const targetPallet = pallets.find((p) => p.palletNumber === palletNumber);
    const targetGross = targetPallet?.grossWeightKg || 0;

    if (palletAllocationMap[palletNumber] === activeContainer.id) {
      const nextMap = { ...palletAllocationMap };
      delete nextMap[palletNumber];
      if (targetPallet?.id) delete nextMap[targetPallet.id];
      setPalletAllocationMap(nextMap);
      const { updated } = buildSyncedShipment(containers, nextMap, pallets);
      onUpdateShipment(updated);
      return;
    }

    const currentInActive = pallets.filter(
      (p) => palletAllocationMap[p.palletNumber] === activeContainer.id && p.palletNumber !== palletNumber
    );
    const activeGross = currentInActive.reduce((s, p) => s + (p.grossWeightKg || 0), 0);

    if (currentInActive.length + 1 <= specs.maxPallets && (currentInActive.length === 0 || activeGross + targetGross <= specs.maxPayloadKg)) {
      const nextMap = { ...palletAllocationMap, [palletNumber]: activeContainer.id };
      setPalletAllocationMap(nextMap);
      const { updated } = buildSyncedShipment(containers, nextMap, pallets);
      onUpdateShipment(updated);
      return;
    }

    // Active container is full -> spill into next available container or spawn new 20' GP container
    let targetContId = '';
    for (const cont of containers) {
      if (cont.id === activeContainer.id) continue;
      const cSpecs = CONTAINER_SPECS[cont.containerType || '20GP'] || GP_SPECS;
      const inCont = pallets.filter((p) => palletAllocationMap[p.palletNumber] === cont.id && p.palletNumber !== palletNumber);
      const contGross = inCont.reduce((s, p) => s + (p.grossWeightKg || 0), 0);
      if (inCont.length + 1 <= cSpecs.maxPallets && (inCont.length === 0 || contGross + targetGross <= cSpecs.maxPayloadKg)) {
        targetContId = cont.id;
        break;
      }
    }

    if (targetContId) {
      const nextMap = { ...palletAllocationMap, [palletNumber]: targetContId };
      const destCont = containers.find((c) => c.id === targetContId);
      setPalletAllocationMap(nextMap);
      const { updated } = buildSyncedShipment(containers, nextMap, pallets);
      onUpdateShipment(updated);
      showPlanNotice(`Active container capped at 25,000 kg / 34p — placed #${palletNumber} into ${destCont?.label || targetContId}.`, 'info');
      return;
    }

    const newContNum = getNextContainerNum(containers);
    const newId = `container-${newContNum}`;
    const newCont: ContainerItem = {
      id: newId,
      label: `Container ${newContNum}`,
      containerNumber: '',
      sealNumber: '',
      containerType: '20GP',
      tareWeightKg: GP_SPECS.tareWeightKg,
      bookingNumber
    };
    const nextContainers = [...containers, newCont];
    const nextMap = { ...palletAllocationMap, [palletNumber]: newId };
    setContainers(nextContainers);
    setPalletAllocationMap(nextMap);
    const { updated } = buildSyncedShipment(nextContainers, nextMap, pallets);
    onUpdateShipment(updated);
    showPlanNotice(`${activeContainer.label} capped at 25,000 kg / 34p — created Container ${newContNum} for #${palletNumber}.`, 'info');
  };

  // Auto-allocate all pallets across containers grouped by invoice cleanly under 25,000 kg & 34-pallet caps
  const handleSelectAllPallets = () => {
    if (!hasActiveContainer || !activeContainer.id) {
      showPlanNotice('Click + New Container first to add a container before loading all pallets.', 'warning');
      return;
    }
    const allNums = new Set(pallets.map((p) => p.palletNumber));
    const { nextContainers, nextAllocationMap, createdContainerCount } = allocatePalletsInvoiceFirst(
      pallets,
      allNums,
      containers,
      palletAllocationMap,
      shipmentJson,
      {
        preferredContainerId: activeContainer.id,
        bookingNumber,
        redistributeAll: true
      }
    );

    setContainers(nextContainers);
    setPalletAllocationMap(nextAllocationMap);
    if (!nextContainers.some((c) => c.id === activeContainerId)) {
      setActiveContainerId(nextContainers[0]?.id || 'container-1');
    }

    const { updated } = buildSyncedShipment(nextContainers, nextAllocationMap, pallets);
    onUpdateShipment(updated);

    if (createdContainerCount > 0 || nextContainers.length > 1) {
      showPlanNotice(
        `Sorted all invoices across ${nextContainers.length} container(s) keeping same-invoice cargo together within 25,000 kg / 34p limits.`,
        'info'
      );
    } else {
      showPlanNotice(`Loaded all ${pallets.length} pallets into ${nextContainers[0]?.label || 'Container 1'}.`, 'info');
    }
  };

  const handleDeselectAllPallets = () => {
    const nextMap = { ...palletAllocationMap };
    for (const p of pallets) {
      if (nextMap[p.palletNumber] === activeContainer.id) {
        delete nextMap[p.palletNumber];
        if (p.id) delete nextMap[p.id];
      }
    }
    setPalletAllocationMap(nextMap);
    const { updated } = buildSyncedShipment(containers, nextMap, pallets);
    onUpdateShipment(updated);
  };

  // Metrics for pallets allocated to the active container
  const allocatedPalletsList = useMemo(() => {
    return pallets.filter((p) => palletAllocationMap[p.palletNumber] === activeContainer.id);
  }, [pallets, palletAllocationMap, activeContainer.id]);

  // Derived array of exactly specs.maxPallets items for active container slots (preserving custom order)
  const activeContainerSlots = useMemo(() => {
    const max = specs.maxPallets;
    const storedSlots = containerSlotMap[activeContainer.id] || [];
    const result: (ExtractedPallet | null)[] = Array(max).fill(null);
    const allocatedMap = new Map(allocatedPalletsList.map((p) => [p.palletNumber, p]));
    const placedPallets = new Set<string>();

    // 1. Fill slots based on stored slots if pallet is still allocated to this container
    for (let i = 0; i < max; i++) {
      const pNum = storedSlots[i];
      if (pNum && allocatedMap.has(pNum)) {
        result[i] = allocatedMap.get(pNum)!;
        placedPallets.add(pNum);
      }
    }

    // 2. Any allocated pallet that hasn't been placed in a slot gets the next available empty slot
    let nextEmpty = 0;
    allocatedPalletsList.forEach((p) => {
      if (!placedPallets.has(p.palletNumber)) {
        while (nextEmpty < max && result[nextEmpty] !== null) {
          nextEmpty++;
        }
        if (nextEmpty < max) {
          result[nextEmpty] = p;
          placedPallets.add(p.palletNumber);
          nextEmpty++;
        }
      }
    });

    return result;
  }, [specs.maxPallets, containerSlotMap, activeContainer.id, allocatedPalletsList]);

  const allAllocatedPallets = useMemo(() => {
    return pallets.filter((p) => Boolean(palletAllocationMap[p.palletNumber]));
  }, [pallets, palletAllocationMap]);

  const totalAllocatedBoxes = useMemo(() => {
    return allocatedPalletsList.reduce((sum, p) => sum + (p.boxCount || 0), 0);
  }, [allocatedPalletsList]);

  const cargoGrossWeight = useMemo(() => {
    return allocatedPalletsList.reduce((sum, p) => sum + (p.grossWeightKg || 0), 0);
  }, [allocatedPalletsList]);

  const cargoNetWeight = useMemo(() => {
    return allocatedPalletsList.reduce((sum, p) => sum + (p.netWeightKg || 0), 0);
  }, [allocatedPalletsList]);

  // Live VGM Calculation for active container
  const vgmWeightKg = cargoGrossWeight + (Number(activeContainer.tareWeightKg) || 0);

  // Utilization for active container
  const weightUtilPct = Math.min(Math.round((cargoGrossWeight / specs.maxPayloadKg) * 100), 100);
  const palletUtilPct = Math.min(Math.round((allocatedPalletsList.length / specs.maxPallets) * 100), 100);
  const isOverweight = cargoGrossWeight > specs.maxPayloadKg;

  // Computed Container Plan based on MAY 26-27.xlsx master report structure
  const containerPlanData = useMemo(() => {
    const allAllocated = pallets.filter((p) => Boolean(palletAllocationMap[p.palletNumber]));
    const totalPlanGross = allAllocated.reduce((sum, p) => sum + (p.grossWeightKg || 0), 0);
    const totalPlanPallets = allAllocated.length;
    const totalInvoiceVal = shipmentJson.totalInvoiceValue || 0;
    const currency = shipmentJson.currency || '$';

    const containerGroups = containers.map((cont) => {
      const contPallets = pallets.filter((p) => palletAllocationMap[p.palletNumber] === cont.id);

      const lineMap = new Map<
        string,
        {
          id: string;
          brand: string;
          piNo: string;
          pkgListNo: string;
          customer: string;
          destination: string;
          customInv: string;
          contract: string;
          palletsCount: number;
          quantity: number;
          grossWeightKg: number;
          netWeightKg: number;
          sbNo: string;
          date: string;
          containerNo: string;
          sealNo: string;
          rawValue: number;
        }
      >();

      contPallets.forEach((p) => {
        const invNum = (p.invoiceNumber || (shipmentJson.invoiceNumbers && shipmentJson.invoiceNumbers.length > 0 ? shipmentJson.invoiceNumbers[0] : '') || '').trim();
        const brandStr = (p.brand || shipmentJson.brandName || '').trim();
        const modelStr = (p.modelCode || '').trim();
        const groupKey = `${invNum}__${brandStr}__${modelStr}`;

        const existing = lineMap.get(groupKey);
        if (existing) {
          existing.palletsCount += 1;
          existing.quantity += p.boxCount || 0;
          existing.grossWeightKg += p.grossWeightKg || 0;
          existing.netWeightKg += p.netWeightKg || 0;
        } else {
          lineMap.set(groupKey, {
            id: groupKey,
            brand: brandStr || modelStr || shipmentJson.productDescription?.split('\n')[0]?.slice(0, 30) || '-',
            piNo: shipmentJson.shipperReference || shipmentJson.bookingNumber || '-',
            pkgListNo: p.sourceFile || shipmentJson.forwarderReference || '-',
            customer: shipmentJson.consigneeName || '-',
            destination: shipmentJson.portOfDischarge || shipmentJson.finalDestination || '-',
            customInv: invNum || '-',
            contract: shipmentJson.incoterm || shipmentJson.freightTerms || 'FOB',
            palletsCount: 1,
            quantity: p.boxCount || 0,
            grossWeightKg: p.grossWeightKg || 0,
            netWeightKg: p.netWeightKg || 0,
            sbNo:
              formatPairedShippingBillsForDoc(
                shippingBillNumbers || shipmentJson.shippingBillNumbers,
                shippingBillDate || shipmentJson.shippingBillDate,
                shippingBillEntries
              ) || '-',
            date: (shipmentJson.invoiceDates && shipmentJson.invoiceDates.length > 0 ? shipmentJson.invoiceDates[0] : '') || new Date().toLocaleDateString('en-GB'),
            containerNo: cont.containerNumber || cont.label,
            sealNo: cont.sealNumber || '-',
            rawValue: 0
          });
        }
      });

      const lineItems = Array.from(lineMap.values()).map((item) => {
        const proportion = totalPlanGross > 0
          ? item.grossWeightKg / totalPlanGross
          : totalPlanPallets > 0
          ? item.palletsCount / totalPlanPallets
          : 0;
        const rawValue = totalInvoiceVal * proportion;
        return {
          ...item,
          rawValue,
          valueFormatted: rawValue > 0
            ? `${currency} ${rawValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
            : '-'
        };
      });

      const subtotalPallets = lineItems.reduce((sum, item) => sum + item.palletsCount, 0);
      const subtotalQty = lineItems.reduce((sum, item) => sum + item.quantity, 0);
      const subtotalGrossWeight = lineItems.reduce((sum, item) => sum + item.grossWeightKg, 0);
      const subtotalNetWeight = lineItems.reduce((sum, item) => sum + item.netWeightKg, 0);
      const subtotalValue = lineItems.reduce((sum, item) => sum + item.rawValue, 0);
      const vgmKg = subtotalGrossWeight + (Number(cont.tareWeightKg) || 0);

      return {
        container: cont,
        lineItems,
        subtotalPallets,
        subtotalQty,
        subtotalGrossWeight,
        subtotalNetWeight,
        subtotalValue,
        subtotalValueFormatted: subtotalValue > 0
          ? `${currency} ${subtotalValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
          : '-',
        vgmKg
      };
    });

    const grandTotalPallets = containerGroups.reduce((sum, g) => sum + g.subtotalPallets, 0);
    const grandTotalQty = containerGroups.reduce((sum, g) => sum + g.subtotalQty, 0);
    const grandTotalGrossWeight = containerGroups.reduce((sum, g) => sum + g.subtotalGrossWeight, 0);
    const grandTotalNetWeight = containerGroups.reduce((sum, g) => sum + g.subtotalNetWeight, 0);
    const grandTotalValue = containerGroups.reduce((sum, g) => sum + g.subtotalValue, 0);
    const grandTotalValueFormatted = grandTotalValue > 0
      ? `${currency} ${grandTotalValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : '-';

    const unallocatedPalletsCount = pallets.filter((p) => !palletAllocationMap[p.palletNumber]).length;

    return {
      containerGroups,
      grandTotalPallets,
      grandTotalQty,
      grandTotalGrossWeight,
      grandTotalNetWeight,
      grandTotalValue,
      grandTotalValueFormatted,
      unallocatedPalletsCount
    };
  }, [pallets, palletAllocationMap, containers, shipmentJson, shippingBillNumbers, shippingBillDate, shippingBillEntries]);

  // Export Container Plan directly to .xlsx matching MAY 26-27 format
  const handleExportContainerPlanXlsx = () => {
    const headers = [
      'Brand / Description',
      'PI No',
      'Pkg. List No.',
      'Customer',
      'Destn.',
      'Custom Inv.',
      'Contract',
      'Value',
      'Pallets',
      'Qty',
      'GR WT',
      'NT WT',
      'SB NO',
      'DATE',
      'CONTAINER',
      'SEAL'
    ];

    const aoaData: (string | number | null)[][] = [headers];

    containerPlanData.containerGroups.forEach((group) => {
      if (group.lineItems.length === 0) {
        aoaData.push([
          `[${group.container.label}] No pallets allocated`,
          '',
          '',
          shipmentJson.consigneeName || '',
          shipmentJson.portOfDischarge || '',
          '',
          shipmentJson.incoterm || 'FOB',
          '',
          0,
          0,
          0,
          0,
          shipmentJson.shippingBillNumbers || '',
          (shipmentJson.invoiceDates && shipmentJson.invoiceDates.length > 0 ? shipmentJson.invoiceDates[0] : '') || '',
          group.container.containerNumber || group.container.label,
          group.container.sealNumber || ''
        ]);
      } else {
        group.lineItems.forEach((item) => {
          aoaData.push([
            item.brand,
            item.piNo !== '-' ? item.piNo : '',
            item.pkgListNo !== '-' ? item.pkgListNo : '',
            item.customer !== '-' ? item.customer : '',
            item.destination !== '-' ? item.destination : '',
            item.customInv !== '-' ? item.customInv : '',
            item.contract !== '-' ? item.contract : '',
            item.valueFormatted !== '-' ? item.valueFormatted : '',
            item.palletsCount,
            item.quantity,
            toExactWeight(item.grossWeightKg),
            toExactWeight(item.netWeightKg),
            item.sbNo !== '-' ? item.sbNo : '',
            item.date !== '-' ? item.date : '',
            item.containerNo,
            item.sealNo !== '-' ? item.sealNo : ''
          ]);
        });
      }

      // Container subtotal row
      aoaData.push([
        `SUBTOTAL - ${group.container.label}`,
        '',
        '',
        '',
        '',
        '',
        '',
        group.subtotalValueFormatted !== '-' ? group.subtotalValueFormatted : '',
        group.subtotalPallets,
        group.subtotalQty,
        toExactWeight(group.subtotalGrossWeight),
        toExactWeight(group.subtotalNetWeight),
        '',
        '',
        group.container.containerNumber || group.container.label,
        group.container.sealNumber || ''
      ]);

      // Blank spacer row
      aoaData.push([]);
    });

    // Grand total row
    aoaData.push([
      'GRAND TOTAL',
      '',
      '',
      '',
      '',
      '',
      '',
      containerPlanData.grandTotalValueFormatted !== '-' ? containerPlanData.grandTotalValueFormatted : '',
      containerPlanData.grandTotalPallets,
      containerPlanData.grandTotalQty,
      toExactWeight(containerPlanData.grandTotalGrossWeight),
      toExactWeight(containerPlanData.grandTotalNetWeight),
      '',
      '',
      containers.map((c) => c.containerNumber || c.label).filter(Boolean).join(', '),
      ''
    ]);

    const ws = XLSX.utils.aoa_to_sheet(aoaData);
    ws['!cols'] = [
      { wch: 22 }, // Brand / Description
      { wch: 16 }, // PI No
      { wch: 16 }, // Pkg List No
      { wch: 28 }, // Customer
      { wch: 18 }, // Destn
      { wch: 18 }, // Custom Inv
      { wch: 10 }, // Contract
      { wch: 16 }, // Value
      { wch: 10 }, // Pallets
      { wch: 10 }, // Qty
      { wch: 14 }, // GR WT
      { wch: 14 }, // NT WT
      { wch: 16 }, // SB NO
      { wch: 14 }, // DATE
      { wch: 20 }, // CONTAINER
      { wch: 16 }  // SEAL
    ];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Container Plan');
    const bookingRef = (shipmentJson.bookingNumber || shipmentJson.shipperReference || 'Plan').replace(/[^a-zA-Z0-9-_]/g, '_');
    const todayStr = new Date().toISOString().slice(0, 10);
    const exportName = `Container_Plan_${bookingRef}_${todayStr}.xlsx`;
    XLSX.writeFile(wb, exportName);

    try {
      const wbBytes = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
      const linkedInvs = Array.from(
        new Set(
          containerPlanData.containerGroups
            .flatMap((g) => g.lineItems.map((it) => it.customInv))
            .concat(shipmentJson.invoiceNumbers || [])
            .map((n) => String(n || '').trim())
            .filter((n) => n && n !== '-')
        )
      );
      const primaryInv = linkedInvs[0] || shipmentJson.bookingNumber || '';
      const primaryContainer = containers.map((c) => c.containerNumber?.trim()).find((n) => n && !n.startsWith('Container ')) || shipmentJson.containerNumber;
      if (primaryInv) {
        void saveDocumentToVault({
          slot: 'LOADING_SHEET',
          invoiceNo: primaryInv,
          linkedInvoiceNos: linkedInvs.length > 0 ? linkedInvs : [primaryInv],
          containerNo: primaryContainer,
          customer: shipmentJson.consigneeName,
          fileOrBlob: new Blob([wbBytes], {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          }),
          fileName: exportName,
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          source: 'GENERATED'
        });
      }
    } catch (err) {
      console.warn('[ContainerBayWorkspace] Failed to archive Loading Sheet to Vault:', err);
    }
  };

  // Open Pallet Edit
  const handleOpenEditPallet = (index: number) => {
    const target = pallets[index];
    if (!target) return;
    setEditingPalletIndex(index);
    setPalletForm({
      palletNumber: target.palletNumber,
      modelCode: target.modelCode,
      brand: target.brand || shipmentJson.brandName || '',
      invoiceNumber:
        target.invoiceNumber ||
        (shipmentJson.invoiceNumbers && shipmentJson.invoiceNumbers.length === 1 ? shipmentJson.invoiceNumbers[0] : '') ||
        (shipmentJson.invoiceNumbers && shipmentJson.invoiceNumbers.length > 1 && target.sourceFile
          ? shipmentJson.invoiceNumbers.find((inv) => target.sourceFile?.toLowerCase().includes(inv.toLowerCase())) || ''
          : '') ||
        '',
      boxCount: target.boxCount,
      grossWeightKg: target.grossWeightKg,
      netWeightKg: target.netWeightKg
    });
    setShowPalletForm(true);
  };

  const handleOpenNewPallet = () => {
    const nextNum = pallets.length + 1;
    setEditingPalletIndex(null);
    setPalletForm({
      palletNumber: `P-${nextNum.toString().padStart(2, '0')}`,
      modelCode: shipmentJson.productDescription?.split('\n')[0]?.slice(0, 30) || 'STANDARD',
      brand: shipmentJson.brandName || '',
      invoiceNumber: shipmentJson.invoiceNumbers?.[0] || '',
      boxCount: 40,
      grossWeightKg: 1020,
      netWeightKg: 980
    });
    setShowPalletForm(true);
  };

  const handleSavePalletForm = () => {
    if (!palletForm.palletNumber.trim()) return;

    if (editingPalletIndex !== null) {
      setPallets((prev) => {
        const next = [...prev];
        next[editingPalletIndex] = {
          ...next[editingPalletIndex],
          palletNumber: palletForm.palletNumber.trim(),
          modelCode: palletForm.modelCode.trim(),
          brand: palletForm.brand.trim() || undefined,
          invoiceNumber: palletForm.invoiceNumber.trim() || undefined,
          boxCount: Number(palletForm.boxCount) || 0,
          grossWeightKg: Number(palletForm.grossWeightKg) || 0,
          netWeightKg: Number(palletForm.netWeightKg) || 0
        };
        return next;
      });
    } else {
      const newPallet: ExtractedPallet = {
        palletNumber: palletForm.palletNumber.trim(),
        modelCode: palletForm.modelCode.trim(),
        brand: palletForm.brand.trim() || undefined,
        invoiceNumber: palletForm.invoiceNumber.trim() || undefined,
        boxCount: Number(palletForm.boxCount) || 0,
        grossWeightKg: Number(palletForm.grossWeightKg) || 0,
        netWeightKg: Number(palletForm.netWeightKg) || 0,
        sourceFile: 'Container Bay Workspace'
      };
      setPallets((prev) => [...prev, newPallet]);
      setPalletAllocationMap((prev) => ({
        ...prev,
        [newPallet.palletNumber]: activeContainer.id
      }));
    }

    setShowPalletForm(false);
  };

  const handleDeletePallet = (index: number) => {
    const target = pallets[index];
    if (!target) return;
    removePalletKeysFromPlan(new Set([getPalletKey(target)]));
  };

  // Container Creation and Deletion
  const handleOpenNewContainer = () => {
    setContainerForm({
      containerNumber: '',
      sealNumber: '',
      containerType: '20GP',
      tareWeightKg: 0
    });
    setShowContainerForm(true);
  };

  const handleSaveContainerForm = () => {
    const nextIdx = getNextContainerNum(containers);
    const newId = `container-${nextIdx}`;
    const newCont: ContainerItem = {
      id: newId,
      label: `Container ${nextIdx}`,
      containerNumber: containerForm.containerNumber.trim(),
      sealNumber: containerForm.sealNumber.trim(),
      containerType: '20GP',
      tareWeightKg: Math.max(0, Number(containerForm.tareWeightKg) || 0),
      bookingNumber
    };
    const nextContainers = [...containers, newCont];
    setContainers(nextContainers);
    selectActiveContainer(newId, nextContainers);
    setShowContainerForm(false);
  };

  const handleDeleteContainer = (idToDelete: string) => {
    if (containers.length === 0) return;
    const remaining = containers.filter((c) => c.id !== idToDelete);
    setContainers(remaining);
    if (activeContainerId === idToDelete) {
      selectActiveContainer(remaining[0]?.id || '', remaining);
    }
    setPalletAllocationMap((prev) => {
      const next = { ...prev };
      for (const [pNum, contId] of Object.entries(next)) {
        if (contId === idToDelete) {
          delete next[pNum];
        }
      }
      return next;
    });
  };

  const currentPlanSignature = useMemo(() => {
    return JSON.stringify({
      containers: containers.map((c) => [c.id, c.containerNumber, c.sealNumber, c.tareWeightKg]),
      pallets: pallets.map((p) => [p.id, p.palletNumber, p.boxCount, p.grossWeightKg, p.netWeightKg, p.modelCode]),
      palletAllocationMap,
      carrierName,
      vesselName,
      voyageNumber,
      bookingNumber,
      shippingBillNumbers,
      shippingBillDate,
      shippingBillEntries,
      stuffingDate,
      portGateInDate,
      dgCustomOverrides,
      blCustomOverrides,
      selectedDgFormatId,
      selectedBlFormatId
    });
  }, [
    containers,
    pallets,
    palletAllocationMap,
    carrierName,
    vesselName,
    voyageNumber,
    bookingNumber,
    shippingBillNumbers,
    shippingBillDate,
    shippingBillEntries,
    stuffingDate,
    portGateInDate,
    dgCustomOverrides,
    blCustomOverrides,
    selectedDgFormatId,
    selectedBlFormatId
  ]);

  const isSaved = savedPlanSignature !== null && savedPlanSignature === currentPlanSignature;

  // Resync workspace state if a partial dispatch removes ready container(s) from shipmentJson
  const lastDispatchedAtRef = useRef<string | undefined>(shipmentJson.dispatchedAt);
  useEffect(() => {
    if (shipmentJson.dispatchedAt && shipmentJson.dispatchedAt !== lastDispatchedAtRef.current) {
      lastDispatchedAtRef.current = shipmentJson.dispatchedAt;
      setContainers(initialContainers);
      setActiveContainerId(initialContainers[0]?.id || '');
      setPallets(
        initialPallets.map((p, idx) => ({
          ...p,
          id: p.id || `plt_${p.palletNumber}_${idx}`
        }))
      );
      const nextAlloc: Record<string, string> = {};
      initialContainers.forEach((c) => {
        (c.palletIndices || []).forEach((pIdx) => {
          const p = initialPallets[pIdx];
          if (p) {
            nextAlloc[p.palletNumber] = c.id;
            if (p.id) nextAlloc[p.id] = c.id;
          }
        });
      });
      setPalletAllocationMap(nextAlloc);
      setSelectedPalletKeys(new Set());
      setSavedPlanSignature(null);
    }
  }, [shipmentJson.dispatchedAt, initialContainers, initialPallets]);

  const getPalletKey = (p: ExtractedPallet) => String(p.palletNumber || p.id || '');

  const invoiceGroups = useMemo(
    () =>
      groupPalletsByInvoice(
        pallets,
        shipmentJson,
        palletAllocationMap,
        activeContainer.id,
        new Set(containers.map((c) => c.id))
      ),
    [pallets, shipmentJson, palletAllocationMap, activeContainer.id, containers]
  );

  const filteredInvoiceGroups = useMemo(() => {
    const q = cargoSearchQuery.trim().toLowerCase();
    if (!q) return invoiceGroups;
    return invoiceGroups.filter(
      (g) =>
        g.invoiceNumber.toLowerCase().includes(q) ||
        g.brandLabel.toLowerCase().includes(q) ||
        g.pallets.some(
          (p) =>
            String(p.palletNumber).toLowerCase().includes(q) ||
            (p.modelCode || '').toLowerCase().includes(q)
        )
    );
  }, [invoiceGroups, cargoSearchQuery]);

  const toggleInvoiceExpanded = (invoiceNumber: string) => {
    setCollapsedInvoices((prev) => {
      const next = new Set(prev);
      if (next.has(invoiceNumber)) next.delete(invoiceNumber);
      else next.add(invoiceNumber);
      return next;
    });
  };

  const togglePalletSelection = (palletKey: string) => {
    setSelectedPalletKeys((prev) => {
      const next = new Set(prev);
      if (next.has(palletKey)) next.delete(palletKey);
      else next.add(palletKey);
      return next;
    });
  };

  const toggleInvoiceGroupSelection = (group: { pallets: ExtractedPallet[] }) => {
    const unassignedKeys = group.pallets
      .filter((p) => !palletAllocationMap[p.palletNumber])
      .map((p) => getPalletKey(p));
    const targetKeys = unassignedKeys.length > 0 ? unassignedKeys : group.pallets.map((p) => getPalletKey(p));
    const allSelected = targetKeys.length > 0 && targetKeys.every((k) => selectedPalletKeys.has(k));

    setSelectedPalletKeys((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        group.pallets.forEach((p) => next.delete(getPalletKey(p)));
      } else {
        targetKeys.forEach((k) => next.add(k));
      }
      return next;
    });
  };

  const handleSelectAllUnassignedPallets = () => {
    const unassigned = pallets.filter((p) => !palletAllocationMap[p.palletNumber]);
    setSelectedPalletKeys(new Set(unassigned.map((p) => getPalletKey(p))));
  };

  const handleQuickAddContainer = (): ContainerItem => {
    const nextIdx = getNextContainerNum(containers);
    const newId = `container-${nextIdx}`;
    const newCont: ContainerItem = {
      id: newId,
      label: `Container ${nextIdx}`,
      containerNumber: '',
      sealNumber: '',
      containerType: '20GP',
      tareWeightKg: GP_SPECS.tareWeightKg,
      bookingNumber
    };
    setContainers((prev) => [...prev, newCont]);
    setActiveContainerId(newId);
    setTimeout(() => scrollContainerIntoView(newId), 60);
    showPlanNotice(`Added Container ${nextIdx} — select pallets on the left to load it.`, 'info');
    return newCont;
  };

  const handleAssignSelectedToContainer = (createNewContainerFirst = false) => {
    if (selectedPalletKeys.size === 0) return;
    const effectiveCreate = createNewContainerFirst || !hasActiveContainer;
    let workingContainers = containers;
    let targetCont = activeContainer;
    if (effectiveCreate) {
      targetCont = handleQuickAddContainer();
      workingContainers = [...containers, targetCont];
    }

    const targetNums = new Set(
      pallets.filter((p) => selectedPalletKeys.has(getPalletKey(p))).map((p) => p.palletNumber)
    );

    const { nextContainers, nextAllocationMap, createdContainerCount, lastTargetContainerId } = allocatePalletsInvoiceFirst(
      pallets,
      targetNums,
      workingContainers,
      palletAllocationMap,
      shipmentJson,
      {
        preferredContainerId: targetCont.id,
        bookingNumber,
        redistributeAll: false
      }
    );

    setContainers(nextContainers);
    setPalletAllocationMap(nextAllocationMap);
    setSelectedPalletKeys(new Set());

    const { updated } = buildSyncedShipment(nextContainers, nextAllocationMap, pallets);
    onUpdateShipment(updated);

    const totalCreated = createdContainerCount + (effectiveCreate ? 1 : 0);
    if (totalCreated > 0) {
      showPlanNotice(
        `Loaded ${targetNums.size} pallet(s) — auto-added ${totalCreated} new container(s) so invoices stay together within 25,000 kg / 34p.`,
        'info'
      );
      setActiveContainerId(lastTargetContainerId);
      setTimeout(() => scrollContainerIntoView(lastTargetContainerId), 60);
    } else {
      showPlanNotice(`Loaded ${targetNums.size} pallet(s) across containers cleanly.`, 'info');
    }
  };

  const removePalletKeysFromPlan = (keysToRemove: Set<string>, explicitlyRemovedInvoices: string[] = []) => {
    if (keysToRemove.size === 0 && explicitlyRemovedInvoices.length === 0) return;

    const removedInvsSet = new Set(explicitlyRemovedInvoices.map((n) => n.trim().toUpperCase()).filter(Boolean));
    const removedPallets = pallets.filter((p) => {
      const pKey = getPalletKey(p);
      const pInv = resolvePalletInvoiceNumber(p, shipmentJson).trim().toUpperCase();
      return keysToRemove.has(pKey) || (pInv && removedInvsSet.has(pInv));
    });
    const removedKeySet = new Set(removedPallets.map((p) => getPalletKey(p)));

    const nextPallets = pallets.filter((p) => !removedKeySet.has(getPalletKey(p)));
    const nextMap = { ...palletAllocationMap };
    removedPallets.forEach((p) => {
      delete nextMap[p.palletNumber];
      if (p.id) delete nextMap[p.id];
    });

    // Recompute remaining invoice numbers cleanly so removed invoices do not leave ghost headers
    const remainingInvSet = new Set<string>();
    nextPallets.forEach((p) => {
      const inv = resolvePalletInvoiceNumber(p, shipmentJson).trim();
      if (inv && inv !== 'UNASSIGNED') remainingInvSet.add(inv);
    });
    const nextInvoiceNumbers = (shipmentJson.invoiceNumbers || []).filter((inv) => {
      const clean = (inv || '').trim();
      return clean && remainingInvSet.has(clean) && !removedInvsSet.has(clean.toUpperCase());
    });
    remainingInvSet.forEach((inv) => {
      if (!nextInvoiceNumbers.includes(inv)) nextInvoiceNumbers.push(inv);
    });

    const ledgerResolved = nextPallets.length > 0
      ? resolveLedgerPalletIdsForWorkspacePallets(nextPallets, {
          sourceLedgerIds: shipmentJson.sourceLedgerIds,
          invoiceNumbers: nextInvoiceNumbers
        })
      : { ledgerIds: [] as string[], ledgerPalletIds: [] as string[] };
    const nextLedgerIds =
      ledgerResolved.ledgerIds.length > 0
        ? ledgerResolved.ledgerIds
        : nextPallets.length === 0
          ? []
          : shipmentJson.sourceLedgerIds;

    const removedLedgerIds = new Set(
      removedPallets.length > 0
        ? resolveLedgerPalletIdsForWorkspacePallets(removedPallets, shipmentJson).ledgerPalletIds
        : []
    );
    const nextSelectedLedgerPalletIds =
      nextPallets.length === 0
        ? []
        : ledgerResolved.ledgerPalletIds.length > 0
          ? ledgerResolved.ledgerPalletIds
          : (shipmentJson.selectedPalletIds || []).filter(
              (id) => !removedLedgerIds.has(id) && !removedKeySet.has(id)
            );

    setPallets(nextPallets);
    setPalletAllocationMap(nextMap);
    setSelectedPalletKeys((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set(prev);
      removedKeySet.forEach((k) => next.delete(k));
      return next;
    });

    const cleanedBase: ExtractedShipmentJSON = {
      ...shipmentJson,
      invoiceNumbers: nextInvoiceNumbers,
      sourceLedgerIds: nextLedgerIds,
      selectedPalletIds: nextSelectedLedgerPalletIds
    };
    const { updated } = buildSyncedShipment(containers, nextMap, nextPallets, cleanedBase);
    onUpdateShipment(updated);

    if (explicitlyRemovedInvoices.length > 0) {
      showPlanNotice(
        `Removed invoice #${explicitlyRemovedInvoices.join(', #')} (${removedPallets.length} pallet(s)) from this plan. Stock remains ready in Warehouse.`,
        'info'
      );
    } else if (removedPallets.length > 0) {
      showPlanNotice(
        `Removed ${removedPallets.length} selected pallet(s) from this plan. Stock remains ready in Warehouse.`,
        'info'
      );
    }
  };

  const handleRemoveSelectedFromPlan = () => {
    if (selectedPalletKeys.size === 0) return;
    removePalletKeysFromPlan(selectedPalletKeys);
  };

  const handleRemoveInvoiceFromPlan = (invoiceNumber: string, groupPallets: ExtractedPallet[]) => {
    const keys = new Set(groupPallets.map((p) => getPalletKey(p)));
    removePalletKeysFromPlan(keys, [invoiceNumber]);
  };

  const handleRemoveSelectedFromContainers = () => {
    if (selectedPalletKeys.size === 0) return;
    const nextMap = { ...palletAllocationMap };
    selectedPalletKeys.forEach((key) => {
      delete nextMap[key];
      const matched = pallets.find((p) => p.palletNumber === key);
      if (matched?.id) delete nextMap[matched.id];
    });
    const removedCount = selectedPalletKeys.size;
    setPalletAllocationMap(nextMap);
    setSelectedPalletKeys(new Set());
    const { updated } = buildSyncedShipment(containers, nextMap, pallets);
    onUpdateShipment(updated);
    showPlanNotice(`Removed ${removedCount} pallet(s) from containers back to Unassigned.`, 'info');
  };

  const handleConfirmPullInvoices = (
    selections: Array<{ entry: CFSLedgerEntry; palletIds: string[] }>,
    assignToActive: boolean
  ) => {
    const currentSnapshot: ExtractedShipmentJSON = {
      ...shipmentJson,
      pallets,
      carrierName: carrierName.trim(),
      vesselName: vesselName.trim(),
      voyageNumber: voyageNumber.trim(),
      bookingNumber: bookingNumber.trim(),
      shippingBillNumbers: shippingBillNumbers.trim(),
      shippingBillDate: shippingBillDate.trim(),
      shippingBillEntries: shippingBillEntries.map((e) => ({
        number: e.number.trim(),
        date: e.date.trim(),
        ...(e.invoiceNo?.trim() ? { invoiceNo: e.invoiceNo.trim() } : {})
      })),
      stuffingDate: stuffingDate.trim(),
      portGateInDate: portGateInDate.trim()
    };

    const { updatedShipment, addedPallets } = mergeReadyInvoicesIntoShipment(
      currentSnapshot,
      selections
    );

    if (addedPallets.length === 0) {
      setShowPullInvoiceModal(false);
      showPlanNotice('Selected pallets are already present in this Container Plan.', 'warning');
      return;
    }

    const nextPallets = [...pallets, ...addedPallets];
    setPallets(nextPallets);

    let finalContainers = containers;
    let finalAllocMap = palletAllocationMap;
    let addedContCount = 0;

    if (assignToActive) {
      const addedNums = new Set(addedPallets.map((p) => p.palletNumber));
      const allocRes = allocatePalletsInvoiceFirst(
        nextPallets,
        addedNums,
        containers,
        palletAllocationMap,
        updatedShipment,
        {
          preferredContainerId: activeContainer.id,
          bookingNumber,
          redistributeAll: false
        }
      );
      finalContainers = allocRes.nextContainers;
      finalAllocMap = allocRes.nextAllocationMap;
      addedContCount = allocRes.createdContainerCount;
      setContainers(finalContainers);
      setPalletAllocationMap(finalAllocMap);
    }

    // Ensure pulled invoice groups stay expanded cleanly
    setCollapsedInvoices((prev) => {
      const next = new Set(prev);
      selections.forEach((s) => next.delete(s.entry.customInvoiceNo));
      return next;
    });

    const { updated: syncedShipment } = buildSyncedShipment(
      finalContainers,
      finalAllocMap,
      nextPallets,
      updatedShipment
    );
    onUpdateShipment(syncedShipment);
    setShowPullInvoiceModal(false);

    const invCount = selections.length;
    if (addedContCount > 0) {
      showPlanNotice(
        `Added ${addedPallets.length} pallets from ${invCount} invoice(s) — auto-created ${addedContCount} new container(s) to respect 25,000 kg / 34p limits.`,
        'info',
        5500
      );
    } else if (assignToActive) {
      showPlanNotice(`Added ${addedPallets.length} pallets from ${invCount} invoice(s) keeping invoices cohesive within 25,000 kg.`, 'info');
    } else {
      showPlanNotice(`Added ${addedPallets.length} pallets from ${invCount} invoice(s) to Cargo & Invoices list.`, 'info');
    }
  };

  // Save & Synchronize Equipment back to ExtractedShipmentJSON & Saved Container Plans
  const handleApplyAndSync = () => {
    const { updated, mappedContainers, allocatedList } = buildSyncedShipment(
      containers,
      palletAllocationMap,
      pallets
    );

    onUpdateShipment(updated);
    syncStage2FieldsToLedger(updated);
    setSavedPlanSignature(currentPlanSignature);
    onClearMissingSpecsHighlight?.();

    // Persist incremental container plan snapshot so user can pause & add more containers/invoices later
    const readyCount = mappedContainers.filter((c) =>
      isContainerItemSpecsReady(c, (c.palletIndices || []).length)
    ).length;
    const customerShort = (updated.consigneeName || 'Shipment').split(/\s+/).slice(0, 3).join(' ');
    const invSummary = (updated.invoiceNumbers || []).slice(0, 2).join(', ');
    const planTitle = invSummary ? `${customerShort} — ${invSummary}` : customerShort;
    const planSnapshot: SavedContainerPlan = {
      id: activeSavedPlanId,
      title: planTitle,
      customer: updated.consigneeName || '',
      updatedAt: new Date().toISOString(),
      activeContainerId: activeContainer.id,
      shipmentJson: JSON.parse(JSON.stringify(updated)),
      palletAllocationMap: { ...palletAllocationMap },
      containerCount: mappedContainers.length,
      readyContainerCount: readyCount,
      totalAllocatedPallets: allocatedList.length,
      reservedLedgerPalletIds: [
        ...(updated.selectedPalletIds || []),
        ...pallets.map((p) => p.id || '').filter((id) => id && !id.startsWith('plt_'))
      ],
      dgCustomOverrides: { ...(dgCustomOverrides || {}) },
      blCustomOverrides: { ...(blCustomOverrides || {}) },
      selectedDgFormatId,
      selectedBlFormatId
    };
    setSavedPlans(upsertSavedContainerPlan(planSnapshot));
  };

  useEffect(() => {
    const refreshPlans = () => setSavedPlans(getSavedContainerPlans());
    window.addEventListener(SAVED_PLANS_UPDATED_EVENT, refreshPlans);
    void hydrateSavedContainerPlansFromCloud();
    return () => {
      window.removeEventListener(SAVED_PLANS_UPDATED_EVENT, refreshPlans);
    };
  }, []);

  const handleLoadSavedPlan = (plan: SavedContainerPlan) => {
    const restShipment = { ...plan.shipmentJson, dgDeclarationPlaceAndDate: '' };
    const freshDgOverrides = { ...(plan.dgCustomOverrides || {}) };
    delete freshDgOverrides['box_22_place_date'];
    const restoredConts: ContainerItem[] = (restShipment.containers || []).map((c, idx) => ({
      id: c.id || `container-${idx + 1}`,
      label: c.label || `Container ${idx + 1}`,
      containerNumber: c.containerNumber || '',
      sealNumber: c.sealNumber || '',
      containerType: '20GP',
      tareWeightKg: c.tareWeightKg || GP_SPECS.tareWeightKg,
      bookingNumber: c.bookingNumber || restShipment.bookingNumber || '',
      shippingBillEntries: c.shippingBillEntries,
      palletIndices: c.palletIndices || []
    }));
    setContainers(restoredConts);
    setActiveContainerId(
      restoredConts.some((c) => c.id === plan.activeContainerId)
        ? plan.activeContainerId
        : restoredConts[0]?.id || ''
    );
    setPallets(
      (restShipment.pallets || []).map((p, idx) => ({
        ...p,
        id: p.id || `plt_${p.palletNumber}_${idx}`
      }))
    );
    setPalletAllocationMap({ ...(plan.palletAllocationMap || {}) });
    setCarrierName(restShipment.carrierName || '');
    setVesselName(restShipment.vesselName || '');
    setVoyageNumber(restShipment.voyageNumber || '');
    setBookingNumber(restShipment.bookingNumber || '');
    setShippingBillNumbers(restShipment.shippingBillNumbers || '');
    setShippingBillDate(restShipment.shippingBillDate || '');
    setShippingBillEntries(
      parseShippingBillPairs(
        restShipment.shippingBillNumbers,
        restShipment.shippingBillDate || '',
        restShipment.shippingBillEntries
      )
    );
    setStuffingDate(restShipment.stuffingDate || getTodayFormattedDDMMYYYY());
    setPortGateInDate(restShipment.portGateInDate || '');
    setActiveSavedPlanId(plan.id);
    setSelectedPalletKeys(new Set());
    setSavedPlanSignature(null);
    setShowSavedPlansModal(false);
    onRestoreDgBlState?.({
      dgCustomOverrides: freshDgOverrides,
      blCustomOverrides: plan.blCustomOverrides || {},
      selectedDgFormatId: plan.selectedDgFormatId,
      selectedBlFormatId: plan.selectedBlFormatId
    });
    onUpdateShipment(restShipment);
    showPlanNotice(`Loaded saved plan "${plan.title}" with its DG & BL.`, 'info');
  };

  const handleDeletePlanFromModal = (planId: string) => {
    setSavedPlans(deleteSavedContainerPlan(planId));
  };

  const syncRef = useRef(handleApplyAndSync);
  useEffect(() => {
    syncRef.current = handleApplyAndSync;
  });

  useEffect(() => {
    if (registerSyncHandler) {
      registerSyncHandler(() => syncRef.current());
    }
  }, [registerSyncHandler]);

  const activeContSpecsReady = isContainerItemSpecsReady(activeContainer, allocatedPalletsList.length);
  const sharedSpecsReady = Boolean(bookingNumber.trim() && carrierName.trim() && vesselName.trim());
  const allSpecsStepReady = containers.some((c) => {
    const cnt = pallets.filter((p) => palletAllocationMap[p.palletNumber] === c.id).length;
    return isContainerItemSpecsReady(c, cnt);
  }) && sharedSpecsReady;

  const step1Done = pallets.length > 0 && allAllocatedPallets.length === pallets.length;
  const step2Done = hasActiveContainer && allocatedPalletsList.length > 0 && !isOverweight && allocatedPalletsList.length <= specs.maxPallets;
  const step3Done = allSpecsStepReady && isSaved;

  const renderStepStatusPill = (done: boolean, testId: string) => (
    <span
      data-testid={testId}
      className={`px-2 py-0.5 rounded-full text-[10px] font-bold border shrink-0 inline-flex items-center gap-1 ${
        done
          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
          : 'bg-amber-50 text-amber-800 border-amber-200'
      }`}
    >
      {done && <Check className="w-2.5 h-2.5" />}
      <span>{done ? 'Done' : 'Pending'}</span>
    </span>
  );

  return (
    <div className="w-full max-w-[1700px] mx-auto space-y-4 pb-36 px-1 sm:px-2">
      {/* Guided 3-Step Flow Banner & Saved Container Plans Bar */}
      <div className="bg-surface border border-divider rounded-2xl p-3 shadow-xs flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 flex-1">
          <button
            type="button"
            onClick={() => leftCargoRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })}
            className="flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl border border-divider bg-surface-secondary/50 hover:bg-surface-secondary text-left transition-colors cursor-pointer"
          >
            <div className="flex items-center space-x-2.5 min-w-0">
              <span className={`w-6 h-6 rounded-full text-xs font-bold flex items-center justify-center shrink-0 ${
                step1Done ? 'bg-emerald-600 text-white' : 'bg-brand-primary text-brand-primary-text'
              }`}>
                1
              </span>
              <div className="min-w-0">
                <div className="text-xs font-bold text-content-primary truncate">Pick Invoices &amp; Pallets</div>
                <div className="text-[11px] text-content-secondary truncate">
                  {invoiceGroups.length} invoice{invoiceGroups.length === 1 ? '' : 's'} &bull; {allAllocatedPallets.length}/{pallets.length} placed
                </div>
              </div>
            </div>
            {renderStepStatusPill(step1Done, 'step-1-status-pill')}
          </button>

          <button
            type="button"
            onClick={() => bayGridRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
            className="flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl border border-divider bg-surface-secondary/50 hover:bg-surface-secondary text-left transition-colors cursor-pointer"
          >
            <div className="flex items-center space-x-2.5 min-w-0">
              <span className={`w-6 h-6 rounded-full text-xs font-bold flex items-center justify-center shrink-0 ${
                step2Done ? 'bg-emerald-600 text-white' : 'bg-surface border border-divider text-content-secondary'
              }`}>
                2
              </span>
              <div className="min-w-0">
                <div className="text-xs font-bold text-content-primary truncate">
                  {hasActiveContainer ? `Load ${activeContainer.containerNumber || activeContainer.label}` : 'Add Container'}
                </div>
                <div className="text-[11px] text-content-secondary truncate">
                  {hasActiveContainer ? `${allocatedPalletsList.length}/${specs.maxPallets}p • ${cargoGrossWeight.toLocaleString()} kg` : 'Click + New Container to start'}
                </div>
              </div>
            </div>
            {renderStepStatusPill(step2Done, 'step-2-status-pill')}
          </button>

          <button
            type="button"
            onClick={() => specsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
            className="flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl border border-divider bg-surface-secondary/50 hover:bg-surface-secondary text-left transition-colors cursor-pointer"
          >
            <div className="flex items-center space-x-2.5 min-w-0">
              <span className={`w-6 h-6 rounded-full text-xs font-bold flex items-center justify-center shrink-0 ${
                step3Done ? 'bg-emerald-600 text-white' : 'bg-amber-500 text-white'
              }`}>
                3
              </span>
              <div className="min-w-0">
                <div className="text-xs font-bold text-content-primary truncate">Container Specs &amp; Save</div>
                <div className="text-[11px] text-content-secondary truncate">
                  {activeContSpecsReady && sharedSpecsReady
                    ? isSaved
                      ? 'Ready & Saved'
                      : 'Specs Complete — Save'
                    : 'Fill Container, Seal & Vessel'}
                </div>
              </div>
            </div>
            {renderStepStatusPill(step3Done, 'step-3-status-pill')}
          </button>
        </div>

        {/* Right Controls: Saved Plans Switcher & Quick Save */}
        <div className="flex items-center space-x-2 shrink-0 justify-end">
          <button
            type="button"
            data-testid="open-saved-plans-btn"
            onClick={() => {
              setSavedPlans(getSavedContainerPlans());
              setShowSavedPlansModal(true);
              void hydrateSavedContainerPlansFromCloud();
            }}
            className="px-3 py-2 rounded-xl border border-divider bg-surface hover:bg-surface-secondary text-xs font-semibold text-content-primary inline-flex items-center space-x-1.5 cursor-pointer shadow-2xs transition-colors"
            title="View, resume or switch saved container plans"
          >
            <FolderOpen className="w-3.5 h-3.5 text-brand-primary" />
            <span>Saved Plans ({savedPlans.length})</span>
          </button>

          <button
            type="button"
            onClick={handleApplyAndSync}
            className={`px-3.5 py-2 rounded-xl text-xs font-bold inline-flex items-center space-x-1.5 cursor-pointer transition-all ${
              isSaved
                ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100'
                : 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs'
            }`}
          >
            {isSaved ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Save className="w-3.5 h-3.5" />}
            <span>{isSaved ? 'Saved' : 'Save Plan'}</span>
          </button>
        </div>
      </div>

      {/* Transient Non-Blocking Plan Notice Banner */}
      {planNotice && (
        <div
          className={`px-4 py-2.5 rounded-xl border text-xs font-medium flex items-center justify-between ${
            planNotice.tone === 'warning'
              ? 'bg-amber-50 border-amber-200 text-amber-900'
              : 'bg-brand-primary-soft/50 border-brand-primary/30 text-content-primary'
          }`}
        >
          <span>{planNotice.text}</span>
          <button
            type="button"
            onClick={() => setPlanNotice(null)}
            className="ml-3 text-content-muted hover:text-content-primary cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main Grid: 5 Cols Left (Invoice & Pallets Picker) | 7 Cols Right (Bay Grid & Equipment) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 lg:items-stretch">
        {/* =========================================================================
            LEFT COLUMN: Invoice-Grouped Cargo & Pallet Multi-Select Picker (5 Cols)
            ========================================================================= */}
        <div className="lg:col-span-5 lg:relative">
        <div
          ref={leftCargoRef}
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            if (!isDragOverPalletList) setIsDragOverPalletList(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node)) return;
            setIsDragOverPalletList(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragOverPalletList(false);
            const pNum = e.dataTransfer.getData('text/plain') || draggedPalletNumber;
            if (pNum) {
              movePalletToContainer(pNum, null);
            }
            setDraggedPalletNumber(null);
          }}
          className={`lg:absolute lg:top-0 lg:left-0 lg:right-0 lg:max-h-full bg-surface border rounded-2xl p-4 space-y-3 shadow-sm transition-all flex flex-col ${
            isDragOverPalletList
              ? 'border-brand-primary ring-2 ring-brand-primary/30 bg-brand-primary-soft/20'
              : 'border-divider'
          }`}
        >
          <div className="flex items-start justify-between gap-2 pb-3 border-b border-divider">
            <div>
              <h3 className="text-xs font-bold text-content-primary uppercase tracking-wider">
                Cargo &amp; Invoices ({invoiceGroups.length})
              </h3>
              <p className="text-[11px] text-content-secondary mt-0.5">
                {hasActiveContainer
                  ? `${allocatedPalletsList.length} in ${activeContainer.containerNumber || activeContainer.label} • ${pallets.length} total pallets`
                  : `0 containers added • ${pallets.length} unassigned pallet${pallets.length === 1 ? '' : 's'}`}
              </p>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-1.5 shrink-0">
              <button
                type="button"
                data-testid="delete-selected-cargo-btn"
                disabled={selectedPalletKeys.size === 0}
                onClick={handleRemoveSelectedFromPlan}
                className={`px-2 py-1.5 text-[11px] rounded-lg border font-semibold inline-flex items-center space-x-1 transition-colors ${
                  selectedPalletKeys.size > 0
                    ? 'bg-red-50 hover:bg-red-100 text-red-600 border-red-200 shadow-2xs cursor-pointer'
                    : 'bg-surface-secondary/60 text-content-muted border-divider opacity-60 cursor-not-allowed'
                }`}
                title={
                  selectedPalletKeys.size > 0
                    ? `Remove ${selectedPalletKeys.size} checked pallet(s) / invoice(s) from this Container Plan`
                    : 'Select invoice(s) or pallets below to remove from this plan'
                }
                aria-label="Remove selected invoices or pallets from plan"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {selectedPalletKeys.size > 0 && <span>{selectedPalletKeys.size}</span>}
              </button>

              <button
                type="button"
                data-testid="pull-ready-invoice-btn"
                onClick={() => setShowPullInvoiceModal(true)}
                className="px-2.5 py-1.5 text-[11px] rounded-lg bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text font-semibold flex items-center space-x-1 shadow-xs transition-colors cursor-pointer"
                title="Add another Ready-to-Dispatch invoice & pallets from Warehouse"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Invoice</span>
              </button>

              {/* Secondary Add Dropdown for Manual Pallet / Loose Stock */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowAddMenu((prev) => !prev)}
                  className="px-2 py-1.5 text-[11px] rounded-lg bg-surface-secondary hover:bg-surface text-content-primary border border-divider font-medium flex items-center space-x-1 transition-colors cursor-pointer"
                  title="Manual Pallet, Container or Loose Stock"
                >
                  <span>More</span>
                  <ChevronDown className="w-3 h-3" />
                </button>

                {showAddMenu && (
                  <>
                    <div
                      className="fixed inset-0 z-40"
                      onClick={() => setShowAddMenu(false)}
                    />
                    <div className="absolute right-0 mt-1 w-44 bg-surface border border-divider rounded-xl shadow-xl py-1 z-50">
                      <button
                        type="button"
                        onClick={() => {
                          setShowAddMenu(false);
                          handleOpenNewPallet();
                        }}
                        className="w-full text-left px-3 py-2 text-xs text-content-primary hover:bg-surface-secondary flex items-center space-x-2 transition-colors cursor-pointer"
                      >
                        <Layers className="w-3.5 h-3.5 text-brand-primary" />
                        <span className="font-medium">Add Manual Pallet</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setShowAddMenu(false);
                          handleOpenNewContainer();
                        }}
                        className="w-full text-left px-3 py-2 text-xs text-content-primary hover:bg-surface-secondary flex items-center space-x-2 transition-colors border-t border-divider/60 cursor-pointer"
                      >
                        <Boxes className="w-3.5 h-3.5 text-brand-accent" />
                        <span className="font-medium">Add Container (Custom)</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setShowAddMenu(false);
                          setShowFloorStockPicker(true);
                        }}
                        className="w-full text-left px-3 py-2 text-xs text-content-primary hover:bg-surface-secondary flex items-center space-x-2 transition-colors border-t border-divider/60 cursor-pointer"
                      >
                        <Package className="w-3.5 h-3.5 text-amber-600" />
                        <span className="font-medium">Add Floor Stock (Loose)</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Search & Quick Batch Helpers */}
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="relative flex-1 min-w-[140px]">
              <Search className="w-3 h-3 text-content-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={cargoSearchQuery}
                onChange={(e) => setCargoSearchQuery(e.target.value)}
                placeholder="Filter invoice # or pallet #..."
                className="w-full bg-input-bg border border-divider rounded-lg pl-7 pr-2.5 py-1.5 text-[11px] text-content-primary focus:outline-none focus:border-brand-primary"
              />
            </div>
            <button
              type="button"
              onClick={handleSelectAllUnassignedPallets}
              className="px-2 py-1 text-[11px] rounded-lg bg-surface-secondary hover:bg-surface text-content-primary border border-divider font-medium cursor-pointer"
              title="Select all unassigned pallets"
            >
              Pick Unassigned
            </button>
            <button
              type="button"
              onClick={handleSelectAllPallets}
              className="px-2 py-1 text-[11px] rounded-lg bg-surface-secondary hover:bg-surface text-content-primary border border-divider font-medium cursor-pointer"
              title="Fill active container with up to 34 pallets"
            >
              All
            </button>
            <button
              type="button"
              onClick={handleDeselectAllPallets}
              className="px-2 py-1 text-[11px] rounded-lg bg-surface-secondary hover:bg-surface text-content-primary border border-divider font-medium cursor-pointer"
              title="Unload all pallets from active container"
            >
              None
            </button>
          </div>

          {/* Top Multi-Select Action Bar */}
          {selectedPalletKeys.size > 0 && (
            <div
              data-testid="pallet-batch-action-bar"
              className="p-2.5 rounded-xl bg-brand-primary-soft/50 border border-brand-primary/40 flex flex-wrap items-center justify-between gap-2 shadow-sm shrink-0"
            >
              <div className="text-xs font-bold text-content-primary">
                {selectedPalletKeys.size} pallet{selectedPalletKeys.size === 1 ? '' : 's'} selected
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {hasActiveContainer && (
                  <button
                    type="button"
                    data-testid="assign-selected-pallets-btn"
                    onClick={() => handleAssignSelectedToContainer(false)}
                    className="px-3 py-1.5 rounded-lg bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text text-xs font-bold shadow-xs inline-flex items-center space-x-1 cursor-pointer"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>Add to {activeContainer.containerNumber || activeContainer.label}</span>
                  </button>
                )}
                <button
                  type="button"
                  data-testid="assign-selected-new-container-btn"
                  onClick={() => handleAssignSelectedToContainer(true)}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                    hasActiveContainer
                      ? 'bg-surface hover:bg-surface-secondary border border-divider text-content-primary'
                      : 'bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text shadow-xs font-bold'
                  }`}
                  title="Create a new container and load selected pallets into it"
                >
                  + New Container
                </button>
                <button
                  type="button"
                  onClick={handleRemoveSelectedFromContainers}
                  className="px-2 py-1.5 rounded-lg text-[11px] font-medium text-content-secondary hover:text-state-error cursor-pointer"
                >
                  Unassign
                </button>
              </div>
            </div>
          )}

          {/* Invoice Accordion Blocks */}
          <div className="space-y-2.5 lg:min-h-0 lg:overflow-y-auto lg:pr-1">
            {filteredInvoiceGroups.length === 0 ? (
              <div className="p-8 text-center text-xs text-content-secondary border border-dashed border-divider rounded-xl space-y-2">
                <p>No invoices or pallets match your filter.</p>
                <button
                  type="button"
                  onClick={() => setShowPullInvoiceModal(true)}
                  className="px-3 py-1.5 rounded-lg bg-brand-primary text-brand-primary-text text-xs font-semibold cursor-pointer"
                >
                  + Add Ready Invoice from Warehouse
                </button>
              </div>
            ) : (
              filteredInvoiceGroups.map((group) => {
                const isExpanded = !collapsedInvoices.has(group.invoiceNumber);
                const groupKeys = group.pallets.map((p) => getPalletKey(p));
                const checkedCountInGroup = groupKeys.filter((k) => selectedPalletKeys.has(k)).length;
                const allGroupChecked = groupKeys.length > 0 && checkedCountInGroup === groupKeys.length;
                const someGroupChecked = checkedCountInGroup > 0 && checkedCountInGroup < groupKeys.length;
                const allPlaced = group.allocatedAnywhereCount === group.pallets.length;

                return (
                  <div
                    key={group.invoiceNumber}
                    data-testid={`invoice-group-${group.invoiceNumber}`}
                    className="rounded-xl border border-divider bg-surface-secondary/35 overflow-hidden"
                  >
                    {/* Invoice Block Header */}
                    <div className="px-3 py-2.5 bg-surface flex items-center justify-between gap-2 border-b border-divider/60">
                      <div className="flex items-center space-x-2 min-w-0">
                        <input
                          type="checkbox"
                          checked={allGroupChecked}
                          ref={(el) => {
                            if (el) el.indeterminate = someGroupChecked;
                          }}
                          onChange={() => toggleInvoiceGroupSelection(group)}
                          aria-label={`Select all pallets in invoice ${group.invoiceNumber}`}
                          className="rounded border-divider bg-input-bg text-brand-primary focus:ring-0 cursor-pointer shrink-0"
                        />
                        <button
                          type="button"
                          onClick={() => toggleInvoiceExpanded(group.invoiceNumber)}
                          className="flex items-center space-x-1.5 min-w-0 text-left cursor-pointer"
                        >
                          {isExpanded ? (
                            <ChevronDown className="w-4 h-4 text-content-secondary shrink-0" />
                          ) : (
                            <ChevronRight className="w-4 h-4 text-content-secondary shrink-0" />
                          )}
                          <FileText className="w-3.5 h-3.5 text-brand-primary shrink-0" />
                          <span className="text-xs font-bold text-content-primary shrink-0 whitespace-nowrap">
                            #{group.invoiceNumber}
                          </span>
                          {group.brandLabel && (
                            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200 truncate max-w-[80px] hidden xl:inline-block">
                              {group.brandLabel}
                            </span>
                          )}
                        </button>
                      </div>

                      <div className="flex items-center space-x-1.5 shrink-0">
                        <span className="text-[10px] text-content-secondary hidden sm:inline">
                          Gross: {group.totalGrossKg.toLocaleString()} kg
                        </span>
                        <span
                          className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${
                            allPlaced
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-amber-50 text-amber-800 border-amber-200'
                          }`}
                        >
                          {group.allocatedAnywhereCount}/{group.pallets.length} placed
                        </span>
                        <button
                          type="button"
                          data-testid={`remove-invoice-btn-${group.invoiceNumber}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRemoveInvoiceFromPlan(group.invoiceNumber, group.pallets);
                          }}
                          className="p-1 rounded-md text-content-muted hover:text-state-error hover:bg-red-50 transition-colors cursor-pointer"
                          title={`Remove invoice #${group.invoiceNumber} from this plan`}
                          aria-label={`Remove invoice ${group.invoiceNumber}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Pallets Inside Invoice Block */}
                    {isExpanded && (
                      <div className="p-2 space-y-1.5">
                        {group.pallets.map((p) => {
                          const palletIdx = pallets.findIndex((other) => other.palletNumber === p.palletNumber);
                          const pKey = getPalletKey(p);
                          const isCheckedForBatch = selectedPalletKeys.has(pKey);
                          const assignedContId = palletAllocationMap[p.palletNumber];
                          const isInActive = assignedContId === activeContainer.id;
                          const cIdx = containers.findIndex((c) => c.id === assignedContId);
                          const contPallets = cIdx >= 0
                            ? pallets.filter((other) => palletAllocationMap[other.palletNumber] === assignedContId)
                            : [];
                          const slotNum = cIdx >= 0
                            ? contPallets.findIndex((other) => other.palletNumber === p.palletNumber) + 1
                            : -1;

                          return (
                            <div
                              key={pKey}
                              draggable
                              onDragStart={(e) => {
                                setDraggedPalletNumber(p.palletNumber);
                                e.dataTransfer.setData('text/plain', p.palletNumber);
                                e.dataTransfer.effectAllowed = 'move';
                              }}
                              onDragEnd={() => {
                                setDraggedPalletNumber(null);
                                setDragOverContainerId(null);
                                if (autoScrollTimerRef.current) {
                                  window.clearInterval(autoScrollTimerRef.current);
                                  autoScrollTimerRef.current = null;
                                }
                              }}
                              onClick={() => togglePalletSelection(pKey)}
                              className={`p-2.5 rounded-xl border cursor-pointer transition-all select-none ${
                                draggedPalletNumber === p.palletNumber
                                  ? 'opacity-40 border-brand-primary scale-98 shadow-md'
                                  : isCheckedForBatch
                                  ? 'bg-brand-primary-soft/60 border-brand-primary ring-1 ring-brand-primary/30'
                                  : isInActive
                                  ? 'bg-surface border-emerald-300/80 shadow-2xs'
                                  : assignedContId
                                  ? 'bg-sky-50/40 border-sky-200'
                                  : 'bg-surface border-divider hover:border-brand-primary/40'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center space-x-2 min-w-0">
                                  <GripVertical className="w-3.5 h-3.5 text-content-muted shrink-0 cursor-grab active:cursor-grabbing" />
                                  <input
                                    type="checkbox"
                                    checked={isCheckedForBatch}
                                    onClick={(e) => e.stopPropagation()}
                                    onChange={() => togglePalletSelection(pKey)}
                                    aria-label={`Select pallet ${p.palletNumber}`}
                                    className="rounded border-divider bg-input-bg text-brand-primary focus:ring-0 cursor-pointer shrink-0"
                                  />
                                  <div className="min-w-0">
                                    <div className="flex items-center space-x-1.5 flex-wrap gap-y-0.5">
                                      <span className="text-xs font-bold text-content-primary">
                                        #{p.palletNumber}
                                      </span>
                                      <span className="text-[11px] text-content-secondary">
                                        {p.boxCount || 0}u &bull; {p.grossWeightKg} kg
                                      </span>
                                      {p.isSplitPiece && (
                                        <span className="text-[9px] font-bold px-1.5 py-0.2 rounded border bg-purple-50 text-purple-700 border-purple-200">
                                          SPLIT
                                        </span>
                                      )}
                                      {p.parentPalletNumber && (
                                        <span className="text-[9px] font-bold px-1.5 py-0.2 rounded border bg-amber-50 text-amber-800 border-amber-200">
                                          Ex-PLT #{p.parentPalletNumber}
                                        </span>
                                      )}
                                    </div>
                                    {p.modelCode && (
                                      <div className="text-[10px] text-content-muted truncate max-w-[200px]">
                                        {p.modelCode}
                                      </div>
                                    )}
                                  </div>
                                </div>

                                <div className="flex items-center space-x-1 shrink-0">
                                  {cIdx >= 0 ? (
                                    <span
                                      className={`text-[10px] font-semibold px-2 py-0.5 rounded-md border inline-flex items-center space-x-1 ${
                                        isInActive
                                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                          : 'bg-sky-50 text-sky-700 border-sky-200'
                                      }`}
                                    >
                                      <span>C{cIdx + 1} &bull; S{slotNum}</span>
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          movePalletToContainer(p.palletNumber, null);
                                        }}
                                        className="hover:text-state-error ml-0.5 cursor-pointer"
                                        title="Unassign from container"
                                      >
                                        <X className="w-2.5 h-2.5" />
                                      </button>
                                    </span>
                                  ) : hasActiveContainer ? (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        togglePalletAllocation(p.palletNumber);
                                      }}
                                      className="text-[10px] font-semibold px-2 py-0.5 rounded-md border bg-slate-100 hover:bg-brand-primary hover:text-brand-primary-text hover:border-brand-primary text-slate-700 border-slate-200 transition-colors cursor-pointer"
                                      title={`Quick load into ${activeContainer.label}`}
                                    >
                                      + Load C{activeContainerIndex + 1}
                                    </button>
                                  ) : (
                                    <span className="text-[10px] font-medium px-2 py-0.5 rounded-md bg-surface-secondary text-content-muted border border-divider">
                                      Unallocated
                                    </span>
                                  )}

                                  {(p.boxCount || 0) > 1 && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleOpenSplitMove(p);
                                      }}
                                      className="p-1 text-content-muted hover:text-brand-primary transition-colors cursor-pointer"
                                      title="Split / Move Units"
                                    >
                                      <Scissors className="w-3 h-3" />
                                    </button>
                                  )}
                                  {palletIdx !== -1 && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleOpenEditPallet(palletIdx);
                                      }}
                                      className="p-1 text-content-muted hover:text-brand-primary transition-colors cursor-pointer"
                                      title="Edit Pallet Details"
                                    >
                                      <Edit2 className="w-3 h-3" />
                                    </button>
                                  )}
                                  {palletIdx !== -1 && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleDeletePallet(palletIdx);
                                      }}
                                      className="p-1 text-content-muted hover:text-state-error transition-colors cursor-pointer"
                                      title="Delete Pallet"
                                    >
                                      <Trash2 className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                              </div>

                              {p.mergedTransfers && p.mergedTransfers.length > 0 && (
                                <div className="mt-1.5 pt-1 border-t border-divider/60 space-y-1 pl-6">
                                  {p.mergedTransfers.map((mt, mtIdx) => (
                                    <div
                                      key={`${mt.fromPalletNumber}-${mtIdx}`}
                                      className="flex items-center justify-between text-[10px] bg-brand-primary-soft/30 px-2 py-0.5 rounded border border-brand-primary/20"
                                    >
                                      <span className="text-content-primary">
                                        +{mt.units}u from #{mt.fromPalletNumber} ({mt.grossWeightKg} kg)
                                      </span>
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleUndoMergeTransfer(p, mtIdx);
                                        }}
                                        className="text-content-muted hover:text-state-error p-0.5 cursor-pointer"
                                        title="Undo merge transfer"
                                      >
                                        <Undo2 className="w-3 h-3" />
                                      </button>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
        </div>

        {/* =========================================================================
            RIGHT COLUMN: Visual Container Bay, Equipment Inputs & VGM (7 Cols)
            ========================================================================= */}
        <div className="lg:col-span-7 flex flex-col space-y-4">
          {/* Container Selection / Carousel Bar */}
          <div className="p-3.5 bg-surface border border-divider rounded-2xl shadow-xs space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center space-x-2">
                <span className="text-xs font-bold text-content-primary uppercase tracking-wider">
                  Containers ({containers.length})
                </span>
                <span className="text-[11px] text-content-muted hidden sm:inline">
                  Switch containers, check readiness, or add more anytime
                </span>
              </div>

              <div className="flex items-center space-x-2">
                <button
                  type="button"
                  data-testid="add-new-container-btn"
                  onClick={handleQuickAddContainer}
                  className="px-2.5 py-1.5 rounded-lg bg-surface-secondary hover:bg-brand-primary-soft text-content-primary hover:text-brand-primary border border-divider hover:border-brand-primary/40 text-xs font-semibold inline-flex items-center space-x-1 cursor-pointer transition-colors"
                  title="Add another 20' GP Container to this plan"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>New Container</span>
                </button>

                {/* Prev / Next Carousel Arrow Controls */}
                <div className="flex items-center space-x-1">
                  <button
                    type="button"
                    onClick={handlePrevContainer}
                    disabled={!hasActiveContainer || activeContainerIndex === 0}
                    className={`p-1.5 rounded-lg border transition-all ${
                      !hasActiveContainer || activeContainerIndex === 0
                        ? 'border-divider text-content-muted/40 cursor-not-allowed bg-surface-secondary/40'
                        : 'border-divider bg-surface hover:bg-surface-secondary text-content-primary hover:border-brand-primary cursor-pointer shadow-xs'
                    }`}
                    title="Previous Container"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <span className="text-[11px] font-semibold text-content-secondary px-1">
                    {containers.length === 0 ? '0 / 0' : `${activeContainerIndex + 1} / ${containers.length}`}
                  </span>
                  <button
                    type="button"
                    onClick={handleNextContainer}
                    disabled={!hasActiveContainer || activeContainerIndex >= containers.length - 1}
                    className={`p-1.5 rounded-lg border transition-all ${
                      !hasActiveContainer || activeContainerIndex >= containers.length - 1
                        ? 'border-divider text-content-muted/40 cursor-not-allowed bg-surface-secondary/40'
                        : 'border-divider bg-surface hover:bg-surface-secondary text-content-primary hover:border-brand-primary cursor-pointer shadow-xs'
                    }`}
                    title="Next Container"
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>

            {/* Scrollable Container Carousel Track */}
            <div
              ref={containerTabsRef}
              onDragOver={handleDragOverCarousel}
              onDragLeave={handleDragLeaveCarousel}
              className="flex items-center space-x-2.5 overflow-x-auto pb-1.5 pt-0.5 max-w-full scroll-smooth select-none focus:outline-none focus:ring-0 custom-horizontal-scrollbar"
              style={{ scrollbarWidth: 'thin' }}
            >
              {containers.length === 0 ? (
                <div
                  data-testid="clean-slate-containers-banner"
                  className="w-full py-2.5 px-3 rounded-xl border border-dashed border-divider bg-surface-secondary/40 text-xs text-content-secondary flex items-center justify-between gap-2"
                >
                  <span>Clean slate — no containers added yet. Click <strong>+ New Container</strong> or select pallets and choose <strong>+ New Container</strong>.</span>
                </div>
              ) : containers.map((cont, idx) => {
                const isActive = cont.id === activeContainer.id;
                const isDragOver = dragOverContainerId === cont.id;
                const contPalletsCount = pallets.filter((p) => palletAllocationMap[p.palletNumber] === cont.id).length;
                const contSpecs = CONTAINER_SPECS[cont.containerType] || CONTAINER_SPECS['20GP'];
                const contReady = isContainerItemSpecsReady(cont, contPalletsCount);

                return (
                  <div
                    key={cont.id}
                    data-container-id={cont.id}
                    onClick={() => selectActiveContainer(cont.id)}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dragOverContainerId !== cont.id) {
                        setDragOverContainerId(cont.id);
                        selectActiveContainer(cont.id);
                      }
                    }}
                    onDragLeave={(e) => {
                      if (e.currentTarget.contains(e.relatedTarget as Node)) return;
                      if (dragOverContainerId === cont.id) {
                        setDragOverContainerId(null);
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const pNum = e.dataTransfer.getData('text/plain') || draggedPalletNumber;
                      if (pNum) {
                        movePalletToContainer(pNum, cont.id);
                        selectActiveContainer(cont.id);
                      }
                      setDragOverContainerId(null);
                      setDraggedPalletNumber(null);
                    }}
                    className={`px-3.5 py-2 rounded-xl border text-xs font-semibold flex items-center space-x-2 cursor-pointer transition-all shrink-0 select-none ${
                      isDragOver
                        ? 'border-brand-primary ring-2 ring-brand-primary/40 bg-brand-primary/10 scale-102 shadow-md'
                        : isActive
                        ? 'bg-brand-primary text-brand-primary-text border-brand-primary shadow-sm'
                        : 'bg-surface-secondary hover:bg-surface text-content-primary border-divider hover:border-brand-primary/50'
                    }`}
                  >
                    {contReady ? (
                      <span title="Container Ready (Specs filled)" className="shrink-0 flex items-center">
                        <CheckCircle2
                          className={`w-3.5 h-3.5 ${isActive ? 'text-emerald-200' : 'text-emerald-600'}`}
                        />
                      </span>
                    ) : (
                      <span title="Draft — needs pallets or Container/Seal No." className="shrink-0 flex items-center">
                        <Clock
                          className={`w-3.5 h-3.5 ${isActive ? 'text-amber-200' : 'text-amber-500'}`}
                        />
                      </span>
                    )}
                    <span className="truncate max-w-[130px]">
                      {cont.containerNumber ? cont.containerNumber : `Container ${idx + 1}`}
                    </span>
                    <span
                      className={`text-[10px] px-1.5 py-0.2 rounded-full shrink-0 ${
                        isActive
                          ? 'bg-white/20 text-white font-bold'
                          : 'bg-surface border border-divider text-content-secondary'
                      }`}
                    >
                      {contPalletsCount}/{contSpecs.maxPallets}p
                    </span>
                    {containers.length > 0 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteContainer(cont.id);
                        }}
                        className={`p-0.5 rounded hover:bg-red-500/20 shrink-0 ${
                          isActive ? 'text-white/80 hover:text-white' : 'text-content-muted hover:text-state-error'
                        }`}
                        title="Remove container"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Visual Container Floorplan Load Grid */}
          <div ref={bayGridRef} className="p-5 bg-surface border border-divider rounded-2xl space-y-3.5 shadow-sm">
            <div className="flex items-center justify-between">
              <div className="flex items-center space-x-2">
                <span className="text-xs font-bold text-content-primary uppercase tracking-wider">
                  Container Bay Load Grid
                </span>
                <span className="text-[11px] font-semibold text-brand-primary">
                  {hasActiveContainer ? `(${allocatedPalletsList.length}/${specs.maxPallets} Pallets)` : '(No Active Container)'}
                </span>
              </div>

              <div className="flex items-center space-x-2">
                <label className="text-xs text-content-secondary font-medium">Equipment:</label>
                <span className="bg-input-bg border border-divider text-xs text-content-primary rounded-lg px-2.5 py-1 font-semibold shadow-2xs">
                  20Ft Container
                </span>
              </div>
            </div>

            {!hasActiveContainer ? (
              <div
                data-testid="clean-slate-empty-bay"
                className="p-8 rounded-xl border border-dashed border-divider bg-surface-secondary/50 text-center space-y-3"
              >
                <Boxes className="w-8 h-8 text-content-muted mx-auto" />
                <div className="space-y-1">
                  <p className="text-sm font-bold text-content-primary">No Containers Planned Yet</p>
                  <p className="text-xs text-content-secondary max-w-md mx-auto">
                    All {pallets.length} loaded pallet{pallets.length === 1 ? '' : 's'} start unallocated on the left. Add Container 1 to begin manual bay planning.
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="empty-bay-add-container-btn"
                  onClick={handleQuickAddContainer}
                  className="px-4 py-2 rounded-xl bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text text-xs font-bold inline-flex items-center space-x-1.5 shadow-xs cursor-pointer transition-colors"
                >
                  <Plus className="w-4 h-4" />
                  <span>Add Container 1</span>
                </button>
              </div>
            ) : (
            <>
            {allocatedPalletsList.length === 0 && (
              <div className="px-3.5 py-2.5 rounded-xl bg-brand-primary-soft/40 border border-brand-primary/25 text-xs text-content-primary flex items-center justify-between gap-2">
                <span>
                  <strong>{activeContainer.label}</strong> is empty. Check pallets inside any invoice on the left and click <strong>Add to {activeContainer.label}</strong>, or drag pallets directly below.
                </span>
              </div>
            )}

            {/* Graphic 2-row container floorplan */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
              }}
              onDrop={(e) => {
                e.preventDefault();
                const pNum = e.dataTransfer.getData('text/plain') || draggedPalletNumber;
                if (pNum) {
                  movePalletToContainer(pNum, activeContainer.id);
                }
                setDraggedPalletNumber(null);
                setDragOverContainerId(null);
                setDragOverSlotIdx(null);
              }}
              className="p-4 bg-surface-secondary border border-divider rounded-xl transition-colors hover:border-brand-primary/40"
            >
              <div className="text-[9px] font-mono text-content-muted mb-2.5 flex justify-between uppercase tracking-wider">
                <span>DOOR END &rarr;</span>
                <span className="font-bold text-content-secondary">BAY INTERIOR ({activeContainer.containerType})</span>
                <span>&larr; NOSE / FRONT</span>
              </div>

              {/* Unified Non-Scrolling Container Bay Interior with Drag & Drop Slot Reordering */}
              <div
                data-testid="container-bay-slot-grid"
                className="grid gap-2.5"
                style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))' }}
              >
                {Array.from({ length: specs.maxPallets }).map((_, slotIdx) => {
                  const pallet = activeContainerSlots[slotIdx];
                  const isDragTarget = dragOverSlotIdx === slotIdx;
                  return (
                    <div
                      key={`slot-${slotIdx}`}
                      data-testid={`bay-slot-card-${slotIdx}`}
                      draggable={Boolean(pallet)}
                      onDragStart={(e) => {
                        if (!pallet) return;
                        setDraggedPalletNumber(pallet.palletNumber);
                        e.dataTransfer.setData('text/plain', pallet.palletNumber);
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onDragEnd={() => {
                        setDraggedPalletNumber(null);
                        setDragOverSlotIdx(null);
                      }}
                      onDragOver={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        e.dataTransfer.dropEffect = 'move';
                        if (dragOverSlotIdx !== slotIdx) {
                          setDragOverSlotIdx(slotIdx);
                        }
                      }}
                      onDragLeave={(e) => {
                        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
                        if (dragOverSlotIdx === slotIdx) {
                          setDragOverSlotIdx(null);
                        }
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const pNum = e.dataTransfer.getData('text/plain') || draggedPalletNumber;
                        if (pNum) {
                          handleDropOnSlot(slotIdx, pNum);
                        }
                        setDragOverSlotIdx(null);
                        setDraggedPalletNumber(null);
                      }}
                      className={`group relative min-h-[68px] rounded-xl border flex flex-col items-center justify-center px-1.5 py-2 text-center transition-all select-none ${
                        isDragTarget
                          ? 'ring-2 ring-brand-primary border-brand-primary bg-brand-primary-soft scale-102 shadow-md'
                          : pallet
                          ? 'bg-brand-primary-soft border-brand-primary/50 text-brand-primary shadow-xs hover:border-brand-primary cursor-grab active:cursor-grabbing'
                          : 'bg-surface border-dashed border-divider text-content-muted hover:border-brand-primary/40'
                      }`}
                      title={pallet ? `Pallet ${pallet.palletNumber} (Slot ${slotIdx + 1}) - Drag to reorder, move or unallocate` : `Empty Slot ${slotIdx + 1} - Drag pallet here`}
                    >
                      {pallet ? (
                        <>
                          <span className="text-[9px] font-semibold text-content-muted leading-none mb-1">
                            S{slotIdx + 1}
                          </span>
                          <div className="flex items-center justify-center gap-1 max-w-full">
                            <span className="text-[11px] font-bold leading-tight break-words text-brand-primary">
                              {pallet.palletNumber}
                            </span>
                            {pallet.isSplitPiece && (
                              <span className="text-[8px] font-bold px-1 py-0 rounded bg-purple-100 text-purple-700 shrink-0">
                                SPLIT
                              </span>
                            )}
                          </div>
                          <span className="text-[10px] font-medium text-content-secondary mt-1 whitespace-nowrap">
                            {pallet.boxCount ? `${pallet.boxCount}u · ` : ''}{pallet.grossWeightKg.toLocaleString()} kg
                          </span>
                          {/* Explicit Unallocate Action on hover */}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              movePalletToContainer(pallet.palletNumber, null);
                            }}
                            className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-surface border border-divider text-content-muted hover:text-state-error hover:border-state-error/40 items-center justify-center shadow-xs transition-opacity hidden group-hover:flex"
                            title={`Unallocate ${pallet.palletNumber}`}
                          >
                            <X className="w-2.5 h-2.5" />
                          </button>
                        </>
                      ) : (
                        <span className="text-[10px] font-medium text-content-muted">Slot {slotIdx + 1}</span>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Utilization Bars */}
              <div className="grid grid-cols-2 gap-4 mt-3 pt-3 border-t border-divider text-[11px] font-mono">
                <div>
                  <div className="flex justify-between text-content-secondary mb-1">
                    <span>Pallet Capacity</span>
                    <span className="text-content-primary font-semibold">
                      {allocatedPalletsList.length} / {specs.maxPallets} ({palletUtilPct}%)
                    </span>
                  </div>
                  <div className="h-2 bg-surface rounded-full overflow-hidden border border-divider">
                    <div
                      className="h-full bg-brand-primary transition-all duration-300"
                      style={{ width: `${palletUtilPct}%` }}
                    />
                  </div>
                </div>

                <div>
                  <div className="flex justify-between text-content-secondary mb-1">
                    <span>Payload Weight</span>
                    <span className={isOverweight ? 'text-state-error font-bold' : 'text-content-primary font-semibold'}>
                      {cargoGrossWeight.toLocaleString()} / {specs.maxPayloadKg.toLocaleString()} kg ({weightUtilPct}%)
                    </span>
                  </div>
                  <div className="h-2 bg-surface rounded-full overflow-hidden border border-divider">
                    <div
                      className={`h-full transition-all duration-300 ${
                        isOverweight ? 'bg-state-error' : 'bg-state-success'
                      }`}
                      style={{ width: `${weightUtilPct}%` }}
                    />
                  </div>
                </div>
              </div>
            </div>
            </>
            )}
          </div>

          {/* Equipment, Transport & Customs Inputs for the Active Container (Saved to DG, BL & Warehouse Ledger) */}
          <div ref={specsSectionRef} className={`p-5 bg-surface border rounded-2xl space-y-3.5 shadow-sm transition-colors ${
            highlightMissingSpecs ? 'border-rose-400 ring-2 ring-rose-500/15' : 'border-divider'
          }`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center space-x-2">
                <Scale className="w-4 h-4 text-brand-primary" />
                <h3 className="text-xs font-bold text-content-primary uppercase tracking-wider">
                  Container &amp; Dispatch Specifications
                </h3>
              </div>
              <span className="text-[10px] font-mono text-content-muted">
                {hasActiveContainer ? `Editing: ${activeContainer.containerNumber || activeContainer.label}` : 'Add a container for Container/Seal specs'}
              </span>
            </div>

            {highlightMissingSpecs && (() => {
              const missingList: string[] = [];
              if (containers.length === 0) {
                missingList.push('Add at least 1 container and assign pallets');
              }
              containers.forEach((c, idx) => {
                const cLabel = c.label || `Container ${idx + 1}`;
                const cMissing: string[] = [];
                if (!c.containerNumber.trim() || /^Container\s+\d+$/i.test(c.containerNumber.trim())) {
                  cMissing.push('Container No.');
                }
                if (!c.sealNumber.trim()) {
                  cMissing.push('Seal No.');
                }
                if (cMissing.length > 0) {
                  missingList.push(`${cLabel}: ${cMissing.join(', ')}`);
                }
              });
              const sharedMissing: string[] = [];
              if (!bookingNumber.trim()) sharedMissing.push('Booking No.');
              if (!carrierName.trim()) sharedMissing.push('Carrier');
              if (!vesselName.trim()) sharedMissing.push('Vessel');
              if (sharedMissing.length > 0) {
                missingList.push(`Shipment: ${sharedMissing.join(', ')}`);
              }
              if (missingList.length === 0) return null;
              return (
                <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-[11px] flex items-start space-x-2">
                  <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0 mt-0.5" />
                  <span>
                    <strong>Complete before Download / Dispatch:</strong> {missingList.join(' | ')}. Fill out all fields and click <strong>Save</strong> at the bottom.
                  </span>
                </div>
              );
            })()}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-[11px] font-medium text-content-secondary">
                    Container Number *
                  </label>
                  <span className="text-[10px] text-brand-primary font-semibold">{activeContainer.label}</span>
                </div>
                <input
                  type="text"
                  disabled={!hasActiveContainer}
                  value={activeContainer.containerNumber}
                  onChange={(e) => updateActiveContainer({ containerNumber: e.target.value.toUpperCase() })}
                  placeholder={hasActiveContainer ? 'e.g. MSKU1234567' : 'Add a container first'}
                  className={`w-full bg-input-bg border rounded-lg px-3 py-2 text-content-primary font-mono uppercase focus:outline-none focus:border-brand-primary disabled:opacity-50 disabled:cursor-not-allowed ${
                    hasActiveContainer && highlightMissingSpecs && (!activeContainer.containerNumber.trim() || /^Container\s+\d+$/i.test(activeContainer.containerNumber.trim()))
                      ? 'border-rose-400 bg-rose-50/40'
                      : 'border-divider'
                  }`}
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-[11px] font-medium text-content-secondary">
                    Seal Number *
                  </label>
                  <span className="text-[10px] text-brand-primary font-semibold">{activeContainer.label}</span>
                </div>
                <input
                  type="text"
                  disabled={!hasActiveContainer}
                  value={activeContainer.sealNumber}
                  onChange={(e) => updateActiveContainer({ sealNumber: e.target.value.toUpperCase() })}
                  placeholder={hasActiveContainer ? 'e.g. SL987654' : 'Add a container first'}
                  className={`w-full bg-input-bg border rounded-lg px-3 py-2 text-content-primary font-mono uppercase focus:outline-none focus:border-brand-primary disabled:opacity-50 disabled:cursor-not-allowed ${
                    hasActiveContainer && highlightMissingSpecs && !activeContainer.sealNumber.trim()
                      ? 'border-rose-400 bg-rose-50/40'
                      : 'border-divider'
                  }`}
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-[11px] font-medium text-content-secondary">
                    Container Tare Weight (kg)
                  </label>
                  <span className="text-[10px] text-brand-primary font-semibold">{activeContainer.label}</span>
                </div>
                <input
                  type="number"
                  min={0}
                  disabled={!hasActiveContainer}
                  value={activeContainer.tareWeightKg || ''}
                  onChange={(e) => updateActiveContainer({ tareWeightKg: Math.max(0, Number(e.target.value) || 0) })}
                  placeholder={hasActiveContainer ? 'e.g. 2200' : 'Add a container first'}
                  className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary font-mono focus:outline-none focus:border-brand-primary disabled:opacity-50 disabled:cursor-not-allowed"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-content-secondary mb-1">
                  Carrier Booking Reference *
                </label>
                <input
                  type="text"
                  value={bookingNumber}
                  onChange={(e) => setBookingNumber(e.target.value)}
                  placeholder="e.g. AMC2616964"
                  className={`w-full bg-input-bg border rounded-lg px-3 py-2 text-content-primary font-mono focus:outline-none focus:border-brand-primary ${
                    highlightMissingSpecs && !bookingNumber.trim()
                      ? 'border-rose-400 bg-rose-50/40'
                      : 'border-divider'
                  }`}
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-content-secondary mb-1">
                  Carrier / Shipping Line *
                </label>
                <ShippingLineSelect
                  value={carrierName}
                  onChange={setCarrierName}
                  hasError={Boolean(highlightMissingSpecs && !carrierName.trim())}
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-content-secondary mb-1">
                  Vessel Name * &amp; Voyage Number
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={vesselName}
                    onChange={(e) => setVesselName(e.target.value)}
                    placeholder="e.g. BROOKLYN BRIDGE"
                    className={`w-full bg-input-bg border rounded-lg px-3 py-2 text-content-primary font-mono focus:outline-none focus:border-brand-primary ${
                      highlightMissingSpecs && !vesselName.trim()
                        ? 'border-rose-400 bg-rose-50/40'
                        : 'border-divider'
                    }`}
                  />
                  <input
                    type="text"
                    value={voyageNumber}
                    onChange={(e) => setVoyageNumber(e.target.value)}
                    placeholder="e.g. 0184E"
                    className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary font-mono focus:outline-none focus:border-brand-primary"
                  />
                </div>
              </div>

              {/* Customs & Dispatch Dates (Previously in Dispatch Popup) */}
              <div className="sm:col-span-2 pt-2 border-t border-divider/60 grid grid-cols-1 sm:grid-cols-2 gap-3">
                <ShippingBillPairsEditor
                  shippingBillNumbers={shippingBillNumbers}
                  shippingBillDate={shippingBillDate}
                  shippingBillEntries={shippingBillEntries}
                  availableInvoices={Array.from(
                    new Set(
                      pallets
                        .map((p) => (p.invoiceNumber || '').trim())
                        .concat(shipmentJson.invoiceNumbers || [])
                        .map((v) => v.trim())
                        .filter(Boolean)
                    )
                  )}
                  onChange={(next) => {
                    setShippingBillEntries(next.shippingBillEntries);
                    setShippingBillNumbers(next.shippingBillNumbers);
                    setShippingBillDate(next.shippingBillDate);
                    updateActiveContainer({ shippingBillEntries: next.shippingBillEntries });
                  }}
                />

                <div>
                  <label className="block text-[11px] font-medium text-content-secondary mb-1">
                    Stuffing Date
                  </label>
                  <DateInput
                    value={stuffingDate}
                    onChange={(val) => setStuffingDate(val)}
                    placeholder="DD/MM/YYYY"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-content-secondary mb-1">
                    Port Gate-in Date
                  </label>
                  <DateInput
                    value={portGateInDate}
                    onChange={(val) => setPortGateInDate(val)}
                    placeholder="DD/MM/YYYY"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Real-time SOLAS VGM Indicator Card */}
          <div className="p-4 bg-surface border border-divider rounded-2xl shadow-sm space-y-2">
            <div className="flex items-center justify-between text-xs font-mono">
              <span className="text-content-secondary">Cargo Gross ({cargoGrossWeight.toLocaleString()} kg) + Tare ({Number(activeContainer.tareWeightKg || 0).toLocaleString()} kg)</span>
              <span className="text-content-muted">=</span>
              <span className="text-state-success font-bold">VGM: {vgmWeightKg.toLocaleString()} kg</span>
            </div>

            <div className="flex items-center justify-between text-[11px] font-mono text-content-secondary border-t border-divider/60 pt-1.5">
              <span>Boxes: {totalAllocatedBoxes}</span>
              <span>Net: {cargoNetWeight.toLocaleString()} kg</span>
              <span>Gross: {cargoGrossWeight.toLocaleString()} kg</span>
            </div>
          </div>
        </div>
      </div>

      {/* =========================================================================
          CONTAINER PLAN MASTER WYSIWYG TABLE (Modeled after MAY 26-27.xlsx)
          ========================================================================= */}
      <div className="bg-surface border border-divider rounded-2xl shadow-sm overflow-hidden mt-6">
        {/* Header Bar */}
        <div className="p-4 sm:p-5 border-b border-divider flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-surface-secondary/30">
          <div className="flex items-center space-x-3">
            <div className="p-2 rounded-xl bg-brand-primary-soft text-brand-primary">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h3 className="text-sm font-bold text-content-primary uppercase tracking-wider">
                  Container Plan
                </h3>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-brand-primary/10 text-brand-primary border border-brand-primary/20">
                  {containers.length} Container{containers.length > 1 ? 's' : ''}
                </span>
              </div>
              <p className="text-xs text-content-secondary mt-0.5">
                Stuffing and multi-container allocation plan modeled after operator master report (MAY 26-27)
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <button
              type="button"
              onClick={handleExportContainerPlanXlsx}
              className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center space-x-2 shadow-xs transition-colors cursor-pointer"
              title="Download Container Plan in Excel (.xlsx)"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download Container Plan (.xlsx)</span>
            </button>
          </div>
        </div>

        {containerPlanData.unallocatedPalletsCount > 0 && (
          <div className="px-5 py-2.5 bg-amber-50 border-b border-amber-200 text-xs text-amber-800 flex items-center justify-between">
            <span>
              <strong>Note:</strong> {containerPlanData.unallocatedPalletsCount} pallet{containerPlanData.unallocatedPalletsCount > 1 ? 's' : ''} currently unallocated on the floor. Drag or assign them to containers above to include them in the container plan.
            </span>
          </div>
        )}

        {/* Scrollable WYSIWYG Excel Grid */}
        <div className="overflow-x-auto custom-horizontal-scrollbar">
          <table className="w-full text-xs text-left border-collapse min-w-[1750px]">
            <thead>
              <tr className="bg-surface-secondary/70 text-content-secondary text-[11px] font-semibold border-b border-divider uppercase tracking-wider">
                <th className="py-3 px-4 min-w-[220px] whitespace-nowrap">Brand / Description</th>
                <th className="py-3 px-3.5 min-w-[130px] whitespace-nowrap">PI No</th>
                <th className="py-3 px-3.5 min-w-[130px] whitespace-nowrap">Pkg. List No.</th>
                <th className="py-3 px-4 min-w-[260px] whitespace-nowrap">Customer</th>
                <th className="py-3 px-3.5 min-w-[180px] whitespace-nowrap">Destn.</th>
                <th className="py-3 px-3.5 min-w-[140px] whitespace-nowrap">Custom Inv.</th>
                <th className="py-3 px-3.5 min-w-[100px] whitespace-nowrap text-center">Contract</th>
                <th className="py-3 px-3.5 min-w-[140px] whitespace-nowrap text-right">Value</th>
                <th className="py-3 px-3.5 min-w-[90px] whitespace-nowrap text-right">Pallets</th>
                <th className="py-3 px-3.5 min-w-[100px] whitespace-nowrap text-right">Qty</th>
                <th className="py-3 px-3.5 min-w-[120px] whitespace-nowrap text-right">GR WT (kg)</th>
                <th className="py-3 px-3.5 min-w-[120px] whitespace-nowrap text-right">NT WT (kg)</th>
                <th className="py-3 px-3.5 min-w-[130px] whitespace-nowrap">SB NO</th>
                <th className="py-3 px-3.5 min-w-[120px] whitespace-nowrap">DATE</th>
                <th className="py-3 px-4 min-w-[170px] whitespace-nowrap">CONTAINER</th>
                <th className="py-3 px-3.5 min-w-[130px] whitespace-nowrap">SEAL</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-divider/60">
              {containerPlanData.containerGroups.map((group, gIdx) => {
                const cont = group.container;
                return (
                  <React.Fragment key={cont.id || gIdx}>
                    {/* Container Banner Row */}
                    <tr className="bg-surface-secondary/40 font-semibold text-content-primary">
                      <td colSpan={16} className="py-3 px-4 text-xs whitespace-nowrap">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center space-x-2.5">
                            <span className="inline-block w-2.5 h-2.5 rounded-full bg-brand-primary" />
                            <span className="font-bold text-sm">{cont.label}</span>
                            <span className="text-content-secondary font-mono text-xs">
                              [{cont.containerNumber || 'Container No Pending'} / Seal: {cont.sealNumber || 'Pending'}]
                            </span>
                          </div>
                          <div className="flex items-center space-x-4 text-xs font-mono text-content-secondary">
                            <span>Tare: {cont.tareWeightKg} kg</span>
                            <span>•</span>
                            <span>Payload: {group.subtotalGrossWeight.toLocaleString()} kg</span>
                            <span>•</span>
                            <span className="text-state-success font-semibold">VGM: {group.vgmKg.toLocaleString()} kg</span>
                          </div>
                        </div>
                      </td>
                    </tr>

                    {/* Line Items */}
                    {group.lineItems.length === 0 ? (
                      <tr>
                        <td colSpan={16} className="py-4 px-4 text-center text-content-muted italic bg-surface whitespace-nowrap">
                          No pallets allocated to {cont.label} yet.
                        </td>
                      </tr>
                    ) : (
                      group.lineItems.map((item) => (
                        <tr key={item.id} className="hover:bg-surface-secondary/30 transition-colors bg-surface">
                          <td className="py-2.5 px-4 font-medium text-content-primary whitespace-nowrap">{item.brand}</td>
                          <td className="py-2.5 px-3.5 font-mono text-content-secondary whitespace-nowrap">{item.piNo}</td>
                          <td className="py-2.5 px-3.5 font-mono text-content-secondary whitespace-nowrap">{item.pkgListNo}</td>
                          <td className="py-2.5 px-4 text-content-primary whitespace-nowrap">{item.customer}</td>
                          <td className="py-2.5 px-3.5 text-content-secondary whitespace-nowrap">{item.destination}</td>
                          <td className="py-2.5 px-3.5 font-mono font-semibold text-brand-primary whitespace-nowrap">{item.customInv}</td>
                          <td className="py-2.5 px-3.5 text-center font-mono text-[11px] text-content-secondary whitespace-nowrap">{item.contract}</td>
                          <td className="py-2.5 px-3.5 text-right font-mono text-content-primary whitespace-nowrap">{item.valueFormatted}</td>
                          <td className="py-2.5 px-3.5 text-right font-mono font-bold text-content-primary whitespace-nowrap">{item.palletsCount}</td>
                          <td className="py-2.5 px-3.5 text-right font-mono text-content-primary whitespace-nowrap">{item.quantity.toLocaleString()}</td>
                          <td className="py-2.5 px-3.5 text-right font-mono font-medium text-content-primary whitespace-nowrap">{item.grossWeightKg.toLocaleString()}</td>
                          <td className="py-2.5 px-3.5 text-right font-mono text-content-secondary whitespace-nowrap">{item.netWeightKg.toLocaleString()}</td>
                          <td className="py-2.5 px-3.5 font-mono text-content-secondary whitespace-nowrap">{item.sbNo}</td>
                          <td className="py-2.5 px-3.5 font-mono text-content-secondary whitespace-nowrap">{item.date}</td>
                          <td className="py-2.5 px-4 font-mono font-semibold text-content-primary whitespace-nowrap">{item.containerNo}</td>
                          <td className="py-2.5 px-3.5 font-mono text-content-secondary whitespace-nowrap">{item.sealNo}</td>
                        </tr>
                      ))
                    )}

                    {/* Subtotal Row */}
                    <tr className="bg-surface-secondary/80 font-semibold border-b border-divider text-content-primary">
                      <td colSpan={7} className="py-3 px-4 text-right text-xs uppercase tracking-wider text-content-secondary whitespace-nowrap">
                        Subtotal {cont.label}:
                      </td>
                      <td className="py-3 px-3.5 text-right font-mono whitespace-nowrap">{group.subtotalValueFormatted}</td>
                      <td className="py-3 px-3.5 text-right font-mono text-brand-primary font-bold whitespace-nowrap">{group.subtotalPallets}</td>
                      <td className="py-3 px-3.5 text-right font-mono font-bold whitespace-nowrap">{group.subtotalQty.toLocaleString()}</td>
                      <td className="py-3 px-3.5 text-right font-mono font-bold whitespace-nowrap">{group.subtotalGrossWeight.toLocaleString()}</td>
                      <td className="py-3 px-3.5 text-right font-mono font-bold whitespace-nowrap">{group.subtotalNetWeight.toLocaleString()}</td>
                      <td colSpan={2} className="py-3 px-3.5 whitespace-nowrap" />
                      <td className="py-3 px-4 font-mono text-xs text-content-secondary whitespace-nowrap">{cont.containerNumber || cont.label}</td>
                      <td className="py-3 px-3.5 font-mono text-xs text-content-secondary whitespace-nowrap">{cont.sealNumber || '-'}</td>
                    </tr>
                  </React.Fragment>
                );
              })}
            </tbody>

            {/* Grand Total Footer */}
            <tfoot>
              <tr className="bg-brand-primary-soft/40 border-t-2 border-divider font-bold text-content-primary text-xs">
                <td colSpan={7} className="py-3.5 px-4 text-right uppercase tracking-wider text-content-primary whitespace-nowrap">
                  Grand Total ({containers.length} Container{containers.length > 1 ? 's' : ''}):
                </td>
                <td className="py-3.5 px-3.5 text-right font-mono text-brand-primary whitespace-nowrap">{containerPlanData.grandTotalValueFormatted}</td>
                <td className="py-3.5 px-3.5 text-right font-mono text-brand-primary text-sm font-black whitespace-nowrap">{containerPlanData.grandTotalPallets}</td>
                <td className="py-3.5 px-3.5 text-right font-mono text-sm font-black whitespace-nowrap">{containerPlanData.grandTotalQty.toLocaleString()}</td>
                <td className="py-3.5 px-3.5 text-right font-mono text-sm font-black whitespace-nowrap">{containerPlanData.grandTotalGrossWeight.toLocaleString()}</td>
                <td className="py-3.5 px-3.5 text-right font-mono text-sm font-black whitespace-nowrap">{containerPlanData.grandTotalNetWeight.toLocaleString()}</td>
                <td colSpan={4} className="py-3.5 px-4 text-content-secondary text-[11px] font-normal text-right whitespace-nowrap">
                  All containers combined
                </td>
              </tr>
            </tfoot>
          </table>
        </div>

        {/* Bottom Persistent Save Action Bar */}
        <div className="px-5 py-3.5 bg-surface-secondary/50 border-t border-divider flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center space-x-2 text-xs">
            {isSaved ? (
              <>
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span className="text-emerald-700 font-medium">
                  Container plan &amp; dispatch specifications saved and synced to DG, BL &amp; Warehouse Ledger.
                </span>
              </>
            ) : (
              <>
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                <span className="text-content-secondary">
                  Unsaved changes in container plan or specifications — click <strong className="text-content-primary">Save</strong> to sync.
                </span>
              </>
            )}
          </div>
          <button
            type="button"
            onClick={handleApplyAndSync}
            data-testid="container-plan-save-btn"
            className={`inline-flex items-center justify-center space-x-2 px-5 py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer shrink-0 ${
              isSaved
                ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100'
                : 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-md shadow-emerald-600/25'
            }`}
          >
            {isSaved ? (
              <>
                <CheckCircle2 className="w-4 h-4" />
                <span>Saved</span>
              </>
            ) : (
              <>
                <Save className="w-4 h-4" />
                <span>Save</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Edit / Add Pallet Modal */}
      {showPalletForm && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-surface border border-divider rounded-2xl max-w-md w-full p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between pb-2 border-b border-divider">
              <h4 className="text-xs font-bold text-content-primary uppercase tracking-wider">
                {editingPalletIndex !== null ? 'Edit Pallet' : 'Add New Pallet'}
              </h4>
              <button
                type="button"
                onClick={() => setShowPalletForm(false)}
                className="text-content-muted hover:text-content-primary cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="block text-[11px] font-medium text-content-secondary mb-1">
                  Pallet ID / Number
                </label>
                <input
                  type="text"
                  placeholder="e.g. P-01"
                  value={palletForm.palletNumber}
                  onChange={(e) => setPalletForm((prev) => ({ ...prev, palletNumber: e.target.value }))}
                  className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary font-mono focus:outline-none focus:border-brand-primary"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-content-secondary mb-1">
                  Model / Description
                </label>
                <input
                  type="text"
                  placeholder="e.g. Model Code"
                  value={palletForm.modelCode}
                  onChange={(e) => setPalletForm((prev) => ({ ...prev, modelCode: e.target.value }))}
                  className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary focus:outline-none focus:border-brand-primary"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[11px] font-medium text-content-secondary mb-1">
                    Brand Name
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Brand Name"
                    value={palletForm.brand}
                    onChange={(e) => setPalletForm((prev) => ({ ...prev, brand: e.target.value }))}
                    className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary focus:outline-none focus:border-brand-primary"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-content-secondary mb-1">
                    Source Invoice #
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. INV-1001"
                    value={palletForm.invoiceNumber}
                    onChange={(e) => setPalletForm((prev) => ({ ...prev, invoiceNumber: e.target.value }))}
                    className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary font-mono focus:outline-none focus:border-brand-primary"
                  />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block text-[11px] font-medium text-content-secondary mb-1">Boxes</label>
                  <input
                    type="number"
                    min={0}
                    value={palletForm.boxCount || ''}
                    onChange={(e) => setPalletForm((prev) => ({ ...prev, boxCount: Math.max(0, Number(e.target.value) || 0) }))}
                    className="w-full bg-input-bg border border-divider rounded-lg px-2.5 py-2 text-content-primary font-mono focus:outline-none focus:border-brand-primary"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-content-secondary mb-1">Gross (kg)</label>
                  <input
                    type="number"
                    min={0}
                    value={palletForm.grossWeightKg || ''}
                    onChange={(e) => setPalletForm((prev) => ({ ...prev, grossWeightKg: Math.max(0, Number(e.target.value) || 0) }))}
                    className="w-full bg-input-bg border border-divider rounded-lg px-2.5 py-2 text-content-primary font-mono focus:outline-none focus:border-brand-primary"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-content-secondary mb-1">Net (kg)</label>
                  <input
                    type="number"
                    min={0}
                    value={palletForm.netWeightKg || ''}
                    onChange={(e) => setPalletForm((prev) => ({ ...prev, netWeightKg: Math.max(0, Number(e.target.value) || 0) }))}
                    className="w-full bg-input-bg border border-divider rounded-lg px-2.5 py-2 text-content-primary font-mono focus:outline-none focus:border-brand-primary"
                  />
                </div>
              </div>
            </div>

            {splitMoveState.errorMessage && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center space-x-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                <span>{splitMoveState.errorMessage}</span>
              </div>
            )}

            <div className="flex justify-end space-x-2 pt-2 border-t border-divider">
              <button
                type="button"
                onClick={() => setShowPalletForm(false)}
                className="px-3 py-1.5 rounded-lg text-xs text-content-secondary hover:text-content-primary cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSavePalletForm}
                className="px-4 py-1.5 rounded-lg text-xs font-bold bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text shadow-sm cursor-pointer"
              >
                Save Pallet
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Container Modal */}
      {showContainerForm && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-surface border border-divider rounded-2xl max-w-md w-full p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between pb-2 border-b border-divider">
              <div className="flex items-center space-x-2">
                <Boxes className="w-4 h-4 text-brand-primary" />
                <h4 className="text-xs font-bold text-content-primary uppercase tracking-wider">
                  Add New Container
                </h4>
              </div>
              <button
                type="button"
                onClick={() => setShowContainerForm(false)}
                className="text-content-muted hover:text-content-primary cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="block text-[11px] font-medium text-content-secondary mb-1">
                  Container Number
                </label>
                <input
                  type="text"
                  placeholder="e.g. MSKU1234567"
                  value={containerForm.containerNumber}
                  onChange={(e) => setContainerForm((prev) => ({ ...prev, containerNumber: e.target.value.toUpperCase() }))}
                  className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary font-mono uppercase focus:outline-none focus:border-brand-primary"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-content-secondary mb-1">
                  Seal Number
                </label>
                <input
                  type="text"
                  placeholder="e.g. SL987654"
                  value={containerForm.sealNumber}
                  onChange={(e) => setContainerForm((prev) => ({ ...prev, sealNumber: e.target.value.toUpperCase() }))}
                  className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary font-mono uppercase focus:outline-none focus:border-brand-primary"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-content-secondary mb-1">
                  Container Equipment Type
                </label>
                <div className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary font-semibold text-xs">
                  20Ft Container
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-medium text-content-secondary mb-1">
                  Tare Weight (kg)
                </label>
                <input
                  type="number"
                  min={0}
                  value={containerForm.tareWeightKg || ''}
                  onChange={(e) => setContainerForm((prev) => ({ ...prev, tareWeightKg: Math.max(0, Number(e.target.value) || 0) }))}
                  className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary font-mono focus:outline-none focus:border-brand-primary"
                />
              </div>
            </div>

            {splitMoveState.errorMessage && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center space-x-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                <span>{splitMoveState.errorMessage}</span>
              </div>
            )}

            <div className="flex justify-end space-x-2 pt-2 border-t border-divider">
              <button
                type="button"
                onClick={() => setShowContainerForm(false)}
                className="px-3 py-1.5 rounded-lg text-xs text-content-secondary hover:text-content-primary cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveContainerForm}
                className="px-4 py-1.5 rounded-lg text-xs font-bold bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text shadow-sm cursor-pointer"
              >
                Add Container
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floor Stock (Loose Stock) Picker Modal */}
      {showFloorStockPicker && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-surface border border-divider rounded-2xl max-w-2xl w-full p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-divider">
              <div className="flex items-center space-x-2">
                <Package className="w-4 h-4 text-amber-600" />
                <h3 className="text-sm font-bold text-content-primary">
                  Add Floor Stock (Loose Units) to Container
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowFloorStockPicker(false)}
                className="text-content-muted hover:text-content-primary p-1 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-content-secondary leading-relaxed">
              Select loose boxes or pending pallets retained in warehouse from partial dispatches. These will be loaded into active container (<strong>{activeContainer.label}</strong>).
            </p>

            <div className="max-h-[360px] overflow-y-auto space-y-2 pr-1 font-mono">
              {floorStockWarehouseItems.length === 0 ? (
                <div className="p-8 text-center text-xs text-content-secondary border border-dashed border-divider rounded-xl">
                  No loose floor stock currently in warehouse.
                </div>
              ) : (
                floorStockWarehouseItems.map((item: FloorStockItem) => (
                  <div
                    key={item.id}
                    className="p-3 rounded-xl border border-divider bg-surface-secondary/40 hover:bg-surface-secondary/80 flex items-center justify-between text-xs transition-colors"
                  >
                    <div>
                      <div className="flex items-center space-x-2">
                        <span className="font-bold text-brand-primary">PLT #{item.palletNumber}</span>
                        <span className="px-1.5 py-0.2 rounded text-[9px] font-bold bg-amber-100 text-amber-800 border border-amber-300">
                          Ex-PLT #{item.parentPalletNumber || item.palletNumber}
                        </span>
                        <span className="text-content-primary font-bold">({item.looseUnits} Units)</span>
                      </div>
                      <div className="text-[11px] text-content-secondary mt-0.5">
                        Invoice: <strong>#{item.invoiceNo}</strong> • Consignee: {item.customer} • {item.model}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleAddFloorStockToContainer(item)}
                      className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-brand-primary hover:bg-brand-primary-hover text-white shadow-2xs transition-colors cursor-pointer shrink-0 ml-3"
                    >
                      + Add to Plan
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="flex justify-end pt-2 border-t border-divider">
              <button
                type="button"
                onClick={() => setShowFloorStockPicker(false)}
                className="px-4 py-1.5 rounded-lg border border-divider bg-surface hover:bg-surface-secondary text-xs font-medium text-content-primary cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Split / Move Units Pop-up Modal */}
      {splitMoveState.isOpen && splitMoveState.sourcePallet && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-surface border border-divider rounded-2xl p-5 max-w-md w-full shadow-2xl space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-divider">
              <div className="flex items-center space-x-2">
                <Scissors className="w-4 h-4 text-brand-primary" />
                <h3 className="text-sm font-bold text-content-primary">
                  Split / Move Units &mdash; {splitMoveState.sourcePallet.palletNumber}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSplitMoveState((prev) => ({ ...prev, isOpen: false, sourcePallet: null }))}
                className="text-content-muted hover:text-content-primary p-1 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Source summary */}
            <div className="p-2.5 rounded-xl bg-surface-secondary border border-divider text-xs font-mono space-y-1">
              <div className="flex justify-between text-content-secondary">
                <span>Current Pallet Boxes:</span>
                <span className="font-bold text-content-primary">{splitMoveState.sourcePallet.boxCount} units</span>
              </div>
              <div className="flex justify-between text-content-secondary">
                <span>Gross / Net Weight:</span>
                <span className="text-content-primary font-semibold">
                  {splitMoveState.sourcePallet.grossWeightKg} kg / {splitMoveState.sourcePallet.netWeightKg} kg
                </span>
              </div>
            </div>

            {/* Units to move */}
            <div>
              <label className="block text-[11px] font-semibold text-content-secondary mb-1">
                Units to Move (1 to {splitMoveState.sourcePallet.boxCount - 1}):
              </label>
              <input
                type="number"
                min={1}
                max={splitMoveState.sourcePallet.boxCount - 1}
                value={splitMoveState.unitsToMove}
                onChange={(e) => {
                  const val = Math.max(1, Math.min(splitMoveState.sourcePallet!.boxCount - 1, Number(e.target.value) || 1));
                  setSplitMoveState((prev) => ({ ...prev, unitsToMove: val }));
                }}
                className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary font-mono focus:outline-none focus:border-brand-primary text-xs"
              />
            </div>

            {/* Destination Mode */}
            <div>
              <label className="block text-[11px] font-semibold text-content-secondary mb-1">
                Destination Type:
              </label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setSplitMoveState((prev) => ({ ...prev, destinationMode: 'SEPARATE_SPLIT' }))}
                  className={`px-3 py-2 rounded-lg text-xs font-semibold border transition-all text-left cursor-pointer ${
                    splitMoveState.destinationMode === 'SEPARATE_SPLIT'
                      ? 'bg-brand-primary text-brand-primary-text border-brand-primary shadow-xs'
                      : 'bg-surface-secondary text-content-secondary border-divider hover:text-content-primary'
                  }`}
                >
                  <div className="font-bold">Separate Split Piece</div>
                  <div className="text-[10px] opacity-80 mt-0.5">Load into container slot</div>
                </button>
                <button
                  type="button"
                  onClick={() => setSplitMoveState((prev) => ({ ...prev, destinationMode: 'TOP_UP_MERGE' }))}
                  className={`px-3 py-2 rounded-lg text-xs font-semibold border transition-all text-left cursor-pointer ${
                    splitMoveState.destinationMode === 'TOP_UP_MERGE'
                      ? 'bg-brand-primary text-brand-primary-text border-brand-primary shadow-xs'
                      : 'bg-surface-secondary text-content-secondary border-divider hover:text-content-primary'
                  }`}
                >
                  <div className="font-bold">Load onto Pallet</div>
                  <div className="text-[10px] opacity-80 mt-0.5">Top-up existing pallet</div>
                </button>
              </div>
            </div>

            {/* Destination selector */}
            {splitMoveState.destinationMode === 'SEPARATE_SPLIT' ? (
              <div>
                <label className="block text-[11px] font-semibold text-content-secondary mb-1">
                  Target Container:
                </label>
                <select
                  value={splitMoveState.targetContainerId}
                  onChange={(e) => setSplitMoveState((prev) => ({ ...prev, targetContainerId: e.target.value }))}
                  className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary text-xs focus:outline-none focus:border-brand-primary cursor-pointer"
                >
                  {containers.map((c, cIdx) => (
                    <option key={c.id} value={c.id}>
                      Container {cIdx + 1} {c.containerNumber ? `(${c.containerNumber})` : ''}
                    </option>
                  ))}
                  <option value="+new">+ New Container</option>
                </select>
              </div>
            ) : (
              <div>
                <label className="block text-[11px] font-semibold text-content-secondary mb-1">
                  Target Pallet to Top-Up:
                </label>
                <select
                  value={splitMoveState.targetPalletId}
                  onChange={(e) => setSplitMoveState((prev) => ({ ...prev, targetPalletId: e.target.value }))}
                  className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary text-xs font-mono focus:outline-none focus:border-brand-primary cursor-pointer"
                >
                  {pallets
                    .filter((p) => (p.id || p.palletNumber) !== (splitMoveState.sourcePallet?.id || splitMoveState.sourcePallet?.palletNumber))
                    .map((p) => (
                      <option key={p.id || p.palletNumber} value={p.id || p.palletNumber}>
                        {p.palletNumber} ({p.boxCount || 0} Units &bull; {p.grossWeightKg} kg)
                      </option>
                    ))}
                </select>
              </div>
            )}

            {/* Live Preview Strip */}
            {(() => {
              const src = splitMoveState.sourcePallet;
              const u = splitMoveState.unitsToMove;
              const origG = src.grossWeightKg || 0;
              const origN = src.netWeightKg || 0;
              const deltaG = toExactWeight((origG / (src.boxCount || 1)) * u);
              const deltaN = toExactWeight((origN / (src.boxCount || 1)) * u);
              const remG = toExactWeight(origG - deltaG);
              const remN = toExactWeight(origN - deltaN);
              const remU = src.boxCount - u;

              return (
                <div className="p-3 bg-brand-primary-soft/20 border border-brand-primary/30 rounded-xl space-y-1.5 text-xs font-mono">
                  <div className="text-[11px] font-bold text-brand-primary uppercase tracking-wide">
                    Live Split Preview (0.00 kg Variance)
                  </div>
                  <div className="flex justify-between text-content-secondary">
                    <span>Source {src.palletNumber} Remains:</span>
                    <span className="font-semibold text-content-primary">{remU} Units &bull; {remG} kg gross ({remN} kg net)</span>
                  </div>
                  <div className="flex justify-between text-content-secondary">
                    <span>Split / Moved:</span>
                    <span className="font-semibold text-brand-primary">+{u} Units &bull; {deltaG} kg gross ({deltaN} kg net)</span>
                  </div>
                </div>
              );
            })()}

            {splitMoveState.errorMessage && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center space-x-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                <span>{splitMoveState.errorMessage}</span>
              </div>
            )}

            <div className="flex justify-end space-x-2 pt-2 border-t border-divider">
              <button
                type="button"
                onClick={() => setSplitMoveState((prev) => ({ ...prev, isOpen: false, sourcePallet: null }))}
                className="px-3 py-1.5 rounded-lg text-xs text-content-secondary hover:text-content-primary cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleExecuteSplitMove}
                className="px-4 py-1.5 rounded-lg text-xs font-bold bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text shadow-sm cursor-pointer"
              >
                Confirm Split / Move
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Pull Ready-to-Dispatch Invoices Modal */}
      <PullReadyInvoiceModal
        isOpen={showPullInvoiceModal}
        onClose={() => setShowPullInvoiceModal(false)}
        currentShipment={shipmentJson}
        currentPlanId={activeSavedPlanId}
        activeContainerLabel={hasActiveContainer ? (activeContainer.containerNumber || activeContainer.label) : ''}
        hasActiveContainer={hasActiveContainer}
        onConfirmPull={handleConfirmPullInvoices}
      />

      {/* Saved Container Plans Switcher Modal */}
      <SavedContainerPlansModal
        isOpen={showSavedPlansModal}
        onClose={() => setShowSavedPlansModal(false)}
        plans={savedPlans}
        activePlanId={activeSavedPlanId}
        onSelectPlan={handleLoadSavedPlan}
        onDeletePlan={handleDeletePlanFromModal}
      />
    </div>
  );
}
