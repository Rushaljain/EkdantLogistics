import React, { useEffect, useState, useMemo, Suspense } from 'react';
import { Key, X, Save } from 'lucide-react';
import type {
  UploadMode,
  ExtractedShipmentJSON,
  DGManifest,
  BLManifest,
  FormatDocumentType,
  FormatSchemaJSON,
  MappedManifestField
} from './types/index.ts';
import {
  createEmptyShipmentJSON,
  deriveDGManifestFromJSON,
  deriveBLManifestFromDG
} from './types/index.ts';
import {
  purgeAllWorkspaceStorage,
  saveWorkSession,
  getSavedWorkSessions,
  deleteSavedWorkSession,
  ACTIVE_WORKSPACE_DRAFT_KEY,
  ACTIVE_PAGE_SESSION_KEY,
  type ArchivedShipment
} from './utils/storageReset.ts';
import {
  DEFAULT_DG_FORMAT,
  DEFAULT_BL_FORMAT,
  getSavedFormats,
  saveFormatToLibrary,
  deleteFormatFromLibrary,
  parseTargetFormat,
  type ParseFormatProgress
} from './utils/formatParser.ts';
import { detectRecommendedDgTemplate } from './utils/dgTemplates.ts';
import {
  buildMappedManifest,
  buildSafeContainerOverrides,
  updateShipmentFromManifestField,
  getManifestStats
} from './utils/manifestMatcher.ts';
import {
  downloadManifestHtml,
  printManifestToPdf,
  downloadManifestDocx,
  downloadCompleteShipmentPackage
} from './utils/documentExporter.ts';

// UI Components
import type { PageId } from './components/NavigationSidebar.tsx';
import { WorkspacePage } from './components/WorkspacePage.tsx';
const FilesPage = React.lazy(() => import('./components/FilesPage.tsx').then((m) => ({ default: m.FilesPage })));
const FormatAdderPage = React.lazy(() => import('./components/FormatAdderPage.tsx').then((m) => ({ default: m.FormatAdderPage })));
const WarehouseInventoryHub = React.lazy(() => import('./components/WarehouseInventoryHub.tsx').then((m) => ({ default: m.WarehouseInventoryHub })));
const DocumentVaultPage = React.lazy(() => import('./components/DocumentVaultPage.tsx').then((m) => ({ default: m.DocumentVaultPage })));
const ActivityLogsPage = React.lazy(() => import('./components/ActivityLogsPage.tsx').then((m) => ({ default: m.ActivityLogsPage })));
import {
  hydrateInventoryFromSupabase,
  syncStage2FieldsToLedger,
  subscribeInventoryRealtime
} from './utils/inventoryStore.ts';
import {
  hydrateVaultFromSupabase,
  subscribeVaultRealtime
} from './utils/documentVault.ts';
import {
  hydrateActivityLogsFromSupabase,
  logAppActivity,
  subscribeActivityLogsRealtime
} from './utils/activityLogger.ts';
import {
  hydrateSavedContainerPlansFromCloud,
  getSavedContainerPlans,
  subscribeSavedContainerPlansRealtime,
  upsertSavedContainerPlan,
  type SavedContainerPlan
} from './utils/containerPlanHelpers.ts';
import {
  hydrateDispatchedContainersFromCloud,
  subscribeDispatchedContainersRealtime
} from './utils/dispatchedContainersStore.ts';
import { sanitizeGeminiKey } from './utils/documentParser.ts';
import {
  getActiveAuthSession,
  isAdminOrITActive,
  isPrivilegedRole,
  subscribeAccountsRealtime,
  type AuthSession
} from './utils/authStore.ts';
import { LoginScreen } from './components/LoginScreen.tsx';

interface ActiveWorkspaceDraft {
  shipmentJson: ExtractedShipmentJSON;
  dgCustomOverrides: Record<string, string>;
  blCustomOverrides: Record<string, string>;
  selectedDgFormatId: string;
  selectedBlFormatId: string;
}

function loadActiveWorkspaceDraft(): ActiveWorkspaceDraft | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(ACTIVE_WORKSPACE_DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ActiveWorkspaceDraft | null;
    if (!parsed?.shipmentJson || parsed.shipmentJson.isDispatched) return null;
    const hasCargo =
      (parsed.shipmentJson.pallets?.length || 0) > 0 ||
      (parsed.shipmentJson.invoiceNumbers?.length || 0) > 0;
    return hasCargo ? parsed : null;
  } catch {
    return null;
  }
}

function loadInitialActivePage(hasDraft: boolean): PageId {
  if (typeof window === 'undefined') return 'inventory';
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_PAGE_SESSION_KEY) as PageId | null;
    if (raw === 'workspace') {
      return hasDraft ? 'workspace' : 'inventory';
    }
    if (raw === 'activity') {
      return isAdminOrITActive() ? 'activity' : 'inventory';
    }
    if (raw === 'inventory' || raw === 'docs' || raw === 'files' || raw === 'formats') {
      return raw;
    }
  } catch {
    // ignore sessionStorage read issues
  }
  return 'inventory';
}

