import React, { useState, useEffect, useMemo } from 'react';
import {
  Boxes,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileText,
  FileSpreadsheet,
  ExternalLink,
  FolderOpen,
  Lock,
  Scale,
  Ship
} from 'lucide-react';
import type { ExtractedShipmentJSON } from '../types/index.ts';
import {
  getDispatchedContainers,
  getVaultDocsForDispatchedContainer,
  hydrateDispatchedContainersFromCloud,
  type DispatchedContainerRecord
} from '../utils/dispatchedContainersStore.ts';
import { parseShippingBillPairs } from '../utils/containerPlanHelpers.ts';

interface DispatchedContainersViewProps {
  searchQuery: string;
  customerFilter: string;
  onEntriesUpdated: () => void;
  onOpenDocs: () => void;
  onLoadIntoWorkspace: (shipment: ExtractedShipmentJSON) => void;
  onShowToast: (msg: string) => void;
}

interface DispatchGroup {
  dispatchKey: string;
  customer: string;
  pod: string;
  stuffingDate: string;
  sortKey: string;
  containers: DispatchedContainerRecord[];
  invoiceNumbers: string[];
  totalPallets: number;
  totalUnits: number;
  totalGrossKg: number;
  totalNetKg: number;
}

interface DispatchedContainerEditorPanelProps {
  selectedGroup: DispatchGroup;
  selectedRecord: DispatchedContainerRecord;
  vaultTick: number;
  onSelectContainer: (id: string) => void;
  onOpenDocs: () => void;
  onLoadIntoWorkspace: (shipment: ExtractedShipmentJSON) => void;
}

