// Ekdant Logistics - Multi-User Authentication, Password Provisions & Activity Store
// Supports hardcoded default accounts + per-user password changes persisted locally and
// optionally synchronized across PCs via Supabase (`cfs_user_accounts`).

import { isSupabaseConfigured, supabase } from './supabaseClient.ts';
import { logAppActivity } from './activityLogger.ts';

export const USER_ACCOUNTS_STORAGE_KEY = 'ekdant_user_accounts_v1';
export const AUTH_SESSION_STORAGE_KEY = 'ekdant_auth_session_v1';
const ACCOUNTS_TABLE = 'cfs_user_accounts';

export interface UserActivityEntry {
  id: string;
  timestamp: string;
  action: string;
  detail?: string;
}

export interface StoredUserAccount {
  id: string;
  username: string;
  displayName: string;
  role: string;
  password: string;
  passwordUpdatedAt?: string;
  lastLoginAt?: string;
  cloudSyncedAt?: string;
  activities: UserActivityEntry[];
}

export interface AuthSession {
  userId: string;
  username: string;
  displayName: string;
  role: string;
  signedInAt: string;
}

export const DEFAULT_USER_ACCOUNTS: ReadonlyArray<{
  id: string;
  username: string;
  displayName: string;
  role: string;
  defaultPassword: string;
}> = [
  { id: 'prashant', username: 'Prashant', displayName: 'Prashant', role: 'Operations', defaultPassword: 'password' },
  { id: 'deepali', username: 'Deepali', displayName: 'Deepali', role: 'Operations', defaultPassword: 'password' },
  { id: 'sanskruti', username: 'Sanskruti', displayName: 'Sanskruti', role: 'Operations', defaultPassword: 'password' },
  { id: 'vinod', username: 'Vinod', displayName: 'Vinod', role: 'Operations', defaultPassword: 'password' },
  { id: 'rushal', username: 'Rushal', displayName: 'Rushal', role: 'Admin', defaultPassword: 'Ekdant@123' }
];

function createDefaultAccountsList(): StoredUserAccount[] {
  return DEFAULT_USER_ACCOUNTS.map((u) => ({
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    role: u.role,
    password: u.defaultPassword,
    activities: []
  }));
}

function dispatchAuthUpdatedEvent(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('ekdant-auth-updated'));
}

function normalizeAccountsList(rawList: unknown): StoredUserAccount[] {
  const defaults = createDefaultAccountsList();
  if (!Array.isArray(rawList)) return defaults;

  const byId = new Map<string, StoredUserAccount>();
  defaults.forEach((d) => byId.set(d.id, d));

  rawList.forEach((item: any) => {
    if (!item || typeof item !== 'object') return;
    const id = String(item.id || '').trim().toLowerCase();
    const base = byId.get(id);
    if (!base) return;
    byId.set(id, {
      ...base,
      password: typeof item.password === 'string' && item.password.length > 0 ? item.password : base.password,
      passwordUpdatedAt: typeof item.passwordUpdatedAt === 'string' ? item.passwordUpdatedAt : base.passwordUpdatedAt,
      lastLoginAt: typeof item.lastLoginAt === 'string' ? item.lastLoginAt : base.lastLoginAt,
      cloudSyncedAt: typeof item.cloudSyncedAt === 'string' ? item.cloudSyncedAt : base.cloudSyncedAt,
      activities: Array.isArray(item.activities) ? item.activities.slice(0, 30) : []
    });
  });

  return Array.from(byId.values());
}

export function getStoredUserAccounts(): StoredUserAccount[] {
  if (typeof window === 'undefined') return createDefaultAccountsList();
  try {
    const raw = window.localStorage.getItem(USER_ACCOUNTS_STORAGE_KEY);
    if (!raw) return createDefaultAccountsList();
    return normalizeAccountsList(JSON.parse(raw));
  } catch {
    return createDefaultAccountsList();
  }
}