export function App(): React.JSX.Element {
  const [authSession, setAuthSession] = useState<AuthSession | null>(() => getActiveAuthSession());
  const [initialDraft] = useState<ActiveWorkspaceDraft | null>(() => loadActiveWorkspaceDraft());

  // Navigation & Shell State - Default to Warehouse as primary page (restores active tab across refresh)
  const [activePage, setActivePage] = useState<PageId>(() => loadInitialActivePage(Boolean(initialDraft)));
  const [_mode, setMode] = useState<UploadMode | ''>(() => initialDraft?.shipmentJson.uploadMode || 'SINGLE_INVOICE');

  // Ingestion & File State
  const [uploadedFiles, setUploadedFiles] = useState<File[]>([]);
  const [hasParsed, setHasParsed] = useState<boolean>(() => Boolean(initialDraft));

  // Storage Purge & Reset State
  const [isPurging, setIsPurging] = useState(false);

  // API Key management
  const [showKeyModal, setShowKeyModal] = useState(false);
  const [customApiKey, setCustomApiKey] = useState<string>(() => {
    return sanitizeGeminiKey(localStorage.getItem('ekdant_custom_gemini_key'));
  });

  // Core Shipment & Manifest State
  const [shipmentJson, setShipmentJson] = useState<ExtractedShipmentJSON>(() =>
    initialDraft?.shipmentJson || createEmptyShipmentJSON('SINGLE_INVOICE')
  );
  const [dgManifest, setDgManifest] = useState<DGManifest>(() =>
    deriveDGManifestFromJSON(initialDraft?.shipmentJson || createEmptyShipmentJSON('SINGLE_INVOICE'))
  );
  const [blManifest, setBlManifest] = useState<BLManifest>(() => {
    const base = initialDraft?.shipmentJson || createEmptyShipmentJSON('SINGLE_INVOICE');
    return deriveBLManifestFromDG(deriveDGManifestFromJSON(base), undefined, base);
  });

  // Carrier Formats & Overrides
  const [formats, setFormats] = useState<FormatSchemaJSON[]>(() => getSavedFormats());
  const [selectedDgFormatId, setSelectedDgFormatId] = useState<string>(
    () => initialDraft?.selectedDgFormatId || DEFAULT_DG_FORMAT.formatId
  );
  const [selectedBlFormatId, setSelectedBlFormatId] = useState<string>(
    () => initialDraft?.selectedBlFormatId || DEFAULT_BL_FORMAT.formatId
  );
  const [dgCustomOverrides, setDgCustomOverrides] = useState<Record<string, string>>(
    () => initialDraft?.dgCustomOverrides || {}
  );
  const [blCustomOverrides, setBlCustomOverrides] = useState<Record<string, string>>(
    () => initialDraft?.blCustomOverrides || {}
  );

  // Format Adder Page State
  const [formatUploadDocType, setFormatUploadDocType] = useState<FormatDocumentType>('DG');
  const [formatUploadName, setFormatUploadName] = useState<string>('');
  const [formatUploadFile, setFormatUploadFile] = useState<File | null>(null);
  const [isUploadingFormat, setIsUploadingFormat] = useState(false);
  const [formatUploadProgress, setFormatUploadProgress] = useState<ParseFormatProgress | null>(null);
  const [formatUploadError, setFormatUploadError] = useState<string | null>(null);

  // Export State
  const [isExportingZip, setIsExportingZip] = useState(false);

  // Saved Work Sessions in Files Repository
  const [savedWorkSessions, setSavedWorkSessions] = useState<ArchivedShipment[]>(() => getSavedWorkSessions());
  const [showUploadConfirmModal, setShowUploadConfirmModal] = useState(false);
  const [saveToastMessage, setSaveToastMessage] = useState<string | null>(null);

  // Persist active tab route in sessionStorage so accidental refreshes stay on the current view
  useEffect(() => {
    try {
      window.sessionStorage.setItem(ACTIVE_PAGE_SESSION_KEY, activePage);
    } catch {
      // non-fatal
    }
  }, [activePage]);

  // Keep Auth session state & window events active regardless of sign-in status
  useEffect(() => {
    const stopAccountsRealtime = subscribeAccountsRealtime();
    const handleCustomKeyCleared = () => setCustomApiKey('');
    const handleAuthUpdated = () => setAuthSession(getActiveAuthSession());
    const handleNavigateEvent = (ev: Event) => {
      const target = (ev as CustomEvent<PageId>).detail;
      if (target === 'activity' && !isAdminOrITActive()) return;
      if (target) setActivePage(target);
    };
    window.addEventListener('ekdant-custom-key-cleared', handleCustomKeyCleared);
    window.addEventListener('ekdant-auth-updated', handleAuthUpdated);
    window.addEventListener('ekdant-navigate-page', handleNavigateEvent);
    return () => {
      window.removeEventListener('ekdant-custom-key-cleared', handleCustomKeyCleared);
      window.removeEventListener('ekdant-auth-updated', handleAuthUpdated);
      window.removeEventListener('ekdant-navigate-page', handleNavigateEvent);
      stopAccountsRealtime();
    };
  }, []);

  // Gate all real-time multi-PC auto-sync subscriptions behind an authenticated session
  useEffect(() => {
    if (!authSession?.userId) return;
    const stopInventoryRealtime = subscribeInventoryRealtime();
    const stopVaultRealtime = subscribeVaultRealtime();
    const stopActivityRealtime = subscribeActivityLogsRealtime();
    const stopSavedPlansRealtime = subscribeSavedContainerPlansRealtime();
    const stopDispatchedRealtime = subscribeDispatchedContainersRealtime();

    // Seamless silent background catch-up while tab is visible & online:
    // Each call probes a ~100-byte cloud signature first and skips downloads, spinners,
    // and UI re-renders unless another PC actually added, edited, or deleted a record.
    const heartbeatId = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      void hydrateInventoryFromSupabase({ silent: true });
      void hydrateVaultFromSupabase({ silent: true });
      void hydrateActivityLogsFromSupabase({ silent: true });
      void hydrateSavedContainerPlansFromCloud({ silent: true });
      void hydrateDispatchedContainersFromCloud({ silent: true });
    }, 60000);

    return () => {
      window.clearInterval(heartbeatId);
      stopInventoryRealtime();
      stopVaultRealtime();
      stopActivityRealtime();
      stopSavedPlansRealtime();
      stopDispatchedRealtime();
    };
  }, [authSession?.userId]);

  // Persist active in-progress Dispatch draft across page refreshes; clear once dispatched or empty
  useEffect(() => {
    try {
      const hasCargo =
        (shipmentJson.pallets?.length || 0) > 0 || (shipmentJson.invoiceNumbers?.length || 0) > 0;
      if (hasParsed && !shipmentJson.isDispatched && hasCargo) {
        const payload: ActiveWorkspaceDraft = {
          shipmentJson,
          dgCustomOverrides,
          blCustomOverrides,
          selectedDgFormatId,
          selectedBlFormatId
        };
        window.localStorage.setItem(ACTIVE_WORKSPACE_DRAFT_KEY, JSON.stringify(payload));
      } else {
        window.localStorage.removeItem(ACTIVE_WORKSPACE_DRAFT_KEY);
      }
    } catch {
      // ignore storage quota issues
    }
  }, [hasParsed, shipmentJson, dgCustomOverrides, blCustomOverrides, selectedDgFormatId, selectedBlFormatId]);

  const resetSessionState = (selectedMode: UploadMode | '') => {
    const effectiveMode = selectedMode || 'SINGLE_INVOICE';
    const freshJson = createEmptyShipmentJSON(effectiveMode);
    const freshDg = deriveDGManifestFromJSON(freshJson);
    const freshBl = deriveBLManifestFromDG(freshDg, undefined, freshJson);
    setShipmentJson(freshJson);
    setDgManifest(freshDg);
    setBlManifest(freshBl);
    setUploadedFiles([]);
    setHasParsed(false);
    setDgCustomOverrides({});
    setBlCustomOverrides({});
  };

  const handleHardReset = async () => {
    if (!isAdminOrITActive()) return;
    setIsPurging(true);
    try {
      await purgeAllWorkspaceStorage();
      resetSessionState('');
      logAppActivity({
        category: 'SYSTEM',
        action: 'Workspace Reset',
        summary: 'Purged browser workspace draft & session storage cleanly'
      });
    } finally {
      setIsPurging(false);
    }
  };

  const handleProceedNewUpload = () => {
    setShowUploadConfirmModal(false);
    setMode('');
    resetSessionState('');
  };

  const handlePromptNewUpload = () => {
    // If there is active work in workspace, prompt with modal
    if (hasParsed || shipmentJson.pallets.length > 0 || shipmentJson.invoiceNumbers.length > 0) {
      setShowUploadConfirmModal(true);
    } else {
      handleProceedNewUpload();
    }
  };

  const handleDeleteSavedWork = (id: string) => {
    deleteSavedWorkSession(id);
    setSavedWorkSessions(getSavedWorkSessions());
  };

  const handleLoadSavedWork = (session: ArchivedShipment) => {
    setShipmentJson(session.shipmentJson);
    if (session.dgManifest) setDgManifest(session.dgManifest);
    if (session.blManifest) setBlManifest(session.blManifest);
    setDgCustomOverrides(session.dgCustomOverrides || {});
    setBlCustomOverrides(session.blCustomOverrides || {});
    setMode(session.mode || 'SINGLE_INVOICE');
    setHasParsed(true);
    setActivePage('workspace');
    setSaveToastMessage(`Restored "${session.title || 'Work Session'}" into Dispatch Tool!`);
    setTimeout(() => {
      setSaveToastMessage(null);
    }, 3000);
  };

  const handleFlushAndNewShipment = () => {
    handlePromptNewUpload();
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      const filesArray = Array.from(e.target.files);
      setUploadedFiles((prev) => [...prev, ...filesArray]);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (e.dataTransfer.files) {
      const filesArray = Array.from(e.dataTransfer.files);
      setUploadedFiles((prev) => [...prev, ...filesArray]);
    }
  };

  const handleRemoveFile = (index: number) => {
    setUploadedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleClearFiles = () => {
    setUploadedFiles([]);
  };

  const handleSaveApiKey = () => {
    if (!isAdminOrITActive()) {
      setShowKeyModal(false);
      return;
    }
    const trimmed = sanitizeGeminiKey(customApiKey);
    setCustomApiKey(trimmed);
    if (trimmed) {
      localStorage.setItem('ekdant_custom_gemini_key', trimmed);
      logAppActivity({
        category: 'SYSTEM',
        action: 'Custom API Key Updated',
        summary: 'Updated browser custom Gemini API key'
      });
    } else {
      localStorage.removeItem('ekdant_custom_gemini_key');
      logAppActivity({
        category: 'SYSTEM',
        action: 'Custom API Key Cleared',
        summary: 'Cleared browser custom Gemini API key (using Vercel env key)'
      });
    }
    setShowKeyModal(false);
  };

  // Load unified truth JSON generated from picked warehouse pallets into Workspace
  const handleLoadShipmentFromWarehouse = (shipment: ExtractedShipmentJSON) => {
    setShipmentJson(shipment);
    const derivedDg = deriveDGManifestFromJSON(shipment);
    setDgManifest(derivedDg);
    const derivedBl = deriveBLManifestFromDG(derivedDg, undefined, shipment);
    setBlManifest(derivedBl);
    // Prevent stale manual DG/BL edits from a previous shipment from bleeding onto newly picked stock
    setDgCustomOverrides({});
    setBlCustomOverrides({});
    setSelectedDgFormatId(
      shipment.carrierName ? detectRecommendedDgTemplate(shipment.carrierName) : DEFAULT_DG_FORMAT.formatId
    );
    setSelectedBlFormatId(DEFAULT_BL_FORMAT.formatId);
    setHasParsed(true);
    setActivePage('workspace');
    logAppActivity({
      category: 'DISPATCH',
      action: 'Staged Stock to Dispatch Tool',
      summary: `Loaded ${shipment.pallets?.length || 0} pallet(s) (${shipment.totalBoxes || 0} units) into Dispatch Tool`,
      invoiceNo: shipment.invoiceNumbers?.join(', '),
      containerNo: shipment.containerNumber,
      customer: shipment.consigneeName,
      details: {
        pallets: shipment.pallets?.length || 0,
        units: shipment.totalBoxes || 0,
        grossWeightKg: shipment.grossWeightKg || 0
      }
    });
    setSaveToastMessage(`Loaded ${shipment.pallets?.length || 0} pallets from Warehouse into Dispatch Tool!`);
    setTimeout(() => {
      setSaveToastMessage(null);
    }, 3000);
  };

  const handleLoadSavedPlanFromWarehouse = (plan: SavedContainerPlan) => {
    const freshShipment = { ...plan.shipmentJson, dgDeclarationPlaceAndDate: '' };
    const freshDgOverrides = { ...(plan.dgCustomOverrides || {}) };
    delete freshDgOverrides['box_22_place_date'];
    setShipmentJson(freshShipment);
    const derivedDg = deriveDGManifestFromJSON(freshShipment);
    setDgManifest(derivedDg);
    const derivedBl = deriveBLManifestFromDG(derivedDg, undefined, freshShipment);
    setBlManifest(derivedBl);
    setDgCustomOverrides(freshDgOverrides);
    setBlCustomOverrides(plan.blCustomOverrides || {});
    if (plan.selectedDgFormatId) {
      setSelectedDgFormatId(plan.selectedDgFormatId);
    } else if (plan.shipmentJson.carrierName) {
      setSelectedDgFormatId(detectRecommendedDgTemplate(plan.shipmentJson.carrierName));
    }
    if (plan.selectedBlFormatId) {
      setSelectedBlFormatId(plan.selectedBlFormatId);
    }
    setHasParsed(true);
    setActivePage('workspace');
    setSaveToastMessage(`Reloaded "${plan.title}" from Dispatch Tool!`);
    setTimeout(() => {
      setSaveToastMessage(null);
    }, 3000);
  };

  // Formats filtered by type
  const dgFormats = useMemo(() => formats.filter((f) => f.documentType === 'DG'), [formats]);
  const blFormats = useMemo(() => formats.filter((f) => f.documentType === 'BL'), [formats]);

  const activeDgFormat = useMemo(() => {
    return dgFormats.find((f) => f.formatId === selectedDgFormatId) || dgFormats[0] || DEFAULT_DG_FORMAT;
  }, [dgFormats, selectedDgFormatId]);

  const activeBlFormat = useMemo(() => {
    return blFormats.find((f) => f.formatId === selectedBlFormatId) || blFormats[0] || DEFAULT_BL_FORMAT;
  }, [blFormats, selectedBlFormatId]);

  // Mapped manifest fields
  const mappedDgFields = useMemo(() => {
    return buildMappedManifest(shipmentJson, activeDgFormat, dgCustomOverrides);
  }, [shipmentJson, activeDgFormat, dgCustomOverrides]);

  const mappedBlFields = useMemo(() => {
    return buildMappedManifest(shipmentJson, activeBlFormat, blCustomOverrides);
  }, [shipmentJson, activeBlFormat, blCustomOverrides]);

  const dgStats = useMemo(() => getManifestStats(mappedDgFields), [mappedDgFields]);
  const blStats = useMemo(() => getManifestStats(mappedBlFields), [mappedBlFields]);

  // Field edit handler (two-way live binding)
  const handleFieldChange = (field: MappedManifestField, docType: FormatDocumentType, newValue: string) => {
    if (docType === 'DG') {
      setDgCustomOverrides((prev) => ({ ...prev, [field.fieldId]: newValue }));
    } else {
      setBlCustomOverrides((prev) => ({ ...prev, [field.fieldId]: newValue }));
    }

    const next = updateShipmentFromManifestField(shipmentJson, field, newValue);
    setShipmentJson(next);
    syncStage2FieldsToLedger(next);

    // When tareWeightKg or grossWeightKg is edited, clear any custom overrides on VGM fields
    if (field.mappedShipmentKey === 'tareWeightKg' || field.mappedShipmentKey === 'grossWeightKg') {
      const clearVgmOverrides = (prev: Record<string, string>) => {
        const next = { ...prev };
        for (const k of Object.keys(next)) {
          const kLower = k.toLowerCase();
          if (kLower.includes('vgm') || kLower.includes('total_gross') || kLower.includes('incl_tare')) {
            delete next[k];
          }
        }
        return next;
      };
      setDgCustomOverrides(clearVgmOverrides);
      setBlCustomOverrides(clearVgmOverrides);
    }
  };

  // Sync update from Container Bay Modal
  const handleUpdateShipmentFromContainer = (updated: ExtractedShipmentJSON) => {
    setShipmentJson(updated);
    syncStage2FieldsToLedger(updated);
    const derivedDg = deriveDGManifestFromJSON(updated);
    setDgManifest(derivedDg);
    const derivedBl = deriveBLManifestFromDG(derivedDg, undefined, updated);
    setBlManifest(derivedBl);

    // Clear live container/cargo overrides so Container Plan updates propagate cleanly to DG & BL
    const clearStalePlanOverrides = (prev: Record<string, string>) => {
      const next = { ...prev };
      for (const k of Object.keys(next)) {
        const kLower = k.toLowerCase();
        if (
          kLower.includes('vgm') ||
          kLower.includes('total_gross') ||
          kLower.includes('incl_tare') ||
          kLower === 'bl_description_of_goods' ||
          kLower === 'bl_marks_and_numbers' ||
          kLower === 'bl_container_marks' ||
          kLower === 'shipping_marks' ||
          kLower === 'box_14_shipping_marks' ||
          kLower === 'box_15_package_details' ||
          kLower === 'box_16_gross_mass_kg' ||
          kLower === 'box_17_net_mass_kg' ||
          kLower === 'box_16_seal_number' ||
          kLower === 'box_19_container_and_seal_number'
        ) {
          delete next[k];
        }
      }
      return next;
    };
    setDgCustomOverrides(clearStalePlanOverrides);
    setBlCustomOverrides(clearStalePlanOverrides);
  };

  // Format adder execution
  const handleExecuteFormatUpload = async () => {
    if (!formatUploadFile) {
      setFormatUploadError('Please select or drop a template file (.pdf, .docx, .xlsx, .xls) to parse.');
      return;
    }
    const nameToUse = formatUploadName.trim() || formatUploadFile.name.replace(/\.[^/.]+$/, '');

    setIsUploadingFormat(true);
    setFormatUploadProgress(null);
    setFormatUploadError(null);

    try {
      const extractedSchema = await parseTargetFormat(
        formatUploadFile,
        nameToUse,
        formatUploadDocType,
        customApiKey || undefined,
        (progress) => setFormatUploadProgress(progress)
      );

      saveFormatToLibrary(extractedSchema);
      const updatedFormats = getSavedFormats();
      setFormats(updatedFormats);

      if (formatUploadDocType === 'DG') {
        setSelectedDgFormatId(extractedSchema.formatId);
      } else {
        setSelectedBlFormatId(extractedSchema.formatId);
      }

      setFormatUploadFile(null);
      setFormatUploadName('');
      setFormatUploadProgress(null);
    } catch (err: any) {
      console.error('Format upload failed:', err);
      setFormatUploadError(err?.message || 'Failed to extract format schema.');
    } finally {
      setIsUploadingFormat(false);
    }
  };

  const handleDeleteFormat = (formatId: string) => {
    deleteFormatFromLibrary(formatId);
    setFormats(getSavedFormats());
    if (selectedDgFormatId === formatId) {
      setSelectedDgFormatId(DEFAULT_DG_FORMAT.formatId);
    }
    if (selectedBlFormatId === formatId) {
      setSelectedBlFormatId(DEFAULT_BL_FORMAT.formatId);
    }
  };

  const handleSaveCurrentWork = () => {
    const record = saveWorkSession(
      shipmentJson,
      dgManifest,
      blManifest,
      dgCustomOverrides,
      blCustomOverrides
    );

    const containers = shipmentJson.containers || [];
    const pallets = shipmentJson.pallets || [];
    const palletAllocationMap: Record<string, string> = {};
    containers.forEach((c) => {
      (c.palletIndices || []).forEach((pIdx) => {
        const plt = pallets[pIdx];
        if (plt?.palletNumber) {
          palletAllocationMap[plt.palletNumber] = c.id;
        }
      });
    });

    const reservedLedgerPalletIds = Array.from(
      new Set(
        pallets
          .filter((p) => p.palletNumber && palletAllocationMap[p.palletNumber])
          .map((p) => p.id)
          .filter((id): id is string => Boolean(id))
      )
    );

    const existingPlans = getSavedContainerPlans();
    const invKey = (shipmentJson.invoiceNumbers || []).join(', ');
    const matchedPlan = existingPlans.find(
      (p) =>
        (invKey && (p.shipmentJson?.invoiceNumbers || []).join(', ') === invKey) ||
        p.title === record.title
    );

    const planToSave: SavedContainerPlan = {
      id: matchedPlan?.id || `plan_${Date.now()}`,
      title: record.title || invKey || 'Shipment Plan',
      customer: shipmentJson.consigneeName || shipmentJson.shipperName || 'Shipment Plan',
      updatedAt: new Date().toISOString(),
      activeContainerId: containers[0]?.id || '',
      shipmentJson: JSON.parse(JSON.stringify(shipmentJson)),
      palletAllocationMap,
      containerCount: containers.length,
      readyContainerCount: containers.filter(
        (c) => (c.containerNumber || '').trim() && (c.sealNumber || '').trim()
      ).length,
      totalAllocatedPallets: Object.keys(palletAllocationMap).length,
      reservedLedgerPalletIds,
      dgCustomOverrides: { ...(dgCustomOverrides || {}) },
      blCustomOverrides: { ...(blCustomOverrides || {}) },
      selectedDgFormatId: activeDgFormat.formatId,
      selectedBlFormatId: activeBlFormat.formatId
    };
    upsertSavedContainerPlan(planToSave);

    setSavedWorkSessions(getSavedWorkSessions());
    logAppActivity({
      category: 'DISPATCH',
      action: 'Saved Dispatch Plan',
      summary: `Saved "${record.title}" (Container Plan + DG + BL) to Saved Plans`,
      invoiceNo: shipmentJson.invoiceNumbers?.join(', '),
      containerNo: shipmentJson.containerNumber,
      customer: shipmentJson.consigneeName,
      details: { pallets: shipmentJson.pallets?.length || 0, boxes: shipmentJson.totalBoxes || 0 }
    });
    setSaveToastMessage(`Saved "${record.title}" to Saved Plans!`);
    setTimeout(() => {
      setSaveToastMessage(null);
    }, 3000);
  };

  const handleSaveThenNewUpload = () => {
    handleSaveCurrentWork();
    setShowUploadConfirmModal(false);
    handleProceedNewUpload();
  };

  // Export handlers
  const handlePrintPdf = (docType: FormatDocumentType) => {
    const fields = docType === 'DG' ? mappedDgFields : mappedBlFields;
    const format = docType === 'DG' ? activeDgFormat : activeBlFormat;
    printManifestToPdf(shipmentJson, format, fields);
    logAppActivity({
      category: 'EXPORT',
      action: `Printed ${docType} Manifest PDF`,
      summary: `Opened PDF print view for ${docType} manifest`,
      invoiceNo: shipmentJson.invoiceNumbers?.join(', '),
      containerNo: shipmentJson.containerNumber,
      customer: shipmentJson.consigneeName,
      details: { docType, formatName: format.formatName }
    });
  };

  const handleDownloadDocx = async (docType: FormatDocumentType, overrideShipment?: ExtractedShipmentJSON) => {
    const target = overrideShipment || shipmentJson;
    const format = docType === 'DG' ? activeDgFormat : activeBlFormat;
    const isMultiContainer = (shipmentJson.containers?.length || 0) > 1;
    const rawOverrides = docType === 'DG' ? dgCustomOverrides : blCustomOverrides;
    const fields = overrideShipment
      ? buildMappedManifest(target, format, buildSafeContainerOverrides(rawOverrides || {}, isMultiContainer))
      : (docType === 'DG' ? mappedDgFields : mappedBlFields);
    await downloadManifestDocx(target, format, fields);
    logAppActivity({
      category: 'EXPORT',
      action: `Downloaded ${docType} DOCX`,
      summary: `Exported ${docType} manifest Word document`,
      invoiceNo: target.invoiceNumbers?.join(', '),
      containerNo: target.containerNumber,
      customer: target.consigneeName,
      details: { docType, formatName: format.formatName }
    });
  };

  const handleDownloadHtml = (docType: FormatDocumentType) => {
    const fields = docType === 'DG' ? mappedDgFields : mappedBlFields;
    const format = docType === 'DG' ? activeDgFormat : activeBlFormat;
    downloadManifestHtml(shipmentJson, format, fields);
    logAppActivity({
      category: 'EXPORT',
      action: `Downloaded ${docType} HTML`,
      summary: `Exported ${docType} manifest HTML document`,
      invoiceNo: shipmentJson.invoiceNumbers?.join(', '),
      containerNo: shipmentJson.containerNumber,
      customer: shipmentJson.consigneeName,
      details: { docType, formatName: format.formatName }
    });
  };

  const handleDownloadJson = (data: any, filename: string) => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    logAppActivity({
      category: 'EXPORT',
      action: 'Downloaded JSON Data',
      summary: `Exported shipment JSON "${filename}"`,
      invoiceNo: shipmentJson.invoiceNumbers?.join(', '),
      containerNo: shipmentJson.containerNumber,
      details: { filename }
    });
  };

  const handleDownloadZip = async () => {
    setIsExportingZip(true);
    try {
      await downloadCompleteShipmentPackage(
        shipmentJson,
        activeDgFormat,
        mappedDgFields,
        activeBlFormat,
        mappedBlFields,
        { includePalletAnnex: true }
      );
      logAppActivity({
        category: 'EXPORT',
        action: 'Downloaded Shipment ZIP',
        summary: `Exported complete shipment ZIP package (DG + BL + Annex)`,
        invoiceNo: shipmentJson.invoiceNumbers?.join(', '),
        containerNo: shipmentJson.containerNumber,
        customer: shipmentJson.consigneeName
      });
    } catch (err) {
      console.error('ZIP package generation failed:', err);
    } finally {
      setIsExportingZip(false);
    }
  };

  const handleOpenFormatLibrary = (docType?: FormatDocumentType) => {
    if (docType) {
      setFormatUploadDocType(docType);
    }
    setActivePage('formats');
  };

  if (!authSession) {
    return (
      <LoginScreen
        onAuthenticated={() => {
          setAuthSession(getActiveAuthSession());
        }}
      />
    );
  }

  const canManageSystem = isPrivilegedRole(authSession?.role);
  const canViewActivityLogs = isPrivilegedRole(authSession?.role);
  const effectiveActivePage: PageId =
    activePage === 'activity' && !canViewActivityLogs ? 'inventory' : activePage;

  return (
    <div className="h-screen max-h-screen bg-app text-content-primary flex flex-col font-sans selection:bg-brand-primary selection:text-white overflow-hidden">
      {/* Primary Page Canvas (All pages keep state alive) */}
      <div className="flex-1 flex flex-col h-screen overflow-hidden">
        {effectiveActivePage === 'workspace' && (
          <div className="flex-1 flex flex-col h-full overflow-hidden animate-fade-in transition-opacity duration-300">
            <WorkspacePage
              shipmentJson={shipmentJson}
              onUpdateShipment={handleUpdateShipmentFromContainer}
              activeDgFormat={activeDgFormat}
              activeBlFormat={activeBlFormat}
                dgFormats={dgFormats}
                blFormats={blFormats}
                selectedDgFormatId={selectedDgFormatId}
                selectedBlFormatId={selectedBlFormatId}
                onSelectDgFormat={setSelectedDgFormatId}
                onSelectBlFormat={setSelectedBlFormatId}
                onOpenFormatLibrary={handleOpenFormatLibrary}
                mappedDgFields={mappedDgFields}
                mappedBlFields={mappedBlFields}
                dgStats={dgStats}
                blStats={blStats}
                onFieldChange={handleFieldChange}
                dgCustomOverrides={dgCustomOverrides}
                blCustomOverrides={blCustomOverrides}
                onRestoreDgBlState={(state) => {
                  setDgCustomOverrides(state.dgCustomOverrides || {});
                  setBlCustomOverrides(state.blCustomOverrides || {});
                  if (state.selectedDgFormatId) setSelectedDgFormatId(state.selectedDgFormatId);
                  if (state.selectedBlFormatId) setSelectedBlFormatId(state.selectedBlFormatId);
                }}
                onOpenContainerModal={() => {}}
                onNewUpload={handleFlushAndNewShipment}
                onSaveWork={handleSaveCurrentWork}
                onHardReset={canManageSystem ? handleHardReset : undefined}
                isPurging={isPurging}
                onOpenApiKeyModal={() => setShowKeyModal(true)}
                hasCustomKey={Boolean(customApiKey.trim())}
                onOpenInventory={() => setActivePage('inventory')}
                onOpenDocs={() => setActivePage('docs')}
                onOpenActivityLogs={canViewActivityLogs ? () => setActivePage('activity') : undefined}
                onPrintPdf={handlePrintPdf}
                onDownloadDocx={handleDownloadDocx}
                onDownloadHtml={handleDownloadHtml}
                onDownloadJson={handleDownloadJson}
                onDownloadZip={handleDownloadZip}
                isExportingZip={isExportingZip}
              />
          </div>
        )}

        <Suspense
          fallback={
            <div className="flex items-center justify-center min-h-[60vh] text-xs font-medium text-content-secondary">
              Loading module...
            </div>
          }
        >
        {effectiveActivePage === 'inventory' && (
          <WarehouseInventoryHub
            onLoadShipmentIntoWorkspace={handleLoadShipmentFromWarehouse}
            onLoadSavedPlanIntoWorkspace={handleLoadSavedPlanFromWarehouse}
            onNavigateToWorkspace={() => setActivePage('workspace')}
            onOpenDocs={() => setActivePage('docs')}
            onOpenActivityLogs={canViewActivityLogs ? () => setActivePage('activity') : undefined}
            activeShipmentJson={shipmentJson}
          />
        )}

        {effectiveActivePage === 'docs' && (
          <DocumentVaultPage
            onNavigatePage={setActivePage}
          />
        )}

        {effectiveActivePage === 'activity' && canViewActivityLogs && (
          <ActivityLogsPage
            onNavigatePage={setActivePage}
          />
        )}

        {effectiveActivePage === 'files' && (
          <FilesPage
            uploadedFiles={uploadedFiles}
            onFileSelect={handleFileSelect}
            onDrop={handleDrop}
            onRemoveFile={handleRemoveFile}
            onClearFiles={handleClearFiles}
            onOpenInWorkspace={() => setActivePage('workspace')}
            hasParsed={hasParsed}
            savedWorkSessions={savedWorkSessions}
            onLoadSavedSession={handleLoadSavedWork}
            onDeleteSavedSession={handleDeleteSavedWork}
          />
        )}

        {effectiveActivePage === 'formats' && (
          <FormatAdderPage
            formats={formats}
            selectedDgFormatId={selectedDgFormatId}
            selectedBlFormatId={selectedBlFormatId}
            onSelectDgFormat={setSelectedDgFormatId}
            onSelectBlFormat={setSelectedBlFormatId}
            onDeleteFormat={handleDeleteFormat}
            formatUploadName={formatUploadName}
            onFormatUploadNameChange={setFormatUploadName}
            formatUploadDocType={formatUploadDocType}
            onFormatUploadDocTypeChange={setFormatUploadDocType}
            formatUploadFile={formatUploadFile}
            onFormatUploadFileChange={setFormatUploadFile}
            isUploadingFormat={isUploadingFormat}
            formatUploadProgress={formatUploadProgress}
            formatUploadError={formatUploadError}
            onExecuteFormatUpload={handleExecuteFormatUpload}
          />
        )}
        </Suspense>
      </div>

      {/* API Key Modal (Admin / IT only) */}
      {showKeyModal && canManageSystem && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-surface border border-divider rounded-xl max-w-md w-full p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between pb-2 border-b border-divider">
              <div className="flex items-center space-x-2">
                <Key className="w-4 h-4 text-brand-primary" />
                <h3 className="text-xs font-semibold text-content-primary uppercase tracking-wider">
                  Gemini API Configuration
                </h3>
              </div>
              <button
                onClick={() => setShowKeyModal(false)}
                className="text-content-secondary hover:text-content-primary transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-content-secondary leading-relaxed">
              Enter your Google AI Studio API key. If left blank, the application uses the environment API key configured in Vercel.
            </p>

            {sanitizeGeminiKey(customApiKey) && (
              <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-[11px] leading-snug">
                A custom browser key is currently overriding the Vercel key. Click <strong>Clear Custom Key</strong> below if your Vercel key was updated.
              </div>
            )}

            <div className="space-y-1.5">
              <label className="block text-[11px] font-mono text-content-secondary">API Key</label>
              <input
                type="password"
                placeholder="AIzaSy... or AQ.Ab8..."
                value={customApiKey}
                onChange={(e) => setCustomApiKey(e.target.value)}
                className="w-full bg-input-bg border border-divider text-xs text-content-primary placeholder:text-content-muted rounded-md px-3 py-2 font-mono focus:outline-none focus:border-brand-primary focus:ring-1 focus:ring-action-ring"
              />
            </div>

            <div className="flex items-center justify-between pt-2">
              {customApiKey.trim() ? (
                <button
                  type="button"
                  onClick={() => {
                    setCustomApiKey('');
                    localStorage.removeItem('ekdant_custom_gemini_key');
                  }}
                  className="text-xs text-state-error hover:text-state-error/80"
                >
                  Clear Custom Key
                </button>
              ) : (
                <span className="text-[10px] text-content-muted font-mono">Using env key</span>
              )}

              <div className="flex items-center space-x-2">
                <button
                  type="button"
                  onClick={() => setShowKeyModal(false)}
                  className="px-3 py-1.5 rounded-md text-xs text-content-secondary hover:text-content-primary"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSaveApiKey}
                  className="px-3 py-1.5 rounded-md text-xs font-medium bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text shadow-sm"
                >
                  Save Key
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal before Uploading New Documents */}
      {showUploadConfirmModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-surface border border-divider rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center space-x-3">
              <div className="w-10 h-10 rounded-xl bg-amber-500/10 text-amber-600 flex items-center justify-center shrink-0">
                <Save className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-content-primary">
                  Save content before uploading New ?
                </h3>
                <p className="text-xs text-content-secondary mt-0.5">
                  Would you like to save your current manifests, layouts, and data into the Files repository before starting a new upload?
                </p>
              </div>
            </div>

            <div className="pt-3 border-t border-divider flex items-center justify-end space-x-2.5">
              <button
                type="button"
                onClick={() => setShowUploadConfirmModal(false)}
                className="px-3 py-2 rounded-lg text-xs font-medium text-content-secondary hover:bg-surface-secondary border border-transparent transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleProceedNewUpload}
                className="px-3.5 py-2 rounded-lg text-xs font-semibold bg-surface-secondary hover:bg-surface text-content-primary border border-divider hover:border-state-error/40 transition-colors cursor-pointer"
              >
                Proceed without Saving
              </button>
              <button
                type="button"
                onClick={handleSaveThenNewUpload}
                className="px-4 py-2 rounded-lg text-xs font-semibold bg-brand-primary hover:bg-brand-primary-hover text-white shadow-sm flex items-center space-x-1.5 transition-colors cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                <span>Save</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Save Notification Toast */}
      {saveToastMessage && (
        <div className="fixed bottom-6 right-6 z-50 bg-slate-900 text-white px-4 py-2.5 rounded-xl shadow-xl text-xs font-semibold flex items-center space-x-2 animate-in fade-in slide-in-from-bottom-2">
          <Save className="w-4 h-4 text-emerald-400" />
          <span>{saveToastMessage}</span>
        </div>
      )}
    </div>
  );
}

export default App;
