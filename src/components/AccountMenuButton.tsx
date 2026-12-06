import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  UserCircle2,
  ChevronDown,
  Activity,
  KeyRound,
  LogOut,
  CheckCircle2,
  AlertCircle,
  Eye,
  EyeOff
} from 'lucide-react';
import {
  changeUserPassword,
  getActiveUserAccount,
  isAdminRole,
  signOutUser,
  type StoredUserAccount
} from '../utils/authStore.ts';
import { getPersistedMovementLogs } from '../utils/inventoryStore.ts';
import { getVaultIndex } from '../utils/documentVault.ts';
import { getAppActivityLogs } from '../utils/activityLogger.ts';

interface CombinedActivityItem {
  id: string;
  timestampMs: number;
  label: string;
  detail: string;
  timeText: string;
}

function formatActivityTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export function AccountMenuButton(): React.JSX.Element | null {
  const [account, setAccount] = useState<StoredUserAccount | null>(() => getActiveUserAccount());
  const [isOpen, setIsOpen] = useState(false);
  const [movementsSnapshot, setMovementsSnapshot] = useState(() => getPersistedMovementLogs());
  const [vaultSnapshot, setVaultSnapshot] = useState(() => getVaultIndex());
  const [globalLogsSnapshot, setGlobalLogsSnapshot] = useState(() => getAppActivityLogs());

  // Change Password inline section
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPwText, setShowPwText] = useState(false);
  const [pwSubmitting, setPwSubmitting] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwSuccess, setPwSuccess] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const syncState = () => {
      setAccount(getActiveUserAccount());
      setMovementsSnapshot(getPersistedMovementLogs());
      setVaultSnapshot(getVaultIndex());
      setGlobalLogsSnapshot(getAppActivityLogs());
    };
    window.addEventListener('ekdant-auth-updated', syncState);
    window.addEventListener('ekdant-activity-logs-updated', syncState);
    window.addEventListener('cfs_ledger_updated', syncState);
    window.addEventListener('ekdant-ledger-updated', syncState);
    window.addEventListener('ekdant-vault-updated', syncState);
    window.addEventListener('storage', syncState);
    return () => {
      window.removeEventListener('ekdant-auth-updated', syncState);
      window.removeEventListener('ekdant-activity-logs-updated', syncState);
      window.removeEventListener('cfs_ledger_updated', syncState);
      window.removeEventListener('ekdant-ledger-updated', syncState);
      window.removeEventListener('ekdant-vault-updated', syncState);
      window.removeEventListener('storage', syncState);
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const handleOutsideClick = (ev: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(ev.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleEscape = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [isOpen]);

  const { stats, recentItems } = useMemo(() => {
    if (!account) {
      return {
        stats: { inwards: 0, dispatches: 0, vaultDocs: 0 },
        recentItems: [] as CombinedActivityItem[]
      };
    }

    const opLower = account.displayName.trim().toLowerCase();
    const movements = movementsSnapshot.filter(
      (m) => (m.operator || '').trim().toLowerCase() === opLower
    );
    const vaultDocs = vaultSnapshot.filter(
      (d) => (d.uploadedBy || '').trim().toLowerCase() === opLower
    );

    const inwards = movements.filter((m) => m.direction === 'STOCK_IN').length;
    const dispatches = movements.filter((m) => m.direction === 'STOCK_OUT').length;

    const combined: CombinedActivityItem[] = [];
    const seenKeys = new Set<string>();

    globalLogsSnapshot
      .filter((g) => g.userId === account.id || g.username.trim().toLowerCase() === opLower)
      .slice(0, 12)
      .forEach((g) => {
        const ms = new Date(g.timestamp || 0).getTime();
        seenKeys.add(`${g.action}|${g.timestamp.slice(0, 16)}`);
        combined.push({
          id: g.id,
          timestampMs: Number.isNaN(ms) ? 0 : ms,
          label: g.action,
          detail: g.summary,
          timeText: formatActivityTime(g.timestamp)
        });
      });

    (account.activities || []).forEach((act) => {
      const ms = new Date(act.timestamp || 0).getTime();
      const key = `${act.action}|${(act.timestamp || '').slice(0, 16)}`;
      if (seenKeys.has(key)) return;
      combined.push({
        id: act.id,
        timestampMs: Number.isNaN(ms) ? 0 : ms,
        label: act.action,
        detail: act.detail || 'Account event',
        timeText: formatActivityTime(act.timestamp)
      });
    });

    movements.slice(0, 10).forEach((m) => {
      const ms = new Date(m.createdAt || 0).getTime();
      combined.push({
        id: `mov-${m.id}`,
        timestampMs: Number.isNaN(ms) ? 0 : ms,
        label: m.direction === 'STOCK_OUT' ? 'Dispatch' : 'Stock-In',
        detail: `${m.customInvoiceNo || 'Job'} • ${m.pallets || 0} Plts / ${m.batteries || 0}u`,
        timeText: formatActivityTime(m.createdAt)
      });
    });

    vaultDocs.slice(0, 10).forEach((doc) => {
      const ms = new Date(doc.updatedAt || doc.createdAt || 0).getTime();
      combined.push({
        id: `vlt-${doc.id}`,
        timestampMs: Number.isNaN(ms) ? 0 : ms,
        label: 'Vault Doc',
        detail: `${doc.invoiceNo || doc.containerNo || 'Shipment'} • ${doc.fileName}`,
        timeText: formatActivityTime(doc.updatedAt || doc.createdAt)
      });
    });

    combined.sort((a, b) => b.timestampMs - a.timestampMs);

    return {
      stats: {
        inwards,
        dispatches,
        vaultDocs: vaultDocs.length
      },
      recentItems: combined.slice(0, 8)
    };
  }, [account, movementsSnapshot, vaultSnapshot, globalLogsSnapshot]);

  if (!account) return null;

  const initials = account.displayName.slice(0, 2).toUpperCase();

  const handleSubmitPasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pwSubmitting) return;
    setPwError(null);
    setPwSuccess(null);
    setPwSubmitting(true);
    try {
      const res = await changeUserPassword(
        account.id,
        currentPassword,
        newPassword,
        confirmPassword
      );
      if (!res.ok) {
        setPwError(res.error);
        return;
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPwSuccess(
        res.cloudSynced
          ? 'Password updated and synced across PCs.'
          : 'Password updated for this account.'
      );
    } finally {
      setPwSubmitting(false);
    }
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid="account-menu-trigger"
        onClick={() => {
          setIsOpen((prev) => !prev);
          setPwError(null);
          setPwSuccess(null);
        }}
        className="px-2 py-1 rounded-lg bg-surface hover:bg-surface-secondary border border-divider text-content-primary text-xs font-semibold flex items-center space-x-1.5 shadow-2xs transition-colors cursor-pointer"
        title={`Signed in as ${account.displayName} — Account & Password Settings`}
      >
        <span className="w-6 h-6 rounded-full bg-brand-primary text-white text-[10px] font-bold flex items-center justify-center shrink-0">
          {initials}
        </span>
        <span className="hidden md:inline max-w-[90px] truncate">{account.displayName}</span>
        <ChevronDown className={`w-3.5 h-3.5 text-content-muted transition-transform ${isOpen ? 'rotate-180' : ''}`} />
      </button>

      {isOpen && (
        <div
          data-testid="account-menu-dropdown"
          className="absolute right-0 mt-2 w-80 sm:w-96 bg-surface border border-divider rounded-xl shadow-2xl z-50 overflow-hidden text-xs"
        >
          {/* 1. Account Header */}
          <div className="p-3.5 bg-surface-secondary border-b border-divider flex items-center justify-between">
            <div className="flex items-center space-x-2.5 min-w-0">
              <div className="w-9 h-9 rounded-full bg-brand-primary text-white flex items-center justify-center font-bold text-xs shrink-0">
                <UserCircle2 className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="font-bold text-sm text-content-primary truncate" data-testid="account-name-label">
                  {account.displayName}
                </div>
                <div className="text-[11px] text-content-secondary font-mono truncate">
                  @{account.username.toLowerCase()} • {account.role}
                </div>
              </div>
            </div>
            <span className="px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-semibold shrink-0">
              Active
            </span>
          </div>

          {/* 2. Activity Overview & Recent Feed */}
          <div className="p-3.5 space-y-2.5 border-b border-divider">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold uppercase tracking-wider text-content-secondary flex items-center space-x-1.5">
                <Activity className="w-3.5 h-3.5 text-brand-primary" />
                <span>Account Activity</span>
              </span>
              {isAdminRole(account.role) && (
                <button
                  type="button"
                  data-testid="view-all-logs-btn"
                  onClick={() => {
                    setIsOpen(false);
                    window.dispatchEvent(new CustomEvent('ekdant-navigate-page', { detail: 'activity' }));
                  }}
                  className="text-[10px] font-semibold text-brand-primary hover:underline cursor-pointer"
                >
                  View All Logs →
                </button>
              )}
            </div>

            <div className="grid grid-cols-3 gap-1.5 text-center">
              <div className="p-1.5 rounded-lg bg-surface-secondary border border-divider">
                <div className="text-sm font-bold text-content-primary">{stats.inwards}</div>
                <div className="text-[10px] text-content-muted uppercase font-semibold">Stock-In</div>
              </div>
              <div className="p-1.5 rounded-lg bg-surface-secondary border border-divider">
                <div className="text-sm font-bold text-content-primary">{stats.dispatches}</div>
                <div className="text-[10px] text-content-muted uppercase font-semibold">Dispatches</div>
              </div>
              <div className="p-1.5 rounded-lg bg-surface-secondary border border-divider">
                <div className="text-sm font-bold text-content-primary">{stats.vaultDocs}</div>
                <div className="text-[10px] text-content-muted uppercase font-semibold">Vault Docs</div>
              </div>
            </div>

            <div
              data-testid="account-activity-list"
              className="max-h-36 overflow-y-auto space-y-1.5 pr-1"
            >
              {recentItems.length === 0 ? (
                <div className="text-[11px] text-content-muted py-2 text-center bg-surface-secondary/50 rounded-lg">
                  No recent actions recorded yet for {account.displayName}.
                </div>
              ) : (
                recentItems.map((item) => (
                  <div
                    key={item.id}
                    className="px-2.5 py-1.5 rounded-lg bg-surface-secondary/60 border border-divider/60 flex items-start justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <span className="font-semibold text-content-primary block truncate">
                        {item.label}
                      </span>
                      <span className="text-[11px] text-content-secondary block truncate">
                        {item.detail}
                      </span>
                    </div>
                    <span className="text-[10px] font-mono text-content-muted shrink-0 pt-0.5">
                      {item.timeText}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* 3. Change Password Section (Directly Below Activity) */}
          <div className="p-3.5 border-b border-divider space-y-2.5">
            <button
              type="button"
              data-testid="change-password-toggle"
              onClick={() => {
                setShowChangePassword((prev) => !prev);
                setPwError(null);
                setPwSuccess(null);
              }}
              className="w-full flex items-center justify-between text-left font-semibold text-content-primary hover:text-brand-primary transition-colors cursor-pointer"
            >
              <span className="flex items-center space-x-1.5">
                <KeyRound className="w-3.5 h-3.5 text-brand-primary" />
                <span>Change Password</span>
              </span>
              <span className="text-[10px] font-mono text-content-muted">
                {showChangePassword ? 'Hide' : 'Update'}
              </span>
            </button>

            {showChangePassword && (
              <form
                onSubmit={(e) => void handleSubmitPasswordChange(e)}
                className="space-y-2 pt-1"
              >
                <div className="relative">
                  <input
                    data-testid="current-password-input"
                    type={showPwText ? 'text' : 'password'}
                    value={currentPassword}
                    onChange={(e) => {
                      setCurrentPassword(e.target.value);
                      setPwError(null);
                      setPwSuccess(null);
                    }}
                    placeholder="Current Password"
                    className="w-full px-2.5 py-1.5 pr-8 rounded-lg bg-input-bg border border-divider text-xs text-content-primary focus:outline-none focus:border-brand-primary"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPwText((p) => !p)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-content-muted hover:text-content-primary cursor-pointer"
                    aria-label={showPwText ? 'Hide password' : 'Show password'}
                  >
                    {showPwText ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>

                <input
                  data-testid="new-password-input"
                  type={showPwText ? 'text' : 'password'}
                  value={newPassword}
                  onChange={(e) => {
                    setNewPassword(e.target.value);
                    setPwError(null);
                    setPwSuccess(null);
                  }}
                  placeholder="New Password (min 6 chars)"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-input-bg border border-divider text-xs text-content-primary focus:outline-none focus:border-brand-primary"
                />

                <input
                  data-testid="confirm-password-input"
                  type={showPwText ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    setPwError(null);
                    setPwSuccess(null);
                  }}
                  placeholder="Confirm New Password"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-input-bg border border-divider text-xs text-content-primary focus:outline-none focus:border-brand-primary"
                />

                {pwError && (
                  <div
                    data-testid="change-password-error"
                    className="p-2 rounded-lg bg-red-50 border border-red-200 text-red-700 text-[11px] flex items-center space-x-1.5"
                  >
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>{pwError}</span>
                  </div>
                )}

                {pwSuccess && (
                  <div
                    data-testid="change-password-success"
                    className="p-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 text-[11px] flex items-center space-x-1.5"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>{pwSuccess}</span>
                  </div>
                )}

                <button
                  type="submit"
                  data-testid="change-password-submit"
                  disabled={pwSubmitting}
                  className="w-full py-1.5 px-3 rounded-lg bg-brand-primary hover:bg-brand-primary-hover text-white text-xs font-semibold transition-colors cursor-pointer disabled:opacity-60"
                >
                  {pwSubmitting ? 'Updating...' : 'Save New Password'}
                </button>
              </form>
            )}
          </div>

          {/* 4. Sign Out Footer */}
          <div className="p-2.5 bg-surface-secondary/50 flex items-center justify-between">
            <span className="text-[10px] text-content-muted font-mono truncate">
              {account.passwordUpdatedAt
                ? `Pw changed: ${formatActivityTime(account.passwordUpdatedAt)}`
                : account.authMode === 'supabase'
                  ? 'Managed via Supabase Auth'
                  : 'Local Dev Session'}
            </span>
            <button
              type="button"
              data-testid="account-signout-btn"
              onClick={() => {
                setIsOpen(false);
                signOutUser();
              }}
              className="px-2.5 py-1 rounded-lg bg-surface hover:bg-red-50 text-content-secondary hover:text-red-700 border border-divider hover:border-red-200 text-[11px] font-semibold flex items-center space-x-1 transition-colors cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
