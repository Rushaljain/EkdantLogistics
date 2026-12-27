import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  Boxes,
  FileText,
  FileSpreadsheet,
  Table as TableIcon,
  Package,
  Printer,
  Download,
  Copy,
  Check,
  ExternalLink,
  ChevronDown,
  RotateCcw,
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  Save,
  X,
  PanelRightClose,
  PanelRightOpen,
  ZoomIn,
  ZoomOut,
  FolderOpen
} from 'lucide-react';
import type {
  ExtractedShipmentJSON,
  FormatSchemaJSON,
  MappedManifestField,
  FormatDocumentType
} from '../types/index.ts';
import { DgDocumentCanvas } from './DgDocumentCanvas.tsx';
import { BlDocumentCanvas } from './BlDocumentCanvas.tsx';
import { ContainerBayWorkspace } from './ContainerBayWorkspace.tsx';
import { SavedContainerPlansModal } from './SavedContainerPlansModal.tsx';
import {
  getSavedContainerPlans,
  deleteSavedContainerPlan,
  hydrateSavedContainerPlansFromCloud,
  SAVED_PLANS_UPDATED_EVENT,
  type SavedContainerPlan
} from '../utils/containerPlanHelpers.ts';
import { AccountMenuButton } from './AccountMenuButton.tsx';
import { BrandLogo } from './BrandLogo.tsx';
import {
  buildMappedManifest,
  buildContainerScopedShipment,
  buildSafeContainerOverrides,
  validateShipmentSpecsForDispatch
} from '../utils/manifestMatcher.ts';
import {
  syncStage2FieldsToLedger,
  executeWorkspaceDispatch,
  verifyPalletsAvailableForDispatch,
  formatToDDMMYYYY,
  markLedgerDocumentCreated,
  toExactWeight
} from '../utils/inventoryStore.ts';
import { extractDateFromDgPlaceDate } from '../utils/dateUtils.ts';
import {
  partitionContainersByReadiness,
  resolveLedgerPalletIdsForWorkspacePallets,
  resolvePalletInvoiceNumber
} from '../utils/containerPlanHelpers.ts';
import { normalizeShippingMarksWithPalletRanges, resolveShipmentBrandsLabel } from '../utils/manifestKeywordReference.ts';
import { generateManifestHtml } from '../utils/documentExporter.ts';
import { archiveGeneratedManifestToVault } from '../utils/documentVault.ts';
import { saveDispatchedContainersFromShipment } from '../utils/dispatchedContainersStore.ts';
import { InventoryStockSelector } from './InventoryStockSelector.tsx';

export type WorkspaceTab = 'dg_manifest' | 'bl_manifest' | 'container_bay' | 'extracted_data' | 'export_center';

interface WorkspacePageProps {
  shipmentJson: ExtractedShipmentJSON;
  onUpdateShipment: (updated: ExtractedShipmentJSON) => void;
  activeDgFormat: FormatSchemaJSON;
  activeBlFormat: FormatSchemaJSON;
  dgFormats: FormatSchemaJSON[];
  blFormats: FormatSchemaJSON[];
  selectedDgFormatId: string;
  selectedBlFormatId: string;
  onSelectDgFormat: (id: string) => void;
  onSelectBlFormat: (id: string) => void;
  onOpenFormatLibrary: (docType?: FormatDocumentType) => void;

  mappedDgFields: MappedManifestField[];
  mappedBlFields: MappedManifestField[];
  dgStats: { populated: number; total: number; percentage: number };
  blStats: { populated: number; total: number; percentage: number };
  onFieldChange: (field: MappedManifestField, docType: FormatDocumentType, newValue: string) => void;
  dgCustomOverrides?: Record<string, string>;
  blCustomOverrides?: Record<string, string>;
  onRestoreDgBlState?: (state: {
    dgCustomOverrides?: Record<string, string>;
    blCustomOverrides?: Record<string, string>;
    selectedDgFormatId?: string;
    selectedBlFormatId?: string;
  }) => void;

  // Header & Modal Actions
  onOpenContainerModal: () => void;
  onNewUpload: () => void;
  onSaveWork?: () => void;
  onHardReset?: () => void;
  isPurging: boolean;
  onOpenApiKeyModal: () => void;
  hasCustomKey: boolean;
  onOpenInventory?: () => void;
  onOpenDocs?: () => void;
  onOpenActivityLogs?: () => void;

  // Export actions
  onPrintPdf: (docType: FormatDocumentType) => void;
  onDownloadDocx: (docType: FormatDocumentType, overrideShipment?: ExtractedShipmentJSON) => Promise<void> | void;
  onDownloadHtml: (docType: FormatDocumentType) => void;
  onDownloadJson: (data: any, filename: string) => void;
  onDownloadZip: () => void;
  isExportingZip: boolean;
}