function saveStoredUserAccounts(accounts: StoredUserAccount[], notify = true): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(USER_ACCOUNTS_STORAGE_KEY, JSON.stringify(accounts));
    if (notify) dispatchAuthUpdatedEvent();
  } catch (err) {
    console.warn('[AuthStore] Failed to persist user accounts:', err);
  }
}

export function getActiveAuthSession(): AuthSession | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(AUTH_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthSession | null;
    if (!parsed?.userId) return null;
    const validUser = getStoredUserAccounts().find((a) => a.id === parsed.userId);
    if (!validUser) return null;
    return {
      userId: validUser.id,
      username: validUser.username,
      displayName: validUser.displayName,
      role: validUser.role,
      signedInAt: parsed.signedInAt || new Date().toISOString()
    };
  } catch {
    return null;
  }
}

export function getActiveUserAccount(): StoredUserAccount | null {
  const session = getActiveAuthSession();
  if (!session) return null;
  return getStoredUserAccounts().find((a) => a.id === session.userId) || null;
}

export function getCurrentOperatorName(): string {
  const session = getActiveAuthSession();
  return session?.displayName || 'Logistics Operator';
}

function isMissingAccountsSchemaError(err: any): boolean {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    err?.code === 'PGRST205' ||
    err?.code === '42P01' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    msg.includes('404')
  );
}

let activeAccountHydrationPromise: Promise<StoredUserAccount[]> | null = null;

function mergeActivityFeeds(a: UserActivityEntry[], b: UserActivityEntry[]): UserActivityEntry[] {
  const map = new Map<string, UserActivityEntry>();
  [...a, ...b].forEach((entry) => {
    if (entry?.id) map.set(entry.id, entry);
  });
  return Array.from(map.values())
    .sort((x, y) => (y.timestamp || '').localeCompare(x.timestamp || ''))
    .slice(0, 30);
}

async function syncAccountToCloud(account: StoredUserAccount): Promise<boolean> {
  if (!supabase || !isSupabaseConfigured()) return false;
  try {
    const nowIso = new Date().toISOString();
    const syncedAccount: StoredUserAccount = {
      ...account,
      cloudSyncedAt: nowIso
    };
    const { error } = await supabase.from(ACCOUNTS_TABLE).upsert({
      id: account.id,
      username: account.username,
      payload: syncedAccount,
      updated_at: nowIso
    });
    if (error) {
      if (!isMissingAccountsSchemaError(error)) {
        console.warn('[AuthStore] Failed syncing account:', error.message);
      }
      return false;
    }

    const updated = getStoredUserAccounts().map((a) => (a.id === account.id ? { ...a, cloudSyncedAt: nowIso } : a));
    saveStoredUserAccounts(updated, false);
    return true;
  } catch {
    return false;
  }
}

