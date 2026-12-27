import React, { useMemo, useState } from 'react';
import { ChevronDown, FileSpreadsheet, Calculator, AlertTriangle, Save, Check, Layers, Download } from 'lucide-react';
import type { CFSLedgerEntry } from '../types/index.ts';
import {
  CFS_MONTHS,
  addOrUpdateCFSEntry,
  formatToDDMMYYYY,
  type CFSMonth
} from '../utils/inventoryStore.ts';
import {
  buildCfsRentReports,
  exportCfsRentsExcel,
  parseCfsRentDate,
  type CfsRentGroupingMode,
  type CfsRentInvoiceReport
} from '../utils/cfsRentCalculator.ts';
import { logAppActivity } from '../utils/activityLogger.ts';
import { DateInput } from './DateInput.tsx';

interface CfsRentsViewProps {
  entries: CFSLedgerEntry[];
  selectedMonth: CFSMonth;
  onSelectMonth: (month: CFSMonth) => void;
  onEntriesUpdated: () => void;
  toolbarPrefix?: React.ReactNode;
}

const ATLS_STORAGE_KEY = 'ekdant_cfs_rent_atls_v1';

function loadSavedAtlsMap(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(ATLS_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

const formatInr = (val: number) =>
  val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function CfsRentsView({
  entries,
  selectedMonth,
  onSelectMonth,
  onEntriesUpdated,
  toolbarPrefix
}: CfsRentsViewProps): React.JSX.Element {
  const [todayStr] = useState(() => formatToDDMMYYYY(new Date()));
  const [groupingMode, setGroupingMode] = useState<CfsRentGroupingMode>('dispatch');
  const [dateErrorMsg, setDateErrorMsg] = useState<string | null>(null);
  const [draftStuffingDates, setDraftStuffingDates] = useState<Record<string, string>>({});
  const [savedAtlsMap, setSavedAtlsMap] = useState<Record<string, string>>(() => loadSavedAtlsMap());
  const [draftAtlsMap, setDraftAtlsMap] = useState<Record<string, string>>({});

  const atlsOverrides = useMemo(() => {
    return { ...savedAtlsMap, ...draftAtlsMap };
  }, [savedAtlsMap, draftAtlsMap]);

  const reports = useMemo(() => {
    return buildCfsRentReports(entries, {
      mode: groupingMode,
      todayStr,
      stuffingOverrides: draftStuffingDates,
      atlsOverrides
    });
  }, [entries, groupingMode, todayStr, draftStuffingDates, atlsOverrides]);

  const grandSummary = useMemo(() => {
    return reports.reduce(
      (acc, r) => {
        acc.pallets += r.totalPallets;
        acc.cfsRent += r.totalCfsRent;
        acc.carting += r.totalCartingCharges;
        acc.total += r.grandTotal;
        return acc;
      },
      { pallets: 0, cfsRent: 0, carting: 0, total: 0 }
    );
  }, [reports]);

  const getMinStuffingDateForReport = (rep: CfsRentInvoiceReport): string => {
    let latestTs: number | null = null;
    let latestDate = '';
    for (const r of rep.rows) {
      const parsed = parseCfsRentDate(r.cartingInDate);
      if (parsed && (latestTs === null || parsed.getTime() > latestTs)) {
        latestTs = parsed.getTime();
        latestDate = r.cartingInDate;
      }
    }
    return latestDate;
  };

  const handleChangeDraftStuffingDate = (rep: CfsRentInvoiceReport, nextStuffingDate: string) => {
    const trimmed = nextStuffingDate.trim();
    if (trimmed) {
      const minDateStr = getMinStuffingDateForReport(rep);
      const minParsed = parseCfsRentDate(minDateStr);
      const nextParsed = parseCfsRentDate(trimmed);
      if (minParsed && nextParsed && nextParsed.getTime() < minParsed.getTime()) {
        setDateErrorMsg(
          `Stuffing Date (${trimmed}) cannot be lower than Carting Date (${minDateStr}) for ${rep.customer}.`
        );
        return;
      }
    }
    setDateErrorMsg(null);
    setDraftStuffingDates((prev) => ({ ...prev, [rep.groupKey]: nextStuffingDate }));
  };

  const handleSaveReport = (rep: CfsRentInvoiceReport) => {
    const targetStuffing = (draftStuffingDates[rep.groupKey] ?? rep.stuffingDate ?? todayStr).trim();
    if (targetStuffing) {
      const minDateStr = getMinStuffingDateForReport(rep);
      const minParsed = parseCfsRentDate(minDateStr);
      const nextParsed = parseCfsRentDate(targetStuffing);
      if (minParsed && nextParsed && nextParsed.getTime() < minParsed.getTime()) {
        setDateErrorMsg(
          `Stuffing Date (${targetStuffing}) cannot be lower than Carting Date (${minDateStr}) for ${rep.customer}.`
        );
        return;
      }
    }
    setDateErrorMsg(null);

    const nextAtlsVal = (draftAtlsMap[rep.groupKey] ?? savedAtlsMap[rep.groupKey] ?? '').trim();
    const updatedAtlsMap = { ...savedAtlsMap, [rep.groupKey]: nextAtlsVal };
    setSavedAtlsMap(updatedAtlsMap);
    try {
      window.localStorage.setItem(ATLS_STORAGE_KEY, JSON.stringify(updatedAtlsMap));
    } catch {
      // ignore storage quota errors
    }

    // Persist Stuffing Date across all ledger entries in this table
    const entryIdSet = new Set(rep.entryIds);
    entries.forEach((baseEntry) => {
      if (!entryIdSet.has(baseEntry.id)) return;
      const updatedPallets = (baseEntry.pallets || []).map((p) =>
        p.stuffedDate || p.status === 'STUFFED_DISPATCHED'
          ? { ...p, stuffedDate: targetStuffing || p.stuffedDate }
          : p
      );
      addOrUpdateCFSEntry({
        ...baseEntry,
        stuffingDate: targetStuffing || baseEntry.stuffingDate,
        pallets: updatedPallets,
        updatedAt: new Date().toISOString()
      });
    });

    setDraftStuffingDates((prev) => {
      const next = { ...prev };
      delete next[rep.groupKey];
      return next;
    });
    setDraftAtlsMap((prev) => {
      const next = { ...prev };
      delete next[rep.groupKey];
      return next;
    });

    logAppActivity({
      category: 'WAREHOUSE',
      action: 'Saved CFS Rent Stuffing Date',
      summary: `Saved Stuffing Date (${targetStuffing || 'Cleared'})${nextAtlsVal ? ` & ATLS/${nextAtlsVal}` : ''} for ${rep.customer} • Total ₹${rep.grandTotal.toLocaleString('en-IN')}`,
      invoiceNo: rep.rows.map((r) => r.invoiceNo).filter(Boolean).join(', '),
      customer: rep.customer,
      details: {
        stuffingDate: targetStuffing || '',
        atlsInvoiceNo: nextAtlsVal,
        totalPallets: rep.totalPallets,
        grandTotal: rep.grandTotal
      }
    });
    onEntriesUpdated();
  };

  return (
    <div className="space-y-3">
      {/* Single Unified Control Bar (merged Search/Section/Customer + Month, Toggle, Totals & Download) */}
      <div
        className={`bg-surface border border-divider rounded-xl px-3.5 py-2.5 shadow-xs flex flex-col gap-2 text-xs ${
          toolbarPrefix ? '-mt-1' : ''
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            {toolbarPrefix}

            <div className="relative shrink-0">
              <select
                value={selectedMonth}
                onChange={(e) => onSelectMonth(e.target.value as CFSMonth)}
                aria-label="Filter CFS Rents by month"
                className="pl-3 pr-8 py-1.5 bg-surface-secondary border border-divider rounded-lg text-xs font-semibold text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer appearance-none shadow-2xs"
              >
                {CFS_MONTHS.map((m) => (
                  <option key={m} value={m} className="bg-surface text-content-primary">
                    {m === 'ALL' ? 'All Months' : `Month: ${m}`}
                  </option>
                ))}
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>

            {/* Grouping Mode Toggle: By Dispatch vs Customer Monthly Report */}
            <div className="inline-flex items-center rounded-lg border border-divider bg-surface-secondary p-0.5 text-xs shrink-0">
              <button
                type="button"
                onClick={() => setGroupingMode('dispatch')}
                className={`px-2.5 py-1 rounded-md font-semibold flex items-center gap-1.5 transition-colors cursor-pointer ${
                  groupingMode === 'dispatch'
                    ? 'bg-brand-primary text-white shadow-2xs'
                    : 'text-content-secondary hover:text-content-primary'
                }`}
                title="Group invoices by customer per dispatch"
              >
                <Layers className="w-3.5 h-3.5" />
                <span>By Dispatch</span>
              </button>
              <button
                type="button"
                onClick={() => setGroupingMode('customer_monthly')}
                className={`px-2.5 py-1 rounded-md font-semibold flex items-center gap-1.5 transition-colors cursor-pointer ${
                  groupingMode === 'customer_monthly'
                    ? 'bg-brand-primary text-white shadow-2xs'
                    : 'text-content-secondary hover:text-content-primary'
                }`}
                title="Combine all dispatches for each customer into one monthly report"
              >
                <span>Customer Monthly Report</span>
              </button>
            </div>
          </div>

          <button
            type="button"
            disabled={reports.length === 0}
            onClick={() => exportCfsRentsExcel(reports, selectedMonth)}
            className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center space-x-1.5 shadow-xs transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>Download Excel ({selectedMonth})</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1.5 border-t border-divider/60">
          <div className="flex items-center space-x-1.5 mr-1">
            <Calculator className="w-3.5 h-3.5 text-brand-primary" />
            <span className="text-xs font-bold text-content-primary">
              CFS Rent &amp; Carting Charges ({reports.length} {reports.length === 1 ? 'Table' : 'Tables'})
            </span>
          </div>
          <span className="px-2 py-0.5 rounded-md bg-surface-secondary border border-divider text-content-secondary font-medium text-[11px]">
            Pallets: <strong className="text-content-primary">{grandSummary.pallets}</strong>
          </span>
          <span className="px-2 py-0.5 rounded-md bg-surface-secondary border border-divider text-content-secondary font-medium text-[11px]">
            CFS Rent: <strong className="text-content-primary">&#8377;{formatInr(grandSummary.cfsRent)}</strong>
          </span>
          <span className="px-2 py-0.5 rounded-md bg-surface-secondary border border-divider text-content-secondary font-medium text-[11px]">
            Carting: <strong className="text-content-primary">&#8377;{formatInr(grandSummary.carting)}</strong>
          </span>
          <span className="px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-900 font-semibold text-[11px]">
            Grand Total: <strong>&#8377;{formatInr(grandSummary.total)}</strong>
          </span>
        </div>
      </div>

      {dateErrorMsg && (
        <div className="px-4 py-2.5 rounded-xl bg-rose-50 border border-rose-300 text-rose-800 text-xs font-medium flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>{dateErrorMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setDateErrorMsg(null)}
            className="text-rose-700 hover:text-rose-900 font-bold text-xs cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {reports.length === 0 ? (
        <div className="bg-surface border border-dashed border-divider rounded-2xl p-12 text-center space-y-2">
          <Calculator className="w-9 h-9 text-content-muted mx-auto opacity-75" />
          <h3 className="text-sm font-bold text-content-primary">No Invoices for CFS Rent Calculation</h3>
          <p className="text-xs text-content-secondary max-w-md mx-auto">
            Add or filter inward invoices with received pallets to calculate CFS rent (7 free days, &#8377;30/day up to 30 days, &#8377;60/day from day 31) and carting charges (&#8377;300/pallet).
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {reports.map((rep) => {
            const currentAtls = draftAtlsMap[rep.groupKey] ?? savedAtlsMap[rep.groupKey] ?? '';
            const currentStuffing = draftStuffingDates[rep.groupKey] ?? rep.stuffingDate ?? todayStr;
            const isStuffingDirty =
              draftStuffingDates[rep.groupKey] !== undefined &&
              (draftStuffingDates[rep.groupKey] || '').trim() !== (rep.stuffingDate || '').trim();
            const isAtlsDirty =
              draftAtlsMap[rep.groupKey] !== undefined &&
              (draftAtlsMap[rep.groupKey] || '').trim() !== (savedAtlsMap[rep.groupKey] || '').trim();
            const isLockedSaved = rep.isStuffingConfirmed && !isStuffingDirty && !isAtlsDirty;

            return (
              <div
                key={rep.groupKey}
                className="bg-white border border-slate-400 rounded-lg shadow-2xs overflow-x-auto"
              >
                {/* Customer + Controls Strip */}
                <div className="px-3 py-2 border-b border-slate-400 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-900">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-slate-900">{rep.customer}</span>
                    {rep.pod && <span className="text-slate-600 font-medium">• {rep.pod}</span>}
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                        rep.isStuffingConfirmed
                          ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                          : 'bg-amber-100 text-amber-800 border border-amber-300'
                      }`}
                    >
                      {rep.isStuffingConfirmed ? 'Stuffing Confirmed' : 'Approx (Pending Stuffing)'}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        exportCfsRentsExcel(
                          [rep],
                          selectedMonth,
                          rep.atlsInvoiceNo ? `ATLS_${rep.atlsInvoiceNo}` : rep.customer
                        )
                      }
                      title="Download this CFS Rent table (.xlsx)"
                      aria-label="Download this CFS Rent table"
                      className="p-1.5 rounded-md border border-slate-300 bg-white hover:bg-emerald-50 hover:border-emerald-400 text-emerald-700 transition-colors cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                    </button>
                    <span className="text-[11px] font-semibold text-slate-600">Stuffing Date:</span>
                    <div className="w-36">
                      <DateInput
                        value={currentStuffing}
                        minDate={getMinStuffingDateForReport(rep)}
                        onChange={(d) => handleChangeDraftStuffingDate(rep, d)}
                        placeholder="DD/MM/YYYY"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => handleSaveReport(rep)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${
                        isLockedSaved
                          ? 'bg-emerald-600 text-white'
                          : 'bg-blue-600 hover:bg-blue-700 text-white'
                      }`}
                    >
                      {isLockedSaved ? <Check className="w-3.5 h-3.5" /> : <Save className="w-3.5 h-3.5" />}
                      <span>{isLockedSaved ? 'Saved' : 'Save'}</span>
                    </button>
                  </div>
                </div>

                <table className="w-full min-w-[1100px] table-fixed text-xs border-collapse text-slate-900 tabular-nums">
                  <colgroup>
                    <col className="w-[9%]" />
                    <col className="w-[7%]" />
                    <col className="w-[9%]" />
                    <col className="w-[9%]" />
                    <col className="w-[10%]" />
                    <col className="w-[8%]" />
                    <col className="w-[7%]" />
                    <col className="w-[8%]" />
                    <col className="w-[8%]" />
                    <col className="w-[8%]" />
                    <col className="w-[8%]" />
                    <col className="w-[9%]" />
                  </colgroup>
                  <thead>
                    {/* Row 1: MIS REPORT-CFS RENT & CARTING CHARGES- INVOICE NO.ATLS/<editable> - POD | NX20 */}
                    <tr className="border-b border-slate-400 bg-white">
                      <th colSpan={10} className="py-1.5 px-3 border-r border-slate-400 text-center font-semibold">
                        <div className="inline-flex flex-wrap items-center justify-center gap-1">
                          <span>MIS REPORT-CFS RENT &amp; CARTING CHARGES- INVOICE NO.ATLS/</span>
                          <input
                            type="text"
                            value={currentAtls}
                            onChange={(e) =>
                              setDraftAtlsMap((prev) => ({ ...prev, [rep.groupKey]: e.target.value }))
                            }
                            placeholder="____"
                            aria-label="ATLS Invoice Number"
                            className="w-28 px-1.5 py-0.5 border border-slate-300 rounded text-xs font-mono font-semibold text-slate-900 bg-slate-50 focus:outline-none focus:border-blue-600"
                          />
                          {rep.pod && <span>- {rep.pod}</span>}
                        </div>
                      </th>
                      <th colSpan={2} className="py-1.5 px-2 text-center font-semibold">
                        {rep.containerLabel}
                      </th>
                    </tr>
                    {/* Row 2: 12 Column Headers */}
                    <tr className="border-b border-slate-400 bg-slate-50/70 text-[11px]">
                      <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Invoice No.</th>
                      <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">No of Pallets (F)</th>
                      <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Carting in Date (A)</th>
                      <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Stuffing Date (B)</th>
                      <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">
                        No.of Days in CFS - 7 free days (D=B-A-7)
                      </th>
                      <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Chargeable Days</th>
                      <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Rate for 30Days</th>
                      <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Rate for Above 30Days</th>
                      <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">CFS Rent</th>
                      <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">
                        Carting Charges (300 x Pallets)
                      </th>
                      <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">
                        Total CFS Rent and carting
                      </th>
                      <th className="py-2 px-2 text-center font-bold leading-tight">CONTAINER NO</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rep.rows.map((row, idx) => (
                      <tr
                        key={`${rep.groupKey}-${row.invoiceNo}-${row.cartingInDate}-${row.containerNo}-${idx}`}
                        className="border-b border-slate-400 hover:bg-slate-50/60"
                      >
                        <td className="py-2 px-2 border-r border-slate-400 text-left font-mono font-semibold truncate">
                          {row.invoiceNo}
                        </td>
                        <td className="py-2 px-2 border-r border-slate-400 text-center">{row.palletCount}</td>
                        <td className="py-2 px-2 border-r border-slate-400 text-center">{row.cartingInDate}</td>
                        <td className="py-2 px-2 border-r border-slate-400 text-center">{row.stuffingDate}</td>
                        <td className="py-2 px-2 border-r border-slate-400 text-right">{row.daysInCfs}</td>
                        <td className="py-2 px-2 border-r border-slate-400 text-right">{row.chargeableDays}</td>
                        <td className="py-2 px-2 border-r border-slate-400 text-right">{row.rateSlab1}</td>
                        <td className="py-2 px-2 border-r border-slate-400 text-right">{row.rateSlab2}</td>
                        <td className="py-2 px-2 border-r border-slate-400 text-right font-semibold">
                          {row.cfsRent > 0 ? formatInr(row.cfsRent) : '-'}
                        </td>
                        <td className="py-2 px-2 border-r border-slate-400 text-right">{formatInr(row.cartingCharges)}</td>
                        <td className="py-2 px-2 border-r border-slate-400 text-right">{formatInr(row.totalCharges)}</td>
                        <td className="py-2 px-2 text-left font-mono truncate">{row.containerNo}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-white font-bold">
                      <td colSpan={8} className="py-2 px-2.5 border-r border-slate-400 text-right">
                        Total
                      </td>
                      <td className="py-2 px-2 border-r border-slate-400 text-right">{formatInr(rep.totalCfsRent)}</td>
                      <td className="py-2 px-2 border-r border-slate-400 text-right">{formatInr(rep.totalCartingCharges)}</td>
                      <td className="py-2 px-2 border-r border-slate-400 text-right">{formatInr(rep.grandTotal)}</td>
                      <td className="py-2 px-2" />
                    </tr>
                  </tfoot>
                </table>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
