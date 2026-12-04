// Ekdant Logistics - Global Audit & User Activity Logs Page
// Displays every action performed across Warehouse, Dispatch Tool, Docs Vault, Exports & Auth
// with exact timestamps, operator attribution, structured details, filtering & CSV export.

import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ChevronDown,
  Download,
  FolderOpen,
  Package,
  RefreshCw,
  Search
} from 'lucide-react';
import type { PageId } from './NavigationSidebar.tsx';
import { AccountMenuButton } from './AccountMenuButton.tsx';
import {
  getAppActivityLogs,
  hydrateActivityLogsFromSupabase,
  type ActivityCategory,
  type AppActivityLogRecord
} from '../utils/activityLogger.ts';
import { DEFAULT_USER_ACCOUNTS } from '../utils/authStore.ts';
import { getVaultStorageStats } from '../utils/documentVault.ts';

interface ActivityLogsPageProps {
  onNavigatePage: (page: PageId) => void;
}

const CATEGORY_BADGE_MAP: Record<ActivityCategory, { label: string; cls: string }> = {
  AUTH: { label: 'Account / Auth', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  WAREHOUSE: { label: 'Warehouse', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  DISPATCH: { label: 'Dispatch', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  VAULT: { label: 'Docs Vault', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  EXPORT: { label: 'Export / Print', cls: 'bg-purple-50 text-purple-700 border-purple-200' },
  SYSTEM: { label: 'System', cls: 'bg-slate-100 text-slate-700 border-slate-300' }
};

function formatFullTimestamp(iso?: string): { date: string; time: string } {
  if (!iso) return { date: '—', time: '' };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { date: iso, time: '' };
  return {
    date: d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
    time: d.toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    })
  };
}

function escapeCsvCell(val: unknown): string {
  const s = String(val ?? '');
  if (/[",\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function ActivityLogsPage({ onNavigatePage }: ActivityLogsPageProps): React.JSX.Element {
  const [logs, setLogs] = useState<AppActivityLogRecord[]>(() => getAppActivityLogs());
  const [vaultDocCount, setVaultDocCount] = useState<number>(() => getVaultStorageStats().count);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [todayKey] = useState<string>(() => new Date().toISOString().slice(0, 10));

  const [searchQuery, setSearchQuery] = useState('');
  const [userFilter, setUserFilter] = useState<string>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<ActivityCategory | 'ALL'>('ALL');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  useEffect(() => {
    const refreshLogs = () => setLogs(getAppActivityLogs());
    const refreshVault = () => setVaultDocCount(getVaultStorageStats().count);

    window.addEventListener('ekdant-activity-logs-updated', refreshLogs);
    window.addEventListener('ekdant-vault-updated', refreshVault);
    window.addEventListener('storage', refreshLogs);

    void hydrateActivityLogsFromSupabase().then(() => refreshLogs());

    return () => {
      window.removeEventListener('ekdant-activity-logs-updated', refreshLogs);
      window.removeEventListener('ekdant-vault-updated', refreshVault);
      window.removeEventListener('storage', refreshLogs);
    };
  }, []);

  const handleManualSync = async () => {
    setIsRefreshing(true);
    try {
      await hydrateActivityLogsFromSupabase();
      setLogs(getAppActivityLogs());
    } finally {
      setIsRefreshing(false);
    }
  };

  const userOptions = useMemo(() => {
    const names = new Set<string>(DEFAULT_USER_ACCOUNTS.map((u) => u.displayName));
    logs.forEach((l) => {
      if (l.username?.trim()) names.add(l.username.trim());
    });
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [logs]);

  const filteredLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const fromMs = dateFrom ? new Date(`${dateFrom}T00:00:00`).getTime() : null;
    const toMs = dateTo ? new Date(`${dateTo}T23:59:59.999`).getTime() : null;

    return logs.filter((log) => {
      if (userFilter !== 'ALL' && log.username.toLowerCase() !== userFilter.toLowerCase()) {
        return false;
      }
      if (categoryFilter !== 'ALL' && log.category !== categoryFilter) {
        return false;
      }
      const logMs = new Date(log.timestamp || 0).getTime();
      if (fromMs !== null && !Number.isNaN(fromMs) && logMs < fromMs) return false;
      if (toMs !== null && !Number.isNaN(toMs) && logMs > toMs) return false;

      if (!q) return true;
      const detailsText = log.details ? Object.entries(log.details).map(([k, v]) => `${k}:${v}`).join(' ') : '';
      const haystack = [
        log.username,
        log.category,
        log.action,
        log.summary,
        log.invoiceNo || '',
        log.containerNo || '',
        log.customer || '',
        detailsText
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [logs, searchQuery, userFilter, categoryFilter, dateFrom, dateTo]);

  const kpis = useMemo(() => {
    const todayCount = logs.filter((l) => (l.timestamp || '').startsWith(todayKey)).length;
    const uniqueUsers = new Set(logs.map((l) => l.username.trim().toLowerCase()).filter(Boolean)).size;
    const opsCount = logs.filter((l) => l.category === 'WAREHOUSE' || l.category === 'DISPATCH').length;
    return {
      total: logs.length,
      todayCount,
      uniqueUsers,
      opsCount
    };
  }, [logs, todayKey]);

  const handleExportCsv = () => {
    if (typeof window === 'undefined') return;
    const headers = [
      'Timestamp',
      'User',
      'Category',
      'Action',
      'Summary',
      'Invoice No',
      'Container No',
      'Customer',
      'Details'
    ];
    const rows = filteredLogs.map((l) => [
      l.timestamp,
      l.username,
      l.category,
      l.action,
      l.summary,
      l.invoiceNo || '',
      l.containerNo || '',
      l.customer || '',
      l.details ? JSON.stringify(l.details) : ''
    ]);
    const csv = [headers.map(escapeCsvCell).join(','), ...rows.map((r) => r.map(escapeCsvCell).join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ekdant_activity_logs_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="flex-1 flex flex-col h-screen bg-app text-content-primary overflow-hidden font-sans">
      {/* Top Navigation Header */}
      <header className="bg-surface border-b border-divider shrink-0 z-20 shadow-xs">
        <div className="h-12 px-4 sm:px-6 flex items-center justify-between border-b border-divider/60">
          <div className="flex items-center space-x-3">
            <div className="flex items-center space-x-2 shrink-0">
              <div className="w-7 h-7 rounded-lg bg-brand-primary flex items-center justify-center shadow-xs">
                <Package className="w-4 h-4 text-white" />
              </div>
              <span className="text-sm font-bold tracking-tight text-content-primary hidden sm:inline">
                EKDANT <span className="text-content-muted font-normal text-xs ml-0.5">LOGISTICS</span>
              </span>
            </div>

            <div className="h-4 w-px bg-divider" />

            <div className="relative">
              <select
                value="activity"
                onChange={(e) => onNavigatePage(e.target.value as PageId)}
                className="pl-3 pr-8 py-1.5 bg-surface border border-divider rounded-lg font-bold text-xs sm:text-sm text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer appearance-none shadow-2xs hover:bg-surface-secondary transition-colors"
                aria-label="Navigation selector"
              >
                <option value="inventory">Warehouse</option>
                <option value="workspace">Dispatch Tool</option>
                <option value="docs">Docs Vault</option>
                <option value="activity">Activity Logs</option>
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-content-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>

            <button
              type="button"
              onClick={() => onNavigatePage('docs')}
              className="px-3 py-1.5 rounded-lg bg-surface border border-divider hover:border-brand-primary/50 hover:bg-surface-secondary text-content-primary text-xs font-semibold flex items-center space-x-1.5 shadow-2xs transition-colors cursor-pointer"
              title="Open 8-Document Vault for all invoices & shipments"
            >
              <FolderOpen className="w-3.5 h-3.5 text-brand-primary" />
              <span>Docs</span>
              {vaultDocCount > 0 && (
                <span className="px-1.5 py-0.2 rounded-full bg-brand-primary/10 text-brand-primary text-[10px] font-mono font-bold">
                  {vaultDocCount}
                </span>
              )}
            </button>
          </div>

          <div className="flex items-center space-x-2">
            <button
              type="button"
              onClick={() => void handleManualSync()}
              disabled={isRefreshing}
              className="px-2.5 py-1.5 rounded-lg bg-surface hover:bg-surface-secondary border border-divider text-xs font-semibold text-content-secondary hover:text-content-primary flex items-center space-x-1.5 cursor-pointer transition-colors"
              title="Refresh activity logs from Supabase"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Refresh</span>
            </button>

            <button
              type="button"
              data-testid="export-activity-csv-btn"
              onClick={handleExportCsv}
              className="px-3 py-1.5 rounded-lg bg-brand-primary hover:bg-brand-primary-hover text-white text-xs font-semibold flex items-center space-x-1.5 shadow-xs transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Export CSV</span>
            </button>

            <AccountMenuButton />
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="px-4 sm:px-6 py-3 bg-surface border-b border-divider/70 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center space-x-2.5">
            <div className="w-8 h-8 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center">
              <Activity className="w-4 h-4 text-brand-primary" />
            </div>
            <div>
              <h1 className="text-sm font-bold text-content-primary leading-tight">
                System &amp; User Activity Logs
              </h1>
              <p className="text-[11px] text-content-secondary">
                Chronological audit trail of logins, warehouse movements, dispatches, vault docs, and exports
              </p>
            </div>
          </div>

          <div className="flex items-center divide-x divide-divider text-xs">
            <div className="pr-4">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-content-muted block">
                Total Events
              </span>
              <span className="text-base font-bold text-content-primary">{kpis.total}</span>
            </div>
            <div className="px-4">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-content-muted block">
                Today
              </span>
              <span className="text-base font-bold text-brand-primary">{kpis.todayCount}</span>
            </div>
            <div className="px-4">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-content-muted block">
                Warehouse &amp; Dispatch
              </span>
              <span className="text-base font-bold text-emerald-700">{kpis.opsCount}</span>
            </div>
            <div className="pl-4">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-content-muted block">
                Active Users
              </span>
              <span className="text-base font-bold text-content-primary">{kpis.uniqueUsers}</span>
            </div>
          </div>
        </div>

        {/* Filters Toolbar */}
        <div className="px-4 sm:px-6 py-2.5 bg-surface-secondary/50 flex flex-wrap items-center gap-2 text-xs">
          <div className="relative flex-1 min-w-[200px] max-w-sm">
            <Search className="w-3.5 h-3.5 text-content-muted absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              data-testid="activity-search-input"
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search user, action, invoice #, container #, file..."
              className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-surface border border-divider text-xs text-content-primary placeholder:text-content-muted focus:outline-none focus:border-brand-primary"
            />
          </div>

          <select
            data-testid="activity-user-filter"
            value={userFilter}
            onChange={(e) => setUserFilter(e.target.value)}
            className="px-2.5 py-1.5 rounded-lg bg-surface border border-divider text-xs font-medium text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer"
          >
            <option value="ALL">All Users</option>
            {userOptions.map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>

          <select
            data-testid="activity-category-filter"
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as ActivityCategory | 'ALL')}
            className="px-2.5 py-1.5 rounded-lg bg-surface border border-divider text-xs font-medium text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer"
          >
            <option value="ALL">All Categories</option>
            <option value="WAREHOUSE">Warehouse</option>
            <option value="DISPATCH">Dispatch</option>
            <option value="VAULT">Docs Vault</option>
            <option value="EXPORT">Exports / Print</option>
            <option value="AUTH">Account / Auth</option>
            <option value="SYSTEM">System</option>
          </select>

          <div className="flex items-center space-x-1.5">
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              aria-label="From date"
              className="px-2 py-1.5 rounded-lg bg-surface border border-divider text-xs text-content-primary focus:outline-none focus:border-brand-primary"
            />
            <span className="text-content-muted text-[11px]">to</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              aria-label="To date"
              className="px-2 py-1.5 rounded-lg bg-surface border border-divider text-xs text-content-primary focus:outline-none focus:border-brand-primary"
            />
          </div>

          {(searchQuery || userFilter !== 'ALL' || categoryFilter !== 'ALL' || dateFrom || dateTo) && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setUserFilter('ALL');
                setCategoryFilter('ALL');
                setDateFrom('');
                setDateTo('');
              }}
              className="px-2.5 py-1.5 rounded-lg bg-surface hover:bg-surface-secondary border border-divider text-xs font-semibold text-content-secondary cursor-pointer"
            >
              Reset Filters
            </button>
          )}
        </div>
      </header>

      {/* Main Chronological Audit Table */}
      <main className="flex-1 overflow-auto p-4 sm:p-6">
        <div className="bg-surface border border-divider rounded-xl shadow-xs overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse" data-testid="activity-logs-table">
              <thead>
                <tr className="bg-surface-secondary border-b border-divider text-[10px] font-bold uppercase tracking-wider text-content-secondary">
                  <th className="py-2.5 px-3.5 text-left whitespace-nowrap">Timestamp</th>
                  <th className="py-2.5 px-3.5 text-left whitespace-nowrap">User</th>
                  <th className="py-2.5 px-3.5 text-left whitespace-nowrap">Category</th>
                  <th className="py-2.5 px-3.5 text-left whitespace-nowrap">Action &amp; Summary</th>
                  <th className="py-2.5 px-3.5 text-left whitespace-nowrap">Invoice / Container / Customer</th>
                  <th className="py-2.5 px-3.5 text-left">Recorded Items &amp; Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-divider/70">
                {filteredLogs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-12 px-4 text-center text-content-muted">
                      No activity logs match the active filters.
                    </td>
                  </tr>
                ) : (
                  filteredLogs.map((log) => {
                    const ts = formatFullTimestamp(log.timestamp);
                    const badge = CATEGORY_BADGE_MAP[log.category] || CATEGORY_BADGE_MAP.SYSTEM;
                    const detailEntries = log.details ? Object.entries(log.details) : [];
                    return (
                      <tr key={log.id} className="hover:bg-surface-secondary/50 transition-colors align-top">
                        <td className="py-2.5 px-3.5 whitespace-nowrap font-mono text-[11px]">
                          <div className="font-semibold text-content-primary">{ts.date}</div>
                          <div className="text-content-muted">{ts.time}</div>
                        </td>
                        <td className="py-2.5 px-3.5 whitespace-nowrap">
                          <span className="inline-flex items-center space-x-1.5 px-2 py-0.5 rounded-full bg-surface-secondary border border-divider font-semibold text-content-primary">
                            <span className="w-4 h-4 rounded-full bg-brand-primary text-white text-[9px] font-bold flex items-center justify-center">
                              {log.username.slice(0, 1).toUpperCase()}
                            </span>
                            <span>{log.username}</span>
                          </span>
                        </td>
                        <td className="py-2.5 px-3.5 whitespace-nowrap">
                          <span className={`px-2 py-0.5 rounded-md border text-[10px] font-semibold ${badge.cls}`}>
                            {badge.label}
                          </span>
                        </td>
                        <td className="py-2.5 px-3.5 max-w-xs">
                          <div className="font-bold text-content-primary">{log.action}</div>
                          <div className="text-content-secondary text-[11px] leading-snug mt-0.5">
                            {log.summary}
                          </div>
                        </td>
                        <td className="py-2.5 px-3.5 whitespace-nowrap text-[11px]">
                          {log.invoiceNo && (
                            <div className="font-mono font-semibold text-content-primary">
                              Inv: {log.invoiceNo}
                            </div>
                          )}
                          {log.containerNo && (
                            <div className="font-mono text-brand-primary">
                              Cntr: {log.containerNo}
                            </div>
                          )}
                          {log.customer && (
                            <div className="text-content-secondary truncate max-w-[180px]" title={log.customer}>
                              {log.customer}
                            </div>
                          )}
                          {!log.invoiceNo && !log.containerNo && !log.customer && (
                            <span className="text-content-muted">—</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3.5">
                          {detailEntries.length > 0 ? (
                            <div className="flex flex-wrap gap-1 max-w-sm">
                              {detailEntries.map(([k, v]) => (
                                <span
                                  key={k}
                                  className="px-1.5 py-0.5 rounded bg-surface-secondary border border-divider/80 text-[10px] font-mono text-content-secondary"
                                >
                                  <strong className="text-content-primary">{k}:</strong> {String(v)}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="text-content-muted">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </main>
    </div>
  );
}
