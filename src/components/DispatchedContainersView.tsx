import React, { useState, useEffect, useMemo } from 'react';
import {
  Boxes,
  CheckCircle2,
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

interface DispatchedContainerEditorPanelProps {
  selectedRecord: DispatchedContainerRecord;
  vaultTick: number;
  onOpenDocs: () => void;
  onLoadIntoWorkspace: (shipment: ExtractedShipmentJSON) => void;
}

function DispatchedContainerEditorPanel({
  selectedRecord,
  vaultTick,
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

  const readOnlyBoxClass =
    'w-full bg-surface-secondary/50 border border-divider/80 rounded-lg px-3 py-2 text-content-primary select-text min-h-[36px] flex items-center';

  return (
    <div className="lg:col-span-7 space-y-4">
      <div className="bg-surface border border-divider rounded-2xl p-5 shadow-xs space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-divider">
          <div>
            <div className="flex items-center space-x-2">
              <Scale className="w-4 h-4 text-brand-primary" />
              <h3 className="text-sm font-bold text-content-primary">
                {selectedRecord.containerNumber}
              </h3>
              <span className="text-xs text-content-secondary">
                &bull; {selectedRecord.consigneeName || 'Shipment'}
              </span>
              <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-700 border border-slate-200">
                <Lock className="w-2.5 h-2.5" />
                <span>Read-Only</span>
              </span>
            </div>
            <p className="text-[11px] text-content-secondary mt-1">
              Invoices: <strong>{selectedRecord.invoiceNumbers.join(', ') || '—'}</strong> &bull; {selectedRecord.palletCount} Pallets &bull; {selectedRecord.totalUnits} Units &bull; Gross: {selectedRecord.totalGrossKg.toLocaleString()} kg &bull; VGM: {(selectedRecord.totalGrossKg + (selectedRecord.tareWeightKg || 2150)).toLocaleString()} kg
            </p>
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

        {/* Read-Only Fields Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div className="sm:col-span-2 space-y-1.5">
            <label className="block text-[11px] font-medium text-content-secondary">
              Shipping Bill No(s) &amp; Date(s)
            </label>
            {shippingBillEntries.length > 0 ? (
              <div className="space-y-1.5">
                {shippingBillEntries.map((pair, idx) => (
                  <div key={idx} className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div className={`${readOnlyBoxClass} font-mono`}>
                      {pair.number?.trim() || <span className="text-content-muted">—</span>}
                    </div>
                    <div className={`${readOnlyBoxClass} font-mono`}>
                      {pair.date?.trim() || <span className="text-content-muted">—</span>}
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

        {/* Docs Vault Replacement Status Strip */}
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

  const selectedRecord = useMemo(
    () => filteredRecords.find((r) => r.id === selectedId) || filteredRecords[0] || null,
    [filteredRecords, selectedId]
  );

  if (filteredRecords.length === 0) {
    return (
      <div
        data-testid="dispatched-containers-empty"
        className="bg-surface border border-dashed border-divider rounded-2xl p-12 text-center space-y-2.5"
      >
        <Ship className="w-10 h-10 text-content-muted mx-auto opacity-75" />
        <h3 className="text-sm font-bold text-content-primary">No Dispatched Containers Found</h3>
        <p className="text-xs text-content-secondary max-w-md mx-auto">
          Once you complete Stock-Out dispatch in the Dispatch Tool, each dispatched container will appear here as a read-only record.
        </p>
      </div>
    );
  }

  return (
    <div
      data-testid="dispatched-containers-section"
      className="grid grid-cols-1 lg:grid-cols-12 gap-5 pb-20 font-sans"
    >
      {/* LEFT COLUMN: Dispatched Containers Selector List (5 Cols) */}
      <div className="lg:col-span-5 bg-surface border border-divider rounded-2xl p-4 space-y-3 shadow-xs flex flex-col">
        <div className="flex items-center justify-between pb-3 border-b border-divider">
          <div>
            <h3 className="text-xs font-bold text-content-primary uppercase tracking-wider">
              Dispatched Containers ({filteredRecords.length})
            </h3>
            <p className="text-[11px] text-content-secondary mt-0.5">
              Select a container to view archived Shipping Bill &amp; dispatch details (Read-Only)
            </p>
          </div>
        </div>

        <div className="space-y-2 max-h-[640px] overflow-y-auto pr-1">
          {filteredRecords.map((rec) => {
            const isSelected = selectedRecord?.id === rec.id;
            return (
              <button
                key={rec.id}
                type="button"
                data-testid={`dispatched-container-card-${rec.containerNumber}`}
                onClick={() => setSelectedId(rec.id)}
                className={`w-full text-left p-3.5 rounded-xl border transition-all cursor-pointer space-y-2 ${
                  isSelected
                    ? 'bg-brand-primary-soft/50 border-brand-primary ring-1 ring-brand-primary/30 shadow-xs'
                    : 'bg-surface-secondary/35 border-divider hover:border-brand-primary/40 hover:bg-surface'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center space-x-2 min-w-0">
                    <Boxes className={`w-4 h-4 shrink-0 ${isSelected ? 'text-brand-primary' : 'text-content-secondary'}`} />
                    <span className="text-xs font-bold text-content-primary truncate">
                      {rec.containerNumber}
                    </span>
                    {rec.sealNumber && (
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-surface border border-divider text-content-secondary shrink-0">
                        Seal: {rec.sealNumber}
                      </span>
                    )}
                  </div>
                  <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0">
                    <CheckCircle2 className="w-3 h-3" />
                    <span>Dispatched</span>
                  </span>
                </div>

                <div className="text-[11px] text-content-secondary truncate">
                  {rec.consigneeName || 'Consignee'} &bull; {rec.palletCount} Plts &bull; {rec.totalUnits} Units &bull; {rec.totalGrossKg.toLocaleString()} kg
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {rec.invoiceNumbers.map((inv) => (
                    <span
                      key={inv}
                      className="text-[10px] font-semibold px-2 py-0.5 rounded bg-brand-primary-soft/70 text-brand-primary border border-brand-primary/20"
                    >
                      #{inv}
                    </span>
                  ))}
                  {rec.shippingBillNumbers ? (
                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                      SB: {rec.shippingBillNumbers}
                    </span>
                  ) : (
                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
                      SB Pending
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* RIGHT COLUMN: Keyed Read-Only Details Panel */}
      {selectedRecord && (
        <DispatchedContainerEditorPanel
          key={`${selectedRecord.id}_${selectedRecord.updatedAt}`}
          selectedRecord={selectedRecord}
          vaultTick={vaultTick}
          onOpenDocs={onOpenDocs}
          onLoadIntoWorkspace={onLoadIntoWorkspace}
        />
      )}
    </div>
  );
}