function DispatchedContainerEditorPanel({
  selectedGroup,
  selectedRecord,
  vaultTick,
  onSelectContainer,
  onOpenDocs,
  onLoadIntoWorkspace
}: DispatchedContainerEditorPanelProps): React.JSX.Element {
  const shippingBillEntries = useMemo(
    () =>
      parseShippingBillPairs(
        selectedRecord.shippingBillNumbers,
        selectedRecord.shippingBillDate,
        selectedRecord.shippingBillEntries
      ),
    [selectedRecord.shippingBillNumbers, selectedRecord.shippingBillDate, selectedRecord.shippingBillEntries]
  );

  const vaultDocs = useMemo(() => {
    void vaultTick;
    return getVaultDocsForDispatchedContainer(selectedRecord);
  }, [selectedRecord, vaultTick]);

  // Summarize pallets inside this specific container grouped by invoice
  const containerInvoiceBreakdown = useMemo(() => {
    const map = new Map<string, { invoiceNo: string; pallets: string[]; units: number; grossKg: number }>();
    (selectedRecord.pallets || []).forEach((p) => {
      const inv = (p.invoiceNumber || selectedRecord.invoiceNumbers[0] || '—').trim();
      const curr = map.get(inv) || { invoiceNo: inv, pallets: [], units: 0, grossKg: 0 };
      if (p.palletNumber) curr.pallets.push(String(p.palletNumber));
      curr.units += p.boxCount || 0;
      curr.grossKg += p.grossWeightKg || 0;
      map.set(inv, curr);
    });
    return Array.from(map.values());
  }, [selectedRecord]);

  const readOnlyBoxClass =
    'w-full bg-surface-secondary/50 border border-divider/80 rounded-lg px-3 py-2 text-content-primary select-text min-h-[36px] flex items-center';

  const vgmKg = selectedRecord.totalGrossKg + (selectedRecord.tareWeightKg || 2150);

  return (
    <div className="lg:col-span-7 space-y-4">
      {/* Top Split Card: Dispatch Overview & Container Tabs */}
      <div className="bg-surface border border-divider rounded-2xl p-4 shadow-xs space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2 pb-2.5 border-b border-divider/70">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Ship className="w-4 h-4 text-brand-primary shrink-0" />
              <h3 className="text-sm font-bold text-content-primary">
                {selectedGroup.customer || 'Shipment Dispatch'}
              </h3>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                {selectedGroup.containers.length}{' '}
                {selectedGroup.containers.length === 1 ? 'Container' : 'Containers'}
              </span>
              {selectedGroup.stuffingDate && (
                <span className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-surface-secondary text-content-secondary border border-divider">
                  Stuffed: {selectedGroup.stuffingDate}
                </span>
              )}
            </div>
            <div className="text-[11px] text-content-secondary mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
              {selectedGroup.pod && <span>POD: <strong className="text-content-primary">{selectedGroup.pod}</strong></span>}
              <span>Total: <strong>{selectedGroup.totalPallets} Plts</strong></span>
              <span><strong>{selectedGroup.totalUnits.toLocaleString()} Units</strong></span>
              <span>Gross: <strong>{selectedGroup.totalGrossKg.toLocaleString()} kg</strong></span>
              <span>Net: <strong>{selectedGroup.totalNetKg.toLocaleString()} kg</strong></span>
            </div>
          </div>

          <button
            type="button"
            data-testid="open-dispatched-in-workspace-btn"
            onClick={() => onLoadIntoWorkspace(selectedRecord.shipmentSnapshot)}
            className="px-3 py-1.5 rounded-xl border border-divider bg-surface hover:bg-surface-secondary text-xs font-semibold text-content-primary inline-flex items-center space-x-1.5 cursor-pointer shrink-0"
            title="Open in Dispatch Tool to inspect A4 Canvas, Print PDF, or Download DOCX"
          >
            <ExternalLink className="w-3.5 h-3.5 text-brand-primary" />
            <span>Open in Dispatch Tool</span>
          </button>
        </div>

        {/* Invoices in Dispatch */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-content-muted mr-1">
            Dispatch Invoices:
          </span>
          {selectedGroup.invoiceNumbers.map((inv) => (
            <span
              key={inv}
              className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-brand-primary-soft/70 text-brand-primary border border-brand-primary/20"
            >
              #{inv}
            </span>
          ))}
        </div>

        {/* Split Container Selector Pills */}
        {selectedGroup.containers.length > 1 && (
          <div className="pt-2 border-t border-divider/60 flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-content-muted mr-0.5">
              Containers:
            </span>
            {selectedGroup.containers.map((cont) => {
              const isActive = cont.id === selectedRecord.id;
              return (
                <button
                  key={cont.id}
                  type="button"
                  onClick={() => onSelectContainer(cont.id)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-mono font-semibold border transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
                    isActive
                      ? 'bg-brand-primary text-white border-brand-primary shadow-2xs'
                      : 'bg-surface-secondary/70 text-content-primary border-divider hover:border-brand-primary/40'
                  }`}
                >
                  <Boxes className="w-3.5 h-3.5" />
                  <span>{cont.containerNumber}</span>
                  <span className={isActive ? 'text-white/80' : 'text-content-muted'}>
                    ({cont.palletCount}p)
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom Split Card: Selected Container Full Details */}
      <div className="bg-surface border border-divider rounded-2xl p-5 shadow-xs space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-divider">
          <div>
            <div className="flex items-center space-x-2">
              <Scale className="w-4 h-4 text-brand-primary" />
              <h3 className="text-sm font-bold font-mono text-content-primary">
                {selectedRecord.containerNumber}
              </h3>
              {selectedRecord.sealNumber && (
                <span className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-surface-secondary text-content-secondary border border-divider">
                  Seal: {selectedRecord.sealNumber}
                </span>
              )}
              <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-700 border border-slate-200">
                <Lock className="w-2.5 h-2.5" />
                <span>Read-Only</span>
              </span>
            </div>
            <p className="text-[11px] text-content-secondary mt-1">
              {selectedRecord.palletCount} Pallets &bull; {selectedRecord.totalUnits.toLocaleString()} Units &bull; Net: {selectedRecord.totalNetKg.toLocaleString()} kg &bull; Gross: {selectedRecord.totalGrossKg.toLocaleString()} kg &bull; Tare: {(selectedRecord.tareWeightKg || 2150).toLocaleString()} kg &bull; VGM: <strong>{vgmKg.toLocaleString()} kg</strong>
            </p>
          </div>
        </div>

        {/* Read-Only Fields Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div className="sm:col-span-2 space-y-1.5">
            <label className="block text-[11px] font-medium text-content-secondary">
              Shipping Bill No(s) &amp; Date(s)
            </label>
            {shippingBillEntries.length > 0 ? (
              <div className="space-y-1.5">
                {shippingBillEntries.map((pair, idx) => (
                  <div key={idx} className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <div className={`${readOnlyBoxClass} font-mono`}>
                      {pair.number?.trim() || <span className="text-content-muted">—</span>}
                    </div>
                    <div className={`${readOnlyBoxClass} font-mono`}>
                      {pair.date?.trim() || <span className="text-content-muted">—</span>}
                    </div>
                    <div className={`${readOnlyBoxClass} font-mono text-[11px] text-brand-primary`}>
                      {pair.invoiceNo ? `#${pair.invoiceNo}` : <span className="text-content-muted">All invoices</span>}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className={`${readOnlyBoxClass} text-content-muted`}>—</div>
            )}
          </div>

          <div>
            <label className="block text-[11px] font-medium text-content-secondary mb-1">Seal Number</label>
            <div className={`${readOnlyBoxClass} uppercase font-mono`}>
              {selectedRecord.sealNumber || <span className="text-content-muted">—</span>}
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-content-secondary mb-1">Carrier Booking Ref.</label>
            <div className={`${readOnlyBoxClass} uppercase font-mono`}>
              {selectedRecord.bookingNumber || <span className="text-content-muted">—</span>}
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-content-secondary mb-1">Carrier / Shipping Line</label>
            <div className={readOnlyBoxClass}>
              {selectedRecord.carrierName || <span className="text-content-muted">—</span>}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[11px] font-medium text-content-secondary mb-1">Vessel Name</label>
              <div className={`${readOnlyBoxClass} uppercase`}>
                {selectedRecord.vesselName || <span className="text-content-muted">—</span>}
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-medium text-content-secondary mb-1">Voyage No.</label>
              <div className={readOnlyBoxClass}>
                {selectedRecord.voyageNumber || <span className="text-content-muted">—</span>}
              </div>
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-content-secondary mb-1">Stuffing Date</label>
            <div className={`${readOnlyBoxClass} font-mono`}>
              {selectedRecord.stuffingDate || <span className="text-content-muted">—</span>}
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-content-secondary mb-1">Port Gate-in Date</label>
            <div className={`${readOnlyBoxClass} font-mono`}>
              {selectedRecord.portGateInDate || <span className="text-content-muted">—</span>}
            </div>
          </div>
        </div>

        {/* Invoice & Pallet Breakdown inside this Container */}
        {containerInvoiceBreakdown.length > 0 && (
          <div className="p-3.5 rounded-xl bg-surface-secondary/45 border border-divider space-y-2">
            <span className="text-[11px] font-bold text-content-secondary uppercase tracking-wider block">
              Cargo Breakdown ({selectedRecord.palletCount} Pallets in {selectedRecord.containerNumber})
            </span>
            <div className="space-y-1.5">
              {containerInvoiceBreakdown.map((item) => (
                <div
                  key={item.invoiceNo}
                  className="px-3 py-2 rounded-lg bg-surface border border-divider flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="font-mono font-bold text-brand-primary">#{item.invoiceNo}</span>
                    <span className="text-[11px] text-content-secondary font-mono truncate max-w-[300px]">
                      {item.pallets.length > 0 ? `Pallets: ${item.pallets.join(', ')}` : '—'}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-content-secondary shrink-0">
                    <strong>{item.pallets.length} Plts</strong> &bull; {item.units.toLocaleString()} u &bull; {Math.round(item.grossKg).toLocaleString()} kg
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Docs Vault Archive Status Strip */}
        <div className="p-3.5 rounded-xl bg-surface-secondary/45 border border-divider space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-content-secondary uppercase tracking-wider">
              Docs Vault Archive Status
            </span>
            <button
              type="button"
              onClick={onOpenDocs}
              className="text-[11px] font-semibold text-brand-primary hover:underline inline-flex items-center space-x-1 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              <span>View in Docs Vault</span>
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
            <div className="p-2.5 rounded-lg bg-surface border border-divider flex items-center justify-between gap-2">
              <div className="flex items-center space-x-2 min-w-0">
                <FileText className="w-4 h-4 text-brand-primary shrink-0" />
                <div className="min-w-0">
                  <div className="font-semibold text-content-primary truncate">DG Declaration</div>
                  <div className="text-[10px] text-content-secondary truncate">
                    {vaultDocs.dgDoc ? vaultDocs.dgDoc.fileName : 'Not archived yet'}
                  </div>
                </div>
              </div>
              {vaultDocs.dgDoc && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0">
                  Synced
                </span>
              )}
            </div>

            <div className="p-2.5 rounded-lg bg-surface border border-divider flex items-center justify-between gap-2">
              <div className="flex items-center space-x-2 min-w-0">
                <FileSpreadsheet className="w-4 h-4 text-emerald-600 shrink-0" />
                <div className="min-w-0">
                  <div className="font-semibold text-content-primary truncate">Bill of Lading (BL)</div>
                  <div className="text-[10px] text-content-secondary truncate">
                    {vaultDocs.blDoc ? vaultDocs.blDoc.fileName : 'Not archived yet'}
                  </div>
                </div>
              </div>
              {vaultDocs.blDoc && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0">
                  Synced
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Read-Only Notice */}
        <div className="pt-2 border-t border-divider flex items-center gap-2 text-[11px] text-content-secondary">
          <Lock className="w-3.5 h-3.5 text-content-muted shrink-0" />
          <span>Dispatched container records are read-only.</span>
        </div>
      </div>
    </div>
  );
}

export function DispatchedContainersView({
  searchQuery,
  customerFilter,
  onEntriesUpdated: _onEntriesUpdated,
  onOpenDocs,
  onLoadIntoWorkspace,
  onShowToast: _onShowToast
}: DispatchedContainersViewProps): React.JSX.Element {
  const [records, setRecords] = useState<DispatchedContainerRecord[]>(() => getDispatchedContainers());
  const [selectedId, setSelectedId] = useState<string>(() => getDispatchedContainers()[0]?.id || '');
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => {
    const first = getDispatchedContainers()[0];
    if (!first) return new Set();
    const cust = (first.consigneeName || 'CUSTOMER').trim().toUpperCase();
    const dt = (first.stuffingDate || first.dispatchedAt?.slice(0, 10) || '').trim();
    return new Set([`disp::${cust}::${dt}`]);
  });
  const [vaultTick, setVaultTick] = useState(0);

  const reloadRecords = () => {
    const next = getDispatchedContainers();
    setRecords(next);
    setVaultTick((t) => t + 1);
  };

  useEffect(() => {
    const handler = () => reloadRecords();
    window.addEventListener('ekdant-dispatched-containers-updated', handler);
    window.addEventListener('ekdant-vault-updated', handler);
    window.addEventListener('cfs_ledger_updated', handler);
    void hydrateDispatchedContainersFromCloud();
    return () => {
      window.removeEventListener('ekdant-dispatched-containers-updated', handler);
      window.removeEventListener('ekdant-vault-updated', handler);
      window.removeEventListener('cfs_ledger_updated', handler);
    };
  }, []);

  const filteredRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return records.filter((rec) => {
      if (customerFilter && customerFilter !== 'ALL' && rec.consigneeName !== customerFilter) {
        return false;
      }
      if (!q) return true;
      return (
        rec.containerNumber.toLowerCase().includes(q) ||
        rec.sealNumber.toLowerCase().includes(q) ||
        rec.consigneeName.toLowerCase().includes(q) ||
        rec.shippingBillNumbers.toLowerCase().includes(q) ||
        rec.bookingNumber.toLowerCase().includes(q) ||
        rec.invoiceNumbers.some((inv) => inv.toLowerCase().includes(q))
      );
    });
  }, [records, searchQuery, customerFilter]);

  const dispatchGroups = useMemo<DispatchGroup[]>(() => {
    const map = new Map<string, DispatchGroup>();
    filteredRecords.forEach((rec) => {
      const cust = (rec.consigneeName || 'CUSTOMER').trim();
      const sDate = (rec.stuffingDate || rec.dispatchedAt?.slice(0, 10) || '').trim();
      const key = `disp::${cust.toUpperCase()}::${sDate}`;
      let grp = map.get(key);
      if (!grp) {
        grp = {
          dispatchKey: key,
          customer: cust,
          pod: (rec.shipmentSnapshot?.portOfDischarge || '').trim(),
          stuffingDate: sDate,
          sortKey: rec.dispatchedAt || sDate,
          containers: [],
          invoiceNumbers: [],
          totalPallets: 0,
          totalUnits: 0,
          totalGrossKg: 0,
          totalNetKg: 0
        };
        map.set(key, grp);
      }
      grp.containers.push(rec);
      (rec.invoiceNumbers || []).forEach((inv) => {
        const clean = inv.trim();
        if (clean && !grp!.invoiceNumbers.includes(clean)) {
          grp!.invoiceNumbers.push(clean);
        }
      });
      grp.totalPallets += rec.palletCount || 0;
      grp.totalUnits += rec.totalUnits || 0;
      grp.totalGrossKg += rec.totalGrossKg || 0;
      grp.totalNetKg += rec.totalNetKg || 0;
    });
    return Array.from(map.values()).sort((a, b) => (b.sortKey || '').localeCompare(a.sortKey || ''));
  }, [filteredRecords]);

  const selectedRecord = useMemo(
    () => filteredRecords.find((r) => r.id === selectedId) || dispatchGroups[0]?.containers[0] || null,
    [filteredRecords, dispatchGroups, selectedId]
  );

  const selectedGroup = useMemo(
    () =>
      dispatchGroups.find((g) => g.containers.some((c) => c.id === selectedRecord?.id)) ||
      dispatchGroups[0] ||
      null,
    [dispatchGroups, selectedRecord]
  );

  const toggleGroupExpand = (group: DispatchGroup) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(group.dispatchKey)) {
        next.delete(group.dispatchKey);
      } else {
        next.add(group.dispatchKey);
      }
      return next;
    });
    if (group.containers[0] && !group.containers.some((c) => c.id === selectedId)) {
      setSelectedId(group.containers[0].id);
    }
  };

  if (dispatchGroups.length === 0) {
    return (
      <div
        data-testid="dispatched-containers-empty"
        className="bg-surface border border-dashed border-divider rounded-2xl p-12 text-center space-y-2.5"
      >
        <Ship className="w-10 h-10 text-content-muted mx-auto opacity-75" />
        <h3 className="text-sm font-bold text-content-primary">No Dispatched Shipments Found</h3>
        <p className="text-xs text-content-secondary max-w-md mx-auto">
          Once you complete Stock-Out dispatch in the Dispatch Tool, each dispatch and its containers will appear here as a read-only record.
        </p>
      </div>
    );
  }

  return (
    <div
      data-testid="dispatched-containers-section"
      className="grid grid-cols-1 lg:grid-cols-12 gap-5 pb-20 font-sans"
    >
      {/* LEFT COLUMN: Dispatches List with Expandable Container Dropdowns (5 Cols) */}
      <div className="lg:col-span-5 bg-surface border border-divider rounded-2xl p-4 space-y-3 shadow-xs flex flex-col">
        <div className="flex items-center justify-between pb-3 border-b border-divider">
          <div>
            <h3 className="text-xs font-bold text-content-primary uppercase tracking-wider">
              Dispatches ({dispatchGroups.length}) &bull; {filteredRecords.length} Containers
            </h3>
            <p className="text-[11px] text-content-secondary mt-0.5">
              Expand a dispatch to inspect each container&apos;s full details on the right
            </p>
          </div>
        </div>

        <div className="space-y-2.5 max-h-[680px] overflow-y-auto pr-1">
          {dispatchGroups.map((group) => {
            const isGroupSelected = selectedGroup?.dispatchKey === group.dispatchKey;
            const isExpanded = searchQuery.trim().length > 0 || expandedKeys.has(group.dispatchKey);

            return (
              <div
                key={group.dispatchKey}
                className={`rounded-xl border transition-all overflow-hidden ${
                  isGroupSelected
                    ? 'border-brand-primary ring-1 ring-brand-primary/25 bg-surface shadow-xs'
                    : 'border-divider bg-surface-secondary/25 hover:border-brand-primary/40'
                }`}
              >
                {/* Dispatch Header Row (Click to Expand/Collapse & Select) */}
                <button
                  type="button"
                  onClick={() => toggleGroupExpand(group)}
                  className={`w-full text-left p-3.5 cursor-pointer space-y-2 transition-colors ${
                    isGroupSelected ? 'bg-brand-primary-soft/40' : 'hover:bg-surface'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2 min-w-0">
                      {isExpanded ? (
                        <ChevronDown className="w-4 h-4 text-brand-primary shrink-0 mt-0.5" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-content-muted shrink-0 mt-0.5" />
                      )}
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-content-primary truncate">
                          {group.customer}
                        </div>
                        <div className="text-[11px] text-content-secondary mt-0.5">
                          {group.pod ? `${group.pod} • ` : ''}
                          {group.stuffingDate ? `Stuffed: ${group.stuffingDate}` : 'Dispatched'}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                        {group.containers.length} {group.containers.length === 1 ? 'Cntr' : 'Cntrs'}
                      </span>
                      <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                        <CheckCircle2 className="w-3 h-3" />
                        <span>Dispatched</span>
                      </span>
                    </div>
                  </div>

                  <div className="pl-6 text-[11px] text-content-secondary">
                    <strong>{group.totalPallets} Plts</strong> &bull; {group.totalUnits.toLocaleString()} Units &bull; {group.totalGrossKg.toLocaleString()} kg
                  </div>

                  <div className="pl-6 flex flex-wrap items-center gap-1.5">
                    {group.invoiceNumbers.map((inv) => (
                      <span
                        key={inv}
                        className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-brand-primary-soft/70 text-brand-primary border border-brand-primary/20"
                      >
                        #{inv}
                      </span>
                    ))}
                  </div>
                </button>

                {/* Nested Container Dropdown Rows inside this Dispatch */}
                {isExpanded && (
                  <div className="border-t border-divider/70 bg-surface-secondary/35 p-2 space-y-1.5">
                    {group.containers.map((rec) => {
                      const isSelected = selectedRecord?.id === rec.id;
                      return (
                        <button
                          key={rec.id}
                          type="button"
                          data-testid={`dispatched-container-card-${rec.containerNumber}`}
                          onClick={() => setSelectedId(rec.id)}
                          className={`w-full text-left px-3 py-2 rounded-lg border transition-all cursor-pointer space-y-1 ${
                            isSelected
                              ? 'bg-surface border-brand-primary ring-1 ring-brand-primary/30 shadow-2xs'
                              : 'bg-surface/80 border-divider hover:border-brand-primary/40 hover:bg-surface'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center space-x-2 min-w-0">
                              <Boxes className={`w-3.5 h-3.5 shrink-0 ${isSelected ? 'text-brand-primary' : 'text-content-secondary'}`} />
                              <span className="text-xs font-mono font-bold text-content-primary truncate">
                                {rec.containerNumber}
                              </span>
                              {rec.sealNumber && (
                                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-surface-secondary border border-divider text-content-secondary shrink-0">
                                  Seal: {rec.sealNumber}
                                </span>
                              )}
                            </div>
                            <span className="text-[10px] font-mono font-semibold text-content-secondary shrink-0">
                              {rec.palletCount}p &bull; {rec.totalUnits}u
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 pl-5 text-[10px] text-content-secondary">
                            <span>{rec.totalGrossKg.toLocaleString()} kg</span>
                            {rec.shippingBillNumbers ? (
                              <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200 font-mono">
                                SB: {rec.shippingBillNumbers}
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 font-semibold">
                                SB Pending
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* RIGHT COLUMN: Split Dispatch Summary + Selected Container Full Info */}
      {selectedGroup && selectedRecord && (
        <DispatchedContainerEditorPanel
          key={`${selectedRecord.id}_${selectedRecord.updatedAt}`}
          selectedGroup={selectedGroup}
          selectedRecord={selectedRecord}
          vaultTick={vaultTick}
          onSelectContainer={(id) => setSelectedId(id)}
          onOpenDocs={onOpenDocs}
          onLoadIntoWorkspace={onLoadIntoWorkspace}
        />
      )}
    </div>
  );
}
