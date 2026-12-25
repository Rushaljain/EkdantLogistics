// Ekdant Logistics - 8-Document Vault Page
// Invoice-wise primary index with shared Container/Shipment doc cross-linking,
// Gzip + IndexedDB storage stats, and same-format View / Print / Download modal.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { renderAsync } from 'docx-preview';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  Download,
  Eye,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  HardDrive,
  Layers,
  Printer,
  RefreshCw,
  Search,
  Share2,
  Trash2,
  Upload,
  X
} from 'lucide-react';
import { BrandLogo } from './BrandLogo.tsx';
import type {
  CFSLedgerEntry,
  VaultDocSlot,
  VaultDocumentRecord
} from '../types/index.ts';
import type { PageId } from './NavigationSidebar.tsx';
import { AccountMenuButton } from './AccountMenuButton.tsx';
import { logAppActivity } from '../utils/activityLogger.ts';
import { isAdminOrITActive } from '../utils/authStore.ts';
import { getCFSLedgerEntries, getInvoiceCartingStatus } from '../utils/inventoryStore.ts';
import {
  VAULT_DOC_SLOTS,
  buildDispatchVaultGroups,
  buildSpreadsheetHtmlDocument,
  deleteVaultDocument,
  downloadVaultDocument,
  formatBytesCompact,
  getInvoiceContainerNumbers,
  getVaultCloudStatus,
  getVaultIndex,
  getVaultStorageStats,
  hydrateVaultFromSupabase,
  loadVaultDocumentBlob,
  resolveVaultSlotsForInvoice,
  saveDocumentToVault,
  type DispatchVaultGroup
} from '../utils/documentVault.ts';
import { hydrateDispatchedContainersFromCloud } from '../utils/dispatchedContainersStore.ts';

interface DocumentVaultPageProps {
  onNavigatePage: (page: PageId) => void;
}

