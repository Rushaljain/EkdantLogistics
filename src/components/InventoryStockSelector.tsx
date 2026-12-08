// Ekdant Logistics - Inventory Stock Selector (Sprint 6)
// Replaces raw file dropzone in Workspace with interactive customer/invoice search from active warehouse inventory

import React, { useState, useMemo, useEffect } from 'react';
import {
  Boxes,
  Search,
  ChevronDown,
  ChevronRight,
  ArrowRight,
  Plus
} from 'lucide-react';
import { CONTAINER_SPECS, type CFSLedgerEntry, type ExtractedShipmentJSON } from '../types/index.ts';
import { getCFSLedgerEntries, buildShipmentFromInventoryInvoices, hydrateInventoryFromSupabase } from '../utils/inventoryStore.ts';

interface InventoryStockSelectorProps {
  onSelectShipment: (shipment: ExtractedShipmentJSON) => void;
  onOpenInventory: () => void;
  onCancel?: () => void;
  isModal?: boolean;
}

export function InventoryStockSelector({
  onSelectShipment,
  onOpenInventory,
  onCancel,
  isModal = false
}: InventoryStockSelectorProps): React.JSX.Element {
  const [entries, setEntries] = useState<CFSLedgerEntry[]>(() => getCFSLedgerEntries());

  useEffect(() => {
    hydrateInventoryFromSupabase().then(() => {
      setEntries(getCFSLedgerEntries());
    });
  }, []);

  // Search & Filter State
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCustomer, setSelectedCustomer] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'READY' | 'PENDING'>('ALL');

  // Selected Invoices and Pallet IDs: Map<entryId, Set<palletId>>
  const [selectedInvoices, setSelectedInvoices] = useState<Map<string, Set<string>>>(new Map());
  const [expandedInvoiceIds, setExpandedInvoiceIds] = useState<Set<string>>(new Set());

  // Distinct Customers who have available inventory balance
  const customerList = useMemo(() => {
    const map = new Map<string, { pallets: number; batteries: number; count: number }>();
    entries.forEach((e) => {
      const cust = e.customer?.trim();
      if (!cust) return;
      if (e.balancePallets > 0 || e.balanceBatteries > 0) {
        const cur = map.get(cust) || { pallets: 0, batteries: 0, count: 0 };
        cur.pallets += e.balancePallets || 0;
        cur.batteries += e.balanceBatteries || 0;
        cur.count += 1;
        map.set(cust, cur);
      }
    });
    return Array.from(map.entries())
      .map(([name, stats]) => ({
        name,
        ...stats
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [entries]);

  // Filter available invoices
  const availableInvoices = useMemo(() => {
    return entries.filter((e) => {
      // Must have active balance or pending gate-in
      const hasBalance = e.balancePallets > 0 || e.balanceBatteries > 0 || (e.actualReceivedPallets || 0) < e.invoicedPallets;
      if (!hasBalance) return false;

      // Customer filter
      if (selectedCustomer !== 'ALL' && e.customer?.trim().toUpperCase() !== selectedCustomer.toUpperCase()) {
        return false;
      }

      // Status filter
      if (statusFilter === 'READY' && e.balancePallets <= 0) return false;
      if (statusFilter === 'PENDING' && (e.actualReceivedPallets || 0) >= e.invoicedPallets) return false;

      // Search query
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const match =
          (e.customer || '').toLowerCase().includes(q) ||
          (e.customInvoiceNo || '').toLowerCase().includes(q) ||
          (e.pod || '').toLowerCase().includes(q) ||
          (e.containerNo || '').toLowerCase().includes(q);
        if (!match) return false;
      }

      return true;
    });
  }, [entries, selectedCustomer, statusFilter, searchQuery]);

  // Toggle entire invoice selection (strictly IN_WAREHOUSE pallets with landed units > 0)
  const handleToggleInvoice = (entry: CFSLedgerEntry) => {
    const availableUnits = (entry.pallets || []).filter(
      (p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0
    );
    if (availableUnits.length === 0) return;

    setSelectedInvoices((prev) => {
      const next = new Map(prev);
      if (next.has(entry.id)) {
        next.delete(entry.id);
      } else {
        next.set(entry.id, new Set(availableUnits.map((p) => p.id)));
      }
      return next;
    });
  };

  // Toggle specific pallet within invoice
  const handleTogglePallet = (entryId: string, palletId: string) => {
    setSelectedInvoices((prev) => {
      const next = new Map(prev);
      const currentSet = next.get(entryId) ? new Set(next.get(entryId)) : new Set<string>();

      if (currentSet.has(palletId)) {
        currentSet.delete(palletId);
        if (currentSet.size === 0) {
          next.delete(entryId);
        } else {
          next.set(entryId, currentSet);
        }
      } else {
        currentSet.add(palletId);
        next.set(entryId, currentSet);
      }
      return next;
    });
  };

  // Compute selection totals
  const selectionSummary = useMemo(() => {
    let invoiceCount = selectedInvoices.size;
    let palletCount = 0;
    let batteryCount = 0;
    let grossKg = 0;

    selectedInvoices.forEach((palletIdSet, entryId) => {
      const entry = entries.find((e) => e.id === entryId);
      if (!entry) return;

      const units = (entry.pallets || []).filter(
        (p) => palletIdSet.has(p.id) && p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0
      );
      if (units.length > 0) {
        palletCount += units.length;
        units.forEach((u) => {
          batteryCount += u.receivedBatteries ?? u.invoicedBatteries ?? 0;
          grossKg += u.grossWeightKg || 0;
        });
      }
    });

    const gpSpecs = CONTAINER_SPECS['20GP'];
    const required20GP =
      Math.max(Math.ceil(palletCount / gpSpecs.maxPallets), Math.ceil(grossKg / gpSpecs.maxPayloadKg)) || 1;
    return {
      invoiceCount,
      palletCount,
      batteryCount,
      grossKg: Math.round(grossKg),
      required20GP
    };
  }, [selectedInvoices, entries]);

  // Execute 1-Click Load into Workspace
  const handleLoadSelected = () => {
    if (selectedInvoices.size === 0) return;

    const selections: { entry: CFSLedgerEntry; palletIds?: string[] }[] = [];
    selectedInvoices.forEach((palletIdSet, entryId) => {
      const entry = entries.find((e) => e.id === entryId);
      if (entry) {
        selections.push({
          entry,
          palletIds: Array.from(palletIdSet)
        });
      }
    });

    const unifiedShipment = buildShipmentFromInventoryInvoices(selections);
    onSelectShipment(unifiedShipment);
  };

  return (
    <div className={`flex flex-col h-full bg-app text-content-primary overflow-hidden ${isModal ? 'p-0' : 'p-4 sm:p-6'}`}>
      {/* HEADER BAR */}
      <div className="bg-surface border border-divider rounded-xl p-4 sm:p-5 shadow-xs shrink-0 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center space-x-3">
            <div className="w-9 h-9 rounded-xl bg-brand-primary/10 border border-brand-primary/30 flex items-center justify-center text-brand-primary">
              <Boxes className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-content-primary tracking-tight">
                Select Invoices from Warehouse Inventory
              </h2>
              <p className="text-xs text-content-secondary mt-0.5">
                Choose active floor stock to plan containers, DG declarations, and Bill of Lading
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <button
              onClick={onOpenInventory}
              className="px-3 py-1.5 rounded-lg bg-surface-secondary hover:bg-surface border border-divider text-xs font-semibold text-brand-primary flex items-center space-x-1.5 transition-colors cursor-pointer"
            >
              <span>+ Upload Invoice to Inventory (Stock-In)</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
            {onCancel && (
              <button
                onClick={onCancel}
                className="px-3 py-1.5 rounded-lg bg-surface hover:bg-surface-secondary border border-divider text-xs font-medium text-content-secondary cursor-pointer"
              >
                Close
              </button>
            )}
          </div>
        </div>

        {/* SEARCH & CUSTOMER FILTER ROW */}
        <div className="pt-2 border-t border-divider/60 flex flex-wrap items-center gap-3 text-xs">
          {/* Customer Dropdown */}
          <div className="flex items-center space-x-1.5">
            <label htmlFor="selector-customer" className="text-content-secondary font-medium shrink-0">
              Customer:
            </label>
            <select
              id="selector-customer"
              value={selectedCustomer}
              onChange={(e) => setSelectedCustomer(e.target.value)}
              className="px-3 py-1.5 bg-surface-secondary border border-divider rounded-lg font-semibold text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer text-xs max-w-xs truncate"
            >
              <option value="ALL">All Customers with Stock ({customerList.length})</option>
              {customerList.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name} ({c.pallets} Plt • {c.count} inv)
                </option>
              ))}
            </select>
          </div>

          {/* Search Box */}
          <div className="relative flex-1 min-w-[220px]">
            <Search className="w-3.5 h-3.5 text-content-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search customer, invoice no, port, container..."
              className="w-full pl-8 pr-3 py-1.5 bg-surface-secondary/50 border border-divider rounded-lg text-xs text-content-primary placeholder-content-muted focus:outline-none focus:border-brand-primary"
            />
          </div>

          {/* Status Filter Dropdown */}
          <div className="flex items-center space-x-1.5">
            <label htmlFor="selector-status" className="text-content-secondary font-medium shrink-0">
              Status:
            </label>
            <select
              id="selector-status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as any)}
              className="px-3 py-1.5 bg-surface-secondary border border-divider rounded-lg font-medium text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer text-xs"
            >
              <option value="ALL">All</option>
              <option value="READY">Ready in Warehouse</option>
              <option value="PENDING">Pending Gate-In</option>
            </select>
          </div>
        </div>
      </div>

      {/* AVAILABLE INVOICES LIST */}
      <div className="flex-1 overflow-y-auto mt-4 space-y-3 pb-24">
        {availableInvoices.length === 0 ? (
          <div className="text-center py-24 bg-surface border border-dashed border-divider rounded-xl p-8 space-y-3">
            <Boxes className="w-12 h-12 text-content-muted mx-auto opacity-50" />
            <div>
              <h3 className="text-sm font-semibold text-content-primary">No matching warehouse inventory</h3>
              <p className="text-xs text-content-secondary mt-1">
                {entries.length === 0
                  ? 'Your inventory is currently empty. Upload commercial invoices to stock the warehouse.'
                  : 'No active stock matches your filter or search query.'}
              </p>
            </div>
            <button
              onClick={onOpenInventory}
              className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-lg bg-brand-primary text-white text-xs font-semibold hover:bg-brand-primary-hover shadow-xs transition-colors cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Go to Inventory Hub to Upload New Invoice</span>
            </button>
          </div>
        ) : (
          availableInvoices.map((entry) => {
            const isSelected = selectedInvoices.has(entry.id);
            const isExpanded = expandedInvoiceIds.has(entry.id);
            const selectedPalletIds = selectedInvoices.get(entry.id) || new Set<string>();

            const availableUnits = (entry.pallets || []).filter((p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0);
            const isPendingGateIn = (entry.actualReceivedPallets || 0) < entry.invoicedPallets;

            return (
              <div
                key={entry.id}
                className={`bg-surface border rounded-xl overflow-hidden shadow-xs transition-all ${
                  isSelected
                    ? 'border-brand-primary ring-1 ring-brand-primary/50'
                    : 'border-divider hover:border-brand-primary/40'
                }`}
              >
                {/* Invoice Main Row */}
                <div className="p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-center space-x-3">
                    <input
                      type="checkbox"
                      disabled={availableUnits.length === 0 || !entry.finalInvoiceUploaded}
                      checked={isSelected}
                      onChange={() => {
                        if (!entry.finalInvoiceUploaded) return;
                        handleToggleInvoice(entry);
                      }}
                      title={
                        !entry.finalInvoiceUploaded
                          ? 'Upload Final Invoice in Warehouse Hub before dispatching'
                          : availableUnits.length === 0
                          ? 'No arrived floor pallets ready to dispatch'
                          : 'Select arrived floor pallets in this invoice'
                      }
                      className="w-4 h-4 rounded border-divider text-brand-primary focus:ring-brand-primary cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    />

                    <div>
                      <div className="flex items-center space-x-2">
                        <span className="font-mono text-sm font-bold text-brand-primary">
                          {entry.customInvoiceNo}
                        </span>
                        <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-indigo-50 text-indigo-700 font-semibold border border-indigo-200">
                          {entry.month}
                        </span>
                        <span className="text-xs font-semibold text-content-primary">
                          {entry.customer}
                        </span>
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-content-secondary font-mono">
                        <span>POD: <strong className="text-content-primary">{entry.pod || '-'}</strong></span>
                        <span>•</span>
                        <span>Invoiced: <strong className="text-content-primary">{entry.invoicedPallets} Plt</strong> ({entry.invoicedBatteries.toLocaleString()} Units)</span>
                        <span>•</span>
                        <span>Gross: <strong className="text-content-primary">{entry.invoicedGrossWeightKg.toLocaleString()} kg</strong></span>
                      </div>
                    </div>
                  </div>

                  {/* Right: Available Balance & Status */}
                  <div className="flex items-center space-x-3 shrink-0">
                    <div className="text-right font-mono text-xs">
                      <div className="text-[11px] text-content-secondary">Available Floor Balance:</div>
                      <div className="font-bold">
                        <span className="text-emerald-700 text-sm">{entry.balancePallets} Plt</span>
                        <span className="text-content-muted"> / </span>
                        <span className="text-indigo-700">{entry.balanceBatteries.toLocaleString()} Units</span>
                      </div>
                    </div>

                    <span
                      className={`px-2 py-1 rounded-lg text-[10px] font-bold font-mono uppercase tracking-wider border ${
                        !entry.finalInvoiceUploaded && entry.balancePallets > 0
                          ? 'bg-orange-100 text-orange-900 border-orange-300'
                          : entry.balancePallets > 0
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                          : isPendingGateIn
                          ? 'bg-amber-50 text-amber-800 border-amber-200'
                          : 'bg-slate-100 text-slate-700 border-slate-200'
                      }`}
                    >
                      {!entry.finalInvoiceUploaded && entry.balancePallets > 0
                        ? 'Final Invoice Req.'
                        : entry.balancePallets > 0
                        ? 'In Warehouse'
                        : 'Pending Gate-In'}
                    </span>

                    {/* Pallets Drawer Toggle */}
                    <button
                      onClick={() => {
                        setExpandedInvoiceIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(entry.id)) next.delete(entry.id);
                          else next.add(entry.id);
                          return next;
                        });
                      }}
                      className="p-1 rounded text-content-secondary hover:text-content-primary hover:bg-surface-secondary border border-divider cursor-pointer"
                      title={isExpanded ? 'Hide pallet breakdown' : 'View individual pallets'}
                    >
                      {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                {/* EXPANDABLE PALLET UNITS DRAWER */}
                {isExpanded && (
                  <div className="p-3 sm:p-4 bg-surface-secondary/40 border-t border-divider/60 space-y-2">
                    <div className="text-xs font-semibold text-content-secondary flex items-center justify-between">
                      <span>Pallet Breakdown ({entry.pallets?.length || 0} Total • {availableUnits.length} Ready on Floor):</span>
                      <span className="text-content-muted font-normal text-[11px]">Check/uncheck individual pallets to adjust selection</span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-4 2xl:grid-cols-6 gap-2.5 font-mono text-xs">
                      {(entry.pallets || []).map((p) => {
                        const isPalletSelected = isSelected && selectedPalletIds.has(p.id);
                        const isStuffed = p.status === 'STUFFED_DISPATCHED';
                        const isPending = p.status === 'PENDING_GATE_IN' || p.receiptStatus === 'NOT_RECEIVED' || (p.receivedBatteries ?? 0) <= 0;
                        const isPartial = !isPending && ((p.pendingUnits || 0) > 0 || p.receiptStatus === 'PARTIALLY_RECEIVED');
                        const displayUnits = p.receivedBatteries ?? 0;
                        const displayPalletNum = String(p.palletNumber || '').replace(/^PLT\s*#?/i, '').replace(/^#/, '');

                        return (
                          <div
                            key={p.id}
                            onClick={() => {
                              if (!isStuffed && !isPending) {
                                handleTogglePallet(entry.id, p.id);
                              }
                            }}
                            className={`p-2.5 rounded-lg border text-xs transition-all flex flex-col justify-between ${
                              isStuffed
                                ? 'bg-slate-100 text-content-muted border-slate-200 cursor-not-allowed opacity-60'
                                : isPending
                                ? 'bg-amber-50/40 text-amber-900 border-amber-200 cursor-not-allowed opacity-70'
                                : isPalletSelected
                                ? 'bg-brand-primary-soft border-brand-primary ring-1 ring-brand-primary cursor-pointer shadow-xs'
                                : 'bg-surface border-divider hover:border-brand-primary cursor-pointer'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-1.5 min-w-0">
                              <span className="font-bold text-brand-primary truncate text-[11px]" title={`PLT #${displayPalletNum}`}>
                                PLT #{displayPalletNum}
                              </span>
                              <span
                                className="text-[10px] px-1.5 py-0.5 rounded bg-surface-secondary border border-divider text-content-secondary font-medium truncate max-w-[85px] shrink-0"
                                title={p.model}
                              >
                                {p.model}
                              </span>
                            </div>
                            <div className="mt-2 pt-1.5 border-t border-divider/40 flex items-center justify-between text-[11px]">
                              <div className="flex items-center space-x-1 text-content-secondary">
                                <span>Qty:</span>
                                <strong className="text-content-primary font-bold">
                                  {isPending
                                    ? `0 / ${p.invoicedBatteries || 0} Units`
                                    : isPartial
                                    ? `${displayUnits} / ${p.invoicedBatteries || displayUnits} Units`
                                    : `${displayUnits} Units`}
                                </strong>
                              </div>
                              <div className="text-[10px] text-content-muted font-medium text-right">
                                {isStuffed ? 'Shipped' : isPending ? 'Pending' : `${p.grossWeightKg}kg`}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* BOTTOM DOCKED ACTION BAR */}
      {selectedInvoices.size > 0 && (
        <div className="fixed bottom-0 left-0 right-0 z-40 bg-surface border-t border-divider p-3 sm:p-4 shadow-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 animate-fade-in">
          <div className="flex items-center space-x-3 text-xs font-mono">
            <span className="px-2.5 py-1 rounded-md bg-brand-primary text-white font-bold">
              Selected: {selectionSummary.invoiceCount} Invoices • {selectionSummary.palletCount} Pallets
            </span>
            <span className="text-content-secondary">
              {selectionSummary.batteryCount.toLocaleString()} Units • {selectionSummary.grossKg.toLocaleString()} kg
            </span>
            <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 font-bold hidden md:inline">
              Requires {selectionSummary.required20GP} × 20' GP
            </span>
          </div>

          <div className="flex items-center space-x-2 text-xs">
            <button
              onClick={() => setSelectedInvoices(new Map())}
              className="px-3 py-1.5 rounded-lg bg-surface hover:bg-surface-secondary text-content-secondary border border-divider cursor-pointer"
            >
              Clear Selection
            </button>

            <button
              onClick={handleLoadSelected}
              className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold flex items-center space-x-1.5 cursor-pointer shadow-md transition-all"
            >
              <span>Load Selected Inventory into Dispatch Tool ({selectionSummary.palletCount} Pallets)</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
