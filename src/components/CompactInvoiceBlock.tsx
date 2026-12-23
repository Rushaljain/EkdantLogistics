// Ekdant Logistics - Redesigned Structured Invoice Table Row & Expandable Operational Details
// Follows reference layout: Collapsed (Top Half) & Expanded (Bottom Half)

import React, { useMemo, useState, useRef, useEffect } from 'react';
import {
  Lock,
  CheckCircle2,
  AlertTriangle,
  FileText,
  Plus,
  Trash2,
  Package,
  Search,
  Calendar,
  MoreVertical,
  Pencil,
  ArrowRight,
  Eye,
  MessageSquareText
} from 'lucide-react';
import { InvoiceNotesPanel } from './InvoiceNotesPanel.tsx';
import type {
  CFSLedgerEntry,
  InvoiceNoteEntry,
  PalletStockUnit,
  ShortfallRecord
} from '../types/index.ts';
import {
  toExactWeight,
  formatToDDMMYYYY,
  getSuppliedShortFillsForInvoice,
  isEntryReadyForDispatch,
  cleanPalletNumber,
  hasMissingPalletNumbers,
  getEntryInvoiceMonth
} from '../utils/inventoryStore.ts';

interface CompactInvoiceBlockProps {
  entry: CFSLedgerEntry;
  isExpanded: boolean;
  onToggleExpand: () => void;
  selectedPalletIds: Set<string>;
  onTogglePallet: (palletId: string, customer: string) => void;
  onSelectAllPallets: (palletIds: string[], customer: string) => void;
  onDeselectAllPallets: (palletIds: string[]) => void;
  onConfirmFullGateIn?: (entryId: string) => void;
  onLoadCheckedIntoWorkspace?: (pallets: PalletStockUnit[]) => void;
  onGenerateDgBl?: (entry: CFSLedgerEntry, pallets: PalletStockUnit[]) => void;
  onRecordShortFill: (entry: CFSLedgerEntry) => void;
  onDeleteInvoice?: (entry: CFSLedgerEntry) => void;
  onDeletePallet?: (entry: CFSLedgerEntry, pallet: PalletStockUnit) => void;
  onEditInward?: (entry: CFSLedgerEntry) => void;
  onLoadDispatchTool?: (entry: CFSLedgerEntry) => void;
  palletUnitMap?: Record<string, number>;
  onUpdatePalletUnits?: (palletId: string, count: number) => void;
  onUpdateInvoiceNotes?: (entry: CFSLedgerEntry, nextNotes: InvoiceNoteEntry[]) => void;
}

