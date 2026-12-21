import React, { useMemo, useState } from 'react';
import { ChevronDown, FileSpreadsheet, Calculator, AlertTriangle, Save, Check } from 'lucide-react';
import type { CFSLedgerEntry } from '../types/index.ts';
import {
  CFS_MONTHS,
  addOrUpdateCFSEntry,
  formatToDDMMYYYY,
  type CFSMonth
} from '../utils/inventoryStore.ts';
import {
  buildCfsRentReportForEntry,
  exportCfsRentsExcel,
  parseCfsRentDate,
  type CfsRentInvoiceReport
} from '../utils/cfsRentCalculator.ts';
import { logAppActivity } from '../utils/activityLogger.ts';
import { DateInput } from './DateInput.tsx';

interface CfsRentsViewProps {
  entries: CFSLedgerEntry[];
  selectedMonth: CFSMonth;
  onSelectMonth: (month: CFSMonth) => void;
  onEntriesUpdated: () => void;
}

const formatInr = (val: number) =>
  val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function CfsRentsView({
  entries,
  selectedMonth,
  onSelectMonth,
  onEntriesUpdated
}: CfsRentsViewProps): React.JSX.Element {
  const todayStr = useMemo(() => formatToDDMMYYYY(new Date()), []);
  const [dateErrorMsg, setDateErrorMsg] = useState<string | null>(null);
  const [draftSailingDates, setDraftSailingDates] = useState<Record<string, string>>({});

  const effectiveEntries = useMemo(() => {
    return entries.map((e) => {
      const draftVal = draftSailingDates[e.id];
      return draftVal !== undefined ? { ...e, sailingDate: draftVal } : e;
    });
  }, [entries, draftSailingDates]);

  const reports = useMemo(() => {
    return effectiveEntries
      .map((entry) => buildCfsRentReportForEntry(entry, todayStr))
      .filter((r) => r.rows.length > 0)
      .sort((a, b) => {
        const custCmp = (a.entry.customer || '').localeCompare(b.entry.customer || '');
        if (custCmp !== 0) return custCmp;
        return (a.entry.customInvoiceNo || '').localeCompare(b.entry.customInvoiceNo || '');
      });
  }, [effectiveEntries, todayStr]);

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

  const getMinSailingDateForReport = (rep: CfsRentInvoiceReport): string => {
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

  const handleChangeDraftSailingDate = (rep: CfsRentInvoiceReport, nextSailingDate: string) => {
    const trimmed = nextSailingDate.trim();
    if (trimmed) {
      const minDateStr = getMinSailingDateForReport(rep);
      const minParsed = parseCfsRentDate(minDateStr);
      const nextParsed = parseCfsRentDate(trimmed);
      if (minParsed && nextParsed && nextParsed.getTime() < minParsed.getTime()) {
        setDateErrorMsg(
          `Sailing Date (${trimmed}) cannot be lower than Carting Date (${minDateStr}) for Invoice #${rep.entry.customInvoiceNo}.`
        );
        return;
      }
    }
    setDateErrorMsg(null);
    setDraftSailingDates((prev) => ({ ...prev, [rep.entry.id]: nextSailingDate }));
  };

  const handleSaveSailingDate = (rep: CfsRentInvoiceReport) => {
    const baseEntry = entries.find((e) => e.id === rep.entry.id) || rep.entry;
    const targetVal = (draftSailingDates[rep.entry.id] ?? baseEntry.sailingDate ?? todayStr).trim();
    if (targetVal) {
      const minDateStr = getMinSailingDateForReport(rep);
      const minParsed = parseCfsRentDate(minDateStr);
      const nextParsed = parseCfsRentDate(targetVal);
      if (minParsed && nextParsed && nextParsed.getTime() < minParsed.getTime()) {
        setDateErrorMsg(
          `Sailing Date (${targetVal}) cannot be lower than Carting Date (${minDateStr}) for Invoice #${rep.entry.customInvoiceNo}.`
        );
        return;
      }
    }
    setDateErrorMsg(null);
    addOrUpdateCFSEntry({
      ...baseEntry,
      sailingDate: targetVal || undefined,
      updatedAt: new Date().toISOString()
    });
    setDraftSailingDates((prev) => {
      const next = { ...prev };
      delete next[rep.entry.id];
      return next;
    });
    logAppActivity({
      category: 'WAREHOUSE',
      action: 'Saved CFS Rent Sailing Date',
      summary: `Locked Sailing Date (${targetVal || 'Cleared'}) for Inv #${rep.entry.customInvoiceNo} • Total ₹${rep.grandTotal.toLocaleString('en-IN')}`,
      invoiceNo: rep.entry.customInvoiceNo,
      customer: rep.entry.customer,
      details: {
        sailingDate: targetVal || '',
        totalPallets: rep.totalPallets,
        grandTotal: rep.grandTotal
      }
    });
    onEntriesUpdated();
  };

  return (
    <div className="space-y-4">
      {/* Top Bar: Month Filter, Totals Summary & Excel Download */}
      <div className="bg-surface border border-divider rounded-2xl p-4 shadow-xs flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center space-x-2">
            <Calculator className="w-4 h-4 text-brand-primary" />
            <h2 className="text-sm font-bold text-content-primary">
              CFS Rent &amp; Carting Charges ({reports.length} {reports.length === 1 ? 'Invoice' : 'Invoices'})
            </h2>
          </div>

          <div className="relative">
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
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="px-2.5 py-1 rounded-lg bg-surface-secondary border border-divider text-content-secondary font-medium">
              Pallets: <strong className="text-content-primary">{grandSummary.pallets}</strong>
            </span>
            <span className="px-2.5 py-1 rounded-lg bg-surface-secondary border border-divider text-content-secondary font-medium">
              CFS Rent: <strong className="text-content-primary">&#8377;{formatInr(grandSummary.cfsRent)}</strong>
            </span>
            <span className="px-2.5 py-1 rounded-lg bg-surface-secondary border border-divider text-content-secondary font-medium">
              Carting: <strong className="text-content-primary">&#8377;{formatInr(grandSummary.carting)}</strong>
            </span>
            <span className="px-2.5 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 font-semibold">
              Grand Total: <strong>&#8377;{formatInr(grandSummary.total)}</strong>
            </span>
          </div>

          <button
            type="button"
            disabled={reports.length === 0}
            onClick={() => exportCfsRentsExcel(reports, selectedMonth)}
            className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center space-x-1.5 shadow-xs transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>Download Excel ({selectedMonth})</span>
          </button>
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
          {reports.map((rep) => (
            <div
              key={rep.entry.id}
              className="bg-white border border-slate-400 rounded-lg shadow-2xs overflow-x-auto"
            >
              <table className="w-full min-w-[920px] table-fixed text-xs border-collapse text-slate-900 tabular-nums">
                <colgroup>
                  <col className="w-[8%]" />
                  <col className="w-[11%]" />
                  <col className="w-[11%]" />
                  <col className="w-[12%]" />
                  <col className="w-[10%]" />
                  <col className="w-[12%]" />
                  <col className="w-[12%]" />
                  <col className="w-[11%]" />
                  <col className="w-[13%]" />
                </colgroup>
                <thead>
                  {/* Row 1: INVOICE NO. | Sailing Date Dropdown (rowSpan=2) | MIS REPORT Title (rowSpan=2) | Container Count (rowSpan=2) */}
                  <tr className="border-b border-slate-400 bg-white">
                    <th
                      colSpan={3}
                      className="py-1.5 px-3 border-r border-slate-400 text-left font-semibold truncate"
                    >
                      INVOICE NO.{rep.entry.customInvoiceNo}
                    </th>
                    <th
                      rowSpan={2}
                      className="py-1.5 px-2 border-r border-slate-400 text-center font-medium align-middle"
                    >
                      <div className="flex flex-col items-center gap-1">
                        <span className="text-[10px] font-semibold text-slate-600 uppercase tracking-tight">
                          Sailing Date
                        </span>
                        <DateInput
                          value={draftSailingDates[rep.entry.id] ?? rep.entry.sailingDate ?? todayStr}
                          minDate={getMinSailingDateForReport(rep)}
                          onChange={(d) => handleChangeDraftSailingDate(rep, d)}
                          placeholder="DD/MM/YYYY"
                        />
                      </div>
                    </th>
                    <th
                      colSpan={4}
                      rowSpan={2}
                      className="py-2 px-3 border-r border-slate-400 text-center font-semibold tracking-wide align-middle"
                    >
                      MIS REPORT-CFS RENT &amp; CARTING CHARGES
                    </th>
                    <th
                      rowSpan={2}
                      className="py-2 px-3 text-center font-semibold align-middle"
                    >
                      {rep.containerLabel}
                    </th>
                  </tr>
                  {/* Row 2: Client */}
                  <tr className="border-b border-slate-400 bg-white">
                    <th
                      colSpan={3}
                      className="py-1.5 px-3 border-r border-slate-400 text-left font-semibold truncate"
                      title={[rep.entry.customer, rep.entry.pod].filter(Boolean).join(', ') || 'Customer'}
                    >
                      Client : {[rep.entry.customer, rep.entry.pod].filter(Boolean).join(', ') || 'Customer'}
                    </th>
                  </tr>
                  {/* Row 3: 9 Column Headers */}
                  <tr className="border-b border-slate-400 bg-slate-50/70 text-[11px]">
                    <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">No of Pallets</th>
                    <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Carting Date</th>
                    <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Sailing Date</th>
                    <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Total Days</th>
                    <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Chargeable Days</th>
                    <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Rent for upto 30 days</th>
                    <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Rent for 30 days above</th>
                    <th className="py-2 px-2 border-r border-slate-400 text-center font-bold leading-tight">Carting Charges</th>
                    <th className="py-2 px-2 text-center font-bold leading-tight">Total CFS Rent &amp; Carting</th>
                  </tr>
                </thead>
                <tbody>
                  {rep.rows.map((row, idx) => (
                    <tr key={`${rep.entry.id}-${row.cartingInDate}-${idx}`} className="border-b border-slate-400 hover:bg-slate-50/60">
                      <td className="py-2 px-2.5 border-r border-slate-400 text-center">{row.palletCount}</td>
                      <td className="py-2 px-2.5 border-r border-slate-400 text-center">{row.cartingInDate}</td>
                      <td className="py-2 px-2.5 border-r border-slate-400 text-center">{row.sailingDate}</td>
                      <td className="py-2 px-2.5 border-r border-slate-400 text-right">{row.daysInCfs}</td>
                      <td className="py-2 px-2.5 border-r border-slate-400 text-right">{row.chargeableDays}</td>
                      <td className="py-2 px-2.5 border-r border-slate-400 text-right">{Math.round(row.rentSlab1)}</td>
                      <td className="py-2 px-2.5 border-r border-slate-400 text-right">{Math.round(row.rentSlab2)}</td>
                      <td className="py-2 px-2.5 border-r border-slate-400 text-right">{formatInr(row.cartingCharges)}</td>
                      <td className="py-2 px-2.5 text-right">{formatInr(row.totalCharges)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="bg-white">
                    <td colSpan={2} className="py-1.5 px-2.5 border-r border-slate-400">
                      {(() => {
                        const storedEntry = entries.find((e) => e.id === rep.entry.id);
                        const hasDraft = draftSailingDates[rep.entry.id] !== undefined;
                        const isDirty =
                          hasDraft &&
                          (draftSailingDates[rep.entry.id] || '').trim() !==
                            (storedEntry?.sailingDate || '').trim();
                        const isLockedSaved = Boolean(storedEntry?.sailingDate) && !isDirty;
                        return (
                          <button
                            type="button"
                            onClick={() => handleSaveSailingDate(rep)}
                            className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${
                              isLockedSaved
                                ? 'bg-emerald-600 text-white'
                                : 'bg-blue-600 hover:bg-blue-700 text-white'
                            }`}
                          >
                            {isLockedSaved ? <Check className="w-3.5 h-3.5" /> : <Save className="w-3.5 h-3.5" />}
                            <span>{isLockedSaved ? 'Saved' : 'Save'}</span>
                          </button>
                        );
                      })()}
                    </td>
                    <td colSpan={5} className="py-2 px-2.5 border-r border-slate-400" />
                    <td className="py-2 px-2.5 border-r border-slate-400 text-left font-bold">Total</td>
                    <td className="py-2 px-2.5 text-right font-bold">{formatInr(rep.grandTotal)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
