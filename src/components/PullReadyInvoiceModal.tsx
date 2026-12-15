import React, { useState, useMemo } from 'react';
import {
  FileText,
  X,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  Package,
  Search,
  Plus
} from 'lucide-react';
import type { CFSLedgerEntry, ExtractedShipmentJSON } from '../types/index.ts';
import {
  getReadyWarehouseInvoicesForPlan,
  type ReadyWarehouseInvoiceItem
} from '../utils/containerPlanHelpers.ts';

interface PullReadyInvoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentShipment: ExtractedShipmentJSON;
  currentPlanId?: string | null;
  activeContainerLabel: string;
  hasActiveContainer?: boolean;
  onConfirmPull: (
    selections: Array<{ entry: CFSLedgerEntry; palletIds: string[] }>,
    assignToActiveContainer: boolean
  ) => void;
}

export function PullReadyInvoiceModal({
  isOpen,
  onClose,
  currentShipment,
  currentPlanId,
  activeContainerLabel,
  hasActiveContainer = true,
  onConfirmPull
}: PullReadyInvoiceModalProps): React.JSX.Element | null {
  const [includeOtherCustomers, setIncludeOtherCustomers] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedEntryIds, setExpandedEntryIds] = useState<Set<string>>(new Set());
  const [selectedPalletIds, setSelectedPalletIds] = useState<Set<string>>(new Set());
  const [assignToActiveContainer, setAssignToActiveContainer] = useState(false);

  const readyInvoices: ReadyWarehouseInvoiceItem[] = useMemo(() => {
    if (!isOpen) return [];
    return getReadyWarehouseInvoicesForPlan(currentShipment, {
      currentPlanId,
      includeOtherCustomers
    });
  }, [isOpen, currentShipment, currentPlanId, includeOtherCustomers]);

  const filteredInvoices = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return readyInvoices;
    return readyInvoices.filter(
      (item) =>
        item.entry.customInvoiceNo.toLowerCase().includes(q) ||
        (item.entry.customer || '').toLowerCase().includes(q) ||
        item.availablePallets.some((p) => String(p.palletNumber).toLowerCase().includes(q))
    );
  }, [readyInvoices, searchQuery]);

  const totalSelectedCount = useMemo(() => {
    let count = 0;
    readyInvoices.forEach((item) => {
      item.availablePallets.forEach((p) => {
        if (selectedPalletIds.has(p.id)) count += 1;
      });
    });
    return count;
  }, [readyInvoices, selectedPalletIds]);

  if (!isOpen) return null;

  const toggleExpand = (entryId: string) => {
    setExpandedEntryIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  };

  const toggleInvoiceAll = (item: ReadyWarehouseInvoiceItem) => {
    const ids = item.availablePallets.map((p) => p.id);
    const allChecked = ids.length > 0 && ids.every((id) => selectedPalletIds.has(id));
    setSelectedPalletIds((prev) => {
      const next = new Set(prev);
      if (allChecked) {
        ids.forEach((id) => next.delete(id));
      } else {
        ids.forEach((id) => next.add(id));
      }
      return next;
    });
  };

  const toggleSinglePallet = (palletId: string) => {
    setSelectedPalletIds((prev) => {
      const next = new Set(prev);
      if (next.has(palletId)) next.delete(palletId);
      else next.add(palletId);
      return next;
    });
  };

  const handleConfirm = () => {
    const selections: Array<{ entry: CFSLedgerEntry; palletIds: string[] }> = [];
    readyInvoices.forEach((item) => {
      const chosenIds = item.availablePallets
        .filter((p) => selectedPalletIds.has(p.id))
        .map((p) => p.id);
      if (chosenIds.length > 0) {
        selections.push({ entry: item.entry, palletIds: chosenIds });
      }
    });
    if (selections.length === 0) return;
    onConfirmPull(selections, assignToActiveContainer);
    setSelectedPalletIds(new Set());
    setSearchQuery('');
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4" data-testid="pull-ready-invoice-modal">
      <div className="bg-surface border border-divider rounded-2xl max-w-2xl w-full shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-divider flex items-center justify-between bg-surface-secondary/40">
          <div className="flex items-center space-x-2.5">
            <div className="w-8 h-8 rounded-xl bg-brand-primary-soft text-brand-primary flex items-center justify-center shrink-0">
              <FileText className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-content-primary">
                Add Ready-to-Dispatch Invoices
              </h3>
              <p className="text-[11px] text-content-secondary">
                Select invoices or expand to pick specific pallets directly into your Container Plan.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Search & Consignee Filter Bar */}
        <div className="px-5 py-3 border-b border-divider/60 bg-surface space-y-2.5">
          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-content-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search invoice #, consignee or pallet #..."
                className="w-full bg-input-bg border border-divider rounded-lg pl-8 pr-3 py-1.5 text-xs text-content-primary focus:outline-none focus:border-brand-primary"
              />
            </div>

            {currentShipment.consigneeName && (
              <label className="inline-flex items-center space-x-2 text-[11px] text-content-secondary cursor-pointer select-none shrink-0 bg-surface-secondary/60 px-2.5 py-1.5 rounded-lg border border-divider">
                <input
                  type="checkbox"
                  checked={includeOtherCustomers}
                  onChange={(e) => setIncludeOtherCustomers(e.target.checked)}
                  className="rounded border-divider text-brand-primary focus:ring-0 cursor-pointer"
                />
                <span>Show other customers</span>
              </label>
            )}
          </div>

          {currentShipment.consigneeName && !includeOtherCustomers && (
            <div className="text-[11px] text-content-secondary">
              Filtered to consignee: <strong className="text-content-primary">{currentShipment.consigneeName}</strong>
            </div>
          )}
        </div>

        {/* Ready Invoices List */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2.5 bg-app/40">
          {filteredInvoices.length === 0 ? (
            <div className="p-10 text-center border border-dashed border-divider rounded-2xl bg-surface space-y-2">
              <Package className="w-8 h-8 text-content-muted mx-auto" />
              <p className="text-xs font-semibold text-content-primary">
                No additional Ready-to-Dispatch invoices available
              </p>
              <p className="text-[11px] text-content-secondary max-w-md mx-auto">
                Invoices appear here once their Final Invoice is uploaded in Warehouse and unused pallets remain on the floor.
              </p>
            </div>
          ) : (
            filteredInvoices.map((item) => {
              const isExpanded = expandedEntryIds.has(item.entry.id);
              const invIds = item.availablePallets.map((p) => p.id);
              const selectedInInv = invIds.filter((id) => selectedPalletIds.has(id)).length;
              const allSelected = selectedInInv === invIds.length && invIds.length > 0;
              const someSelected = selectedInInv > 0 && selectedInInv < invIds.length;

              return (
                <div
                  key={item.entry.id}
                  data-testid={`pull-invoice-card-${item.entry.customInvoiceNo}`}
                  className={`rounded-xl border transition-all bg-surface ${
                    selectedInInv > 0 ? 'border-brand-primary ring-1 ring-brand-primary/20' : 'border-divider'
                  }`}
                >
                  {/* Invoice Row */}
                  <div className="p-3 flex items-center justify-between gap-3">
                    <div className="flex items-center space-x-2.5 min-w-0">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        ref={(el) => {
                          if (el) el.indeterminate = someSelected;
                        }}
                        onChange={() => toggleInvoiceAll(item)}
                        className="rounded border-divider text-brand-primary focus:ring-0 cursor-pointer shrink-0"
                        aria-label={`Select invoice ${item.entry.customInvoiceNo}`}
                      />
                      <button
                        type="button"
                        onClick={() => toggleExpand(item.entry.id)}
                        className="p-1 rounded hover:bg-surface-secondary text-content-secondary cursor-pointer shrink-0"
                        title={isExpanded ? 'Collapse pallets' : 'Expand pallets'}
                      >
                        {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                      </button>

                      <div className="min-w-0">
                        <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                          <span className="text-xs font-bold text-brand-primary">
                            #{item.entry.customInvoiceNo}
                          </span>
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                            Ready to Dispatch
                          </span>
                          {item.reservedByPlanTitle && (
                            <span
                              className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 inline-flex items-center space-x-1"
                              title={`Also staged in Saved Plan: ${item.reservedByPlanTitle}`}
                            >
                              <AlertTriangle className="w-3 h-3" />
                              <span>In Plan: {item.reservedByPlanTitle}</span>
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-content-secondary truncate mt-0.5">
                          {item.entry.customer || '—'} &bull; {item.availablePallets.length} Plts &bull; {item.totalUnits} Units &bull; {item.totalGrossKg.toLocaleString()} kg
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => toggleExpand(item.entry.id)}
                      className="px-2.5 py-1 rounded-lg border border-divider bg-surface-secondary/70 hover:bg-surface-secondary text-[11px] font-medium text-content-primary cursor-pointer shrink-0"
                    >
                      {selectedInInv > 0 ? `${selectedInInv}/${item.availablePallets.length} chosen` : `${item.availablePallets.length} Pallets`}
                    </button>
                  </div>

                  {/* Expandable Pallets Inside Invoice */}
                  {isExpanded && (
                    <div className="px-4 pb-3 pt-2 border-t border-divider/60 bg-surface-secondary/25 grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                      {item.availablePallets.map((plt) => {
                        const checked = selectedPalletIds.has(plt.id);
                        return (
                          <label
                            key={plt.id}
                            className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg border text-xs cursor-pointer transition-colors ${
                              checked
                                ? 'bg-brand-primary-soft/50 border-brand-primary/40 text-content-primary'
                                : 'bg-surface border-divider text-content-secondary hover:border-brand-primary/30'
                            }`}
                          >
                            <div className="flex items-center space-x-2 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleSinglePallet(plt.id)}
                                className="rounded border-divider text-brand-primary focus:ring-0 cursor-pointer shrink-0"
                              />
                              <span className="font-semibold text-content-primary truncate">PLT #{plt.palletNumber}</span>
                              {plt.model && (
                                <span className="text-[10px] text-content-muted truncate max-w-[95px]">
                                  {plt.model}
                                </span>
                              )}
                            </div>
                            <span className="text-[11px] font-medium text-content-secondary shrink-0 ml-2">
                              {plt.receivedBatteries || 0}u &bull; {plt.grossWeightKg || 0} kg
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-divider bg-surface flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          {hasActiveContainer ? (
            <label className="inline-flex items-center space-x-2 text-xs text-content-secondary cursor-pointer select-none">
              <input
                type="checkbox"
                checked={assignToActiveContainer}
                onChange={(e) => setAssignToActiveContainer(e.target.checked)}
                className="rounded border-divider text-brand-primary focus:ring-0 cursor-pointer"
              />
              <span>
                Auto-place selected pallets into <strong className="text-content-primary">{activeContainerLabel}</strong> (within 34p limit)
              </span>
            </label>
          ) : (
            <span className="text-xs text-content-secondary">
              Pallets load <strong>Unallocated</strong> — add containers manually to plan them.
            </span>
          )}

          <div className="flex items-center justify-end space-x-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-xl border border-divider bg-surface hover:bg-surface-secondary text-xs font-medium text-content-primary cursor-pointer whitespace-nowrap"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="confirm-pull-invoices-btn"
              disabled={totalSelectedCount === 0}
              onClick={handleConfirm}
              className="px-4 py-2 rounded-xl bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text text-xs font-bold shadow-sm inline-flex items-center space-x-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5 shrink-0" />
              <span>Add Selected ({totalSelectedCount} Pallet{totalSelectedCount === 1 ? '' : 's'})</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
