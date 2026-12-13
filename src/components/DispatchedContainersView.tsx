import React, { useState, useEffect, useMemo } from 'react';
import {
  Boxes,
  CheckCircle2,
  FileText,
  FileSpreadsheet,
  RefreshCw,
  ExternalLink,
  FolderOpen,
  Scale,
  Ship
} from 'lucide-react';
import type { ExtractedShipmentJSON } from '../types/index.ts';
import {
  getDispatchedContainers,
  getVaultDocsForDispatchedContainer,
  regenerateDispatchedContainerDocuments,
  type DispatchedContainerRecord
} from '../utils/dispatchedContainersStore.ts';
import { parseShippingBillPairs, type ShippingBillPair } from '../utils/containerPlanHelpers.ts';
import { ShippingBillPairsEditor } from './ShippingBillPairsEditor.tsx';
import { DateInput } from './DateInput.tsx';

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
  onRegenerated: (updatedRecord: DispatchedContainerRecord, msg: string) => void;
}

function DispatchedContainerEditorPanel({
  selectedRecord,
  vaultTick,
  onOpenDocs,
  onLoadIntoWorkspace,
  onRegenerated
}: DispatchedContainerEditorPanelProps): React.JSX.Element {
  const [sealNumber, setSealNumber] = useState(selectedRecord.sealNumber || '');
  const [bookingNumber, setBookingNumber] = useState(selectedRecord.bookingNumber || '');
  const [carrierName, setCarrierName] = useState(selectedRecord.carrierName || '');
  const [vesselName, setVesselName] = useState(selectedRecord.vesselName || '');
  const [voyageNumber, setVoyageNumber] = useState(selectedRecord.voyageNumber || '');
  const [shippingBillNumbers, setShippingBillNumbers] = useState(selectedRecord.shippingBillNumbers || '');
  const [shippingBillDate, setShippingBillDate] = useState(selectedRecord.shippingBillDate || '');
  const [shippingBillEntries, setShippingBillEntries] = useState<ShippingBillPair[]>(() =>
    parseShippingBillPairs(
      selectedRecord.shippingBillNumbers,
      selectedRecord.shippingBillDate,
      selectedRecord.shippingBillEntries
    )
  );
  const [stuffingDate, setStuffingDate] = useState(selectedRecord.stuffingDate || '');
  const [portGateInDate, setPortGateInDate] = useState(selectedRecord.portGateInDate || '');
  const [isRegenerating, setIsRegenerating] = useState(false);

  const vaultDocs = useMemo(() => {
    void vaultTick;
    return getVaultDocsForDispatchedContainer(selectedRecord);
  }, [selectedRecord, vaultTick]);

  const handleRegenerateAndReplace = () => {
    if (isRegenerating) return;
    setIsRegenerating(true);
    try {
      const { updatedRecord } = regenerateDispatchedContainerDocuments(selectedRecord, {
        sealNumber,
        bookingNumber,
        carrierName,
        vesselName,
        voyageNumber,
        shippingBillNumbers,
        shippingBillDate,
        shippingBillEntries,
        stuffingDate,
        portGateInDate
      });
      onRegenerated(
        updatedRecord,
        `Regenerated DG & BL for ${updatedRecord.containerNumber} (SB: ${shippingBillNumbers || 'Updated'}) and replaced previous docs in Vault.`
      );
    } finally {
      setIsRegenerating(false);
    }
  };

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

        {/* Editable Fields Grid (Paired SB No + Date + Key Specs) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <ShippingBillPairsEditor
            shippingBillNumbers={shippingBillNumbers}
            shippingBillDate={shippingBillDate}
            shippingBillEntries={shippingBillEntries}
            testIdPrefix="dispatched-"
            onChange={(next) => {
              setShippingBillNumbers(next.shippingBillNumbers);
              setShippingBillDate(next.shippingBillDate);
              setShippingBillEntries(next.shippingBillEntries);
            }}
          />

          <div>
            <label className="block text-[11px] font-medium text-content-secondary mb-1">Seal Number</label>
            <input
              type="text"
              value={sealNumber}
              onChange={(e) => setSealNumber(e.target.value.toUpperCase())}
              placeholder="e.g. SL987654"
              className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary uppercase focus:outline-none focus:border-brand-primary"
            />
          </div>

          <div>
            <label className="block text-[11px] font-medium text-content-secondary mb-1">Carrier Booking Ref.</label>
            <input
              type="text"
              value={bookingNumber}
              onChange={(e) => setBookingNumber(e.target.value.toUpperCase())}
              placeholder="e.g. AMC2616964"
              className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary uppercase focus:outline-none focus:border-brand-primary"
            />
          </div>

          <div>
            <label className="block text-[11px] font-medium text-content-secondary mb-1">Carrier / Shipping Line</label>
            <input
              type="text"
              value={carrierName}
              onChange={(e) => setCarrierName(e.target.value)}
              placeholder="e.g. CMA CGM / ONE LINE / MSC"
              className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary focus:outline-none focus:border-brand-primary"
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[11px] font-medium text-content-secondary mb-1">Vessel Name</label>
              <input
                type="text"
                value={vesselName}
                onChange={(e) => setVesselName(e.target.value.toUpperCase())}
                placeholder="e.g. BROOKLYN BRIDGE"
                className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary uppercase focus:outline-none focus:border-brand-primary"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-content-secondary mb-1">Voyage No.</label>
              <input
                type="text"
                value={voyageNumber}
                onChange={(e) => setVoyageNumber(e.target.value)}
                placeholder="e.g. 0184E"
                className="w-full bg-input-bg border border-divider rounded-lg px-3 py-2 text-content-primary focus:outline-none focus:border-brand-primary"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-content-secondary mb-1">Stuffing Date</label>
            <DateInput value={stuffingDate} onChange={setStuffingDate} placeholder="DD/MM/YYYY" />
          </div>

          <div>
            <label className="block text-[11px] font-medium text-content-secondary mb-1">Port Gate-in Date</label>
            <DateInput value={portGateInDate} onChange={setPortGateInDate} placeholder="DD/MM/YYYY" />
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

        {/* Bottom Regenerate & Replace CTA */}
        <div className="pt-2 border-t border-divider flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <p className="text-[11px] text-content-secondary">
            Clicking regenerate updates linked Warehouse Ledger entries and <strong>replaces</strong> the existing DG &amp; BL files inside Docs Vault.
          </p>
          <button
            type="button"
            data-testid="regenerate-dispatched-docs-btn"
            disabled={isRegenerating}
            onClick={handleRegenerateAndReplace}
            className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm inline-flex items-center justify-center space-x-2 cursor-pointer shrink-0 disabled:opacity-60 transition-colors"
          >
            <RefreshCw className={`w-4 h-4 ${isRegenerating ? 'animate-spin' : ''}`} />
            <span>{isRegenerating ? 'Regenerating...' : 'Regenerate DG & BL (Replace in Vault)'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export function DispatchedContainersView({
  searchQuery,
  customerFilter,
  onEntriesUpdated,
  onOpenDocs,
  onLoadIntoWorkspace,
  onShowToast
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
          Once you complete Stock-Out dispatch in the Dispatch Tool, each dispatched container will appear here so you can edit Shipping Bill numbers/dates and regenerate DG &amp; BL directly into Docs Vault.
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
              Select a container to update Shipping Bill details &amp; regenerate DG / BL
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

      {/* RIGHT COLUMN: Keyed Editor Panel */}
      {selectedRecord && (
        <DispatchedContainerEditorPanel
          key={`${selectedRecord.id}_${selectedRecord.updatedAt}`}
          selectedRecord={selectedRecord}
          vaultTick={vaultTick}
          onOpenDocs={onOpenDocs}
          onLoadIntoWorkspace={onLoadIntoWorkspace}
          onRegenerated={(updatedRecord, msg) => {
            setSelectedId(updatedRecord.id);
            reloadRecords();
            onEntriesUpdated();
            window.setTimeout(() => setVaultTick((t) => t + 1), 150);
            onShowToast(msg);
          }}
        />
      )}
    </div>
  );
}