export function CompactInvoiceBlock({
  entry,
  isExpanded,
  onToggleExpand,
  selectedPalletIds,
  onTogglePallet,
  onSelectAllPallets,
  onDeselectAllPallets,
  onRecordShortFill,
  onDeleteInvoice,
  onEditInward,
  onLoadDispatchTool,
  palletUnitMap,
  onUpdatePalletUnits,
  onUpdateInvoiceNotes
}: CompactInvoiceBlockProps): React.JSX.Element {
  // Pallet search filter inside expanded pallet table
  const [palletSearchQuery, setPalletSearchQuery] = useState('');
  const [showActionMenu, setShowActionMenu] = useState(false);
  const actionButtonRef = useRef<HTMLButtonElement>(null);
  const [menuPosition, setMenuPosition] = useState<{ top: number; right: number } | null>(null);

  const toggleActionMenu = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!showActionMenu && actionButtonRef.current) {
      const rect = actionButtonRef.current.getBoundingClientRect();
      const menuHeight = 200;
      const opensUpward = rect.bottom + menuHeight > window.innerHeight;
      setMenuPosition({
        top: opensUpward ? Math.max(10, rect.top - menuHeight) : rect.bottom + 4,
        right: Math.max(12, window.innerWidth - rect.right),
      });
      setShowActionMenu(true);
    } else {
      setShowActionMenu(false);
    }
  };

  useEffect(() => {
    if (!showActionMenu) return;
    const handleClose = () => setShowActionMenu(false);
    window.addEventListener('scroll', handleClose, true);
    window.addEventListener('resize', handleClose);
    return () => {
      window.removeEventListener('scroll', handleClose, true);
      window.removeEventListener('resize', handleClose);
    };
  }, [showActionMenu]);

  // Pallet lists
  const allPallets = useMemo(() => entry.pallets || [], [entry.pallets]);
  const readyPallets = useMemo(
    () => allPallets.filter((p) => p.status === 'IN_WAREHOUSE' && (p.receivedBatteries || 0) > 0),
    [allPallets]
  );
  const readyPalletIds = useMemo(() => readyPallets.map((p) => p.id), [readyPallets]);

  // Selected state for this specific invoice
  const selectedThisInvoiceCount = useMemo(
    () => readyPalletIds.filter((id) => selectedPalletIds.has(id)).length,
    [readyPalletIds, selectedPalletIds]
  );
  const areAllReadySelected = readyPalletIds.length > 0 && readyPalletIds.every((id) => selectedPalletIds.has(id));
  const isPartiallySelected = selectedThisInvoiceCount > 0 && !areAllReadySelected;

  // Units Mode State: allows operator to specify custom units to dispatch per pallet
  const [unitsMode, setUnitsMode] = useState(false);
  const [localUnitCounts, setLocalUnitCounts] = useState<Record<string, number>>({});

  const customUnitCounts = palletUnitMap ?? localUnitCounts;

  const handleCustomUnitsChange = (palletId: string, val: number) => {
    setLocalUnitCounts((prev) => ({ ...prev, [palletId]: val }));
    onUpdatePalletUnits?.(palletId, val);
    if (!selectedPalletIds.has(palletId)) {
      onTogglePallet(palletId, entry.customer);
    }
  };

  const selectedTotalUnits = useMemo(() => {
    return readyPallets
      .filter((p) => selectedPalletIds.has(p.id))
      .reduce((sum, p) => {
        const maxU = p.receivedBatteries || p.invoicedBatteries || 0;
        const u = unitsMode && customUnitCounts[p.id] !== undefined ? customUnitCounts[p.id] : maxU;
        return sum + u;
      }, 0);
  }, [readyPallets, selectedPalletIds, unitsMode, customUnitCounts]);

  // Filtered pallets based on expanded search
  const filteredPallets = useMemo(() => {
    if (!palletSearchQuery.trim()) return allPallets;
    const q = palletSearchQuery.toLowerCase();
    return allPallets.filter(
      (p) =>
        String(p.palletNumber || '').toLowerCase().includes(q) ||
        String(p.model || '').toLowerCase().includes(q)
    );
  }, [allPallets, palletSearchQuery]);

  // Split pallets into two balanced side-by-side tables
  const halfIndex = Math.ceil(filteredPallets.length / 2);
  const leftTablePallets = filteredPallets.slice(0, halfIndex);
  const rightTablePallets = filteredPallets.slice(halfIndex);

  // Weights (exact decimals, zero Math.round)
  const exactGrossKg = toExactWeight(entry.actualGrossWeightKg ?? entry.invoicedGrossWeightKg);
  const exactNetKg =
    entry.actualNetWeightKg !== undefined || entry.invoicedNetWeightKg !== undefined
      ? toExactWeight(entry.actualNetWeightKg ?? entry.invoicedNetWeightKg)
      : undefined;

  // Shortfalls & Short-fills
  const shortfallsList: ShortfallRecord[] = entry.shortfalls || [];
  const hasOpenShortfall =
    shortfallsList.length > 0
      ? shortfallsList.some((s) => s.status !== 'CLEARED' && s.status !== 'FULFILLED' && (s.remainingShortfallUnits ?? s.shortfallUnits) > 0)
      : (entry.shortfallBatteries || 0) > 0 || (entry.shortfallPallets || 0) > 0;
  const suppliedShortFills = getSuppliedShortFillsForInvoice(entry);
  const isShortFillReconciled = suppliedShortFills.length > 0;
  const isFullyDispatched = entry.balancePallets === 0 && (entry.balanceBatteries === 0 || entry.balanceBatteries === undefined) && ((entry.actualStuffedPallets || 0) > 0 || (entry.actualStuffedBatteries || 0) > 0);

  // Formatted date fallbacks
  const cleanDateStr = (d?: string | null): string => {
    if (!d) return '';
    const s = String(d).trim();
    if (s === '-' || s === '—' || s === 'N/A' || s === 'null' || s === 'undefined' || s === '0' || s === 'false') return '';
    return s;
  };

  const invoiceDateStr = cleanDateStr(entry.invoiceDate) || cleanDateStr(entry.createdAt ? formatToDDMMYYYY(new Date(entry.createdAt)) : '') || '—';
  const gateInDateStr = cleanDateStr(entry.cartingInDate) || cleanDateStr(entry.truckReportingDate) || cleanDateStr(entry.lastPltRecdDate) || cleanDateStr(entry.createdAt ? formatToDDMMYYYY(new Date(entry.createdAt)) : '') || '—';
  const secondVehDateStr = cleanDateStr(entry.secondVehicleDate);

  // -------------------------------------------------------------------------
  // Carting Status & Stock Status Determination
  // -------------------------------------------------------------------------
  // 1. Carting Status: Fully Received | Partially Received | Not Received | Shortfall | Shortfill
  // 2. Stock Status: Ready to Dispatch | Not Ready to Dispatch | Dispatched
  // Rule: Fully Received, Shortfall, Shortfill -> Ready to Dispatch
  //       Not Received, Partially Received -> Not Ready to Dispatch
  //       Even if 1 pallet is partially received or not received -> Not Ready to Dispatch
  const { cartingStatus, stockStatus, awaitingFinalInvoice } = useMemo(() => {
    const readiness = isEntryReadyForDispatch(entry);
    const cStatus = readiness.cartingStatus;
    let sStatus: 'Ready to Dispatch' | 'Not Ready to Dispatch' | 'Dispatched' = 'Ready to Dispatch';

    if (isFullyDispatched) {
      sStatus = 'Dispatched';
    } else if (!readiness.ready) {
      sStatus = 'Not Ready to Dispatch';
    } else {
      sStatus = 'Ready to Dispatch';
    }

    const waitingFinal =
      !isFullyDispatched &&
      !entry.finalInvoiceUploaded;

    return { cartingStatus: cStatus, stockStatus: sStatus, awaitingFinalInvoice: waitingFinal };
  }, [entry, isFullyDispatched]);

  // Helper to render one side-by-side pallet table
  const renderPalletTable = (pallets: PalletStockUnit[]) => {
    if (pallets.length === 0) {
      return (
        <div className="p-8 text-center text-content-muted bg-surface-secondary/40 border border-divider/60 rounded-xl text-xs">
          No pallets match filter
        </div>
      );
    }
    return (
      <div className="bg-surface border border-divider/80 rounded-xl shadow-2xs overflow-hidden min-w-0">
        <div className="overflow-x-auto">
          <table className="w-full text-[11px] font-mono border-collapse select-text">
            <thead className="bg-surface-secondary/60 border-b border-divider text-[10px] font-semibold text-content-secondary select-none">
              <tr>
                <th className="px-2 py-2 w-8 text-center border-r border-divider/50"></th>
                <th className="px-2 py-2 text-left border-r border-divider/50 whitespace-nowrap">PLT No.</th>
                <th className="px-2 py-2 text-left border-r border-divider/50 whitespace-nowrap">Item / SKU</th>
                <th className="px-2 py-2 text-center border-r border-divider/50 whitespace-nowrap">Type</th>
                <th className="px-2 py-2 text-right border-r border-divider/50 whitespace-nowrap">Qty</th>
                <th className="px-2 py-2 text-right border-r border-divider/50 whitespace-nowrap">Gross (kg)</th>
                <th className="px-2 py-2 text-center whitespace-nowrap">Status</th>
              </tr>
            </thead>
          <tbody className="divide-y divide-divider/50 tabular-nums">
            {pallets.map((pallet) => {
              const isSelected = selectedPalletIds.has(pallet.id);
              const isStuffed = pallet.status === 'STUFFED_DISPATCHED';
              const isPending = pallet.status === 'PENDING_GATE_IN';
              const displayPalletNum = String(pallet.palletNumber || '').replace(/^PLT\s*#?/i, '').replace(/^#/, '');
              const exactPalletGrossKg = toExactWeight(pallet.grossWeightKg);
              const maxUnits = pallet.receivedBatteries || pallet.invoicedBatteries || 0;
              const currentUnits = unitsMode && customUnitCounts[pallet.id] !== undefined
                ? customUnitCounts[pallet.id]
                : maxUnits;
              const ratio = maxUnits > 0 ? currentUnits / maxUnits : 1;
              const displayGrossKg = unitsMode
                ? toExactWeight(exactPalletGrossKg * ratio)
                : exactPalletGrossKg;

              // Check if this pallet has linked shortfills (received shortfill from another invoice)
              const cleanDispPlt = cleanPalletNumber(displayPalletNum).toUpperCase();
              const cleanRawPlt = cleanPalletNumber(pallet.palletNumber).toUpperCase();
              const matchingShortfall = (entry.shortfalls || []).find((sf) => {
                const sfClean = cleanPalletNumber(sf.palletNumber).toUpperCase();
                return sfClean === cleanDispPlt || sfClean === cleanRawPlt;
              });
              const linkedFills = matchingShortfall?.linkedShortFills || [];
              const hasAttachedShortFill = linkedFills.length > 0;
              const shortfillUnitsTotal = linkedFills.reduce((s, l) => s + (l.unitsFilled || 0), 0);
              const shortfillWeightTotal = toExactWeight(linkedFills.reduce((s, l) => s + (l.grossWeightKg || 0), 0));
              const shortfillSources = linkedFills.map((l) => `#${l.shortFillInvoiceNo}`).join(', ');

              // Check if this pallet is a shortfill supplier (supplies units to a prior shortfall)
              const supplierLink = (suppliedShortFills || []).find((sfl) => {
                const sflClean = cleanPalletNumber(sfl.arrivedPalletNumber || sfl.palletNumber).toUpperCase();
                return sflClean === cleanDispPlt || sflClean === cleanRawPlt;
              });

              // Determine Pallet Type: "Shortfall" | "Shortfill" | "Partial" | "Pending" | "Full"
              const isShortfillType = hasAttachedShortFill || Boolean(supplierLink);
              const recBat = pallet.receivedBatteries || 0;
              const isExplicitShortfallRow = pallet.receiptStatus === 'SHORTFALL' || Boolean(matchingShortfall);
              const isPartialType =
                pallet.receiptStatus === 'PARTIALLY_RECEIVED' ||
                (!isExplicitShortfallRow && recBat > 0 && ((pallet.pendingUnits || 0) > 0 || (pallet.invoicedBatteries || 0) > recBat));
              const isPendingType = (pallet.receiptStatus === 'NOT_RECEIVED' || pallet.status === 'PENDING_GATE_IN') && recBat === 0 && pallet.receiptStatus !== 'SHORTFALL';
              const hasExplicitShortfall = (pallet.receiptStatus === 'SHORTFALL' && recBat === 0) || Boolean(
                matchingShortfall && (matchingShortfall.shortfallUnits > 0 || matchingShortfall.remainingShortfallUnits > 0) && recBat === 0
              );

              const palletType: 'Full' | 'Shortfall' | 'Shortfill' | 'Partial' | 'Pending' = isShortfillType
                ? 'Shortfill'
                : isPartialType
                ? 'Partial'
                : hasExplicitShortfall
                ? 'Shortfall'
                : isPendingType
                ? 'Pending'
                : 'Full';

              return (
                <tr
                  key={pallet.id}
                  onClick={() => {
                    if (!isStuffed && !isPending && entry.finalInvoiceUploaded) {
                      onTogglePallet(pallet.id, entry.customer);
                    }
                  }}
                  className={`transition-colors select-none ${
                    isStuffed
                      ? 'bg-slate-50/70 text-content-muted cursor-not-allowed'
                      : isPending || !entry.finalInvoiceUploaded
                      ? 'bg-amber-50/30 text-amber-900 cursor-not-allowed'
                      : isSelected
                      ? 'bg-brand-primary-soft/70 hover:bg-brand-primary-soft cursor-pointer'
                      : 'hover:bg-slate-50/80 cursor-pointer'
                  }`}
                >
                  {/* Checkbox */}
                  <td className="px-2 py-2 text-center border-r border-divider/50" onClick={(e) => e.stopPropagation()}>
                    {!isStuffed && !isPending ? (
                      <input
                        type="checkbox"
                        disabled={!entry.finalInvoiceUploaded}
                        checked={isSelected}
                        onChange={() => {
                          if (entry.finalInvoiceUploaded) onTogglePallet(pallet.id, entry.customer);
                        }}
                        title={!entry.finalInvoiceUploaded ? 'Upload Final Invoice before dispatching' : undefined}
                        className="rounded border-divider text-brand-primary focus:ring-brand-primary cursor-pointer w-3.5 h-3.5 disabled:opacity-40 disabled:cursor-not-allowed"
                      />
                    ) : (
                      <span className="text-content-muted text-[10px]">—</span>
                    )}
                  </td>

                  {/* PLT No. */}
                  <td className="px-2 py-2 font-bold text-brand-primary border-r border-divider/50 whitespace-nowrap">
                    <div className="flex flex-col">
                      <span>PLT #{displayPalletNum}</span>
                      {pallet.isFloorStock && (
                        <span
                          className="inline-flex items-center px-1.5 py-0.2 rounded text-[9px] font-bold bg-amber-100 text-amber-800 border border-amber-300 mt-0.5 w-fit font-mono tracking-tight"
                          title={`Floor Stock: Loose units from parent pallet PLT #${pallet.parentPalletNumber || pallet.palletNumber}`}
                        >
                          FLOOR STOCK (EX-PLT #{pallet.parentPalletNumber || pallet.palletNumber})
                        </span>
                      )}
                      {hasAttachedShortFill && (
                        <span
                          className="inline-flex items-center px-1.5 py-0.2 rounded text-[9px] font-bold bg-purple-100 text-purple-800 border border-purple-200 mt-0.5 w-fit font-mono tracking-tight"
                          title={`Shortfill recovered: +${shortfillUnitsTotal} Units via Inward ${shortfillSources}`}
                        >
                          SHORTFILL ATTACHED
                        </span>
                      )}
                      {supplierLink && (
                        <span
                          className="inline-flex items-center px-1.5 py-0.2 rounded text-[9px] font-bold bg-blue-100 text-blue-800 border border-blue-200 mt-0.5 w-fit font-mono tracking-tight"
                          title={`Shortfill Supplier: Fulfills ${supplierLink.unitsFilled} Units for Inward #${supplierLink.priorShortfallInvoiceNo} (Target PLT #${supplierLink.palletNumber})`}
                        >
                          FOR INV #{supplierLink.priorShortfallInvoiceNo}
                        </span>
                      )}
                    </div>
                  </td>

                  {/* Item / SKU */}
                  <td
                    className="px-2 py-2 font-mono text-[11px] text-content-primary border-r border-divider/50 max-w-[110px] truncate"
                    title={pallet.model}
                  >
                    {pallet.model || 'GENERIC'}
                  </td>

                  {/* Type: Full / Shortfall / Shortfill */}
                  <td className="px-2 py-2 text-center border-r border-divider/50 whitespace-nowrap">
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold font-mono uppercase tracking-wider ${
                        palletType === 'Shortfill'
                          ? 'bg-purple-100 text-purple-800 border border-purple-200'
                          : palletType === 'Shortfall'
                          ? 'bg-amber-100 text-amber-800 border border-amber-300'
                          : palletType === 'Partial'
                          ? 'bg-indigo-100 text-indigo-800 border border-indigo-300'
                          : palletType === 'Pending'
                          ? 'bg-slate-100 text-slate-800 border border-slate-300'
                          : 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                      }`}
                      title={
                        palletType === 'Shortfill'
                          ? hasAttachedShortFill
                            ? `Shortfill Attached (+${shortfillUnitsTotal} u via ${shortfillSources})`
                            : `Shortfill Supplier (Supplies #${supplierLink?.priorShortfallInvoiceNo})`
                          : palletType === 'Shortfall'
                          ? `Shortfall recorded: missing ${matchingShortfall?.remainingShortfallUnits ?? matchingShortfall?.shortfallUnits} units`
                          : palletType === 'Partial'
                          ? `Partially Received: ${pallet.receivedBatteries} units landed, ${pallet.pendingUnits || 0} units pending in future deliveries`
                          : palletType === 'Pending'
                          ? `Not Received Yet: Pallet arriving in future delivery`
                          : 'Full Physical Inward Received'
                      }
                    >
                      {palletType}
                    </span>
                    {palletType === 'Partial' && pallet.partialReceipts && pallet.partialReceipts.length > 0 && (
                      <div className="text-[9px] text-indigo-700 font-mono mt-0.5 leading-tight" title={pallet.partialReceipts.map((r) => `${r.arrivalDate}: +${r.unitsReceived}u`).join(', ')}>
                        {pallet.partialReceipts.map((r) => r.arrivalDate).join(', ')}
                      </div>
                    )}
                  </td>

                  {/* Qty (u) */}
                  <td className="px-2 py-2 text-right font-bold text-content-primary border-r border-divider/50 whitespace-nowrap">
                    {unitsMode && !isStuffed && !isPending ? (
                      <div className="flex items-center justify-end space-x-1" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="number"
                          min={1}
                          max={maxUnits}
                          value={currentUnits}
                          onChange={(e) => {
                            const parsed = parseInt(e.target.value, 10);
                            const val = isNaN(parsed) ? 1 : Math.max(1, Math.min(maxUnits, parsed));
                            handleCustomUnitsChange(pallet.id, val);
                          }}
                          className="w-14 px-1 py-0.5 text-right font-mono font-bold text-xs bg-surface border border-purple-300 rounded focus:outline-none focus:ring-1 focus:ring-purple-500 text-purple-900 shadow-2xs"
                          title={`Available on floor: ${maxUnits} units`}
                        />
                        <span className="text-[10px] text-content-muted font-normal">/ {maxUnits} Units</span>
                      </div>
                    ) : (
                      <div className="flex flex-col items-end">
                        {isPendingType ? (
                          <span className="text-amber-800">
                            0 / {pallet.invoicedBatteries || pallet.pendingUnits || 0} Units
                          </span>
                        ) : isPartialType ? (
                          <>
                            <span>{recBat} / {pallet.invoicedBatteries || recBat} Units</span>
                            <span className="text-[10px] text-indigo-700 font-semibold font-mono">
                              ({pallet.pendingUnits || Math.max(0, (pallet.invoicedBatteries || 0) - recBat)} u pending)
                            </span>
                          </>
                        ) : isExplicitShortfallRow && (pallet.invoicedBatteries || 0) > recBat ? (
                          <>
                            <span>{recBat} / {pallet.invoicedBatteries} Units</span>
                            {!hasAttachedShortFill && (
                              <span className="text-[10px] text-amber-800 font-semibold font-mono">
                                ({matchingShortfall ? (matchingShortfall.remainingShortfallUnits ?? matchingShortfall.shortfallUnits) : Math.max(0, (pallet.invoicedBatteries || 0) - recBat)} u shortfall)
                              </span>
                            )}
                          </>
                        ) : (
                          <span>{pallet.receivedBatteries ?? pallet.invoicedBatteries ?? 0} Units</span>
                        )}
                        {hasAttachedShortFill && (
                          <span
                            className="text-[10px] text-purple-700 font-semibold font-mono"
                            title={`Includes +${shortfillUnitsTotal} units${shortfillWeightTotal > 0 ? ` (+${shortfillWeightTotal} kg)` : ''} recovered from ${shortfillSources}`}
                          >
                            (+{shortfillUnitsTotal} u{shortfillWeightTotal > 0 ? ` / ${shortfillWeightTotal} kg` : ''} via {shortfillSources})
                          </span>
                        )}
                        {supplierLink && (
                          <span
                            className="text-[10px] text-blue-700 font-semibold font-mono"
                            title={`Earmarked to fulfill Inv #${supplierLink.priorShortfallInvoiceNo}`}
                          >
                            (Supplies #{supplierLink.priorShortfallInvoiceNo})
                          </span>
                        )}
                      </div>
                    )}
                  </td>

                  {/* Gross Weight (kg) */}
                  <td className="px-2 py-2 text-right font-mono text-content-secondary border-r border-divider/50 whitespace-nowrap">
                    {displayGrossKg.toLocaleString(undefined, {
                      minimumFractionDigits: 1,
                      maximumFractionDigits: 3
                    })}{' '}
                    kg
                  </td>

                  {/* Status Badge */}
                  <td className="px-2 py-2 text-center whitespace-nowrap">
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold font-mono uppercase tracking-wider ${
                        isStuffed
                          ? 'bg-slate-100 text-slate-600 border border-slate-200'
                          : isPending
                          ? 'bg-amber-50 text-amber-700 border border-amber-200'
                          : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      }`}
                    >
                      {isStuffed ? 'SHIPPED' : isPending ? 'PENDING' : 'READY'}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
          </table>
        </div>
      </div>
    );
  };

  return (
    <tbody id={`invoice-row-${entry.customInvoiceNo}`} className="border-b border-divider font-sans">
      {/* =========================================================================
          1. COLLAPSED INVOICE ROW (Reference Image Top Half)
          ========================================================================= */}
      <tr
        onClick={onToggleExpand}
        className={`transition-colors select-none cursor-pointer ${
          areAllReadySelected || isPartiallySelected
            ? 'bg-brand-primary-soft/40 hover:bg-brand-primary-soft/60 border-b border-divider'
            : isExpanded
            ? 'bg-indigo-50/25 border-b border-divider'
            : 'hover:bg-slate-50/70'
        }`}
      >
        {/* Col 0: Invoice Selection Checkbox */}
        <td
          className="p-3 w-10 text-center border-r border-divider/50"
          onClick={(e) => e.stopPropagation()}
        >
          {readyPalletIds.length > 0 ? (
            <div className="flex flex-col items-center justify-center">
              <input
                type="checkbox"
                disabled={!entry.finalInvoiceUploaded}
                checked={areAllReadySelected}
                ref={(el) => {
                  if (el) el.indeterminate = isPartiallySelected;
                }}
                onChange={() => {
                  if (!entry.finalInvoiceUploaded) return;
                  if (areAllReadySelected) {
                    onDeselectAllPallets(readyPalletIds);
                  } else {
                    onSelectAllPallets(readyPalletIds, entry.customer);
                  }
                }}
                className="rounded border-divider text-brand-primary focus:ring-brand-primary cursor-pointer w-3.5 h-3.5 disabled:opacity-40 disabled:cursor-not-allowed"
                title={
                  !entry.finalInvoiceUploaded
                    ? `Upload Final Invoice for #${entry.customInvoiceNo} before dispatching`
                    : areAllReadySelected
                    ? `Deselect all ${readyPalletIds.length} ready pallets in #${entry.customInvoiceNo}`
                    : `Select ${readyPalletIds.length} ready pallets in #${entry.customInvoiceNo} for Dispatch`
                }
              />
              {isPartiallySelected && (
                <span className="text-[9px] font-mono font-bold text-brand-primary mt-0.5 leading-none">
                  {selectedThisInvoiceCount}/{readyPalletIds.length}
                </span>
              )}
            </div>
          ) : (
            <span className="text-content-muted text-[10px]" title="No ready floor pallets available to dispatch">
              —
            </span>
          )}
        </td>

        {/* Col 1: Invoice Number & Month Badge */}
        <td className="p-3 border-r border-divider/50 whitespace-nowrap">
          <div className="flex items-center space-x-2">
            <span
              className="font-mono text-xs font-bold text-brand-primary hover:underline"
              title="Click anywhere on row to expand/collapse"
            >
              #{entry.customInvoiceNo}
            </span>
            <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold border border-slate-200">
              {getEntryInvoiceMonth(entry)}
            </span>
            {entry.invoiceNotes && entry.invoiceNotes.length > 0 && (
              <span
                data-testid={`row-notes-badge-${entry.customInvoiceNo}`}
                className="inline-flex items-center space-x-1 px-1.5 py-0.5 rounded bg-brand-primary-soft text-brand-primary border border-brand-primary/20 text-[10px] font-semibold"
                title={entry.invoiceNotes.map((n) => `${n.author} - ${n.message}`).join('\n')}
              >
                <MessageSquareText className="w-3 h-3" />
                <span>{entry.invoiceNotes.length}</span>
              </span>
            )}
          </div>
        </td>

        {/* Col 3: Product / Description */}
        <td className="p-3 border-r border-divider/50 whitespace-nowrap min-w-[220px]">
          <span
            className="font-semibold text-content-primary text-xs truncate block max-w-[280px]"
            title={entry.customer}
          >
            {entry.customer}
          </span>
        </td>

        {/* Col 4: Port of Discharge (POD) */}
        <td className="p-3 border-r border-divider/50 whitespace-nowrap text-xs text-content-secondary">
          {entry.pod || '—'}
        </td>

        {/* Col 5: Invoice Date */}
        <td className="p-3 border-r border-divider/50 whitespace-nowrap text-xs font-mono text-content-secondary">
          {invoiceDateStr}
        </td>

        {/* Col 6: Carting / Gate-In */}
        <td className="p-3 border-r border-divider/50 whitespace-nowrap text-xs font-mono text-content-secondary">
          <div>{gateInDateStr}</div>
          {secondVehDateStr && secondVehDateStr !== gateInDateStr && (
            <div className="text-[10px] text-indigo-600 font-semibold mt-0.5" title={`Second Vehicle Arrival Date: ${secondVehDateStr}`}>
              Part 2: {secondVehDateStr}
            </div>
          )}
        </td>

        {/* Col 7: Ageing */}
        <td className="p-3 border-r border-divider/50 whitespace-nowrap">
          <span className="font-mono font-bold text-[11px] bg-slate-100 text-slate-700 px-2 py-0.5 rounded border border-slate-200">
            {entry.daysInCFS ?? 0}d
          </span>
        </td>

        {/* Col 7: Carting Status */}
        <td className="p-3 border-r border-divider/50 text-center whitespace-nowrap min-w-[135px]">
          <div className="inline-flex flex-col items-center gap-1">
            {cartingStatus === 'Fully Received' && (
              <span className="inline-flex items-center justify-center px-2.5 py-1 rounded-lg text-xs font-semibold bg-emerald-200 border border-emerald-400 text-emerald-950 select-none shadow-2xs">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-700 mr-1.5" />
                <span>Fully Received</span>
              </span>
            )}
            {cartingStatus === 'Partially Received' && (
              <span className="inline-flex items-center justify-center px-2.5 py-1 rounded-lg text-xs font-semibold bg-orange-200 border border-orange-400 text-orange-950 select-none shadow-2xs">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-orange-700 mr-1.5" />
                <span>Partially Received</span>
              </span>
            )}
            {cartingStatus === 'Not Received' && (
              <span className="inline-flex items-center justify-center px-2.5 py-1 rounded-lg text-xs font-semibold bg-red-200 border border-red-400 text-red-950 select-none shadow-2xs">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-red-700 mr-1.5" />
                <span>Not Received</span>
              </span>
            )}
            {cartingStatus === 'Shortfall' && (
              <span className="inline-flex items-center justify-center px-2.5 py-1 rounded-lg text-xs font-semibold bg-yellow-200 border border-yellow-400 text-yellow-950 select-none shadow-2xs">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-yellow-700 mr-1.5" />
                <span>Shortfall</span>
              </span>
            )}
            {cartingStatus === 'Shortfill' && (
              <span className="inline-flex items-center justify-center px-2.5 py-1 rounded-lg text-xs font-semibold bg-blue-200 border border-blue-400 text-blue-950 select-none shadow-2xs">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-blue-700 mr-1.5" />
                <span>Shortfill</span>
              </span>
            )}
            {hasMissingPalletNumbers(entry) && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onEditInward?.(entry);
                }}
                className="text-[10px] font-bold text-rose-700 hover:text-rose-900 bg-rose-50 border border-rose-200 px-2 py-0.5 rounded underline cursor-pointer"
                title="Pallet number is missing — click to open Edit Inward and update"
              >
                Missing Pallet No.
              </button>
            )}
          </div>
        </td>

        {/* Col 8: Stock Status */}
        <td className="p-3 border-r border-divider/50 text-center whitespace-nowrap min-w-[145px]">
          {stockStatus === 'Ready to Dispatch' && (
            <span className="inline-flex items-center justify-center px-2.5 py-1 rounded-lg text-xs font-semibold bg-emerald-200 border border-emerald-400 text-emerald-950 select-none shadow-2xs">
              <CheckCircle2 className="w-3.5 h-3.5 mr-1 text-emerald-800" />
              <span>Ready to Dispatch</span>
            </span>
          )}
          {stockStatus === 'Not Ready to Dispatch' && (
            <div className="inline-flex flex-col items-center gap-0.5">
              <span className="inline-flex items-center justify-center px-2.5 py-1 rounded-lg text-xs font-semibold bg-orange-200 border border-orange-400 text-orange-950 select-none shadow-2xs">
                <Lock className="w-3.5 h-3.5 mr-1 text-orange-800" />
                <span>Not Ready to Dispatch</span>
              </span>
              {awaitingFinalInvoice && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onEditInward?.(entry);
                  }}
                  className="text-[10px] font-semibold text-amber-800 hover:text-amber-950 underline cursor-pointer"
                  title="Click to open Edit Inward and upload Final Invoice"
                >
                  Awaiting Final Invoice
                </button>
              )}
            </div>
          )}
          {stockStatus === 'Dispatched' && (
            <span className="inline-flex items-center justify-center px-2.5 py-1 rounded-lg text-xs font-semibold bg-slate-200 border border-slate-300 text-slate-800 select-none shadow-2xs">
              <span>Dispatched</span>
            </span>
          )}
        </td>

        {/* Col 9: Action Menu (⋮) */}
        <td
          className="p-3 text-center w-10 cursor-default"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            ref={actionButtonRef}
            type="button"
            onClick={toggleActionMenu}
            className="p-1 rounded text-content-muted hover:text-content-primary hover:bg-surface-secondary transition-colors cursor-pointer"
            title="Invoice Actions"
          >
            <MoreVertical className="w-4 h-4" />
          </button>

          {showActionMenu && menuPosition && (
            <>
              <div
                className="fixed inset-0 z-40"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowActionMenu(false);
                }}
              />
              <div
                style={{
                  top: `${menuPosition.top}px`,
                  right: `${menuPosition.right}px`
                }}
                className="fixed w-44 bg-surface border border-divider rounded-xl shadow-2xl py-1 z-50 text-left text-xs font-sans animate-in fade-in zoom-in-95 duration-100"
                onClick={(e) => e.stopPropagation()}
              >
                {onEditInward && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowActionMenu(false);
                      onEditInward(entry);
                    }}
                    className="w-full px-3 py-2 hover:bg-surface-secondary text-content-primary flex items-center space-x-2 text-xs transition-colors cursor-pointer"
                  >
                    {isFullyDispatched ? (
                      <>
                        <Eye className="w-3.5 h-3.5 text-content-secondary" />
                        <span>View Inward</span>
                      </>
                    ) : (
                      <>
                        <Pencil className="w-3.5 h-3.5 text-brand-primary" />
                        <span>Edit Inward</span>
                      </>
                    )}
                  </button>
                )}
                {onLoadDispatchTool && (entry.balancePallets || 0) > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowActionMenu(false);
                      onLoadDispatchTool(entry);
                    }}
                    className="w-full px-3 py-2 hover:bg-surface-secondary text-brand-primary flex items-center space-x-2 text-xs transition-colors cursor-pointer"
                  >
                    <ArrowRight className="w-3.5 h-3.5 text-brand-primary" />
                    <span>Dispatch Tool</span>
                  </button>
                )}
                {hasOpenShortfall && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowActionMenu(false);
                      onRecordShortFill(entry);
                    }}
                    className="w-full px-3 py-2 hover:bg-amber-50 text-amber-800 flex items-center space-x-2 text-xs transition-colors cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5 text-amber-600" />
                    <span>Record Short Fill</span>
                  </button>
                )}
                {onDeleteInvoice && (
                  <button
                    type="button"
                    data-testid="delete-invoice-btn"
                    onClick={() => {
                      setShowActionMenu(false);
                      onDeleteInvoice(entry);
                    }}
                    className="w-full px-3 py-2 hover:bg-rose-50 text-rose-700 flex items-center space-x-2 text-xs transition-colors cursor-pointer border-t border-divider/60"
                  >
                    <Trash2 className="w-3.5 h-3.5 text-rose-600" />
                    <span>Delete Invoice</span>
                  </button>
                )}
              </div>
            </>
          )}
        </td>
      </tr>

      {/* =========================================================================
          2. EXPANDED OPERATIONAL DETAILS (Reference Image Bottom Half)
          ========================================================================= */}
      {isExpanded && (
        <tr className="bg-surface">
          <td colSpan={10} className="p-4 sm:p-5 border-t border-divider space-y-4">
            {/* A. SUMMARY METRICS & TOP-RIGHT INVOICE NOTES */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
              <div className="lg:col-span-8 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
              {/* 1. Invoiced */}
              <div className="bg-slate-50/70 border border-slate-200/80 rounded-xl p-3 flex flex-col justify-between">
                <span className="text-xs font-semibold text-content-secondary">Invoiced</span>
                <div className="mt-1">
                  <span className="text-sm font-bold text-content-primary">
                    {entry.invoicedPallets} Plt{' '}
                    <span className="font-normal text-xs text-content-muted">
                      ({entry.invoicedBatteries.toLocaleString()} Units)
                    </span>
                  </span>
                </div>
              </div>

              {/* 2. Actual Received */}
              <div className="bg-emerald-50/60 border border-emerald-200/80 rounded-xl p-3 flex flex-col justify-between">
                <span className="text-xs font-semibold text-emerald-900">Actual Received</span>
                <div className="mt-1">
                  <span className="text-sm font-bold text-emerald-700">
                    {entry.actualReceivedPallets} Plt{' '}
                    <span className="font-normal text-xs text-emerald-600">
                      ({(entry.actualReceivedBatteries || 0).toLocaleString()} Units)
                    </span>
                  </span>
                </div>
              </div>

              {/* 3. Shortfall */}
              <div className="bg-rose-50/60 border border-rose-200/80 rounded-xl p-3 flex flex-col justify-between">
                <span className="text-xs font-semibold text-rose-900">Shortfall</span>
                <div className="mt-1">
                  <span className="text-sm font-bold text-rose-600">
                    {entry.shortfallPallets || 0} Plt / {entry.shortfallBatteries || 0} Units
                  </span>
                </div>
              </div>

              {/* 4. Floor Balance & Exact WT */}
              <div className="bg-indigo-50/50 border border-indigo-200/80 rounded-xl p-3 flex flex-col justify-between">
                <span className="text-xs font-semibold text-indigo-900">Floor Balance &amp; Exact WT</span>
                <div className="mt-1">
                  <div className="text-sm font-bold text-brand-primary">
                    {entry.balancePallets} Plt{' '}
                    <span className="font-normal text-xs text-indigo-600">
                      ({(entry.balanceBatteries || 0).toLocaleString()} Units)
                    </span>
                  </div>
                  <div className="text-[10px] font-mono text-content-secondary mt-0.5">
                    GW: {exactGrossKg.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 3 })} kg
                    {exactNetKg !== undefined &&
                      ` | NW: ${exactNetKg.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 3 })} kg`}
                  </div>
                </div>
              </div>

              {/* 5. Shipment Metadata (Compact 2x2 grid) */}
              <div className="bg-surface border border-divider rounded-xl p-3 text-xs font-mono flex flex-col justify-between">
                <div className="grid grid-cols-2 gap-x-2 gap-y-1.5 text-[11px]">
                  <div className="flex items-center space-x-1.5 truncate">
                    <Package className="w-3.5 h-3.5 text-content-muted shrink-0" />
                    <span className="text-content-muted">Container:</span>
                    <strong className="text-content-primary truncate">{entry.containerNo || '—'}</strong>
                  </div>
                  <div className="flex items-center space-x-1.5 truncate">
                    <Calendar className="w-3.5 h-3.5 text-content-muted shrink-0" />
                    <span className="text-content-muted">Stuffing:</span>
                    <span className="text-content-primary truncate">{entry.stuffingDate || '—'}</span>
                  </div>
                  <div className="flex items-center space-x-1.5 truncate">
                    <Lock className="w-3.5 h-3.5 text-content-muted shrink-0" />
                    <span className="text-content-muted">Seal No.:</span>
                    <span className="text-content-primary truncate">{entry.sealNo || '—'}</span>
                  </div>
                  <div className="flex items-center space-x-1.5 truncate">
                    <FileText className="w-3.5 h-3.5 text-content-muted shrink-0" />
                    <span className="text-content-muted">SB No.:</span>
                    <span className="text-content-primary truncate">{entry.shippingBillNo || '—'}</span>
                  </div>
                </div>
              </div>
              </div>

              {/* 6. Top-Right Synced Invoice Notes Trail */}
              <div className="lg:col-span-4">
                <InvoiceNotesPanel
                  notes={entry.invoiceNotes || []}
                  onChange={(nextNotes) => onUpdateInvoiceNotes?.(entry, nextNotes)}
                  readOnly={!onUpdateInvoiceNotes}
                  compact
                  testIdPrefix={`wh-${entry.customInvoiceNo}-`}
                />
              </div>
            </div>

            {/* B. SHORTFALL & SHORT-FILL TRACEABILITY STRIP */}
            {(shortfallsList.length > 0 || isShortFillReconciled) && (
              <div className="bg-amber-50/50 border border-amber-200/80 rounded-xl p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="flex items-center space-x-1.5 font-bold text-amber-900">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                    <span>Shortfall &amp; Short-Fill Traceability</span>
                  </div>

                  {shortfallsList.length > 0 ? (
                    shortfallsList.map((sf) => (
                      <div key={sf.id} className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-bold text-brand-primary">
                          PLT #{sf.palletNumber}
                        </span>
                        <span className="text-content-secondary">
                          Billed: <strong className="text-content-primary">{sf.billedUnits} Units</strong> • Short:{' '}
                          <strong className="text-rose-600">{sf.shortfallUnits} Units</strong> • Remaining:{' '}
                          <strong className="text-amber-700">{sf.remainingShortfallUnits} Units</strong>
                        </span>
                        <span className="text-content-muted text-[11px]">
                          ({sf.openedDate} - {sf.openedMonth})
                        </span>
                      </div>
                    ))
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-content-secondary">
                        Total Shortfall: <strong className="text-rose-600">{entry.shortfallBatteries} Units</strong>
                      </span>
                    </div>
                  )}

                  {/* Reconciled Short Fill Link (if this invoice filled a prior invoice) */}
                  {(suppliedShortFills || []).map((link, idx) => (
                    <div
                      key={idx}
                      className="px-2 py-0.5 rounded bg-blue-50 border border-blue-200 text-blue-900 text-xs flex items-center space-x-1.5"
                    >
                      <CheckCircle2 className="w-3 h-3 text-blue-600 shrink-0" />
                      <span>
                        Fulfills <strong>{link.unitsFilled} Units</strong> on Inv <strong>#{link.priorShortfallInvoiceNo}</strong>
                        {(link.filledDate || link.date) && (
                          <span className="text-blue-700 ml-1">({link.filledDate || link.date})</span>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* C. PALLET INVENTORY SECTION (Header + 2 Side-by-Side Tables) */}
            <div className="space-y-3">
              {/* Header Bar */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2 text-xs font-bold text-content-primary">
                  <Package className="w-4 h-4 text-brand-primary" />
                  <span>
                    Pallet Units ({allPallets.length} Total • {readyPallets.length} Ready in Warehouse)
                  </span>

                  {/* Units Mode Toggle Switch */}
                  <div
                    onClick={() => setUnitsMode(!unitsMode)}
                    className="inline-flex items-center space-x-2 text-xs font-semibold text-content-secondary hover:text-content-primary cursor-pointer select-none group px-2.5 py-1 rounded-lg border border-divider bg-surface hover:bg-surface-secondary/60 transition-colors shadow-2xs"
                    title="Toggle Units Mode: Enter custom unit quantities to dispatch from each pallet"
                  >
                    <span className="text-xs font-semibold text-content-secondary group-hover:text-content-primary transition-colors">
                      Units Mode
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={unitsMode}
                      onClick={(e) => {
                        e.stopPropagation();
                        setUnitsMode(!unitsMode);
                      }}
                      className={`relative inline-flex h-4 w-8 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                        unitsMode ? 'bg-purple-600' : 'bg-slate-300 dark:bg-slate-600'
                      }`}
                    >
                      <span
                        className={`pointer-events-none inline-block h-3 w-3 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out ${
                          unitsMode ? 'translate-x-4' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </div>

                  {selectedThisInvoiceCount > 0 && (
                    <span className="px-2 py-0.5 rounded-full bg-brand-primary text-white text-[10px] font-mono font-bold">
                      {selectedThisInvoiceCount} Selected{unitsMode && ` (${selectedTotalUnits} Units)`}
                    </span>
                  )}
                </div>

                <div className="flex items-center space-x-3">
                  {/* Search PLT / SKU */}
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-content-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={palletSearchQuery}
                      onChange={(e) => setPalletSearchQuery(e.target.value)}
                      placeholder="Search PLT / SKU..."
                      className="pl-8 pr-3 py-1 bg-surface border border-divider rounded-lg text-xs w-44 text-content-primary placeholder-content-muted focus:outline-none focus:border-brand-primary font-sans"
                    />
                  </div>

                  {/* Select All Ready Checkbox */}
                  {readyPallets.length > 0 && (
                    <label
                      className="flex items-center space-x-1.5 text-xs font-semibold text-brand-primary hover:text-brand-primary-hover cursor-pointer select-none"
                      onClick={(e) => {
                        e.preventDefault();
                        if (areAllReadySelected) {
                          onDeselectAllPallets(readyPalletIds);
                        } else {
                          onSelectAllPallets(readyPalletIds, entry.customer);
                        }
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={areAllReadySelected}
                        onChange={() => {}}
                        className="rounded border-divider text-brand-primary focus:ring-brand-primary cursor-pointer w-3.5 h-3.5"
                      />
                      <span>Select All Ready</span>
                    </label>
                  )}
                </div>
              </div>

              {/* Two Side-by-Side Pallet Tables */}
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                {renderPalletTable(leftTablePallets)}
                {renderPalletTable(rightTablePallets)}
              </div>
            </div>

            {/* D. BOTTOM OPERATIONAL ACTION BAR */}
            <div className="pt-2 border-t border-divider flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="text-content-secondary">
                Selected: <strong className="text-content-primary font-bold">{selectedThisInvoiceCount}</strong> of{' '}
                {readyPallets.length} ready pallets
                {unitsMode && selectedThisInvoiceCount > 0 && (
                  <span className="text-purple-700 font-bold ml-1.5">
                    ({selectedTotalUnits} units to dispatch)
                  </span>
                )}
              </div>
            </div>
          </td>
        </tr>
      )}
    </tbody>
  );
}