export function WorkspacePage({
  shipmentJson,
  onUpdateShipment,
  activeDgFormat,
  activeBlFormat,
  dgFormats,
  blFormats,
  selectedDgFormatId,
  selectedBlFormatId,
  onSelectDgFormat,
  onSelectBlFormat,
  onOpenFormatLibrary: _onOpenFormatLibrary,
  mappedDgFields,
  mappedBlFields,
  dgStats,
  blStats,
  onFieldChange,
  dgCustomOverrides,
  blCustomOverrides,
  onRestoreDgBlState,
  onOpenContainerModal: _onOpenContainerModal,
  onNewUpload: _onNewUpload,
  onSaveWork,
  onHardReset,
  isPurging,
  onOpenApiKeyModal: _onOpenApiKeyModal,
  hasCustomKey: _hasCustomKey,
  onOpenInventory,
  onOpenDocs,
  onOpenActivityLogs,
  onPrintPdf,
  onDownloadDocx,
  onDownloadHtml,
  onDownloadJson,
  onDownloadZip,
  isExportingZip
}: WorkspacePageProps): React.JSX.Element {
  // Primary view switcher state: 'extracted_data' | 'dg_manifest' | 'bl_manifest' | 'export_center'
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('dg_manifest');

  // Sub-tabs in Extracted Data view: 'audit' | 'pallets' | 'raw_json'
  const [dataSubTab, setDataSubTab] = useState<'audit' | 'pallets' | 'raw_json'>('pallets');

  const [copiedJson, setCopiedJson] = useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.sessionStorage.getItem('ekdant_workspace_sidebar_collapsed_v1') === 'true';
    } catch {
      return false;
    }
  });

  const toggleSidebarCollapsed = () => {
    setIsSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.sessionStorage.setItem('ekdant_workspace_sidebar_collapsed_v1', String(next));
      } catch {
        // non-fatal
      }
      return next;
    });
  };

  // Synchronize handler for container bay
  const containerSyncRef = useRef<(() => void) | null>(null);
  const handleSwitchWorkspaceTab = (nextTab: WorkspaceTab) => {
    if (activeTab === 'container_bay' && nextTab !== 'container_bay') {
      containerSyncRef.current?.();
    }
    setActiveTab(nextTab);
  };
  const toastTimerRef = useRef<number | null>(null);
  const [highlightMissingSpecs, setHighlightMissingSpecs] = useState(false);

  const showWorkspaceToast = (text: string, tone: 'success' | 'warning', durationMs = 4500) => {
    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current);
    }
    setDispatchToast({ text, tone });
    toastTimerRef.current = window.setTimeout(() => {
      setDispatchToast(null);
      toastTimerRef.current = null;
    }, durationMs);
  };

  const handleCopyJson = async () => {
    const jsonText = JSON.stringify(shipmentJson, null, 2);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(jsonText);
      } else {
        const ta = document.createElement('textarea');
        ta.value = jsonText;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopiedJson(true);
      setTimeout(() => setCopiedJson(false), 2000);
    } catch {
      showWorkspaceToast('Clipboard access unavailable in this browser context.', 'warning', 3500);
    }
  };

  const calculatedVgm = (shipmentJson.grossWeightKg || 0) + (shipmentJson.tareWeightKg || 0);

  // Sprint 6: Invoice Selection Modal, Closed-Loop Dispatch & Download Choice
  const [showInvoiceSelectorModal, setShowInvoiceSelectorModal] = useState(false);
  const [showDownloadChoiceModal, setShowDownloadChoiceModal] = useState(false);
  const [savedSignature, setSavedSignature] = useState<string | null>(null);
  const [docZoom, setDocZoom] = useState<number>(100);
  const [savedPlans, setSavedPlans] = useState<SavedContainerPlan[]>(() => getSavedContainerPlans());
  const [showSavedPlansModal, setShowSavedPlansModal] = useState(false);

  const currentWorkspaceSignature = useMemo(
    () =>
      JSON.stringify({
        shipmentJson,
        dgCustomOverrides,
        blCustomOverrides,
        selectedDgFormatId,
        selectedBlFormatId
      }),
    [shipmentJson, dgCustomOverrides, blCustomOverrides, selectedDgFormatId, selectedBlFormatId]
  );
  const isWorkspaceSaved = savedSignature !== null && savedSignature === currentWorkspaceSignature;

  useEffect(() => {
    const refreshPlans = () => setSavedPlans(getSavedContainerPlans());
    window.addEventListener(SAVED_PLANS_UPDATED_EVENT, refreshPlans);
    return () => window.removeEventListener(SAVED_PLANS_UPDATED_EVENT, refreshPlans);
  }, []);

  const handleLoadSavedPlanFromHeader = (plan: SavedContainerPlan) => {
    const freshDgOverrides = { ...(plan.dgCustomOverrides || {}) };
    delete freshDgOverrides['box_22_place_date'];
    onUpdateShipment({ ...plan.shipmentJson, dgDeclarationPlaceAndDate: '' });
    onRestoreDgBlState?.({
      dgCustomOverrides: freshDgOverrides,
      blCustomOverrides: plan.blCustomOverrides || {},
      selectedDgFormatId: plan.selectedDgFormatId,
      selectedBlFormatId: plan.selectedBlFormatId
    });
    setShowSavedPlansModal(false);
    setSavedSignature(currentWorkspaceSignature);
    showWorkspaceToast(`Loaded "${plan.title}"`, 'success');
  };
  const [showDispatchConfirmModal, setShowDispatchConfirmModal] = useState(false);
  const [partialDispatchPrompt, setPartialDispatchPrompt] = useState<{
    readyContainers: NonNullable<ExtractedShipmentJSON['containers']>;
    draftContainers: NonNullable<ExtractedShipmentJSON['containers']>;
    readyPallets: ExtractedShipmentJSON['pallets'];
    remainingPallets: ExtractedShipmentJSON['pallets'];
  } | null>(null);
  const [isBatchDownloading, setIsBatchDownloading] = useState(false);
  const [dispatchToast, setDispatchToast] = useState<{ text: string; tone: 'success' | 'warning' } | null>(null);
  const [isVerifyingDispatch, setIsVerifyingDispatch] = useState(false);
  const [dispatchConflictError, setDispatchConflictError] = useState<string | null>(null);

  const notifyMissingContainerSpecs = (missingSummary?: string) => {
    setHighlightMissingSpecs(true);
    setActiveTab('container_bay');
    showWorkspaceToast(
      missingSummary
        ? `Please fill out container dispatch details in Container Plan (${missingSummary}).`
        : 'Please fill out container dispatch details in Container Plan.',
      'warning',
      5500
    );
  };

  const archiveWorkspaceDoc = (docType: FormatDocumentType, targetShipment: ExtractedShipmentJSON = shipmentJson) => {
    try {
      const format = docType === 'DG' ? activeDgFormat : activeBlFormat;
      const isMulti = (shipmentJson.containers?.length || 0) > 1;
      const rawOverrides = docType === 'DG' ? dgCustomOverrides : blCustomOverrides;
      const fields = targetShipment !== shipmentJson
        ? buildMappedManifest(targetShipment, format, buildSafeContainerOverrides(rawOverrides || {}, isMulti))
        : (docType === 'DG' ? mappedDgFields : mappedBlFields);
      const html = generateManifestHtml(targetShipment, format, fields);
      archiveGeneratedManifestToVault(docType, targetShipment, html, docType === 'DG' && isMulti);
    } catch (err) {
      console.warn('[WorkspacePage] Failed to archive doc to Vault:', err);
    }
  };

  // Standalone Document Creation tracking (DG / BL)
  const handlePrintPdf = (docType: FormatDocumentType) => {
    if (shipmentJson.sourceLedgerIds && shipmentJson.sourceLedgerIds.length > 0) {
      markLedgerDocumentCreated(shipmentJson.sourceLedgerIds, docType);
    }
    archiveWorkspaceDoc(docType, docType === 'DG' ? activeFilteredDgShipment : shipmentJson);
    onPrintPdf(docType);
  };

  const handleDownloadDocx = async (docType: FormatDocumentType, overrideShipment?: ExtractedShipmentJSON) => {
    if (shipmentJson.sourceLedgerIds && shipmentJson.sourceLedgerIds.length > 0) {
      markLedgerDocumentCreated(shipmentJson.sourceLedgerIds, docType);
    }
    archiveWorkspaceDoc(docType, overrideShipment || shipmentJson);
    await onDownloadDocx(docType, overrideShipment);
  };

  const handleDownloadHtml = (docType: FormatDocumentType) => {
    if (shipmentJson.sourceLedgerIds && shipmentJson.sourceLedgerIds.length > 0) {
      markLedgerDocumentCreated(shipmentJson.sourceLedgerIds, docType);
    }
    archiveWorkspaceDoc(docType, docType === 'DG' ? activeFilteredDgShipment : shipmentJson);
    onDownloadHtml(docType);
  };

  const handleDownloadZip = () => {
    if (shipmentJson.sourceLedgerIds && shipmentJson.sourceLedgerIds.length > 0) {
      markLedgerDocumentCreated(shipmentJson.sourceLedgerIds, 'DG');
      markLedgerDocumentCreated(shipmentJson.sourceLedgerIds, 'BL');
    }
    if (shipmentJson.containers && shipmentJson.containers.length > 1) {
      shipmentJson.containers.forEach((c) => {
        archiveWorkspaceDoc('DG', buildContainerScopedShipment(shipmentJson, c.id));
      });
    } else {
      archiveWorkspaceDoc('DG', shipmentJson);
    }
    archiveWorkspaceDoc('BL', shipmentJson);
    onDownloadZip();
  };

  const executeExportDirectly = (
    actionType: 'PRINT_PDF' | 'DOWNLOAD_DOCX' | 'DOWNLOAD_HTML' | 'DOWNLOAD_ZIP',
    docType?: FormatDocumentType,
    overrideShipment?: ExtractedShipmentJSON
  ) => {
    if (actionType === 'PRINT_PDF' && docType) {
      handlePrintPdf(docType);
    } else if (actionType === 'DOWNLOAD_DOCX' && docType) {
      void handleDownloadDocx(docType, overrideShipment);
    } else if (actionType === 'DOWNLOAD_HTML' && docType) {
      handleDownloadHtml(docType);
    } else if (actionType === 'DOWNLOAD_ZIP') {
      handleDownloadZip();
    }
  };

  // Mandatory Container & Transport Specifications Gatekeeper before any BL or DG Download
  const checkContainerSpecsAndExecute = (
    actionType: 'PRINT_PDF' | 'DOWNLOAD_DOCX' | 'DOWNLOAD_HTML' | 'DOWNLOAD_ZIP',
    docType?: FormatDocumentType,
    overrideShipment?: ExtractedShipmentJSON
  ) => {
    const validation = validateShipmentSpecsForDispatch(shipmentJson);
    if (!validation.ok) {
      notifyMissingContainerSpecs(validation.missingSummary);
      return;
    }

    executeExportDirectly(actionType, docType, overrideShipment);
  };

  const handleDownloadSidebarClick = () => {
    const validation = validateShipmentSpecsForDispatch(shipmentJson);
    if (!validation.ok) {
      notifyMissingContainerSpecs(validation.missingSummary);
      return;
    }
    setShowDownloadChoiceModal(true);
  };

  const handleDownloadCurrentDoc = async () => {
    setShowDownloadChoiceModal(false);
    const targetDoc: FormatDocumentType = activeTab === 'bl_manifest' ? 'BL' : 'DG';
    await handleDownloadDocx(targetDoc, targetDoc === 'DG' ? activeFilteredDgShipment : undefined);
  };

  const handleDownloadAllDocs = async () => {
    if (isBatchDownloading) return;
    setIsBatchDownloading(true);
    setShowDownloadChoiceModal(false);
    try {
      const pauseBetweenFiles = () => new Promise<void>((resolve) => setTimeout(resolve, 350));
      const containers = shipmentJson.containers || [];
      const includeBl = activeTab === 'bl_manifest' || containers.length <= 1;

      if (includeBl) {
        await handleDownloadDocx('BL');
        await pauseBetweenFiles();
      }

      if (containers.length > 0) {
        for (let i = 0; i < containers.length; i++) {
          const scoped = buildContainerScopedShipment(shipmentJson, containers[i].id);
          await handleDownloadDocx('DG', scoped);
          if (i < containers.length - 1) {
            await pauseBetweenFiles();
          }
        }
      } else {
        await handleDownloadDocx('DG', activeFilteredDgShipment);
      }

      const fileCount = (includeBl ? 1 : 0) + Math.max(1, containers.length);
      showWorkspaceToast(
        `Downloaded ${fileCount} individual document file${fileCount > 1 ? 's' : ''}.`,
        'success',
        4000
      );
    } finally {
      setIsBatchDownloading(false);
    }
  };

  const runDispatchForSubset = async (
    targetShipment: ExtractedShipmentJSON,
    remainingAfterDispatch?: ExtractedShipmentJSON | null
  ) => {
    const containers = targetShipment.containers || [];
    const combinedContainerNo = containers.length > 0
      ? containers.map((c) => c.containerNumber.trim()).filter(Boolean).join(', ')
      : targetShipment.containerNumber.trim();
    const combinedSealNo = containers.length > 0
      ? containers.map((c) => c.sealNumber.trim()).filter(Boolean).join(', ')
      : targetShipment.sealNumber.trim();
    const today = formatToDDMMYYYY(new Date());

    setIsVerifyingDispatch(true);
    try {
      const guard = await verifyPalletsAvailableForDispatch(targetShipment);
      if (!guard.ok) {
        setDispatchConflictError(guard.conflictMessage);
        showWorkspaceToast(guard.conflictMessage, 'warning', 6500);
        return;
      }

      const dgPlaceDateRaw =
        dgCustomOverrides?.['box_22_place_date'] || targetShipment.dgDeclarationPlaceAndDate || '';
      const dgExtractedDate = extractDateFromDgPlaceDate(dgPlaceDateRaw);
      const effectiveStuffingDate = targetShipment.stuffingDate?.trim() || dgExtractedDate || today;

      const { stuffedCount } = executeWorkspaceDispatch(targetShipment, {
        containerNo: combinedContainerNo,
        sealNo: combinedSealNo,
        shippingBillNo: targetShipment.shippingBillNumbers?.trim() || '',
        shippingBillDate: targetShipment.shippingBillDate?.trim() || targetShipment.invoiceDates?.[0]?.trim() || today,
        stuffingDate: effectiveStuffingDate,
        portGateInDate: targetShipment.portGateInDate?.trim() || today,
        vehicleNo: targetShipment.dispatchVehicleNo?.trim() || ''
      });

      const dispatchedDocPayload: ExtractedShipmentJSON = {
        ...targetShipment,
        stuffingDate: effectiveStuffingDate,
        containerNumber: combinedContainerNo,
        sealNumber: combinedSealNo,
        isDispatched: true,
        dispatchedAt: new Date().toISOString()
      };
      syncStage2FieldsToLedger(dispatchedDocPayload);
      saveDispatchedContainersFromShipment(dispatchedDocPayload);

      if (dispatchedDocPayload.containers && dispatchedDocPayload.containers.length > 1) {
        dispatchedDocPayload.containers.forEach((c) => {
          archiveWorkspaceDoc('DG', buildContainerScopedShipment(dispatchedDocPayload, c.id));
        });
      } else {
        archiveWorkspaceDoc('DG', dispatchedDocPayload);
      }
      archiveWorkspaceDoc('BL', dispatchedDocPayload);

      if (remainingAfterDispatch) {
        onUpdateShipment({
          ...remainingAfterDispatch,
          dispatchedAt: dispatchedDocPayload.dispatchedAt
        });
      } else {
        onUpdateShipment(dispatchedDocPayload);
      }

      const totalUnits = targetShipment.totalBoxes || 0;
      const suffix = remainingAfterDispatch
        ? ` Remaining ${remainingAfterDispatch.pallets.length} pallet(s) kept in Draft Plan.`
        : '';
      showWorkspaceToast(
        `Dispatched (${combinedContainerNo}) — ${totalUnits} units (${stuffedCount} pallets) deducted from inventory.${suffix}`,
        'success',
        5000
      );
    } finally {
      setIsVerifyingDispatch(false);
    }
  };

  const handleExecuteWorkspaceDispatch = async () => {
    if (isVerifyingDispatch) return;
    setDispatchConflictError(null);

    const validation = validateShipmentSpecsForDispatch(shipmentJson);
    const { readyContainers, draftContainers, readyPallets, remainingPallets } = partitionContainersByReadiness(shipmentJson);

    const sharedMissing =
      !shipmentJson.bookingNumber?.trim() ||
      !shipmentJson.carrierName?.trim() ||
      !shipmentJson.vesselName?.trim();

    // If zero containers are ready or shared carrier/booking/vessel details missing -> guide to specs
    if (readyContainers.length === 0 || sharedMissing) {
      notifyMissingContainerSpecs(validation.missingSummary);
      return;
    }

    // If some containers are ready and others are unfinished drafts (or unallocated pallets remain) -> ask nicely
    if (draftContainers.length > 0 || remainingPallets.length > 0) {
      setPartialDispatchPrompt({
        readyContainers,
        draftContainers,
        readyPallets,
        remainingPallets
      });
      return;
    }

    if (!validation.ok) {
      notifyMissingContainerSpecs(validation.missingSummary);
      return;
    }

    setShowDispatchConfirmModal(true);
  };

  const handleConfirmPartialDispatch = async () => {
    if (!partialDispatchPrompt) return;
    const { readyContainers, draftContainers, readyPallets, remainingPallets } = partialDispatchPrompt;
    setPartialDispatchPrompt(null);

    const readyIdxByPalletNum = new Map<string, number>();
    readyPallets.forEach((p, idx) => {
      if (p.palletNumber) readyIdxByPalletNum.set(String(p.palletNumber).trim(), idx);
    });

    const remappedReadyContainers = readyContainers.map((c) => {
      const assignedNums = (c.assignedPalletIds || []).map((n) => String(n).trim()).filter(Boolean);
      const mappedIndices = assignedNums
        .map((num) => readyIdxByPalletNum.get(num))
        .filter((i): i is number => i !== undefined);
      return {
        ...c,
        palletIndices: mappedIndices
      };
    });

    const readyResolved = resolveLedgerPalletIdsForWorkspacePallets(readyPallets, shipmentJson);
    const readyGross = toExactWeight(readyPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0));
    const readyNet = toExactWeight(readyPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0));
    const readyBoxes = readyPallets.reduce((s, p) => s + (p.boxCount || 0), 0);
    const readyTare = remappedReadyContainers.reduce((s, c) => s + (c.tareWeightKg || 0), 0);
    const readyInvs = readyResolved.invoiceNumbers.length > 0
      ? readyResolved.invoiceNumbers
      : Array.from(new Set(readyPallets.map((p) => resolvePalletInvoiceNumber(p, shipmentJson)).filter((i) => i !== 'UNASSIGNED')));

    const dispatchSubset: ExtractedShipmentJSON = {
      ...shipmentJson,
      uploadMode: readyInvs.length > 1 ? 'MULTI_INVOICE' : 'SINGLE_INVOICE',
      invoiceNumbers: readyInvs.length > 0 ? readyInvs : shipmentJson.invoiceNumbers,
      brandName: resolveShipmentBrandsLabel({ ...shipmentJson, pallets: readyPallets }),
      shippingMarks: normalizeShippingMarksWithPalletRanges(shipmentJson.shippingMarks || '', readyPallets),
      pallets: readyPallets,
      containers: remappedReadyContainers,
      totalPallets: readyPallets.length,
      totalBoxes: readyBoxes,
      totalPackages: readyBoxes,
      grossWeightKg: readyGross,
      netWeightKg: readyNet,
      tareWeightKg: readyTare || shipmentJson.tareWeightKg,
      sourceLedgerIds: readyResolved.ledgerIds.length > 0 ? readyResolved.ledgerIds : shipmentJson.sourceLedgerIds,
      selectedPalletIds: readyResolved.ledgerPalletIds
    };

    const remIdxByPalletNum = new Map<string, number>();
    remainingPallets.forEach((p, idx) => {
      if (p.palletNumber) remIdxByPalletNum.set(String(p.palletNumber).trim(), idx);
    });

    const remappedDraftContainers = (draftContainers.length > 0
      ? draftContainers
      : [{
          id: 'container-1',
          label: 'Container 1',
          containerNumber: '',
          sealNumber: '',
          containerType: '20GP' as const,
          maxPayloadKg: 25000,
          maxPallets: 34,
          tareWeightKg: 2150,
          palletIndices: [],
          pallets: [],
          assignedPalletIds: [],
          totalGrossWeightKg: 0,
          totalNetWeightKg: 0,
          totalPackages: 0,
          isOverweight: false,
          hasDangerousGoods: false
        }]
    ).map((c, idx) => {
      const assignedNums = (c.assignedPalletIds || []).map((n) => String(n).trim()).filter(Boolean);
      const mappedIndices = assignedNums
        .map((num) => remIdxByPalletNum.get(num))
        .filter((i): i is number => i !== undefined);
      return {
        ...c,
        label: c.label || `Container ${idx + 1}`,
        palletIndices: mappedIndices
      };
    });

    const remResolved = resolveLedgerPalletIdsForWorkspacePallets(remainingPallets, shipmentJson);
    const remGross = toExactWeight(remainingPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0));
    const remNet = toExactWeight(remainingPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0));
    const remBoxes = remainingPallets.reduce((s, p) => s + (p.boxCount || 0), 0);
    const remInvs = remResolved.invoiceNumbers.length > 0
      ? remResolved.invoiceNumbers
      : Array.from(new Set(remainingPallets.map((p) => resolvePalletInvoiceNumber(p, shipmentJson)).filter((i) => i !== 'UNASSIGNED')));

    const remainingDraft: ExtractedShipmentJSON = {
      ...shipmentJson,
      isDispatched: false,
      uploadMode: remInvs.length > 1 ? 'MULTI_INVOICE' : 'SINGLE_INVOICE',
      invoiceNumbers: remInvs,
      brandName: resolveShipmentBrandsLabel({ ...shipmentJson, pallets: remainingPallets }),
      shippingMarks: normalizeShippingMarksWithPalletRanges(shipmentJson.shippingMarks || '', remainingPallets),
      containerNumber: remappedDraftContainers[0]?.containerNumber || '',
      sealNumber: remappedDraftContainers[0]?.sealNumber || '',
      pallets: remainingPallets,
      containers: remappedDraftContainers,
      totalPallets: remainingPallets.length,
      totalBoxes: remBoxes,
      totalPackages: remBoxes,
      grossWeightKg: remGross,
      netWeightKg: remNet,
      tareWeightKg: remappedDraftContainers.reduce((s, c) => s + (c.tareWeightKg || 0), 0) || 2150,
      sourceLedgerIds: remResolved.ledgerIds,
      selectedPalletIds: remResolved.ledgerPalletIds
    };

    await runDispatchForSubset(dispatchSubset, remainingPallets.length > 0 ? remainingDraft : null);
  };

  // Stage-2 Pending Fields Tracking & Instant Cycling
  const pendingStage2DgKeys = useMemo(() => {
    const pending: string[] = [];
    if (!shipmentJson.bookingNumber?.trim()) pending.push('bookingNumber');
    if (!shipmentJson.carrierName?.trim()) pending.push('carrierName');
    if (!shipmentJson.vesselName?.trim() || !shipmentJson.voyageNumber?.trim()) pending.push('vesselVoyage');
    if (!shipmentJson.containerNumber?.trim()) pending.push('containerNumber');
    if (!shipmentJson.sealNumber?.trim()) pending.push('sealNumber');
    if (!shipmentJson.tareWeightKg || shipmentJson.tareWeightKg === 0) pending.push('tareWeightKg');
    if (!shipmentJson.emergencyContactPhone?.trim()) pending.push('emergencyContactPhone');
    return pending;
  }, [shipmentJson]);

  const pendingStage2BlKeys = useMemo(() => {
    const pending: string[] = [];
    if (!shipmentJson.bookingNumber?.trim()) pending.push('bookingNumber');
    if (!shipmentJson.carrierName?.trim()) pending.push('carrierName');
    if (!shipmentJson.vesselName?.trim() || !shipmentJson.voyageNumber?.trim()) pending.push('vesselVoyage');
    if (!shipmentJson.containerNumber?.trim()) pending.push('containerNumber');
    if (!shipmentJson.sealNumber?.trim()) pending.push('sealNumber');
    if (!shipmentJson.tareWeightKg || shipmentJson.tareWeightKg === 0) pending.push('tareWeightKg');
    if (!shipmentJson.shippingBillNumbers?.trim()) pending.push('shippingBillNumbers');
    const freeTimeVal = shipmentJson.freeTimeClause || blCustomOverrides?.['free_time_clause'] || blCustomOverrides?.['bl_free_time'] || '14 DAYS DETENTION FREE AT DESTINATION';
    if (!freeTimeVal?.trim()) pending.push('freeTimeClause');
    return pending;
  }, [shipmentJson, blCustomOverrides]);

  const [stage2JumpIdx, setStage2JumpIdx] = useState(0);

  const handleJumpToNextPending = () => {
    const activePending = activeTab === 'dg_manifest' ? pendingStage2DgKeys : pendingStage2BlKeys;
    if (activePending.length === 0) return;
    const nextIdx = (stage2JumpIdx + 1) % activePending.length;
    setStage2JumpIdx(nextIdx);
    const targetKey = activePending[nextIdx];
    const el = document.getElementById(`stage2-${targetKey}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.focus();
    }
  };

  // Multi-Container Dynamic Scoping for DG Manifest and Bill of Lading
  // Default view is Container 1 whenever multi-container allocation is present
  const [selectedContainerScope, setSelectedContainerScope] = useState<string>(() => {
    return shipmentJson.containers && shipmentJson.containers.length > 0 ? shipmentJson.containers[0].id : '';
  });

  const activeScopedContainerId = useMemo(() => {
    if (!shipmentJson.containers || shipmentJson.containers.length === 0) return '';
    const exists = shipmentJson.containers.some((c) => c.id === selectedContainerScope);
    return exists ? selectedContainerScope : shipmentJson.containers[0].id;
  }, [shipmentJson.containers, selectedContainerScope]);

  const scopedDgShipmentJson = useMemo(() => {
    return buildContainerScopedShipment(shipmentJson, activeScopedContainerId);
  }, [shipmentJson, activeScopedContainerId]);

  // Scoped DG Shipment directly without item filtering dropdown
  const activeFilteredDgShipment = scopedDgShipmentJson;

  const handleScopedDgUpdateShipment = (updated: ExtractedShipmentJSON) => {
    syncStage2FieldsToLedger(updated);
    if (!shipmentJson.containers || shipmentJson.containers.length <= 1) {
      onUpdateShipment(updated);
      return;
    }
    const updatedContainers = shipmentJson.containers.map((c) => {
      if (c.id === activeScopedContainerId) {
        return {
          ...c,
          containerNumber: updated.containerNumber,
          sealNumber: updated.sealNumber,
          tareWeightKg: updated.tareWeightKg
        };
      }
      return c;
    });

    const fullUpdated = {
      ...shipmentJson,
      carrierName: updated.carrierName,
      vesselName: updated.vesselName,
      voyageNumber: updated.voyageNumber,
      bookingNumber: updated.bookingNumber,
      portOfLoading: updated.portOfLoading,
      portOfDischarge: updated.portOfDischarge,
      emergencyContactPhone: updated.emergencyContactPhone,
      containers: updatedContainers
    };
    syncStage2FieldsToLedger(fullUpdated);
    onUpdateShipment(fullUpdated);
  };

  // Field audit entries
  const auditEntries = useMemo(() => {
    return Object.entries(shipmentJson).map(([key, value]) => {
      const isArray = Array.isArray(value);
      const isObject = typeof value === 'object' && value !== null && !isArray;
      const isBlank = value === '' || value === 0 || (isArray && value.length === 0) || value === false;
      return {
        key,
        value,
        isBlank,
        displayVal: isArray
          ? `[${value.length} items]`
          : isObject
          ? '{...}'
          : String(value)
      };
    });
  }, [shipmentJson]);

  const populatedFieldsCount = auditEntries.filter((e) => !e.isBlank && e.key !== 'sourceFiles').length;

  // Active shipment for sidebar metrics (respects container scope on DG manifest)
  const activeMetricsShipment = activeTab === 'dg_manifest' ? activeFilteredDgShipment : shipmentJson;
  const displayPallets = activeMetricsShipment.pallets?.length || activeMetricsShipment.totalPallets || 0;
  const displayUnits = activeMetricsShipment.totalBoxes || activeMetricsShipment.totalPackages || activeMetricsShipment.innerPackageCount || (activeMetricsShipment.pallets ? activeMetricsShipment.pallets.reduce((s, p) => s + (p.boxCount || 0), 0) : 0);
  const displayGross = activeMetricsShipment.grossWeightKg || (activeMetricsShipment.pallets ? activeMetricsShipment.pallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0) : 0);
  const displayNet = activeMetricsShipment.netWeightKg || (activeMetricsShipment.pallets ? activeMetricsShipment.pallets.reduce((s, p) => s + (p.netWeightKg || 0), 0) : 0);
  const displayVgm = displayGross > 0 ? displayGross + (activeMetricsShipment.tareWeightKg || 0) : (calculatedVgm || 0);

  return (
    <div className="flex-1 flex flex-col h-full max-h-screen overflow-hidden bg-app text-content-primary relative">
      {/* =========================================================================
          UNIFIED WORKSPACE TOP CONTROL BAR (Sticky High-Contrast Header)
          ========================================================================= */}
      <header className="h-12 px-4 sm:px-6 border-b border-divider bg-surface flex items-center justify-between shrink-0 z-30 shadow-xs">
        {/* Left: Brand & Navigation Dropdown */}
        <div className="flex items-center space-x-3 shrink-0">
          <BrandLogo />

          <div className="h-4 w-px bg-divider" />

          {/* Navigation Dropdown: Warehouse / Dispatch Tool / Docs */}
          <div className="relative">
            <select
              value="workspace"
              onChange={(e) => {
                if (e.target.value === 'inventory' && onOpenInventory) {
                  onOpenInventory();
                } else if (e.target.value === 'docs' && onOpenDocs) {
                  onOpenDocs();
                } else if (e.target.value === 'activity' && onOpenActivityLogs) {
                  onOpenActivityLogs();
                }
              }}
              className="pl-3 pr-8 py-1.5 bg-surface border border-divider rounded-lg font-bold text-xs sm:text-sm text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer appearance-none shadow-2xs hover:bg-surface-secondary transition-colors"
              aria-label="Navigation selector"
            >
              <option value="workspace">Dispatch Tool</option>
              <option value="inventory">Warehouse</option>
              <option value="docs">Docs Vault</option>
              {onOpenActivityLogs && <option value="activity">Activity Logs</option>}
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
        </div>

        {/* Right: Header Utilities */}
        <div className="flex items-center space-x-2 shrink-0">
          {/* Saved Plans Pill (accessible in DG & BL views as well as Container Plan) */}
          {activeTab !== 'container_bay' && (
            <button
              type="button"
              onClick={() => {
                setSavedPlans(getSavedContainerPlans());
                setShowSavedPlansModal(true);
                void hydrateSavedContainerPlansFromCloud();
              }}
              className="px-2.5 py-1.5 rounded-lg border border-divider bg-surface hover:bg-surface-secondary text-xs font-semibold text-content-primary inline-flex items-center space-x-1.5 cursor-pointer shadow-2xs transition-colors"
              title="View, resume or switch saved dispatch plans"
            >
              <FolderOpen className="w-3.5 h-3.5 text-brand-primary" />
              <span>Saved Plans ({savedPlans.length})</span>
            </button>
          )}

          {/* Save Work Button (Saves Container Plan + DG + BL into Saved Plans) */}
          {onSaveWork && (
            <button
              type="button"
              onClick={() => {
                if (activeTab === 'container_bay') {
                  containerSyncRef.current?.();
                }
                onSaveWork();
                setSavedSignature(currentWorkspaceSignature);
              }}
              data-testid="workspace-save-btn"
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center space-x-1.5 cursor-pointer ${
                isWorkspaceSaved
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100'
                  : 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs'
              }`}
              title="Save entire Dispatch Tool plan (Container Plan + DG + BL) to Saved Plans"
            >
              {isWorkspaceSaved ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Save className="w-3.5 h-3.5" />}
              <span>{isWorkspaceSaved ? 'Saved' : 'Save'}</span>
            </button>
          )}

          {/* Confirm Dispatch (Stock-Out) Action */}
          {shipmentJson.isDispatched ? (
            <span className="px-2.5 py-1.5 rounded-lg bg-emerald-50 text-emerald-800 border border-emerald-200 text-xs font-semibold flex items-center space-x-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
              <span className="hidden sm:inline">Dispatched &amp; Deducted</span>
            </span>
          ) : (
            <button
              type="button"
              disabled={isVerifyingDispatch}
              onClick={() => {
                void handleExecuteWorkspaceDispatch();
              }}
              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-xs transition-colors flex items-center space-x-1.5 cursor-pointer disabled:opacity-60"
              title="Confirm dispatch and automatically deduct from warehouse inventory"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>{isVerifyingDispatch ? 'Verifying Stock...' : 'Confirm Dispatch (Stock-Out)'}</span>
            </button>
          )}

          {/* Reset Session (Admin / IT only) */}
          {onHardReset && (
            <button
              type="button"
              data-testid="workspace-reset-btn"
              onClick={onHardReset}
              disabled={isPurging}
              className="p-1.5 rounded-lg bg-surface hover:bg-state-error-bg text-content-secondary hover:text-state-error border border-divider transition-colors cursor-pointer"
              title="Hard Reset Dispatch Tool Storage"
            >
              <RotateCcw className={`w-3.5 h-3.5 ${isPurging ? 'animate-spin' : ''}`} />
            </button>
          )}

          <AccountMenuButton />
        </div>
      </header>

      {/* =========================================================================
          WORKSPACE CONTENT AREA: Orange Box (Canvas) + Blue Box (Right Sidebar)
          ========================================================================= */}
      <div className="flex-1 flex overflow-hidden relative">
        <main className="flex-1 overflow-hidden relative flex flex-col">
        {/* ---------------------------------------------------------------------
            VIEW 1: Extracted Data & Pallets
            --------------------------------------------------------------------- */}
        {activeTab === 'extracted_data' && (
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5 max-w-7xl w-full mx-auto">
            {/* Shipment Overview Card */}
            <div className="p-4 bg-surface border border-divider rounded-xl space-y-3 shadow-sm">
              <div className="flex items-center justify-between pb-2 border-b border-divider">
                <div className="flex items-center space-x-2">
                  <Sparkles className="w-4 h-4 text-brand-primary" />
                  <h3 className="text-xs font-bold text-content-primary uppercase tracking-wider">
                    Extracted Shipment Canonical Truth
                  </h3>
                </div>
                <span className="text-[10px] font-mono text-brand-primary bg-brand-primary-soft px-2 py-0.5 rounded border border-brand-primary/30">
                  {shipmentJson.uploadMode}
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
                <div className="p-2.5 bg-surface-secondary rounded border border-divider">
                  <span className="text-[10px] font-mono text-content-secondary block mb-0.5">Shipper (Consignor)</span>
                  <span className="font-semibold text-content-primary truncate block">{shipmentJson.shipperName || '—'}</span>
                  <span className="text-[10px] text-content-muted font-mono block truncate">
                    IEC: {shipmentJson.shipperIec || '—'}
                  </span>
                </div>

                <div className="p-2.5 bg-surface-secondary rounded border border-divider">
                  <span className="text-[10px] font-mono text-content-secondary block mb-0.5">Consignee</span>
                  <span className="font-semibold text-content-primary truncate block">{shipmentJson.consigneeName || '—'}</span>
                  <span className="text-[10px] text-content-muted font-mono block truncate">
                    POD: {shipmentJson.portOfDischarge || '—'}
                  </span>
                </div>

                <div className="p-2.5 bg-surface-secondary rounded border border-divider">
                  <span className="text-[10px] font-mono text-content-secondary block mb-0.5">Regulatory Hazmat</span>
                  <span className="font-semibold text-brand-primary block">
                    {shipmentJson.unNumber ? `UN ${shipmentJson.unNumber} (Class ${shipmentJson.imoClass || '8'})` : 'Non-DG'}
                  </span>
                  <span className="text-[10px] text-content-secondary font-mono block truncate">
                    {shipmentJson.properShippingName || '—'}
                  </span>
                </div>

                <div className="p-2.5 bg-surface-secondary rounded border border-divider">
                  <span className="text-[10px] font-mono text-content-secondary block mb-0.5">Totals &amp; VGM</span>
                  <span className="font-semibold text-state-success block font-mono">
                    Gross: {shipmentJson.grossWeightKg.toLocaleString()} kg
                  </span>
                  <span className="text-[10px] text-brand-primary font-mono block">
                    VGM: {calculatedVgm.toLocaleString()} kg ({shipmentJson.containerType || '20GP'})
                  </span>
                </div>
              </div>
            </div>

            {/* Sub-Tabs: Pallet Annex | Field Audit | Raw JSON */}
            <div className="space-y-3">
              <div className="flex items-center justify-between pb-2 border-b border-divider">
                <div className="flex items-center space-x-2">
                  <button
                    type="button"
                    onClick={() => setDataSubTab('pallets')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors flex items-center space-x-1.5 ${
                      dataSubTab === 'pallets'
                        ? 'bg-brand-primary text-brand-primary-text'
                        : 'bg-surface text-content-secondary hover:text-content-primary border border-divider'
                    }`}
                  >
                    <Boxes className="w-3.5 h-3.5" />
                    <span>Granular Pallet Table ({shipmentJson.pallets.length})</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setDataSubTab('audit')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors flex items-center space-x-1.5 ${
                      dataSubTab === 'audit'
                        ? 'bg-brand-primary text-brand-primary-text'
                        : 'bg-surface text-content-secondary hover:text-content-primary border border-divider'
                    }`}
                  >
                    <TableIcon className="w-3.5 h-3.5" />
                    <span>Field Audit ({populatedFieldsCount}/{auditEntries.length})</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setDataSubTab('raw_json')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors ${
                      dataSubTab === 'raw_json'
                        ? 'bg-brand-primary text-brand-primary-text'
                        : 'bg-surface text-content-secondary hover:text-content-primary border border-divider'
                    }`}
                  >
                    Raw JSON Schema
                  </button>
                </div>

                {dataSubTab === 'raw_json' && (
                  <div className="flex items-center space-x-2">
                    <button
                      onClick={handleCopyJson}
                      className="px-2.5 py-1 text-xs rounded bg-surface hover:bg-surface-secondary text-content-primary border border-divider flex items-center space-x-1"
                    >
                      {copiedJson ? <Check className="w-3 h-3 text-state-success" /> : <Copy className="w-3 h-3" />}
                      <span>{copiedJson ? 'Copied' : 'Copy JSON'}</span>
                    </button>
                    <button
                      onClick={() => onDownloadJson(shipmentJson, 'shipment_truth.json')}
                      className="px-2.5 py-1 text-xs rounded bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text flex items-center space-x-1"
                    >
                      <Download className="w-3 h-3" />
                      <span>Download</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Sub-tab 1: Pallets Table */}
              {dataSubTab === 'pallets' && (
                <div className="border border-divider rounded-xl overflow-hidden bg-surface shadow-sm">
                  {shipmentJson.pallets.length === 0 ? (
                    <div className="p-8 text-center text-xs text-content-secondary">
                      No pallet records extracted yet. Open the Container UI drawer to add or configure pallets.
                    </div>
                  ) : (
                    <table className="w-full text-left text-xs border-collapse font-mono">
                      <thead>
                        <tr className="bg-surface-secondary border-b border-divider text-content-secondary text-[11px]">
                          <th className="px-4 py-2.5">Pallet #</th>
                          <th className="px-4 py-2.5">Model / Description</th>
                          <th className="px-4 py-2.5 text-right">Box Count</th>
                          <th className="px-4 py-2.5 text-right">Gross Wt (kg)</th>
                          <th className="px-4 py-2.5 text-right">Net Wt (kg)</th>
                          <th className="px-4 py-2.5">Source Provenance</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-divider">
                        {shipmentJson.pallets.map((p, idx) => {
                          const pBrand = (p.brand || shipmentJson.brandName || '').trim();
                          const pInvoice = (
                            p.invoiceNumber ||
                            (shipmentJson.invoiceNumbers && shipmentJson.invoiceNumbers.length === 1 ? shipmentJson.invoiceNumbers[0] : undefined) ||
                            (shipmentJson.invoiceNumbers && shipmentJson.invoiceNumbers.length > 1 && p.sourceFile
                              ? shipmentJson.invoiceNumbers.find((inv) => p.sourceFile?.toLowerCase().includes(inv.toLowerCase()))
                              : undefined) ||
                            ''
                          ).trim();

                          return (
                            <tr key={p.palletNumber || idx} className="hover:bg-surface-secondary text-[11px]">
                              <td className="px-4 py-2 text-brand-primary font-bold">{p.palletNumber}</td>
                              <td className="px-4 py-2 text-content-primary">
                                <div className="flex items-center space-x-1.5 flex-wrap">
                                  <span>{p.modelCode || '—'}</span>
                                  {pBrand && (
                                    <span className="font-mono text-[10px] font-medium tracking-tight px-1.5 py-0.2 rounded border bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700">
                                      {pBrand}
                                    </span>
                                  )}
                                  {pInvoice && (
                                    <span className="font-mono text-[10px] font-medium tracking-tight px-1.5 py-0.2 rounded border bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800">
                                      {pInvoice.toUpperCase().startsWith('INV') ? pInvoice : `INV: ${pInvoice}`}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="px-4 py-2 text-right text-content-primary">{p.boxCount}</td>
                              <td className="px-4 py-2 text-right text-content-primary">{p.grossWeightKg.toLocaleString()}</td>
                              <td className="px-4 py-2 text-right text-content-primary">{p.netWeightKg.toLocaleString()}</td>
                              <td className="px-4 py-2 text-content-muted truncate max-w-xs">{p.sourceFile || '—'}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {/* Sub-tab 2: Field Audit Table */}
              {dataSubTab === 'audit' && (
                <div className="border border-divider rounded-xl overflow-hidden bg-surface shadow-sm">
                  <table className="w-full text-left text-xs border-collapse font-mono">
                    <thead>
                      <tr className="bg-surface-secondary border-b border-divider text-content-secondary text-[11px]">
                        <th className="px-4 py-2.5 w-1/3">Canonical Field Key</th>
                        <th className="px-4 py-2.5">Extracted Value</th>
                        <th className="px-4 py-2.5 w-24 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-divider">
                      {auditEntries.map(({ key, displayVal, isBlank }) => (
                        <tr key={key} className="hover:bg-surface-secondary text-[11px]">
                          <td className="px-4 py-2 text-brand-primary font-medium">{key}</td>
                          <td className="px-4 py-2 text-content-primary truncate max-w-lg">
                            {isBlank ? <span className="text-content-muted italic">empty</span> : displayVal}
                          </td>
                          <td className="px-4 py-2 text-right">
                            {isBlank ? (
                              <span className="text-[10px] text-content-muted">pending</span>
                            ) : (
                              <span className="text-[10px] text-state-success font-semibold">populated</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Sub-tab 3: Raw JSON */}
              {dataSubTab === 'raw_json' && (
                <pre className="p-4 bg-input-bg border border-divider rounded-xl text-xs font-mono text-brand-primary overflow-x-auto max-h-[600px]">
                  {JSON.stringify(shipmentJson, null, 2)}
                </pre>
              )}
            </div>
          </div>
        )}

        {/* ---------------------------------------------------------------------
            VIEW 2: DG Manifest (IMO Boxes 1–22) Centered Interactive A4 Canvas
            --------------------------------------------------------------------- */}
        {activeTab === 'dg_manifest' && (
          <div className="flex-1 overflow-y-auto p-4 sm:p-8 bg-slate-200/60 relative">
            {/* Top-Left Zoom In / Zoom Out Pill */}
            <div className="sticky top-0 left-0 z-20 inline-flex items-center gap-1 bg-white/95 backdrop-blur-xs border border-slate-300 rounded-full px-2 py-1 shadow-sm mb-3">
              <button
                type="button"
                onClick={() => setDocZoom((z) => Math.max(60, z - 10))}
                disabled={docZoom <= 60}
                className="p-1 rounded-full hover:bg-slate-100 text-slate-700 disabled:opacity-40 cursor-pointer"
                title="Zoom Out"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setDocZoom(100)}
                className="px-1.5 text-[11px] font-semibold text-slate-800 hover:text-brand-primary cursor-pointer tabular-nums"
                title="Reset Zoom to 100%"
              >
                {docZoom}%
              </button>
              <button
                type="button"
                onClick={() => setDocZoom((z) => Math.min(130, z + 10))}
                disabled={docZoom >= 130}
                className="p-1 rounded-full hover:bg-slate-100 text-slate-700 disabled:opacity-40 cursor-pointer"
                title="Zoom In"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
            </div>
            <div
              className="flex justify-center transition-transform duration-150"
              style={{ transform: `scale(${docZoom / 100})`, transformOrigin: 'top center' }}
            >
              <DgDocumentCanvas
                shipmentJson={activeFilteredDgShipment}
                onUpdateShipment={handleScopedDgUpdateShipment}
                templateId={selectedDgFormatId}
                onFieldChange={(fieldId, val) => {
                  const field = mappedDgFields.find((f) => f.fieldId === fieldId) || {
                    fieldId,
                    labelInTemplate: fieldId,
                    sectionName: 'IMO Boxes',
                    fieldType: 'text' as const,
                    mappedShipmentKey: '',
                    value: val,
                    status: 'POPULATED' as const
                  };
                  onFieldChange(field, 'DG', val);
                }}
                customOverrides={dgCustomOverrides || {}}
              />
            </div>
          </div>
        )}

        {/* ---------------------------------------------------------------------
            VIEW 3: Bill of Lading (BOL) Full-Width Interactive A4 Canvas
            --------------------------------------------------------------------- */}
        {activeTab === 'bl_manifest' && (
          <div className="flex-1 overflow-y-auto p-4 sm:p-8 bg-slate-200/60 relative">
            {/* Top-Left Zoom In / Zoom Out Pill */}
            <div className="sticky top-0 left-0 z-20 inline-flex items-center gap-1 bg-white/95 backdrop-blur-xs border border-slate-300 rounded-full px-2 py-1 shadow-sm mb-3">
              <button
                type="button"
                onClick={() => setDocZoom((z) => Math.max(60, z - 10))}
                disabled={docZoom <= 60}
                className="p-1 rounded-full hover:bg-slate-100 text-slate-700 disabled:opacity-40 cursor-pointer"
                title="Zoom Out"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setDocZoom(100)}
                className="px-1.5 text-[11px] font-semibold text-slate-800 hover:text-brand-primary cursor-pointer tabular-nums"
                title="Reset Zoom to 100%"
              >
                {docZoom}%
              </button>
              <button
                type="button"
                onClick={() => setDocZoom((z) => Math.min(130, z + 10))}
                disabled={docZoom >= 130}
                className="p-1 rounded-full hover:bg-slate-100 text-slate-700 disabled:opacity-40 cursor-pointer"
                title="Zoom In"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
            </div>
            <div
              className="flex justify-center transition-transform duration-150"
              style={{ transform: `scale(${docZoom / 100})`, transformOrigin: 'top center' }}
            >
              <BlDocumentCanvas
                shipmentJson={shipmentJson}
              onUpdateShipment={onUpdateShipment}
              onFieldChange={(fieldId, val) => {
                const targetFieldId = fieldId === 'free_time_clause' ? 'bl_free_time' : fieldId;
                const field = mappedBlFields.find((f) => f.fieldId === targetFieldId || f.fieldId === fieldId) || {
                  fieldId: targetFieldId,
                  labelInTemplate: targetFieldId,
                  sectionName: 'BOL Fields',
                  fieldType: 'text' as const,
                  mappedShipmentKey: fieldId === 'free_time_clause' || targetFieldId === 'bl_free_time' ? 'freeTimeClause' : '',
                  value: val,
                  status: 'POPULATED' as const
                };
                onFieldChange(field, 'BL', val);
              }}
              customOverrides={blCustomOverrides || {}}
            />
            </div>
          </div>
        )}

        {/* ---------------------------------------------------------------------
            VIEW 4: Container Bay & Equipment Allocation (Inline Workspace Tab)
            --------------------------------------------------------------------- */}
        {activeTab === 'container_bay' && (
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-app space-y-4">
            <ContainerBayWorkspace
              key={(shipmentJson.sourceLedgerIds?.join(',') || shipmentJson.invoiceNumbers.join('-') || 'workspace')}
              shipmentJson={shipmentJson}
              onUpdateShipment={onUpdateShipment}
              onSwitchTab={(tab) => setActiveTab(tab)}
              registerSyncHandler={(handler) => {
                containerSyncRef.current = handler;
              }}
              highlightMissingSpecs={highlightMissingSpecs}
              onClearMissingSpecsHighlight={() => setHighlightMissingSpecs(false)}
              dgCustomOverrides={dgCustomOverrides}
              blCustomOverrides={blCustomOverrides}
              selectedDgFormatId={selectedDgFormatId}
              selectedBlFormatId={selectedBlFormatId}
              onRestoreDgBlState={onRestoreDgBlState}
            />
          </div>
        )}

        {/* ---------------------------------------------------------------------
            VIEW 5: Export Center (.ZIP / PDF / DOCX)
            --------------------------------------------------------------------- */}
        {activeTab === 'export_center' && (
          <div className="flex-1 overflow-y-auto p-6 max-w-5xl w-full mx-auto space-y-6">
            <div className="text-center space-y-1">
              <h2 className="text-base font-bold text-content-primary tracking-wide">
                Document Export &amp; Carrier Issuance Center
              </h2>
              <p className="text-xs text-content-secondary">
                Verified multi-format downloads for customs submission and carrier filing
              </p>
            </div>

            {/* Side-by-side DG & BOL Cards */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* DG Card */}
              <div className="p-5 bg-surface border border-divider rounded-2xl space-y-4 shadow-sm">
                <div className="flex items-center justify-between pb-3 border-b border-divider">
                  <div className="flex items-center space-x-2.5">
                    <div className="w-8 h-8 rounded-lg bg-brand-primary-soft border border-brand-primary/30 flex items-center justify-center">
                      <FileText className="w-4 h-4 text-brand-primary" />
                    </div>
                    <div>
                      <h3 className="text-xs font-bold text-content-primary">Dangerous Goods Manifest</h3>
                      <p className="text-[10px] text-content-secondary font-mono">SOLAS 74 IMO Boxes 1–22</p>
                    </div>
                  </div>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-state-success-bg text-state-success border border-state-success/40">
                    {dgStats.populated}/{dgStats.total} Mapped
                  </span>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <button
                    onClick={() => checkContainerSpecsAndExecute('PRINT_PDF', 'DG')}
                    className="p-2.5 rounded-lg bg-surface-secondary hover:bg-brand-primary-soft border border-divider hover:border-brand-primary text-center transition-all group"
                  >
                    <Printer className="w-4 h-4 text-brand-primary mx-auto mb-1 group-hover:scale-110 transition-transform" />
                    <span className="text-xs font-semibold text-content-primary block">Print PDF</span>
                    <span className="text-[9px] text-content-muted font-mono">Direct print dialog</span>
                  </button>

                  <button
                    onClick={() => checkContainerSpecsAndExecute('DOWNLOAD_DOCX', 'DG', activeFilteredDgShipment)}
                    className="p-2.5 rounded-lg bg-surface-secondary hover:bg-brand-primary-soft border border-divider hover:border-brand-primary text-center transition-all group"
                  >
                    <FileText className="w-4 h-4 text-brand-primary mx-auto mb-1 group-hover:scale-110 transition-transform" />
                    <span className="text-xs font-semibold text-content-primary block">
                      {selectedDgFormatId === 'KMTC_DG' || selectedDgFormatId === 'CMA_CGM_DG' ? 'Excel .xlsx' : 'Word .docx'}
                    </span>
                    <span className="text-[9px] text-content-muted font-mono">
                      {selectedDgFormatId === 'KMTC_DG' || selectedDgFormatId === 'CMA_CGM_DG' ? '1:1 Master Excel Sheet' : 'Editable master document'}
                    </span>
                  </button>

                  <button
                    onClick={() => checkContainerSpecsAndExecute('DOWNLOAD_HTML', 'DG')}
                    className="p-2.5 rounded-lg bg-surface-secondary hover:bg-brand-primary-soft border border-divider hover:border-brand-primary text-center transition-all group"
                  >
                    <ExternalLink className="w-4 h-4 text-brand-accent mx-auto mb-1 group-hover:scale-110 transition-transform" />
                    <span className="text-xs font-semibold text-content-primary block">Maritime HTML</span>
                    <span className="text-[9px] text-content-muted font-mono">Standalone file</span>
                  </button>
                </div>
              </div>

              {/* BOL Card */}
              <div className="p-5 bg-surface border border-divider rounded-2xl space-y-4 shadow-sm">
                <div className="flex items-center justify-between pb-3 border-b border-divider">
                  <div className="flex items-center space-x-2.5">
                    <div className="w-8 h-8 rounded-lg bg-brand-primary-soft border border-brand-primary/30 flex items-center justify-center">
                      <FileSpreadsheet className="w-4 h-4 text-brand-primary" />
                    </div>
                    <div>
                      <h3 className="text-xs font-bold text-content-primary">Bill of Lading Draft</h3>
                      <p className="text-[10px] text-content-secondary font-mono">Standard Ocean B/L Format</p>
                    </div>
                  </div>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-state-success-bg text-state-success border border-state-success/40">
                    {blStats.populated}/{blStats.total} Mapped
                  </span>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <button
                    onClick={() => checkContainerSpecsAndExecute('PRINT_PDF', 'BL')}
                    className="p-2.5 rounded-lg bg-surface-secondary hover:bg-brand-primary-soft border border-divider hover:border-brand-primary text-center transition-all group"
                  >
                    <Printer className="w-4 h-4 text-brand-primary mx-auto mb-1 group-hover:scale-110 transition-transform" />
                    <span className="text-xs font-semibold text-content-primary block">Print PDF</span>
                    <span className="text-[9px] text-content-muted font-mono">Direct print dialog</span>
                  </button>

                  <button
                    onClick={() => checkContainerSpecsAndExecute('DOWNLOAD_DOCX', 'BL')}
                    className="p-2.5 rounded-lg bg-surface-secondary hover:bg-brand-primary-soft border border-divider hover:border-brand-primary text-center transition-all group"
                  >
                    <FileText className="w-4 h-4 text-brand-primary mx-auto mb-1 group-hover:scale-110 transition-transform" />
                    <span className="text-xs font-semibold text-content-primary block">Word .docx</span>
                    <span className="text-[9px] text-content-muted font-mono">Editable document</span>
                  </button>

                  <button
                    onClick={() => checkContainerSpecsAndExecute('DOWNLOAD_HTML', 'BL')}
                    className="p-2.5 rounded-lg bg-surface-secondary hover:bg-brand-primary-soft border border-divider hover:border-brand-primary text-center transition-all group"
                  >
                    <ExternalLink className="w-4 h-4 text-brand-accent mx-auto mb-1 group-hover:scale-110 transition-transform" />
                    <span className="text-xs font-semibold text-content-primary block">Maritime HTML</span>
                    <span className="text-[9px] text-content-muted font-mono">Standalone file</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Complete Package (.ZIP) Card */}
            <div className="p-6 bg-surface border border-brand-primary/40 rounded-2xl shadow-md flex flex-col sm:flex-row items-center justify-between gap-4">
              <div className="space-y-1 text-center sm:text-left">
                <div className="flex items-center justify-center sm:justify-start space-x-2">
                  <Package className="w-5 h-5 text-brand-primary" />
                  <h3 className="text-sm font-bold text-content-primary">Complete Shipment Package (.zip)</h3>
                </div>
                <p className="text-xs text-content-secondary max-w-md">
                  Downloads an all-inclusive archive containing both DG and BOL manifests in PDF, Word (.docx), Maritime HTML, JSON data, and Pallet Annex tables.
                </p>
              </div>

              <button
                onClick={() => checkContainerSpecsAndExecute('DOWNLOAD_ZIP')}
                disabled={isExportingZip}
                className="px-6 py-3 rounded-xl bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text font-bold text-xs shadow-md flex items-center space-x-2 transition-all shrink-0 cursor-pointer"
              >
                <Package className={`w-4 h-4 ${isExportingZip ? 'animate-spin' : ''}`} />
                <span>{isExportingZip ? 'Compiling ZIP...' : 'Download Complete Package (.zip)'}</span>
              </button>
            </div>
          </div>
        )}
      </main>

      {/* =========================================================================
          RIGHT SIDEBAR (Collapsible Controls, Formats, Metrics & Exports)
          ========================================================================= */}
      <aside
        data-testid="workspace-right-sidebar"
        className={`border-l border-divider bg-surface flex flex-col shrink-0 overflow-y-auto z-20 shadow-xs transition-all duration-200 font-sans ${
          isSidebarCollapsed ? 'w-14 items-center py-2.5 space-y-2.5' : 'w-80 xl:w-[340px] divide-y divide-divider/60'
        }`}
      >
        {isSidebarCollapsed ? (
          <>
            {/* Collapsed Top Expand Button */}
            <button
              type="button"
              data-testid="workspace-sidebar-toggle"
              onClick={toggleSidebarCollapsed}
              title="Expand Workspace Panel"
              aria-label="Expand Workspace Panel"
              className="w-9 h-9 rounded-xl bg-surface-secondary hover:bg-brand-primary-soft text-content-secondary hover:text-brand-primary border border-divider flex items-center justify-center transition-colors cursor-pointer shrink-0"
            >
              <PanelRightOpen className="w-4 h-4" />
            </button>

            <div className="w-8 h-px bg-divider" />

            {/* Collapsed Quick Document Switcher Rail */}
            <div className="flex flex-col items-center space-y-1.5">
              <button
                type="button"
                onClick={() => handleSwitchWorkspaceTab('dg_manifest')}
                title={`DG Manifest (${dgStats.populated}/${dgStats.total})`}
                aria-label="Switch to DG Manifest"
                className={`w-10 h-10 rounded-xl flex flex-col items-center justify-center text-[9px] font-bold transition-all cursor-pointer ${
                  activeTab === 'dg_manifest'
                    ? 'bg-brand-primary text-brand-primary-text shadow-xs'
                    : 'bg-surface-secondary/70 text-content-secondary hover:text-content-primary hover:bg-surface-secondary border border-divider/60'
                }`}
              >
                <FileText className="w-3.5 h-3.5 mb-0.5" />
                <span>DG</span>
              </button>

              <button
                type="button"
                onClick={() => handleSwitchWorkspaceTab('bl_manifest')}
                title={`Bill of Lading (${blStats.populated}/${blStats.total})`}
                aria-label="Switch to Bill of Lading"
                className={`w-10 h-10 rounded-xl flex flex-col items-center justify-center text-[9px] font-bold transition-all cursor-pointer ${
                  activeTab === 'bl_manifest'
                    ? 'bg-brand-primary text-brand-primary-text shadow-xs'
                    : 'bg-surface-secondary/70 text-content-secondary hover:text-content-primary hover:bg-surface-secondary border border-divider/60'
                }`}
              >
                <FileSpreadsheet className="w-3.5 h-3.5 mb-0.5" />
                <span>BL</span>
              </button>

              <button
                type="button"
                onClick={() => handleSwitchWorkspaceTab('container_bay')}
                title={`Container Placement (${shipmentJson.pallets.length} pallets)`}
                aria-label="Switch to Container Placement"
                className={`w-10 h-10 rounded-xl flex flex-col items-center justify-center text-[9px] font-bold transition-all cursor-pointer ${
                  activeTab === 'container_bay'
                    ? 'bg-brand-primary text-brand-primary-text shadow-xs'
                    : 'bg-surface-secondary/70 text-content-secondary hover:text-content-primary hover:bg-surface-secondary border border-divider/60'
                }`}
              >
                <Boxes className="w-3.5 h-3.5 mb-0.5" />
                <span>Plan</span>
              </button>

              {/* Compact Multi-Container DG Scope Switcher When Collapsed */}
              {activeTab === 'dg_manifest' && shipmentJson.containers && shipmentJson.containers.length > 1 && (
                <div className="flex flex-col items-center space-y-1 pt-1 border-t border-divider/60 w-full">
                  {shipmentJson.containers.map((c, idx) => {
                    const isSelected = activeScopedContainerId === c.id;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setSelectedContainerScope(c.id)}
                        title={`${c.label || `Container ${idx + 1}`}${c.containerNumber ? ` (${c.containerNumber})` : ''} — ${c.palletIndices?.length || 0} pallets`}
                        className={`w-10 py-1 rounded-lg text-[10px] font-bold transition-all cursor-pointer ${
                          isSelected
                            ? 'bg-emerald-600 text-white shadow-2xs'
                            : 'bg-surface-secondary text-content-secondary hover:text-content-primary border border-divider/60'
                        }`}
                      >
                        C{idx + 1}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="w-8 h-px bg-divider" />

            {/* Collapsed Compact Status Indicator */}
            {activeTab !== 'container_bay' && (() => {
              const pendingCount = activeTab === 'bl_manifest'
                ? blStats.total - blStats.populated
                : dgStats.total - dgStats.populated;
              return pendingCount > 0 ? (
                <button
                  type="button"
                  onClick={handleJumpToNextPending}
                  title={`${pendingCount} field(s) pending — click to jump`}
                  aria-label={`${pendingCount} fields pending`}
                  className="w-10 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-white flex flex-col items-center justify-center text-[10px] font-bold shadow-xs cursor-pointer transition-colors"
                >
                  <AlertTriangle className="w-3.5 h-3.5 mb-0.5" />
                  <span>{pendingCount}</span>
                </button>
              ) : (
                <div
                  title="All fields complete"
                  className="w-10 py-1.5 rounded-xl bg-emerald-600 text-white flex flex-col items-center justify-center text-[9px] font-bold shadow-xs"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                </div>
              );
            })()}

            {/* Collapsed Bottom Download Trigger */}
            {activeTab !== 'container_bay' && (
              <div className="mt-auto pt-2">
                <button
                  type="button"
                  onClick={handleDownloadSidebarClick}
                  disabled={isBatchDownloading}
                  title={`Download ${activeTab === 'bl_manifest' ? 'Bill of Lading' : 'DG Manifest'}`}
                  aria-label="Download document"
                  className="w-10 h-10 rounded-xl bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text flex items-center justify-center shadow-sm transition-all cursor-pointer disabled:opacity-60"
                >
                  <Download className="w-4 h-4" />
                </button>
              </div>
            )}
          </>
        ) : (
          <>
            {/* Expanded Panel Header with Collapse Toggle */}
            <div className="px-4 py-2.5 flex items-center justify-between bg-surface-secondary/40">
              <span className="text-[11px] font-bold text-content-secondary uppercase tracking-wider">
                Workspace Panel
              </span>
              <button
                type="button"
                data-testid="workspace-sidebar-toggle"
                onClick={toggleSidebarCollapsed}
                title="Collapse panel for wider workspace view"
                aria-label="Collapse Workspace Panel"
                className="p-1.5 rounded-lg text-content-secondary hover:text-brand-primary hover:bg-surface-secondary border border-transparent hover:border-divider transition-colors cursor-pointer flex items-center space-x-1 text-[11px] font-medium"
              >
                <span className="hidden xl:inline">Collapse</span>
                <PanelRightClose className="w-4 h-4" />
              </button>
            </div>

            {/* Section 1: Document View & Container Scope */}
            <div className="p-3.5 space-y-2.5">
              <span className="text-[11px] font-bold text-content-secondary uppercase tracking-wider block">Document</span>

              {/* Primary Workspace View Selector Dropdown */}
              <div className="relative">
                <div className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none text-brand-primary flex items-center">
                  {activeTab === 'dg_manifest' ? (
                    <FileText className="w-4 h-4" />
                  ) : activeTab === 'bl_manifest' ? (
                    <FileSpreadsheet className="w-4 h-4" />
                  ) : (
                    <Boxes className="w-4 h-4" />
                  )}
                </div>
                <select
                  aria-label="Select workspace view"
                  value={activeTab}
                  onChange={(e) => handleSwitchWorkspaceTab(e.target.value as WorkspaceTab)}
                  className="w-full bg-surface-secondary hover:bg-surface border border-divider focus:border-brand-primary text-content-primary rounded-xl text-xs font-semibold pl-9 pr-8 py-2 appearance-none cursor-pointer shadow-xs transition-colors"
                >
                  <option value="dg_manifest">
                    DG Manifest ({dgStats.populated}/{dgStats.total})
                  </option>
                  <option value="bl_manifest">
                    Bill of Lading ({blStats.populated}/{blStats.total})
                  </option>
                  <option value="container_bay">
                    Container Placement ({shipmentJson.pallets.length}p)
                  </option>
                </select>
                <ChevronDown className="w-4 h-4 text-content-secondary absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>

              {/* Multi-Container Switcher Pill Bar (When Multi-Container) */}
              {shipmentJson.containers && shipmentJson.containers.length > 1 && (
                <div className="space-y-1.5 pt-0.5">
                  <span className="text-[10px] font-semibold text-content-muted uppercase tracking-wider block">Container Scope</span>
                  <div className="grid grid-cols-2 gap-1.5 bg-surface-secondary p-1 rounded-xl border border-divider">
                    {shipmentJson.containers.map((c, idx) => {
                      const pCount = c.palletIndices?.length || 0;
                      const isSelected = activeScopedContainerId === c.id;
                      return (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => setSelectedContainerScope(c.id)}
                          className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer truncate ${
                            isSelected
                              ? 'bg-brand-primary text-brand-primary-text shadow-xs'
                              : 'text-content-secondary hover:text-content-primary bg-surface/50'
                          }`}
                        >
                          {c.label || `Container ${idx + 1}`} ({pCount}p)
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Section 2: Carrier Format Template */}
            {(activeTab === 'dg_manifest' || activeTab === 'bl_manifest') && (
              <div className="p-3.5 space-y-2">
                <span className="text-[11px] font-bold text-content-secondary uppercase tracking-wider block">
                  {activeTab === 'dg_manifest' ? 'DG Carrier Format' : 'BL Carrier Format'}
                </span>
                {activeTab === 'dg_manifest' ? (
                  <div className="relative">
                    <select
                      value={selectedDgFormatId}
                      onChange={(e) => onSelectDgFormat(e.target.value)}
                      className="w-full bg-surface-secondary hover:bg-surface border border-divider focus:border-brand-primary text-content-primary text-xs rounded-xl px-3 py-2 pr-8 focus:outline-none font-medium appearance-none cursor-pointer transition-colors shadow-xs"
                    >
                      {dgFormats.map((fmt) => (
                        <option key={fmt.formatId} value={fmt.formatId}>
                          {fmt.formatName}
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="w-4 h-4 text-content-secondary absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  </div>
                ) : (
                  <div className="relative">
                    <select
                      value={selectedBlFormatId}
                      onChange={(e) => onSelectBlFormat(e.target.value)}
                      className="w-full bg-surface-secondary hover:bg-surface border border-divider focus:border-brand-primary text-content-primary text-xs rounded-xl px-3 py-2 pr-8 focus:outline-none font-medium appearance-none cursor-pointer transition-colors shadow-xs"
                    >
                      {blFormats.map((fmt) => (
                        <option key={fmt.formatId} value={fmt.formatId}>
                          {fmt.formatName}
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="w-4 h-4 text-content-secondary absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  </div>
                )}
              </div>
            )}

            {/* Section 3: Field Status */}
            <div className="p-3.5 space-y-2">
              <span className="text-[11px] font-bold text-content-secondary uppercase tracking-wider block">Field Status</span>
              {activeTab === 'dg_manifest' ? (
                dgStats.total - dgStats.populated > 0 ? (
                  <button
                    type="button"
                    onClick={handleJumpToNextPending}
                    className="w-full text-xs font-semibold px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white shadow-sm flex items-center justify-between transition-all cursor-pointer"
                    title="Click to jump to next missing field"
                  >
                    <span className="flex items-center space-x-1.5">
                      <AlertTriangle className="w-4 h-4 text-amber-100" />
                      <span>Fields Pending</span>
                    </span>
                    <span className="bg-amber-600/70 px-2 py-0.5 rounded text-[11px] font-mono">
                      {dgStats.total - dgStats.populated} / {dgStats.total}
                    </span>
                  </button>
                ) : (
                  <div className="w-full text-xs font-semibold px-3 py-2 rounded-xl bg-emerald-600 text-white shadow-sm flex items-center justify-between">
                    <span className="flex items-center space-x-1.5">
                      <CheckCircle2 className="w-4 h-4 text-emerald-100" />
                      <span>All DG Fields Complete</span>
                    </span>
                    <span className="bg-emerald-700/60 px-2 py-0.5 rounded text-[11px] font-mono">Ready</span>
                  </div>
                )
              ) : activeTab === 'bl_manifest' ? (
                blStats.total - blStats.populated > 0 ? (
                  <button
                    type="button"
                    onClick={handleJumpToNextPending}
                    className="w-full text-xs font-semibold px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white shadow-sm flex items-center justify-between transition-all cursor-pointer"
                    title="Click to jump to next missing field"
                  >
                    <span className="flex items-center space-x-1.5">
                      <AlertTriangle className="w-4 h-4 text-amber-100" />
                      <span>Fields Pending</span>
                    </span>
                    <span className="bg-amber-600/70 px-2 py-0.5 rounded text-[11px] font-mono">
                      {blStats.total - blStats.populated} / {blStats.total}
                    </span>
                  </button>
                ) : (
                  <div className="w-full text-xs font-semibold px-3 py-2 rounded-xl bg-emerald-600 text-white shadow-sm flex items-center justify-between">
                    <span className="flex items-center space-x-1.5">
                      <CheckCircle2 className="w-4 h-4 text-emerald-100" />
                      <span>All BL Fields Complete</span>
                    </span>
                    <span className="bg-emerald-700/60 px-2 py-0.5 rounded text-[11px] font-mono">Ready</span>
                  </div>
                )
              ) : (
                <div className="w-full text-xs font-medium px-3 py-2 rounded-xl bg-surface-secondary border border-divider text-content-secondary flex items-center justify-between">
                  <span>Equipment Allocation</span>
                  <span className="font-semibold text-content-primary">{shipmentJson.pallets.length} Pallets</span>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2 text-xs font-mono pt-0.5">
                <div className="p-2 bg-surface-secondary rounded-xl border border-divider">
                  <span className="text-[10px] text-content-muted block mb-0.5">DG Fields</span>
                  <span className="font-semibold text-brand-primary">{dgStats.populated}/{dgStats.total}</span>
                </div>
                <div className="p-2 bg-surface-secondary rounded-xl border border-divider">
                  <span className="text-[10px] text-content-muted block mb-0.5">BL Fields</span>
                  <span className="font-semibold text-brand-primary">{blStats.populated}/{blStats.total}</span>
                </div>
              </div>
            </div>

            {/* Section 4: Manifest Metrics */}
            <div className="p-3.5 space-y-2">
              <span className="text-[11px] font-bold text-content-secondary uppercase tracking-wider block">Manifest Metrics</span>
              <div className="border border-divider rounded-xl overflow-hidden bg-surface-secondary/40 shadow-xs">
                <table className="w-full text-xs font-mono border-collapse">
                  <thead>
                    <tr className="bg-surface-secondary/80 border-b border-divider text-[10px] uppercase tracking-wider text-content-muted font-sans font-semibold">
                      <th className="py-1.5 px-3 text-left">Metric</th>
                      <th className="py-1.5 px-3 text-right">Value</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-divider/60 tabular-nums">
                    <tr className="hover:bg-surface-secondary/50 transition-colors">
                      <td className="py-1.5 px-3 text-content-secondary font-medium font-sans">Net Wt.</td>
                      <td className="py-1.5 px-3 text-right font-bold text-content-primary">
                        {displayNet > 0 ? `${displayNet.toLocaleString(undefined, { maximumFractionDigits: 2 })} kg` : '—'}
                      </td>
                    </tr>
                    <tr className="hover:bg-surface-secondary/50 transition-colors">
                      <td className="py-1.5 px-3 text-content-secondary font-medium font-sans">Gross Wt.</td>
                      <td className="py-1.5 px-3 text-right font-bold text-content-primary">
                        {displayGross > 0 ? `${displayGross.toLocaleString(undefined, { maximumFractionDigits: 2 })} kg` : '—'}
                      </td>
                    </tr>
                    <tr className="hover:bg-surface-secondary/50 transition-colors">
                      <td className="py-1.5 px-3 text-content-secondary font-medium font-sans">VGM</td>
                      <td className="py-1.5 px-3 text-right font-bold text-emerald-700">
                        {displayVgm > 0 ? `${displayVgm.toLocaleString(undefined, { maximumFractionDigits: 2 })} kg` : '—'}
                      </td>
                    </tr>
                    <tr className="hover:bg-surface-secondary/50 transition-colors">
                      <td className="py-1.5 px-3 text-content-secondary font-medium font-sans">Units</td>
                      <td className="py-1.5 px-3 text-right font-bold text-content-primary">
                        {displayUnits > 0 ? `${displayUnits.toLocaleString()} Units` : '—'}
                      </td>
                    </tr>
                    <tr className="hover:bg-surface-secondary/50 transition-colors">
                      <td className="py-1.5 px-3 text-content-secondary font-medium font-sans">Pallets</td>
                      <td className="py-1.5 px-3 text-right font-bold text-content-primary">
                        {displayPallets > 0 ? `${displayPallets.toLocaleString()} Plts` : '—'}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* Section 5: Actions & Export */}
            <div className="p-3.5 space-y-2.5 mt-auto">
              <span className="text-[11px] font-bold text-content-secondary uppercase tracking-wider block">Actions &amp; Export</span>
              {activeTab === 'container_bay' ? (
                <div className="p-3 rounded-xl bg-surface-secondary/70 border border-divider text-[11px] text-content-secondary leading-relaxed">
                  Use <strong className="text-content-primary">Save</strong> at the bottom of Container Plan to persist allocations &amp; dispatch specs.
                </div>
              ) : (
                <button
                  type="button"
                  onClick={handleDownloadSidebarClick}
                  disabled={isBatchDownloading}
                  className="w-full flex items-center justify-center space-x-2 px-4 py-2.5 rounded-xl bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text text-xs font-semibold shadow-sm transition-all cursor-pointer disabled:opacity-60"
                  title={`Download ${activeTab === 'bl_manifest' ? 'Bill of Lading' : 'DG Manifest'}`}
                >
                  <Download className="w-4 h-4" />
                  <span>{isBatchDownloading ? 'Downloading...' : 'Download'}</span>
                </button>
              )}
            </div>
          </>
        )}
      </aside>
    </div>

      {/* Dispatch & Validation Toast */}
      {dispatchToast && (
        <div
          role="status"
          data-testid="workspace-toast"
          className={`fixed top-16 right-6 z-50 px-4 py-2.5 rounded-xl shadow-xl text-xs font-semibold flex items-center space-x-2 animate-fade-in border max-w-md ${
            dispatchToast.tone === 'warning'
              ? 'bg-amber-600 text-white border-amber-400'
              : 'bg-emerald-600 text-white border-emerald-400'
          }`}
        >
          {dispatchToast.tone === 'warning' ? (
            <AlertTriangle className="w-4 h-4 text-white shrink-0" />
          ) : (
            <CheckCircle2 className="w-4 h-4 text-white shrink-0" />
          )}
          <span>{dispatchToast.text}</span>
        </div>
      )}

      {/* Multi-PC Dispatch Conflict Alert Modal (when stock changed concurrently) */}
      {dispatchConflictError && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div
            data-testid="dispatch-conflict-banner"
            className="bg-surface border border-red-300 rounded-2xl max-w-md w-full p-5 space-y-4 shadow-2xl animate-fade-in"
          >
            <div className="flex items-start space-x-3 text-red-800">
              <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
              <div className="text-xs space-y-1">
                <h3 className="font-bold text-sm text-red-900">Live Multi-PC Dispatch Conflict Detected</h3>
                <p className="leading-relaxed">{dispatchConflictError}</p>
              </div>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setDispatchConflictError(null)}
                className="px-4 py-1.5 rounded-lg bg-surface-secondary hover:bg-surface border border-divider text-xs font-semibold text-content-primary cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Select Invoices from Active Warehouse Inventory */}
      {showInvoiceSelectorModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-surface border border-divider rounded-2xl max-w-4xl w-full h-[85vh] flex flex-col shadow-2xl overflow-hidden animate-fade-in">
            <InventoryStockSelector
              isModal={true}
              onSelectShipment={(unified) => {
                onUpdateShipment(unified);
                setShowInvoiceSelectorModal(false);
              }}
              onOpenInventory={() => {
                setShowInvoiceSelectorModal(false);
                if (onOpenInventory) onOpenInventory();
              }}
              onCancel={() => setShowInvoiceSelectorModal(false)}
            />
          </div>
        </div>
      )}

      {/* Modal: Partial Container Dispatch Prompt (When some containers are ready and others are drafts) */}
      {partialDispatchPrompt && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div
            data-testid="partial-dispatch-modal"
            className="bg-surface border border-divider rounded-2xl max-w-md w-full p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between pb-2.5 border-b border-divider">
              <div className="flex items-center space-x-2 text-sm font-bold text-content-primary">
                <Boxes className="w-4 h-4 text-emerald-600" />
                <span>Dispatch Ready Container(s)?</span>
              </div>
              <button
                type="button"
                onClick={() => setPartialDispatchPrompt(null)}
                className="text-content-muted hover:text-content-primary cursor-pointer p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2.5 text-xs text-content-secondary leading-relaxed">
              <p>
                <strong className="text-emerald-700">{partialDispatchPrompt.readyContainers.length} container(s)</strong> (
                {partialDispatchPrompt.readyPallets.length} pallets:{' '}
                {partialDispatchPrompt.readyContainers.map((c) => c.containerNumber).filter(Boolean).join(', ')}) have full specifications and are ready for Stock-Out.
              </p>
              <p>
                Remaining in plan: <strong>{partialDispatchPrompt.draftContainers.length}</strong> draft container(s) &bull;{' '}
                <strong>{partialDispatchPrompt.remainingPallets.length}</strong> pallet(s). Those will stay saved in your Container Plan for later completion.
              </p>
            </div>

            <div className="flex flex-col sm:flex-row sm:justify-end gap-2 pt-2 border-t border-divider">
              <button
                type="button"
                onClick={() => {
                  setPartialDispatchPrompt(null);
                  notifyMissingContainerSpecs('Complete remaining draft containers or remove unused empty containers');
                }}
                className="px-3.5 py-2 rounded-xl border border-divider bg-surface hover:bg-surface-secondary text-xs font-semibold text-content-primary cursor-pointer"
              >
                Finish Remaining Containers
              </button>
              <button
                type="button"
                data-testid="confirm-partial-dispatch-btn"
                onClick={() => {
                  void handleConfirmPartialDispatch();
                }}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm cursor-pointer"
              >
                Dispatch Ready Container(s)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Two-Step Dispatch Confirmation */}
      {showDispatchConfirmModal && (() => {
        const containers = shipmentJson.containers || [];
        const containerNumbers = containers.length > 0
          ? containers.map((c) => c.containerNumber?.trim()).filter(Boolean).join(', ')
          : shipmentJson.containerNumber?.trim() || '—';
        const totalPallets = shipmentJson.pallets?.length || 0;
        const totalUnits = shipmentJson.totalBoxes || 0;

        return (
          <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in">
            <div
              data-testid="confirm-dispatch-modal"
              className="bg-surface border border-divider rounded-2xl max-w-md w-full p-5 space-y-4 shadow-2xl animate-scale-in"
            >
              <div className="flex items-center justify-between pb-2.5 border-b border-divider">
                <div className="flex items-center space-x-2 text-sm font-bold text-content-primary">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                  <span>Confirm Container Dispatch</span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowDispatchConfirmModal(false)}
                  className="text-content-muted hover:text-content-primary cursor-pointer p-1"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-2.5 text-xs text-content-secondary leading-relaxed">
                <p className="text-sm font-semibold text-content-primary">
                  Are you sure you want to dispatch the container?
                </p>
                <div className="p-3 rounded-xl bg-surface-secondary/70 border border-divider/70 space-y-1">
                  <div>
                    <span className="text-content-muted">Container(s):</span>{' '}
                    <span className="font-mono font-bold text-content-primary">{containerNumbers}</span>
                  </div>
                  <div>
                    <span className="text-content-muted">Stock-Out Summary:</span>{' '}
                    <span className="font-semibold text-content-primary">
                      {totalPallets} pallet(s) &bull; {totalUnits} unit(s)
                    </span>
                  </div>
                </div>
                <p className="text-[11px] text-content-muted">
                  Confirming will deduct these pallets from active warehouse inventory and archive the dispatch documents.
                </p>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-divider">
                <button
                  type="button"
                  data-testid="cancel-dispatch-btn"
                  onClick={() => setShowDispatchConfirmModal(false)}
                  className="px-4 py-2 rounded-xl border border-divider bg-surface hover:bg-surface-secondary text-xs font-semibold text-content-primary cursor-pointer transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  data-testid="confirm-dispatch-yes-btn"
                  onClick={() => {
                    setShowDispatchConfirmModal(false);
                    void runDispatchForSubset(shipmentJson);
                  }}
                  className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm cursor-pointer transition-colors"
                >
                  Yes
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Modal: Download Scope Choice (Current Document vs All Documents as individual files) */}
      {showDownloadChoiceModal && (() => {
        const containers = shipmentJson.containers || [];
        const isDgView = activeTab !== 'bl_manifest';
        const includeBlInAll = !isDgView || containers.length <= 1;
        const containerLabels = containers.map((c, idx) => c.containerNumber?.trim() || c.label || `Container ${idx + 1}`);
        const allDocsCount = (includeBlInAll ? 1 : 0) + Math.max(1, containers.length);
        const currentLabel = isDgView
          ? `Current DG Manifest (${activeFilteredDgShipment.containerNumber || 'Container 1'})`
          : `Bill of Lading (${shipmentJson.bookingNumber || shipmentJson.invoiceNumbers[0] || 'Shipment'})`;
        const allDocsSummary = isDgView && containers.length > 1
          ? `Downloads ${containers.length} separate DG files (${containerLabels.join(', ')})`
          : `Downloads ${allDocsCount} separate files: Bill of Lading + ${Math.max(1, containers.length)} Container DG${containers.length > 1 ? 's' : ''}`;

        return (
          <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div
              data-testid="download-choice-modal"
              className="bg-surface border border-divider rounded-2xl max-w-md w-full p-5 space-y-4 shadow-2xl animate-fade-in"
            >
              <div className="flex items-center justify-between pb-2.5 border-b border-divider">
                <div className="flex items-center space-x-2 text-sm font-bold text-content-primary">
                  <Download className="w-4 h-4 text-brand-primary" />
                  <span>Download Documents</span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowDownloadChoiceModal(false)}
                  className="text-content-muted hover:text-content-primary cursor-pointer p-1"
                  aria-label="Close download options"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <p className="text-xs text-content-secondary leading-relaxed">
                Choose whether to download only the document currently open or all shipment documents as separate individual files.
              </p>

              <div className="space-y-2.5">
                <button
                  type="button"
                  data-testid="download-current-doc-btn"
                  onClick={() => {
                    void handleDownloadCurrentDoc();
                  }}
                  className="w-full text-left p-3.5 rounded-xl bg-surface-secondary/60 hover:bg-brand-primary-soft/50 border border-divider hover:border-brand-primary transition-all cursor-pointer flex items-start space-x-3"
                >
                  <FileText className="w-4 h-4 text-brand-primary shrink-0 mt-0.5" />
                  <div>
                    <div className="text-xs font-bold text-content-primary">Download Current Document</div>
                    <div className="text-[11px] text-content-secondary mt-0.5">{currentLabel}</div>
                  </div>
                </button>

                <button
                  type="button"
                  data-testid="download-all-docs-btn"
                  onClick={() => {
                    void handleDownloadAllDocs();
                  }}
                  className="w-full text-left p-3.5 rounded-xl bg-surface-secondary/60 hover:bg-emerald-50 border border-divider hover:border-emerald-400 transition-all cursor-pointer flex items-start space-x-3"
                >
                  <Boxes className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                  <div>
                    <div className="text-xs font-bold text-content-primary">Download All Documents</div>
                    <div className="text-[11px] text-content-secondary mt-0.5">{allDocsSummary}</div>
                  </div>
                </button>
              </div>

              <div className="flex justify-end pt-2 border-t border-divider">
                <button
                  type="button"
                  onClick={() => setShowDownloadChoiceModal(false)}
                  className="px-3.5 py-1.5 rounded-lg bg-surface hover:bg-surface-secondary text-content-primary border border-divider text-xs transition-colors cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        );
      })()}
      <SavedContainerPlansModal
        isOpen={showSavedPlansModal}
        onClose={() => setShowSavedPlansModal(false)}
        plans={savedPlans}
        activePlanId=""
        onSelectPlan={handleLoadSavedPlanFromHeader}
        onDeletePlan={(planId) => {
          setSavedPlans(deleteSavedContainerPlan(planId));
        }}
      />
    </div>
  );
}