function escapeHtml(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface PreviewModalState {
  record: VaultDocumentRecord;
  fileName: string;
  mimeType: string;
  kind: 'pdf' | 'html' | 'image' | 'spreadsheet' | 'docx' | 'other';
  objectUrl?: string;
  htmlContent?: string;
  docxBuffer?: ArrayBuffer;
  autoPrint?: boolean;
}

export function DocumentVaultPage({
  onNavigatePage
}: DocumentVaultPageProps): React.JSX.Element {
  const [entries, setEntries] = useState<CFSLedgerEntry[]>(() => getCFSLedgerEntries());
  const [vaultIndex, setVaultIndex] = useState<VaultDocumentRecord[]>(() => getVaultIndex());
  const [cloudStatus, setCloudStatus] = useState(() => getVaultCloudStatus());
  const [searchQuery, setSearchQuery] = useState('');
  const [groupMode, setGroupMode] = useState<'DISPATCH' | 'INVOICE' | 'CONTAINER'>('DISPATCH');
  const [completionFilter, setCompletionFilter] = useState<'ALL' | 'INCOMPLETE' | 'COMPLETE'>('ALL');
  const [expandedInvoiceIds, setExpandedInvoiceIds] = useState<Set<string>>(() => new Set());
  const [expandedDispatchKeys, setExpandedDispatchKeys] = useState<Set<string>>(() => new Set());
  const [searchCollapsedIds, setSearchCollapsedIds] = useState<Set<string>>(() => new Set());
  const [uploadTarget, setUploadTarget] = useState<{
    entry?: CFSLedgerEntry;
    slot: VaultDocSlot;
    title?: string;
    customTarget?: {
      key: string;
      invoiceNo: string;
      linkedInvoiceNos: string[];
      containerNo?: string;
      customer?: string;
      replaceExisting?: boolean;
    };
  } | null>(null);
  const [pendingUploadFile, setPendingUploadFile] = useState<File | null>(null);
  const [isModalDragOver, setIsModalDragOver] = useState(false);
  const [dragOverTileKey, setDragOverTileKey] = useState<string | null>(null);
  const [busySlotKey, setBusySlotKey] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<PreviewModalState | null>(null);
  const [isAdminOnly, setIsAdminOnly] = useState<boolean>(() => isAdminOrITActive());

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewIframeRef = useRef<HTMLIFrameElement | null>(null);
  const docxHostRef = useRef<HTMLDivElement | null>(null);

  // Sync when CFS Ledger or Document Vault updates
  useEffect(() => {
    void hydrateVaultFromSupabase();
    void hydrateDispatchedContainersFromCloud();
    const refreshLedger = () => setEntries(getCFSLedgerEntries());
    const refreshVault = () => {
      setVaultIndex(getVaultIndex());
      setCloudStatus(getVaultCloudStatus());
    };
    const refreshAuthRole = () => {
      setIsAdminOnly(isAdminOrITActive());
    };
    window.addEventListener('ekdant-ledger-updated', refreshLedger);
    window.addEventListener('cfs_ledger_updated', refreshLedger);
    window.addEventListener('storage', refreshLedger);
    window.addEventListener('ekdant-vault-updated', refreshVault);
    window.addEventListener('ekdant-auth-updated', refreshAuthRole);
    return () => {
      window.removeEventListener('ekdant-ledger-updated', refreshLedger);
      window.removeEventListener('cfs_ledger_updated', refreshLedger);
      window.removeEventListener('storage', refreshLedger);
      window.removeEventListener('ekdant-vault-updated', refreshVault);
      window.removeEventListener('ekdant-auth-updated', refreshAuthRole);
    };
  }, []);

  const handleTriggerPreviewPrint = useCallback(() => {
    if (!previewState) return;
    if (previewIframeRef.current?.contentWindow) {
      previewIframeRef.current.contentWindow.focus();
      previewIframeRef.current.contentWindow.print();
      return;
    }
    if (previewState.kind === 'docx' && docxHostRef.current) {
      const printWin = window.open('', '_blank');
      if (!printWin) {
        window.print();
        return;
      }
      const safeTitle = escapeHtml(previewState.fileName);
      printWin.document.write(`<!DOCTYPE html><html><head><title>${safeTitle}</title></head><body>${docxHostRef.current.innerHTML}</body></html>`);
      printWin.document.close();
      printWin.focus();
      setTimeout(() => {
        printWin.print();
      }, 300);
      return;
    }
    if (previewState.kind === 'image' && previewState.objectUrl) {
      const printWin = window.open('', '_blank');
      if (!printWin) return;
      const safeTitle = escapeHtml(previewState.fileName);
      const safeSrc = escapeHtml(previewState.objectUrl);
      printWin.document.write(`<!DOCTYPE html><html><head><title>${safeTitle}</title><style>body{margin:0;display:flex;justify-content:center;align-items:flex-start;}img{max-width:100%;height:auto;}</style></head><body><img src="${safeSrc}" onload="window.print()" /></body></html>`);
      printWin.document.close();
      return;
    }
    window.print();
  }, [previewState]);

  // Render DOCX inside preview modal host
  useEffect(() => {
    if (!previewState || previewState.kind !== 'docx' || !previewState.docxBuffer || !docxHostRef.current) {
      return;
    }
    const container = docxHostRef.current;
    container.innerHTML = '';
    void renderAsync(previewState.docxBuffer, container, undefined, {
      inWrapper: true,
      ignoreWidth: false,
      ignoreHeight: false,
      breakPages: true
    })
      .then(() => {
        if (previewState.autoPrint) {
          setTimeout(() => handleTriggerPreviewPrint(), 250);
        }
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Unable to render DOCX preview.';
        setErrorMsg(`DOCX preview error: ${msg}`);
      });
  }, [previewState, handleTriggerPreviewPrint]);

  // Cleanup blob object URL on close
  useEffect(() => {
    return () => {
      if (previewState?.objectUrl) {
        URL.revokeObjectURL(previewState.objectUrl);
      }
    };
  }, [previewState]);

  const showToast = (msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(null), 3200);
  };

  const storageStats = useMemo(() => getVaultStorageStats(vaultIndex), [vaultIndex]);

  const invoiceRows = useMemo(() => {
    return entries
      .map((entry) => {
        const resolvedSlots = resolveVaultSlotsForInvoice(entry, vaultIndex);
        const presentCount = resolvedSlots.filter((s) => s.document !== null).length;
        const containers = getInvoiceContainerNumbers(entry);
        const cartingStatus = getInvoiceCartingStatus(entry, entries);
        return {
          entry,
          resolvedSlots,
          presentCount,
          totalSlots: VAULT_DOC_SLOTS.length,
          containers,
          cartingStatus
        };
      })
      .filter(({ entry, resolvedSlots, presentCount, totalSlots, containers }) => {
        if (completionFilter === 'COMPLETE' && presentCount < totalSlots) return false;
        if (completionFilter === 'INCOMPLETE' && presentCount >= totalSlots) return false;
        if (searchQuery.trim()) {
          const q = searchQuery.toLowerCase();
          const matchMeta =
            (entry.customInvoiceNo || '').toLowerCase().includes(q) ||
            (entry.customer || '').toLowerCase().includes(q) ||
            (entry.containerNo || '').toLowerCase().includes(q) ||
            containers.some((c) => c.toLowerCase().includes(q));
          const matchFile = resolvedSlots.some((s) =>
            (s.document?.fileName || '').toLowerCase().includes(q)
          );
          if (!matchMeta && !matchFile) return false;
        }
        return true;
      });
  }, [entries, vaultIndex, completionFilter, searchQuery]);

  const containerGroups = useMemo(() => {
    const groups = new Map<
      string,
      {
        containerKey: string;
        displayContainer: string;
        rows: typeof invoiceRows;
      }
    >();

    invoiceRows.forEach((item) => {
      const containerLabel =
        item.entry.containerNo?.trim() ||
        item.containers[0] ||
        'UNASSIGNED_IN_CFS';
      const key = containerLabel.toUpperCase();
      const existing = groups.get(key);
      if (existing) {
        existing.rows.push(item);
      } else {
        groups.set(key, {
          containerKey: key,
          displayContainer:
            containerLabel === 'UNASSIGNED_IN_CFS'
              ? 'In CFS / Not Yet Stuffed in Container'
              : `Container ${containerLabel}`,
          rows: [item]
        });
      }
    });

    return Array.from(groups.values());
  }, [invoiceRows]);

  const dispatchVaultData = useMemo(() => {
    const bundle = buildDispatchVaultGroups(entries, vaultIndex);
    const q = searchQuery.trim().toLowerCase();
    const filteredDispatches = !q
      ? bundle.dispatches
      : bundle.dispatches.filter(
          (d) =>
            d.customer.toLowerCase().includes(q) ||
            d.pod.toLowerCase().includes(q) ||
            d.invoiceNumbers.some((i) => i.toLowerCase().includes(q)) ||
            d.containers.some((c) => c.toLowerCase().includes(q)) ||
            d.shippingBills.some((sb) => sb.number.toLowerCase().includes(q))
        );
    const pendingIdSet = new Set(bundle.pendingInvoices.map((e) => e.id));
    const filteredPending = invoiceRows.filter((r) => pendingIdSet.has(r.entry.id));
    return {
      dispatches: filteredDispatches,
      pendingInvoices: filteredPending
    };
  }, [entries, vaultIndex, searchQuery, invoiceRows]);

  const toggleExpandDispatch = (dispatchKey: string) => {
    setExpandedDispatchKeys((prev) => {
      const next = new Set(prev);
      if (next.has(dispatchKey)) next.delete(dispatchKey);
      else next.add(dispatchKey);
      return next;
    });
  };

  const toggleExpandInvoice = (entryId: string) => {
    if (searchQuery.trim()) {
      setSearchCollapsedIds((prev) => {
        const next = new Set(prev);
        if (next.has(entryId)) next.delete(entryId);
        else next.add(entryId);
        return next;
      });
      return;
    }
    setExpandedInvoiceIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  };

  const commitFileToTarget = async (
    file: File,
    target: NonNullable<typeof uploadTarget>
  ) => {
    const { entry, slot, customTarget } = target;
    const slotKey = customTarget ? customTarget.key : `${entry?.id}_${slot}`;
    setBusySlotKey(slotKey);
    setErrorMsg(null);

    try {
      const slotDef = VAULT_DOC_SLOTS.find((s) => s.slot === slot);
      let saved: VaultDocumentRecord;

      if (customTarget) {
        saved = await saveDocumentToVault({
          slot,
          invoiceNo: customTarget.invoiceNo,
          linkedInvoiceNos: customTarget.linkedInvoiceNos,
          containerNo: customTarget.containerNo,
          customer: customTarget.customer,
          fileOrBlob: file,
          fileName: file.name,
          mimeType: file.type,
          source: 'UPLOADED',
          replaceExisting: customTarget.replaceExisting
        });
      } else if (entry) {
        const containers = getInvoiceContainerNumbers(entry);
        const primaryContainer = entry.containerNo?.trim() || containers[0] || undefined;

        let linkedInvoiceNos: string[] = [entry.customInvoiceNo];
        if (slotDef?.scope === 'CONTAINER' && primaryContainer) {
          const cleanCont = primaryContainer.replace(/[^A-Z0-9]/gi, '').toUpperCase();
          const siblingInvoices = entries
            .filter((other) => getInvoiceContainerNumbers(other).includes(cleanCont))
            .map((other) => other.customInvoiceNo)
            .filter(Boolean);
          linkedInvoiceNos = Array.from(new Set([entry.customInvoiceNo, ...siblingInvoices]));
        }

        saved = await saveDocumentToVault({
          slot,
          invoiceNo: entry.customInvoiceNo,
          linkedInvoiceNos,
          containerNo: primaryContainer,
          customer: entry.customer,
          fileOrBlob: file,
          fileName: file.name,
          mimeType: file.type,
          source: 'UPLOADED'
        });
      } else {
        return;
      }

      const pctSaved =
        saved.originalSize > 0
          ? Math.max(0, Math.round(((saved.originalSize - saved.compressedSize) / saved.originalSize) * 100))
          : 0;
      showToast(
        `Stored "${file.name}" in ${slotDef?.shortLabel || slot} (${formatBytesCompact(saved.compressedSize)}${pctSaved > 0 ? `, ${pctSaved}% compressed` : ''})`
      );
      setUploadTarget(null);
      setPendingUploadFile(null);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to store document in Vault.');
    } finally {
      setBusySlotKey(null);
    }
  };

  const handleOpenUploadPicker = (entry: CFSLedgerEntry, slot: VaultDocSlot) => {
    setErrorMsg(null);
    setPendingUploadFile(null);
    setUploadTarget({ entry, slot });
  };

  const handleOpenDispatchUploadPicker = (
    slot: VaultDocSlot,
    customTarget: {
      key: string;
      invoiceNo: string;
      linkedInvoiceNos: string[];
      containerNo?: string;
      customer?: string;
      replaceExisting?: boolean;
    },
    title?: string
  ) => {
    setErrorMsg(null);
    setPendingUploadFile(null);
    setUploadTarget({ slot, title, customTarget });
  };

  const handleFileChosen = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPendingUploadFile(file);
  };

  const handleDeleteDoc = async (rec: VaultDocumentRecord) => {
    setErrorMsg(null);
    try {
      await deleteVaultDocument(rec.id);
      showToast(`Removed "${rec.fileName}" from Vault.`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to remove document.');
    }
  };

  const handleOpenPreview = async (rec: VaultDocumentRecord, autoPrint = false) => {
    setErrorMsg(null);
    try {
      const { blob, fileName, mimeType } = await loadVaultDocumentBlob(rec.id);
      logAppActivity({
        category: 'VAULT',
        action: autoPrint ? 'Vault Document Printed' : 'Vault Document Viewed',
        summary: `${autoPrint ? 'Opened print preview for' : 'Viewed'} "${fileName}"`,
        invoiceNo: rec.invoiceNo,
        containerNo: rec.containerNo,
        customer: rec.customer,
        details: { slot: rec.slot, fileName }
      });
      const lower = fileName.toLowerCase();

      if (mimeType.includes('pdf') || lower.endsWith('.pdf')) {
        const url = URL.createObjectURL(blob);
        setPreviewState({
          record: rec,
          fileName,
          mimeType,
          kind: 'pdf',
          objectUrl: url,
          autoPrint
        });
        return;
      }

      if (mimeType.includes('html') || lower.endsWith('.html') || lower.endsWith('.htm')) {
        const htmlContent = await blob.text();
        setPreviewState({
          record: rec,
          fileName,
          mimeType,
          kind: 'html',
          htmlContent,
          autoPrint
        });
        return;
      }

      if (
        lower.endsWith('.xlsx') ||
        lower.endsWith('.xls') ||
        lower.endsWith('.csv') ||
        mimeType.includes('spreadsheet') ||
        mimeType.includes('excel') ||
        mimeType.includes('csv')
      ) {
        const buf = await blob.arrayBuffer();
        const htmlContent = buildSpreadsheetHtmlDocument(buf, fileName);
        setPreviewState({
          record: rec,
          fileName,
          mimeType,
          kind: 'spreadsheet',
          htmlContent,
          autoPrint
        });
        return;
      }

      if (lower.endsWith('.docx') || mimeType.includes('wordprocessingml')) {
        const buf = await blob.arrayBuffer();
        setPreviewState({
          record: rec,
          fileName,
          mimeType,
          kind: 'docx',
          docxBuffer: buf,
          autoPrint
        });
        return;
      }

      if (mimeType.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(lower)) {
        const url = URL.createObjectURL(blob);
        setPreviewState({
          record: rec,
          fileName,
          mimeType,
          kind: 'image',
          objectUrl: url,
          autoPrint
        });
        return;
      }

      // Generic fallback: direct download
      await downloadVaultDocument(rec.id);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to open document preview.');
    }
  };

  const renderDispatchDocTile = (
    title: string,
    subtitle: string | undefined,
    docRec: VaultDocumentRecord | null,
    busyKey: string,
    onUpload: () => void,
    onDirectDrop?: (file: File) => void
  ) => {
    const isBusy = busySlotKey === busyKey;
    const isDraggedOver = dragOverTileKey === busyKey;
    return (
      <div
        key={busyKey}
        onDragOver={(e) => {
          if (!onDirectDrop) return;
          e.preventDefault();
          setDragOverTileKey(busyKey);
        }}
        onDragLeave={() => {
          if (dragOverTileKey === busyKey) setDragOverTileKey(null);
        }}
        onDrop={(e) => {
          if (!onDirectDrop) return;
          e.preventDefault();
          setDragOverTileKey(null);
          const dropped = e.dataTransfer.files?.[0];
          if (dropped) onDirectDrop(dropped);
        }}
        className={`rounded-xl border p-3 flex flex-col justify-between gap-2.5 transition-all ${
          isDraggedOver
            ? 'bg-brand-primary/5 border-brand-primary ring-2 ring-brand-primary/20'
            : docRec
            ? 'bg-white border-emerald-200 shadow-2xs'
            : 'bg-slate-50/60 border-dashed border-slate-300 hover:border-brand-primary/50 hover:bg-white'
        }`}
      >
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-1.5">
            <span className="text-[11px] font-bold text-content-primary truncate">{title}</span>
            {docRec ? (
              <span className="text-[9px] font-bold uppercase px-1.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0 inline-flex items-center gap-1">
                <CheckCircle2 className="w-2.5 h-2.5" />
                Stored
              </span>
            ) : (
              <span className="text-[9px] font-semibold uppercase px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-500 shrink-0">
                Pending
              </span>
            )}
          </div>
          {subtitle && <p className="text-[10px] text-content-muted font-mono truncate mt-0.5">{subtitle}</p>}
          {docRec ? (
            <div className="mt-1.5 space-y-0.5">
              <p className="text-[10px] font-medium text-content-primary truncate" title={docRec.fileName}>
                {docRec.fileName}
              </p>
              <p className="text-[9px] text-content-muted font-mono">
                {formatBytesCompact(docRec.compressedSize)} • {new Date(docRec.updatedAt).toLocaleDateString()}
              </p>
            </div>
          ) : (
            <p className="text-[10px] text-content-muted mt-1.5">
              {isDraggedOver ? 'Drop file to upload' : 'Drop file here or click Upload'}
            </p>
          )}
        </div>

        {docRec ? (
          <div className="flex items-center justify-between gap-1 pt-2 border-t border-divider/60">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void handleOpenPreview(docRec, false)}
                className="px-2 py-1 rounded-md bg-brand-primary/10 hover:bg-brand-primary/20 text-brand-primary text-[10px] font-semibold flex items-center gap-1 cursor-pointer transition-colors"
                title="View"
              >
                <Eye className="w-3 h-3" />
                <span>View</span>
              </button>
              <button
                type="button"
                onClick={() => void handleOpenPreview(docRec, true)}
                className="p-1.5 rounded-md bg-surface-secondary hover:bg-slate-200 text-content-primary cursor-pointer transition-colors"
                title="Print"
              >
                <Printer className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => void downloadVaultDocument(docRec.id)}
                className="p-1.5 rounded-md bg-surface-secondary hover:bg-slate-200 text-content-primary cursor-pointer transition-colors"
                title="Download"
              >
                <Download className="w-3 h-3" />
              </button>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={isBusy}
                onClick={onUpload}
                className="p-1.5 rounded-md text-content-secondary hover:text-brand-primary hover:bg-surface-secondary cursor-pointer transition-colors"
                title="Replace file"
              >
                <Upload className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => void handleDeleteDoc(docRec)}
                className="p-1.5 rounded-md text-rose-600 hover:bg-rose-50 cursor-pointer transition-colors"
                title="Remove"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            disabled={isBusy}
            onClick={onUpload}
            className="w-full py-1.5 px-2.5 rounded-lg bg-white hover:bg-brand-primary hover:text-white text-content-primary border border-divider hover:border-brand-primary text-[11px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors shadow-2xs"
          >
            <Upload className="w-3 h-3" />
            <span>{isBusy ? 'Compressing & Saving...' : 'Upload File'}</span>
          </button>
        )}
      </div>
    );
  };

  const renderDispatchCard = (group: DispatchVaultGroup) => {
    const isExpanded = searchQuery.trim()
      ? !searchCollapsedIds.has(group.dispatchKey)
      : expandedDispatchKeys.has(group.dispatchKey);
    const primaryInv = group.invoiceNumbers[0] || '';
    const sbSlotCount = Math.max(1, group.shippingBills.length, group.sbDocs.length);

    return (
      <div
        key={group.dispatchKey}
        className="bg-surface border border-divider rounded-xl shadow-xs overflow-hidden"
      >
        {/* Dispatch Header */}
        <div
          onClick={() => toggleExpandDispatch(group.dispatchKey)}
          className="px-4 py-3 flex flex-wrap items-center justify-between gap-3 cursor-pointer hover:bg-surface-secondary/50 transition-colors"
        >
          <div className="flex items-center space-x-3 min-w-0">
            <button
              type="button"
              className="p-1 rounded-md text-content-secondary hover:text-content-primary hover:bg-surface-secondary"
            >
              {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
            </button>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-bold text-content-primary">{group.customer}</span>
                {group.pod && (
                  <span className="text-[11px] font-medium text-content-secondary">• {group.pod}</span>
                )}
                <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                  {group.containers.length} {group.containers.length === 1 ? 'Container' : 'Containers'}
                </span>
                {group.stuffingDate && (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-surface-secondary text-content-secondary border border-divider">
                    Stuffed: {group.stuffingDate}
                  </span>
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
                <span className="text-content-secondary">Invoices:</span>
                {group.invoiceNumbers.map((inv) => (
                  <span
                    key={inv}
                    className="px-1.5 py-0.5 rounded bg-brand-primary/10 text-brand-primary font-semibold"
                  >
                    #{inv}
                  </span>
                ))}
                {group.containers.length > 0 && (
                  <>
                    <span className="text-content-muted mx-1">•</span>
                    <span className="text-content-secondary">Containers: {group.containers.join(', ')}</span>
                  </>
                )}
              </div>
            </div>
          </div>

          <span className="px-2.5 py-1 rounded-lg text-xs font-mono font-bold bg-surface-secondary border border-divider text-content-primary shrink-0">
            {group.totalDocsCount} {group.totalDocsCount === 1 ? 'Doc' : 'Docs'}
          </span>
        </div>

        {isExpanded && (
          <div className="border-t border-divider bg-surface-secondary/20 p-4 space-y-5">
            {/* 1. Per-Invoice Docs (Carting, Packing List, Final Invoice, Tax Invoice) */}
            <div className="space-y-2.5">
              <h4 className="text-[11px] font-bold uppercase tracking-wider text-content-secondary">
                Invoice Documents (1 per Invoice)
              </h4>
              <div className="space-y-2.5">
                {group.invoiceNumbers.map((invNo) => {
                  const invDocs = group.invoiceDocs[invNo] || {
                    CARTING_INVOICE: null,
                    PACKING_LIST: null,
                    FINAL_INVOICE: null,
                    TAX_INVOICE: null
                  };
                  const invSlots: Array<{ slot: 'CARTING_INVOICE' | 'PACKING_LIST' | 'FINAL_INVOICE' | 'TAX_INVOICE'; label: string }> = [
                    { slot: 'CARTING_INVOICE', label: 'Carting Invoice' },
                    { slot: 'PACKING_LIST', label: 'Packing List' },
                    { slot: 'FINAL_INVOICE', label: 'Final Invoice' },
                    { slot: 'TAX_INVOICE', label: 'Tax / Commercial Inv' }
                  ];
                  return (
                    <div key={invNo} className="rounded-lg border border-divider bg-surface p-3 space-y-2">
                      <div className="text-xs font-mono font-bold text-brand-primary">#{invNo}</div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                        {invSlots.map(({ slot, label }) => {
                          const targetMeta = {
                            key: `${group.dispatchKey}_${invNo}_${slot}`,
                            invoiceNo: invNo,
                            linkedInvoiceNos: [invNo],
                            customer: group.customer,
                            replaceExisting: true
                          };
                          return renderDispatchDocTile(
                            label,
                            undefined,
                            invDocs[slot],
                            targetMeta.key,
                            () => handleOpenDispatchUploadPicker(slot, targetMeta, `${label} — #${invNo}`),
                            (file) => void commitFileToTarget(file, { slot, customTarget: targetMeta })
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 2. Dispatch BL (1 total) + Shipping Bills (depends on SB count in BL) */}
            <div className="space-y-2.5">
              <h4 className="text-[11px] font-bold uppercase tracking-wider text-content-secondary">
                Bill of Lading (1 for Dispatch) &amp; Shipping Bills ({sbSlotCount})
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                {(() => {
                  const blTarget = {
                    key: `${group.dispatchKey}_BL`,
                    invoiceNo: primaryInv,
                    linkedInvoiceNos: group.invoiceNumbers,
                    containerNo: group.containers[0],
                    customer: group.customer,
                    replaceExisting: true
                  };
                  return renderDispatchDocTile(
                    'Bill of Lading (BL)',
                    `${group.invoiceNumbers.length} Inv • ${group.containers.length} Cont`,
                    group.blDoc,
                    blTarget.key,
                    () => handleOpenDispatchUploadPicker('BILL_OF_LADING', blTarget, 'Bill of Lading (BL)'),
                    (file) => void commitFileToTarget(file, { slot: 'BILL_OF_LADING', customTarget: blTarget })
                  );
                })()}

                {Array.from({ length: sbSlotCount }).map((_, idx) => {
                  const sbMeta = group.shippingBills[idx];
                  const sbDoc = group.sbDocs[idx] || null;
                  const title = sbMeta?.number ? `Shipping Bill (${sbMeta.number})` : `Shipping Bill #${idx + 1}`;
                  const sub = sbMeta?.date ? `Dt. ${sbMeta.date}` : undefined;
                  const sbTarget = {
                    key: `${group.dispatchKey}_SB_${idx}`,
                    invoiceNo: primaryInv,
                    linkedInvoiceNos: group.invoiceNumbers,
                    customer: group.customer,
                    replaceExisting: false
                  };
                  return renderDispatchDocTile(
                    title,
                    sub,
                    sbDoc,
                    sbTarget.key,
                    () => handleOpenDispatchUploadPicker('SHIPPING_BILL', sbTarget, title),
                    (file) => void commitFileToTarget(file, { slot: 'SHIPPING_BILL', customTarget: sbTarget })
                  );
                })}
              </div>
            </div>

            {/* 3. Per-Container Docs (DG, CLP/Loading Sheet, VGM) */}
            <div className="space-y-2.5">
              <h4 className="text-[11px] font-bold uppercase tracking-wider text-content-secondary">
                Container Documents ({group.containers.length} {group.containers.length === 1 ? 'Container' : 'Containers'} — DG, CLP &amp; VGM per Container)
              </h4>
              {group.containers.length === 0 ? (
                <p className="text-xs text-content-muted italic">No container numbers recorded for this dispatch yet.</p>
              ) : (
                <div className="space-y-2.5">
                  {group.containers.map((contNo) => {
                    const cDocs = group.containerDocs[contNo] || {
                      DG_DECLARATION: null,
                      CLP: null,
                      VGM: null
                    };
                    const contSlots: Array<{ slot: 'DG_DECLARATION' | 'CLP' | 'VGM'; label: string }> = [
                      { slot: 'DG_DECLARATION', label: 'DG Declaration' },
                      { slot: 'CLP', label: 'CLP / Loading Sheet' },
                      { slot: 'VGM', label: 'VGM Certificate' }
                    ];
                    return (
                      <div key={contNo} className="rounded-lg border border-divider bg-surface p-3 space-y-2">
                        <div className="text-xs font-mono font-bold text-indigo-700">Container: {contNo}</div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                          {contSlots.map(({ slot, label }) => {
                            const contTarget = {
                              key: `${group.dispatchKey}_${contNo}_${slot}`,
                              invoiceNo: primaryInv,
                              linkedInvoiceNos: group.invoiceNumbers,
                              containerNo: contNo,
                              customer: group.customer,
                              replaceExisting: true
                            };
                            return renderDispatchDocTile(
                              label,
                              contNo,
                              cDocs[slot],
                              contTarget.key,
                              () => handleOpenDispatchUploadPicker(slot, contTarget, `${label} — ${contNo}`),
                              (file) => void commitFileToTarget(file, { slot, customTarget: contTarget })
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderInvoiceCard = (item: (typeof invoiceRows)[number]) => {
    const { entry, resolvedSlots, presentCount, totalSlots, containers, cartingStatus } = item;
    const isExpanded = searchQuery.trim()
      ? !searchCollapsedIds.has(entry.id)
      : expandedInvoiceIds.has(entry.id);
    const completeRatio = Math.round((presentCount / totalSlots) * 100);

    return (
      <div
        key={entry.id}
        className="bg-surface border border-divider rounded-xl shadow-xs overflow-hidden transition-all"
      >
        {/* Invoice Summary Row */}
        <div
          onClick={() => toggleExpandInvoice(entry.id)}
          className="px-4 py-3 flex flex-wrap items-center justify-between gap-3 cursor-pointer hover:bg-surface-secondary/50 transition-colors"
        >
          <div className="flex items-center space-x-3 min-w-0">
            <button
              type="button"
              className="p-1 rounded-md text-content-secondary hover:text-content-primary hover:bg-surface-secondary"
              aria-label={isExpanded ? 'Collapse invoice documents' : 'Expand invoice documents'}
            >
              {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
            </button>

            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono font-bold text-sm text-brand-primary">
                  #{entry.customInvoiceNo}
                </span>
                <span className="text-xs font-semibold text-content-primary truncate max-w-[260px]">
                  {entry.customer}
                </span>
                {containers.length > 0 && (
                  <span className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                    Cont: {containers.join(', ')}
                  </span>
                )}
                <span
                  className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${
                    cartingStatus === 'Fully Received'
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : cartingStatus === 'Shortfall'
                      ? 'bg-amber-50 text-amber-800 border-amber-300'
                      : cartingStatus === 'Shortfill'
                      ? 'bg-purple-50 text-purple-800 border-purple-200'
                      : 'bg-slate-100 text-slate-700 border-slate-200'
                  }`}
                >
                  {cartingStatus}
                </span>
              </div>
              <div className="text-[11px] text-content-secondary mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono">
                <span>{entry.invoicedPallets} Plt • {entry.invoicedBatteries} Units</span>
                {entry.shippingBillNo && <span>SB: {entry.shippingBillNo}</span>}
                {entry.pod && <span className="font-sans">POD: {entry.pod}</span>}
              </div>
            </div>
          </div>

          {/* 8-Slot Checklist Progress Pill */}
          <div className="flex items-center space-x-3 shrink-0">
            <div className="hidden md:flex items-center gap-1">
              {resolvedSlots.map((slot) => (
                <span
                  key={slot.definition.slot}
                  title={`${slot.definition.label}: ${slot.document ? slot.document.fileName : 'Missing'}`}
                  className={`w-2.5 h-2.5 rounded-full border ${
                    slot.document
                      ? slot.sharedViaContainer
                        ? 'bg-indigo-500 border-indigo-600'
                        : 'bg-emerald-500 border-emerald-600'
                      : 'bg-slate-100 border-slate-300'
                  }`}
                />
              ))}
            </div>

            <span
              className={`px-2.5 py-1 rounded-lg text-xs font-mono font-bold border ${
                presentCount === totalSlots
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                  : presentCount > 0
                  ? 'bg-amber-50 text-amber-800 border-amber-300'
                  : 'bg-slate-100 text-slate-600 border-slate-200'
              }`}
            >
              {presentCount} / {totalSlots} Docs ({completeRatio}%)
            </span>
          </div>
        </div>

        {/* Expanded 10-Document Vault Grid */}
        {isExpanded && (
          <div className="px-4 py-3.5 bg-surface-secondary/30 border-t border-divider grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            {resolvedSlots.map(({ definition, document: docRec, documents: slotDocs, sharedViaContainer }) => {
              const isBusy = busySlotKey === `${entry.id}_${definition.slot}`;
              const hasMultipleDocs = slotDocs.length > 1;
              const linkedInvoiceSourceSlot = docRec && definition.slot === 'PACKING_LIST'
                ? resolvedSlots.find(
                    (other) =>
                      other.definition.slot !== definition.slot &&
                      other.document &&
                      ((other.document.blobId && docRec.blobId && other.document.blobId === docRec.blobId) ||
                        (other.document.fileName === docRec.fileName && other.document.originalSize === docRec.originalSize))
                  )
                : undefined;
              return (
                <div
                  key={definition.slot}
                  data-testid={`vault-slot-card-${definition.slot}`}
                  className={`p-3 rounded-xl border flex flex-col justify-between gap-2.5 transition-all ${
                    docRec
                      ? 'bg-surface border-emerald-200 shadow-2xs'
                      : 'bg-surface/60 border-dashed border-divider'
                  }`}
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-xs font-bold text-content-primary leading-tight">
                        {definition.label}
                        {hasMultipleDocs && (
                          <span className="ml-1.5 inline-flex items-center px-1.5 py-0.2 rounded-full bg-indigo-100 text-indigo-800 font-mono text-[9px] font-bold">
                            {slotDocs.length} files
                          </span>
                        )}
                      </span>
                      <span
                        className={`text-[9px] font-mono font-semibold px-1.5 py-0.5 rounded uppercase shrink-0 border ${
                          definition.scope === 'CONTAINER'
                            ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                            : 'bg-slate-100 text-slate-600 border-slate-200'
                        }`}
                      >
                        {definition.scope === 'CONTAINER' ? 'Shared Cont' : 'Invoice'}
                      </span>
                    </div>

                    {hasMultipleDocs ? (
                      <div className="mt-2 space-y-1.5">
                        {slotDocs.map((itemDoc) => (
                          <div
                            key={itemDoc.id}
                            className="p-1.5 rounded-lg bg-surface-secondary/60 border border-divider/80 space-y-1"
                          >
                            <div className="flex items-center justify-between gap-1 text-[10px]">
                              <span className="font-mono font-bold text-indigo-700 truncate">
                                {itemDoc.containerNo || 'Container'}
                              </span>
                              <span className="font-mono text-[9px] text-content-muted">
                                {formatBytesCompact(itemDoc.compressedSize)}
                              </span>
                            </div>
                            <div className="flex items-center space-x-1 text-[10px] font-medium text-emerald-800">
                              <FileCheck2 className="w-3 h-3 text-emerald-600 shrink-0" />
                              <span className="truncate" title={itemDoc.fileName}>
                                {itemDoc.fileName}
                              </span>
                            </div>
                            <div className="flex items-center justify-between gap-1 pt-0.5">
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => handleOpenPreview(itemDoc, false)}
                                  className="px-1.5 py-0.5 rounded bg-brand-primary/10 hover:bg-brand-primary/20 text-brand-primary text-[10px] font-semibold flex items-center space-x-0.5 cursor-pointer"
                                  title={`View ${itemDoc.fileName}`}
                                >
                                  <Eye className="w-2.5 h-2.5" />
                                  <span>View</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleOpenPreview(itemDoc, true)}
                                  className="p-1 rounded bg-surface hover:bg-slate-200 text-content-primary cursor-pointer"
                                  title={`Print ${itemDoc.fileName}`}
                                >
                                  <Printer className="w-2.5 h-2.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void downloadVaultDocument(itemDoc.id)}
                                  className="p-1 rounded bg-surface hover:bg-slate-200 text-content-primary cursor-pointer"
                                  title={`Download ${itemDoc.fileName}`}
                                >
                                  <Download className="w-2.5 h-2.5" />
                                </button>
                              </div>
                              <button
                                type="button"
                                data-testid="vault-delete-doc-btn"
                                onClick={() => void handleDeleteDoc(itemDoc)}
                                className="p-1 rounded bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 cursor-pointer"
                                title="Remove from Vault"
                              >
                                <Trash2 className="w-2.5 h-2.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : docRec ? (
                      <div className="mt-2 space-y-1">
                        <div className="flex items-center space-x-1.5 text-[11px] font-medium text-emerald-800">
                          <FileCheck2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          <span className="truncate" title={docRec.fileName}>
                            {docRec.fileName}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono text-content-secondary">
                          {linkedInvoiceSourceSlot ? (
                            <span className="text-emerald-700 font-semibold">
                              Same file as {linkedInvoiceSourceSlot.definition.shortLabel} (0 B extra)
                            </span>
                          ) : (
                            <>
                              <span>{formatBytesCompact(docRec.compressedSize)}</span>
                              {docRec.compressionType === 'gzip' && docRec.originalSize > docRec.compressedSize && (
                                <span className="text-emerald-700">
                                  (from {formatBytesCompact(docRec.originalSize)})
                                </span>
                              )}
                            </>
                          )}
                          <span
                            className={`px-1.5 py-0.2 rounded border text-[9px] uppercase ${
                              docRec.source === 'GENERATED'
                                ? 'bg-blue-50 text-blue-700 border-blue-200'
                                : 'bg-slate-50 text-slate-700 border-slate-200'
                            }`}
                          >
                            {docRec.source === 'GENERATED' ? 'Auto-Saved' : 'Uploaded'}
                          </span>
                        </div>
                        {sharedViaContainer && (
                          <div className="flex items-center space-x-1 text-[10px] text-indigo-700 font-medium">
                            <Share2 className="w-3 h-3 shrink-0" />
                            <span>
                              Linked across {docRec.linkedInvoiceNos.length} invoices
                              {docRec.containerNo ? ` (${docRec.containerNo})` : ''}
                            </span>
                          </div>
                        )}
                      </div>
                    ) : (
                      <p className="text-[10px] text-content-muted mt-1.5 leading-snug">
                        {definition.description}
                      </p>
                    )}
                  </div>

                  {/* Slot Actions */}
                  {hasMultipleDocs ? (
                    <div className="pt-2 border-t border-divider/60 flex flex-wrap items-center justify-between gap-1.5">
                      <button
                        type="button"
                        onClick={async () => {
                          for (let i = 0; i < slotDocs.length; i++) {
                            await downloadVaultDocument(slotDocs[i].id);
                            if (i < slotDocs.length - 1) {
                              await new Promise((r) => setTimeout(r, 300));
                            }
                          }
                        }}
                        className="px-2 py-1 rounded-md bg-brand-primary/10 hover:bg-brand-primary/20 text-brand-primary text-[11px] font-semibold flex items-center space-x-1 cursor-pointer transition-colors"
                        title={`Download all ${slotDocs.length} files`}
                      >
                        <Download className="w-3 h-3" />
                        <span>Download All ({slotDocs.length})</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleOpenUploadPicker(entry, definition.slot)}
                        className="p-1.5 rounded-md text-content-secondary hover:text-brand-primary hover:bg-surface-secondary cursor-pointer transition-colors"
                        title="Upload / replace document"
                      >
                        <Upload className="w-3 h-3" />
                      </button>
                    </div>
                  ) : docRec ? (
                    <div className="pt-2 border-t border-divider/60 flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleOpenPreview(docRec, false)}
                          className="px-2 py-1 rounded-md bg-brand-primary/10 hover:bg-brand-primary/20 text-brand-primary text-[11px] font-semibold flex items-center space-x-1 cursor-pointer transition-colors"
                          title="View in original format"
                        >
                          <Eye className="w-3 h-3" />
                          <span>View</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenPreview(docRec, true)}
                          className="p-1.5 rounded-md bg-surface-secondary hover:bg-slate-200 text-content-primary cursor-pointer transition-colors"
                          title="Print in original format"
                        >
                          <Printer className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void downloadVaultDocument(docRec.id)}
                          className="p-1.5 rounded-md bg-surface-secondary hover:bg-slate-200 text-content-primary cursor-pointer transition-colors"
                          title="Download original file"
                        >
                          <Download className="w-3 h-3" />
                        </button>
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleOpenUploadPicker(entry, definition.slot)}
                          className="p-1.5 rounded-md text-content-secondary hover:text-brand-primary hover:bg-surface-secondary cursor-pointer transition-colors"
                          title="Replace document"
                        >
                          <Upload className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          data-testid="vault-delete-doc-btn"
                          onClick={() => void handleDeleteDoc(docRec)}
                          className="px-2 py-1 rounded-md bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-semibold flex items-center space-x-1 cursor-pointer transition-colors"
                          title="Remove from Vault"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>Remove</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                      <button
                        type="button"
                        data-testid={`vault-upload-${definition.slot}`}
                        disabled={isBusy}
                        onClick={() => handleOpenUploadPicker(entry, definition.slot)}
                        className="w-full py-1.5 px-2.5 rounded-lg bg-surface-secondary hover:bg-brand-primary/10 text-content-primary hover:text-brand-primary border border-divider hover:border-brand-primary/40 text-[11px] font-semibold flex items-center justify-center space-x-1.5 cursor-pointer transition-colors"
                      >
                      <Upload className="w-3 h-3" />
                      <span>{isBusy ? 'Compressing...' : 'Upload'}</span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex-1 flex flex-col h-full bg-app text-content-primary overflow-hidden font-sans">
      <input
        type="file"
        ref={fileInputRef}
        onChange={handleFileChosen}
        className="hidden"
      />

      {toastMsg && (
        <div className="fixed bottom-6 right-6 z-50 bg-emerald-600 text-white px-3.5 py-2 rounded-lg shadow-xl text-xs font-semibold flex items-center space-x-2 border border-emerald-400">
          <CheckCircle2 className="w-4 h-4 text-white" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* TOP NAVIGATION HEADER (Consistent across Warehouse, Dispatch Tool & Docs) */}
      <header className="bg-surface border-b border-divider shrink-0 z-20 shadow-xs">
        <div className="h-12 px-4 sm:px-6 flex items-center justify-between border-b border-divider/60">
          <div className="flex items-center space-x-3">
            <BrandLogo />

            <div className="h-4 w-px bg-divider" />

            <div className="relative">
              <select
                value="docs"
                onChange={(e) => onNavigatePage(e.target.value as PageId)}
                className="pl-3 pr-8 py-1.5 bg-surface border border-divider rounded-lg font-bold text-xs sm:text-sm text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer appearance-none shadow-2xs hover:bg-surface-secondary transition-colors"
                aria-label="Navigation selector"
              >
                <option value="inventory">Warehouse</option>
                <option value="workspace">Dispatch Tool</option>
                <option value="docs">Docs Vault</option>
                {isAdminOnly && <option value="activity">Activity Logs</option>}
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>

          <div className="flex items-center space-x-2 text-xs">
            <button
              type="button"
              onClick={() => void hydrateVaultFromSupabase()}
              disabled={cloudStatus.status === 'syncing'}
              title={
                cloudStatus.message ||
                (cloudStatus.status === 'synced'
                  ? 'Multi-PC Cloud Sync Active (Supabase + IndexedDB Cache). Click to sync now.'
                  : 'Click to sync Vault metadata across PCs')
              }
              className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold flex items-center space-x-1.5 cursor-pointer transition-colors ${
                cloudStatus.status === 'synced'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800 hover:bg-emerald-100'
                  : cloudStatus.status === 'syncing'
                  ? 'bg-blue-50 border-blue-200 text-blue-700'
                  : cloudStatus.status === 'setup_needed' || cloudStatus.status === 'error'
                  ? 'bg-amber-50 border-amber-300 text-amber-900 hover:bg-amber-100'
                  : 'bg-surface-secondary border-divider text-content-secondary hover:bg-slate-200'
              }`}
            >
              {cloudStatus.status === 'syncing' ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Cloud className="w-3.5 h-3.5" />
              )}
              <span>
                {cloudStatus.status === 'synced'
                  ? 'Multi-PC Synced'
                  : cloudStatus.status === 'syncing'
                  ? 'Syncing...'
                  : cloudStatus.status === 'setup_needed'
                  ? 'Run Vault SQL'
                  : cloudStatus.status === 'error'
                  ? 'Sync Retry'
                  : 'Local Only'}
              </span>
            </button>

            <div
              className="hidden sm:flex items-center space-x-2 px-3 py-1 rounded-lg bg-surface-secondary border border-divider font-mono text-[11px] text-content-secondary"
              title="Documents compressed with Gzip and deduplicated in local IndexedDB + Supabase Storage (`ekdant-docs`)"
            >
              <HardDrive className="w-3.5 h-3.5 text-emerald-600" />
              <span>
                <strong className="text-content-primary">{storageStats.count}</strong> files •{' '}
                <strong className="text-content-primary">{formatBytesCompact(storageStats.compressedBytes)}</strong>
                {storageStats.savedPercent > 0 && (
                  <span className="text-emerald-700 font-semibold ml-1">
                    (-{storageStats.savedPercent}% Gzip)
                  </span>
                )}
              </span>
            </div>

            <AccountMenuButton />
          </div>
        </div>

        {/* Filter & Grouping Controls */}
        <div className="px-4 sm:px-6 py-2.5 bg-surface flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative w-56 sm:w-64">
              <Search className="w-3.5 h-3.5 text-content-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setSearchCollapsedIds(new Set());
                }}
                placeholder="Search invoice #, buyer, container, file..."
                className="w-full pl-8 pr-7 py-1.5 bg-surface-secondary/50 border border-divider rounded-lg text-xs text-content-primary placeholder-content-muted focus:outline-none focus:border-brand-primary"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setSearchCollapsedIds(new Set());
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-content-muted hover:text-content-primary cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Grouping Toggle: By Dispatch (Default) vs Invoice-wise vs Container-wise */}
            <div className="inline-flex rounded-lg border border-divider bg-surface-secondary p-0.5">
              <button
                type="button"
                onClick={() => setGroupMode('DISPATCH')}
                className={`px-2.5 py-1 rounded-md text-xs font-semibold flex items-center space-x-1 cursor-pointer transition-colors ${
                  groupMode === 'DISPATCH'
                    ? 'bg-surface text-brand-primary shadow-2xs'
                    : 'text-content-secondary hover:text-content-primary'
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                <span>By Dispatch</span>
              </button>
              <button
                type="button"
                onClick={() => setGroupMode('INVOICE')}
                className={`px-2.5 py-1 rounded-md text-xs font-semibold flex items-center space-x-1 cursor-pointer transition-colors ${
                  groupMode === 'INVOICE'
                    ? 'bg-surface text-brand-primary shadow-2xs'
                    : 'text-content-secondary hover:text-content-primary'
                }`}
              >
                <FileText className="w-3.5 h-3.5" />
                <span>Invoice-wise</span>
              </button>
              <button
                type="button"
                onClick={() => setGroupMode('CONTAINER')}
                className={`px-2.5 py-1 rounded-md text-xs font-semibold flex items-center space-x-1 cursor-pointer transition-colors ${
                  groupMode === 'CONTAINER'
                    ? 'bg-surface text-brand-primary shadow-2xs'
                    : 'text-content-secondary hover:text-content-primary'
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                <span>Container-wise</span>
              </button>
            </div>

            {/* Completion Filter */}
            <select
              value={completionFilter}
              onChange={(e) => setCompletionFilter(e.target.value as 'ALL' | 'INCOMPLETE' | 'COMPLETE')}
              className="px-2.5 py-1.5 rounded-lg bg-surface-secondary border border-divider text-xs font-semibold text-content-primary cursor-pointer focus:outline-none focus:border-brand-primary"
            >
              <option value="ALL">All Invoices ({entries.length})</option>
              <option value="INCOMPLETE">Missing Docs</option>
              <option value="COMPLETE">Complete (10/10 Docs)</option>
            </select>
          </div>

          <div className="flex items-center space-x-2 text-[11px] text-content-secondary">
            <span>Showing <strong className="text-content-primary">{invoiceRows.length}</strong> invoices</span>
            <button
              type="button"
              onClick={() => setExpandedInvoiceIds(new Set(invoiceRows.map((r) => r.entry.id)))}
              className="px-2 py-1 rounded border border-divider hover:bg-surface-secondary text-content-primary font-medium cursor-pointer"
            >
              Expand All
            </button>
            <button
              type="button"
              onClick={() => setExpandedInvoiceIds(new Set())}
              className="px-2 py-1 rounded border border-divider hover:bg-surface-secondary text-content-primary font-medium cursor-pointer"
            >
              Collapse All
            </button>
          </div>
        </div>
      </header>

      {/* MAIN SCROLLABLE VAULT LIST */}
      <main className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
        {errorMsg && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center justify-between">
            <span>{errorMsg}</span>
            <button type="button" onClick={() => setErrorMsg(null)} className="p-1 cursor-pointer">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {groupMode === 'DISPATCH' ? (
          <div className="space-y-6 max-w-7xl mx-auto">
            {/* Dispatches Done */}
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-bold uppercase tracking-wider text-content-secondary">
                  Dispatches Completed ({dispatchVaultData.dispatches.length})
                </h2>
              </div>
              {dispatchVaultData.dispatches.length === 0 ? (
                <div className="bg-surface border border-dashed border-divider rounded-xl p-8 text-center text-xs text-content-secondary">
                  No completed dispatches match your search yet.
                </div>
              ) : (
                <div className="space-y-3">
                  {dispatchVaultData.dispatches.map((grp) => renderDispatchCard(grp))}
                </div>
              )}
            </section>

            {/* Pending Dispatch (Individual Invoices) */}
            {dispatchVaultData.pendingInvoices.length > 0 && (
              <section className="space-y-3">
                <h2 className="text-xs font-bold uppercase tracking-wider text-content-secondary">
                  Pending Dispatch — Individual Invoices ({dispatchVaultData.pendingInvoices.length})
                </h2>
                <div className="space-y-3">
                  {dispatchVaultData.pendingInvoices.map((item) => renderInvoiceCard(item))}
                </div>
              </section>
            )}
          </div>
        ) : invoiceRows.length === 0 ? (
          <div className="bg-surface border border-dashed border-divider rounded-2xl p-12 text-center">
            <FolderOpen className="w-10 h-10 text-content-muted mx-auto mb-3 opacity-60" />
            <p className="text-sm font-semibold text-content-primary">No matching invoices found</p>
            <p className="text-xs text-content-secondary mt-1">
              Record an inward in Warehouse or adjust your search filter to manage its documents.
            </p>
          </div>
        ) : groupMode === 'INVOICE' ? (
          <div className="space-y-3 max-w-7xl mx-auto">
            {invoiceRows.map((item) => renderInvoiceCard(item))}
          </div>
        ) : (
          <div className="space-y-5 max-w-7xl mx-auto">
            {containerGroups.map((grp) => (
              <div key={grp.containerKey} className="space-y-2.5">
                <div className="flex items-center justify-between px-3 py-2 rounded-lg bg-indigo-50 border border-indigo-200 text-indigo-900">
                  <div className="flex items-center space-x-2 text-xs font-bold">
                    <Layers className="w-4 h-4 text-indigo-600" />
                    <span>{grp.displayContainer}</span>
                  </div>
                  <span className="text-[11px] font-mono font-semibold">
                    {grp.rows.length} {grp.rows.length === 1 ? 'Invoice' : 'Invoices'} (DG / BL / Loading Sheet / CLP / VGM shared)
                  </span>
                </div>
                <div className="space-y-2.5 pl-2 sm:pl-4 border-l-2 border-indigo-200">
                  {grp.rows.map((item) => renderInvoiceCard(item))}
                </div>
              </div>
            ))}
          </div>
        )}
      </main>

      {/* ORIGINAL-FORMAT DOCUMENT VIEWER & PRINTER MODAL */}
      {previewState && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-2 sm:p-5">
          <div className="bg-surface border border-divider rounded-2xl w-[95vw] max-w-6xl h-[92vh] flex flex-col shadow-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-divider bg-surface-secondary flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center space-x-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-brand-primary/10 text-brand-primary flex items-center justify-center shrink-0">
                  {previewState.kind === 'spreadsheet' ? (
                    <FileSpreadsheet className="w-4 h-4" />
                  ) : (
                    <FileText className="w-4 h-4" />
                  )}
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-content-primary truncate">
                    {previewState.fileName}
                  </h3>
                  <p className="text-[11px] text-content-secondary font-mono truncate">
                    #{previewState.record.invoiceNo} • {formatBytesCompact(previewState.record.originalSize)} • Original Format View
                  </p>
                </div>
              </div>

              <div className="flex items-center space-x-2 shrink-0">
                <button
                  type="button"
                  onClick={handleTriggerPreviewPrint}
                  className="px-3 py-1.5 rounded-lg bg-brand-primary hover:bg-brand-primary-hover text-white text-xs font-semibold flex items-center space-x-1.5 shadow-2xs cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print</span>
                </button>
                <button
                  type="button"
                  onClick={() => void downloadVaultDocument(previewState.record.id)}
                  className="px-3 py-1.5 rounded-lg bg-surface border border-divider hover:bg-surface-secondary text-content-primary text-xs font-semibold flex items-center space-x-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewState(null)}
                  className="p-1.5 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface cursor-pointer"
                  title="Close viewer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="flex-1 bg-slate-100 overflow-auto relative">
              {previewState.kind === 'pdf' && previewState.objectUrl && (
                <iframe
                  ref={previewIframeRef}
                  src={previewState.objectUrl}
                  title={previewState.fileName}
                  onLoad={() => {
                    if (previewState.autoPrint) {
                      setTimeout(() => handleTriggerPreviewPrint(), 350);
                    }
                  }}
                  className="w-full h-full border-0 bg-white"
                />
              )}

              {(previewState.kind === 'html' || previewState.kind === 'spreadsheet') &&
                previewState.htmlContent && (
                  <iframe
                    ref={previewIframeRef}
                    srcDoc={previewState.htmlContent}
                    sandbox="allow-same-origin allow-modals"
                    title={previewState.fileName}
                    onLoad={() => {
                      if (previewState.autoPrint) {
                        setTimeout(() => handleTriggerPreviewPrint(), 250);
                      }
                    }}
                    className="w-full h-full border-0 bg-white"
                  />
                )}

              {previewState.kind === 'image' && previewState.objectUrl && (
                <div className="p-6 flex items-center justify-center min-h-full">
                  <img
                    src={previewState.objectUrl}
                    alt={previewState.fileName}
                    onLoad={() => {
                      if (previewState.autoPrint) {
                        setTimeout(() => handleTriggerPreviewPrint(), 250);
                      }
                    }}
                    className="max-w-full max-h-full object-contain rounded-lg shadow-md bg-white"
                  />
                </div>
              )}

              {previewState.kind === 'docx' && (
                <div ref={docxHostRef} className="p-4 sm:p-6 min-h-full overflow-auto" />
              )}
            </div>
          </div>
        </div>
      )}

      {/* STURDY DRAG-AND-DROP UPLOAD MODAL */}
      {uploadTarget && (() => {
        const slotDef = VAULT_DOC_SLOTS.find((s) => s.slot === uploadTarget.slot);
        const modalTitle = uploadTarget.title || slotDef?.label || uploadTarget.slot;
        const targetInv = uploadTarget.customTarget?.invoiceNo || uploadTarget.entry?.customInvoiceNo || '';
        const targetCont = uploadTarget.customTarget?.containerNo || '';
        const targetCustomer = uploadTarget.customTarget?.customer || uploadTarget.entry?.customer || '';
        const activeKey = uploadTarget.customTarget ? uploadTarget.customTarget.key : `${uploadTarget.entry?.id}_${uploadTarget.slot}`;
        const isSaving = busySlotKey === activeKey;

        return (
          <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-surface border border-divider rounded-2xl shadow-2xl w-full max-w-md overflow-hidden">
              <div className="px-5 py-4 border-b border-divider flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-content-primary truncate">{modalTitle}</h3>
                  <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px] font-mono text-content-secondary">
                    {targetInv && <span className="px-1.5 py-0.5 rounded bg-brand-primary/10 text-brand-primary font-semibold">#{targetInv}</span>}
                    {targetCont && <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 font-semibold">{targetCont}</span>}
                    {targetCustomer && <span className="font-sans truncate max-w-[200px]">{targetCustomer}</span>}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (isSaving) return;
                    setUploadTarget(null);
                    setPendingUploadFile(null);
                  }}
                  className="p-1.5 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 space-y-4">
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsModalDragOver(true);
                  }}
                  onDragLeave={() => setIsModalDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsModalDragOver(false);
                    const dropped = e.dataTransfer.files?.[0];
                    if (dropped) setPendingUploadFile(dropped);
                  }}
                  onClick={() => {
                    if (fileInputRef.current) {
                      fileInputRef.current.accept = slotDef?.accept || '*/*';
                      fileInputRef.current.value = '';
                      fileInputRef.current.click();
                    }
                  }}
                  className={`rounded-xl border-2 border-dashed p-6 text-center cursor-pointer transition-all ${
                    isModalDragOver
                      ? 'border-brand-primary bg-brand-primary/5'
                      : pendingUploadFile
                      ? 'border-emerald-400 bg-emerald-50/40'
                      : 'border-slate-300 bg-surface-secondary/40 hover:border-brand-primary/60 hover:bg-surface-secondary/70'
                  }`}
                >
                  <Upload className={`w-7 h-7 mx-auto mb-2 ${pendingUploadFile ? 'text-emerald-600' : 'text-brand-primary'}`} />
                  {pendingUploadFile ? (
                    <div className="space-y-1">
                      <p className="text-xs font-bold text-content-primary break-all">{pendingUploadFile.name}</p>
                      <p className="text-[11px] font-mono text-emerald-700 font-semibold">
                        {formatBytesCompact(pendingUploadFile.size)} • Ready to compress &amp; store
                      </p>
                      <p className="text-[10px] text-content-muted pt-1">Click or drop another file to replace</p>
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <p className="text-xs font-bold text-content-primary">
                        Drag &amp; drop document here, or click to browse
                      </p>
                      <p className="text-[11px] text-content-muted">
                        Supports PDF, Excel, Word, HTML, CSV, or Images
                      </p>
                    </div>
                  )}
                </div>
              </div>

              <div className="px-5 py-3.5 border-t border-divider bg-surface-secondary/40 flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => {
                    setUploadTarget(null);
                    setPendingUploadFile(null);
                  }}
                  className="px-3.5 py-1.5 rounded-lg border border-divider bg-surface hover:bg-surface-secondary text-xs font-semibold text-content-secondary cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!pendingUploadFile || isSaving}
                  onClick={() => {
                    if (pendingUploadFile && uploadTarget) {
                      void commitFileToTarget(pendingUploadFile, uploadTarget);
                    }
                  }}
                  className="px-4 py-1.5 rounded-lg bg-brand-primary hover:bg-brand-primary-hover text-white text-xs font-semibold flex items-center gap-1.5 shadow-xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{isSaving ? 'Compressing & Saving...' : 'Save to Vault'}</span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