export async function hydrateAccountsFromSupabase(): Promise<StoredUserAccount[]> {
  const localAccounts = getStoredUserAccounts();
  if (!supabase || !isSupabaseConfigured()) return localAccounts;

  if (activeAccountHydrationPromise) return activeAccountHydrationPromise;

  activeAccountHydrationPromise = (async () => {
    try {
      const { data, error } = await supabase.from(ACCOUNTS_TABLE).select('*');
      if (error) {
        if (!isMissingAccountsSchemaError(error)) {
          console.warn('[AuthStore] Account hydration error:', error.message);
        }
        return localAccounts;
      }

      const cloudById = new Map<string, StoredUserAccount>();
      if (Array.isArray(data)) {
        data.forEach((row: any) => {
          const payload = row?.payload as StoredUserAccount | undefined;
          if (!payload?.id) return;
          cloudById.set(payload.id, {
            ...payload,
            cloudSyncedAt: payload.cloudSyncedAt || row.updated_at || new Date().toISOString()
          });
        });
      }

      let changed = false;
      const merged = getStoredUserAccounts().map((localAcc) => {
        const cloudAcc = cloudById.get(localAcc.id);
        if (!cloudAcc) return localAcc;

        const localPwMs = new Date(localAcc.passwordUpdatedAt || 0).getTime();
        const cloudPwMs = new Date(cloudAcc.passwordUpdatedAt || 0).getTime();
        const useCloudPw = cloudPwMs > localPwMs;

        const mergedActivities = mergeActivityFeeds(localAcc.activities || [], cloudAcc.activities || []);
        const latestLogin =
          (cloudAcc.lastLoginAt || '') > (localAcc.lastLoginAt || '') ? cloudAcc.lastLoginAt : localAcc.lastLoginAt;

        if (
          useCloudPw ||
          mergedActivities.length !== (localAcc.activities || []).length ||
          latestLogin !== localAcc.lastLoginAt
        ) {
          changed = true;
        }

        return {
          ...localAcc,
          password: useCloudPw ? cloudAcc.password : localAcc.password,
          passwordUpdatedAt: useCloudPw ? cloudAcc.passwordUpdatedAt : localAcc.passwordUpdatedAt,
          lastLoginAt: latestLogin,
          cloudSyncedAt: cloudAcc.cloudSyncedAt,
          activities: mergedActivities
        };
      });

      if (changed) {
        saveStoredUserAccounts(merged, true);
      }
      return merged;
    } catch {
      return getStoredUserAccounts();
    } finally {
      activeAccountHydrationPromise = null;
    }
  })();

  return activeAccountHydrationPromise;
}

function appendAccountActivityLocal(
  accountId: string,
  action: string,
  detail?: string,
  extraPatch?: Partial<StoredUserAccount>
): StoredUserAccount | null {
  const accounts = getStoredUserAccounts();
  let updatedTarget: StoredUserAccount | null = null;
  const nowIso = new Date().toISOString();
  const entry: UserActivityEntry = {
    id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: nowIso,
    action,
    detail
  };

  const next = accounts.map((acc) => {
    if (acc.id !== accountId) return acc;
    updatedTarget = {
      ...acc,
      ...extraPatch,
      activities: [entry, ...(acc.activities || [])].slice(0, 30)
    };
    return updatedTarget;
  });

  if (updatedTarget) {
    saveStoredUserAccounts(next, true);
  }
  return updatedTarget;
}

export function recordUserActivity(action: string, detail?: string, targetUserId?: string): void {
  const userId = targetUserId || getActiveAuthSession()?.userId;
  if (!userId) return;
  const updated = appendAccountActivityLocal(userId, action, detail);
  if (updated) {
    void syncAccountToCloud(updated);
  }
}

export async function authenticateUser(
  usernameInput: string,
  passwordInput: string
): Promise<{ ok: true; session: AuthSession } | { ok: false; error: string }> {
  const cleanUser = usernameInput.trim().toLowerCase();
  if (!cleanUser) {
    return { ok: false, error: 'Please select or enter a username.' };
  }
  if (!passwordInput) {
    return { ok: false, error: 'Please enter your password.' };
  }

  // Pull latest cloud credentials so password changes on another PC take effect immediately
  const accounts = await hydrateAccountsFromSupabase();
  const matched = accounts.find(
    (a) => a.username.toLowerCase() === cleanUser || a.id === cleanUser
  );

  if (!matched || matched.password !== passwordInput) {
    return { ok: false, error: 'Invalid username or password.' };
  }

  const signedInAt = new Date().toISOString();
  const session: AuthSession = {
    userId: matched.id,
    username: matched.username,
    displayName: matched.displayName,
    role: matched.role,
    signedInAt
  };

  if (typeof window !== 'undefined') {
    window.localStorage.setItem(AUTH_SESSION_STORAGE_KEY, JSON.stringify(session));
  }

  const updated = appendAccountActivityLocal(matched.id, 'Signed in', 'Active desktop session started', {
    lastLoginAt: signedInAt
  });
  if (updated) {
    void syncAccountToCloud(updated);
  }
  logAppActivity({
    category: 'AUTH',
    action: 'Signed In',
    summary: `${matched.displayName} signed into workspace`,
    userId: matched.id,
    username: matched.displayName,
    details: { role: matched.role }
  });
  dispatchAuthUpdatedEvent();
  return { ok: true, session };
}

export async function changeUserPassword(
  userId: string,
  currentPassword: string,
  newPassword: string,
  confirmPassword: string
): Promise<{ ok: true; cloudSynced: boolean } | { ok: false; error: string }> {
  if (!currentPassword) {
    return { ok: false, error: 'Please enter your current password.' };
  }
  if (newPassword.length < 4) {
    return { ok: false, error: 'New password must be at least 4 characters.' };
  }
  if (newPassword !== confirmPassword) {
    return { ok: false, error: 'New password and confirmation do not match.' };
  }
  if (newPassword === currentPassword) {
    return { ok: false, error: 'New password must differ from your current password.' };
  }

  const accounts = await hydrateAccountsFromSupabase();
  const target = accounts.find((a) => a.id === userId);
  if (!target) {
    return { ok: false, error: 'Account not found.' };
  }
  if (target.password !== currentPassword) {
    return { ok: false, error: 'Current password is incorrect.' };
  }

  const nowIso = new Date().toISOString();
  const updated = appendAccountActivityLocal(userId, 'Password changed', 'Credentials updated', {
    password: newPassword,
    passwordUpdatedAt: nowIso
  });

  const cloudSynced = updated ? await syncAccountToCloud(updated) : false;
  logAppActivity({
    category: 'AUTH',
    action: 'Password Changed',
    summary: `${target.displayName} updated account password`,
    userId: target.id,
    username: target.displayName,
    details: { cloudSynced }
  });
  return { ok: true, cloudSynced };
}

export function signOutUser(): void {
  const session = getActiveAuthSession();
  if (session) {
    const updated = appendAccountActivityLocal(session.userId, 'Signed out', 'Session ended');
    if (updated) {
      void syncAccountToCloud(updated);
    }
    logAppActivity({
      category: 'AUTH',
      action: 'Signed Out',
      summary: `${session.displayName} signed out`,
      userId: session.userId,
      username: session.displayName
    });
  }
  if (typeof window !== 'undefined') {
    window.localStorage.removeItem(AUTH_SESSION_STORAGE_KEY);
    dispatchAuthUpdatedEvent();
  }
}

let activeAccountRealtimeRefs = 0;
let accountRealtimeChannel: any = null;
let removeAccountListeners: (() => void) | null = null;

export function subscribeAccountsRealtime(): () => void {
  if (typeof window === 'undefined') return () => {};
  activeAccountRealtimeRefs += 1;

  if (activeAccountRealtimeRefs === 1) {
    const handleStorage = (ev: StorageEvent) => {
      if (ev.key === AUTH_SESSION_STORAGE_KEY || ev.key === USER_ACCOUNTS_STORAGE_KEY) {
        dispatchAuthUpdatedEvent();
      }
    };
    window.addEventListener('storage', handleStorage);

    const handleFocus = () => {
      void hydrateAccountsFromSupabase();
    };
    window.addEventListener('focus', handleFocus);

    removeAccountListeners = () => {
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('focus', handleFocus);
    };

    if (supabase && isSupabaseConfigured()) {
      accountRealtimeChannel = supabase
        .channel('ekdant-accounts-live-sync')
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: ACCOUNTS_TABLE },
          () => {
            void hydrateAccountsFromSupabase();
          }
        )
        .subscribe();

      void hydrateAccountsFromSupabase();
    }
  }

  return () => {
    activeAccountRealtimeRefs = Math.max(0, activeAccountRealtimeRefs - 1);
    if (activeAccountRealtimeRefs === 0) {
      if (accountRealtimeChannel && supabase) {
        void supabase.removeChannel(accountRealtimeChannel);
        accountRealtimeChannel = null;
      }
      if (removeAccountListeners) {
        removeAccountListeners();
        removeAccountListeners = null;
      }
    }
  };
}
