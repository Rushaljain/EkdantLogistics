// Ekdant Logistics - Multi-User Supabase Auth & Session Directory Store
// Maps simple staff usernames to internal Supabase Auth accounts cleanly, without
// embedding plaintext passwords or credential tables in the frontend bundle.

import type { User as SupabaseUser } from '@supabase/supabase-js';
import { isSupabaseConfigured, supabase } from './supabaseClient.ts';
import { logAppActivity } from './activityLogger.ts';

export const AUTH_SESSION_STORAGE_KEY = 'ekdant_auth_session_v1';
const AUTH_META_STORAGE_KEY = 'ekdant_auth_meta_v1';
const LEGACY_ACCOUNTS_STORAGE_KEY = 'ekdant_user_accounts_v1';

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
  email: string;
  authMode: 'supabase' | 'local';
  passwordUpdatedAt?: string;
  lastLoginAt?: string;
  activities: UserActivityEntry[];
}

export interface AuthSession {
  userId: string;
  username: string;
  displayName: string;
  role: string;
  email: string;
  signedInAt: string;
  authMode: 'supabase' | 'local';
  ghost?: boolean;
}

export const DEFAULT_USER_ACCOUNTS: ReadonlyArray<{
  id: string;
  username: string;
  displayName: string;
  role: string;
  email: string;
  ghost?: boolean;
}> = [
  { id: 'prashant', username: 'Prashant', displayName: 'Prashant', role: 'Admin', email: 'prashant@ekdant.internal' },
  { id: 'deepali', username: 'Deepali', displayName: 'Deepali', role: 'User', email: 'deepali@ekdant.internal' },
  { id: 'sanskruti', username: 'Sanskruti', displayName: 'Sanskruti', role: 'User', email: 'sanskruti@ekdant.internal' },
  { id: 'vinod', username: 'Vinod', displayName: 'Vinod', role: 'User', email: 'vinod@ekdant.internal' },
  { id: 'sanjay', username: 'Sanjay', displayName: 'Sanjay', role: 'User', email: 'sanjay@atls.co.in' },
  { id: 'girish', username: 'Girish', displayName: 'Girish', role: 'User', email: 'girish@atls.co.in' },
  { id: 'rushal', username: 'Rushal', displayName: 'Rushal', role: 'IT', email: 'rushal@ekdant.internal', ghost: true }
];

export const VISIBLE_USER_ACCOUNTS = DEFAULT_USER_ACCOUNTS.filter((u) => !u.ghost);

interface UserMetaRecord {
  lastLoginAt?: string;
  passwordUpdatedAt?: string;
  activities: UserActivityEntry[];
}

function purgeLegacyAccountCache(): void {
  if (typeof window === 'undefined') return;
  try {
    if (window.localStorage.getItem(LEGACY_ACCOUNTS_STORAGE_KEY) !== null) {
      window.localStorage.removeItem(LEGACY_ACCOUNTS_STORAGE_KEY);
    }
  } catch {
    // non-fatal
  }
}

function dispatchAuthUpdatedEvent(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ekdant-auth-updated'));
  }
}

function readAuthMetaMap(): Record<string, UserMetaRecord> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(AUTH_META_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, UserMetaRecord>) : {};
  } catch {
    return {};
  }
}

function writeAuthMetaMap(map: Record<string, UserMetaRecord>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(AUTH_META_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // non-fatal
  }
}

function appendLocalMetaActivity(
  userId: string,
  action: string,
  detail?: string,
  extraPatch?: Partial<UserMetaRecord>
): void {
  const map = readAuthMetaMap();
  const prev = map[userId] || { activities: [] };
  const entry: UserActivityEntry = {
    id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    action,
    detail
  };
  map[userId] = {
    ...prev,
    ...extraPatch,
    activities: [entry, ...(prev.activities || [])].slice(0, 30)
  };
  writeAuthMetaMap(map);
}

function findDirectoryUser(identifier: string) {
  const clean = identifier.trim().toLowerCase();
  if (!clean) return undefined;
  const exact = DEFAULT_USER_ACCOUNTS.find(
    (u) =>
      u.id === clean ||
      u.username.toLowerCase() === clean ||
      u.email.toLowerCase() === clean
  );
  if (exact) return exact;
  if (clean.includes('@')) {
    const localPart = clean.split('@')[0] || '';
    return DEFAULT_USER_ACCOUNTS.find((u) => localPart === u.id || localPart.includes(u.id));
  }
  return undefined;
}

function buildSessionFromSupabaseUser(
  user: SupabaseUser,
  existingSignedInAt?: string
): AuthSession {
  const email = (user.email || '').trim().toLowerCase();
  const directoryMatch =
    findDirectoryUser(email) ||
    findDirectoryUser(String(user.user_metadata?.username || ''));

  const localPart = (email.split('@')[0] || 'operator').trim();
  const titleLocal = localPart ? localPart.charAt(0).toUpperCase() + localPart.slice(1) : 'Operator';

  const resolvedRole = String(
    user.app_metadata?.role ||
      user.user_metadata?.role ||
      directoryMatch?.role ||
      'User'
  );
  const resolvedGhost = Boolean(
    user.app_metadata?.ghost ??
      user.user_metadata?.ghost ??
      directoryMatch?.ghost ??
      false
  );

  return {
    userId: directoryMatch?.id || user.id,
    username: String(user.user_metadata?.username || directoryMatch?.username || titleLocal),
    displayName: String(
      user.user_metadata?.display_name ||
        user.user_metadata?.full_name ||
        directoryMatch?.displayName ||
        titleLocal
    ),
    role: resolvedRole,
    email: email || directoryMatch?.email || '',
    signedInAt: existingSignedInAt || new Date().toISOString(),
    authMode: 'supabase',
    ghost: resolvedGhost || undefined
  };
}

function persistAuthSession(session: AuthSession | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!session) {
      window.localStorage.removeItem(AUTH_SESSION_STORAGE_KEY);
    } else {
      window.localStorage.setItem(AUTH_SESSION_STORAGE_KEY, JSON.stringify(session));
    }
  } catch {
    // non-fatal
  }
}

export function getActiveAuthSession(): AuthSession | null {
  if (typeof window === 'undefined') return null;
  purgeLegacyAccountCache();
  try {
    const raw = window.localStorage.getItem(AUTH_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AuthSession> | null;
    if (!parsed?.userId || !parsed?.displayName) return null;
    return {
      userId: parsed.userId,
      username: parsed.username || parsed.displayName,
      displayName: parsed.displayName,
      role: parsed.role || 'User',
      email: parsed.email || `${parsed.userId}@ekdant.internal`,
      signedInAt: parsed.signedInAt || new Date().toISOString(),
      authMode: parsed.authMode === 'local' ? 'local' : 'supabase',
      ghost: parsed.ghost ? true : undefined
    };
  } catch {
    return null;
  }
}

export function getActiveUserAccount(): StoredUserAccount | null {
  const session = getActiveAuthSession();
  if (!session) return null;
  const meta = readAuthMetaMap()[session.userId];
  return {
    id: session.userId,
    username: session.username,
    displayName: session.displayName,
    role: session.role,
    email: session.email,
    authMode: session.authMode,
    lastLoginAt: meta?.lastLoginAt || session.signedInAt,
    passwordUpdatedAt: meta?.passwordUpdatedAt,
    activities: meta?.activities || []
  };
}

export function isGhostUser(identifier?: string | null): boolean {
  const clean = (identifier || '').trim().toLowerCase();
  if (!clean) return false;
  if (
    DEFAULT_USER_ACCOUNTS.some(
      (u) =>
        u.ghost === true &&
        (u.id === clean || u.username.toLowerCase() === clean || u.email.toLowerCase() === clean)
    )
  ) {
    return true;
  }
  if (clean.includes('@')) {
    const localPart = clean.split('@')[0] || '';
    if (localPart.includes('rushal')) return true;
  }
  const active = getActiveAuthSession();
  if (
    active?.ghost &&
    (active.userId.toLowerCase() === clean ||
      active.username.toLowerCase() === clean ||
      active.email.toLowerCase() === clean)
  ) {
    return true;
  }
  return false;
}

export function getCurrentOperatorName(): string {
  const session = getActiveAuthSession();
  if (!session) return 'Logistics Operator';
  if (isGhostUser(session.userId) || isGhostUser(session.username)) {
    return 'System';
  }
  return session.displayName || 'Logistics Operator';
}

export function isPrivilegedRole(role?: string | null): boolean {
  const norm = (role || '').trim().toLowerCase();
  return norm === 'admin' || norm === 'it';
}

export function isAdminRole(role?: string | null): boolean {
  return (role || '').trim().toLowerCase() === 'admin';
}

export function isAdminOrITActive(): boolean {
  const session = getActiveAuthSession();
  return isPrivilegedRole(session?.role);
}

export function isAdminActive(): boolean {
  const session = getActiveAuthSession();
  return isAdminRole(session?.role);
}

export function recordUserActivity(action: string, detail?: string, targetUserId?: string): void {
  const userId = targetUserId || getActiveAuthSession()?.userId;
  if (!userId) return;
  appendLocalMetaActivity(userId, action, detail);
  dispatchAuthUpdatedEvent();
}

export async function authenticateUser(
  emailInput: string,
  passwordInput: string
): Promise<{ ok: true; session: AuthSession } | { ok: false; error: string }> {
  const cleanEmail = emailInput.trim().toLowerCase();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return { ok: false, error: 'Please enter a valid email address.' };
  }
  if (!passwordInput) {
    return { ok: false, error: 'Please enter your password.' };
  }

  const matched = findDirectoryUser(cleanEmail);

  if (supabase && isSupabaseConfigured()) {
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password: passwordInput
      });
      if (error || !data?.user) {
        const msg = String(error?.message || '').toLowerCase();
        if (msg.includes('invalid login credentials') || msg.includes('invalid_credentials')) {
          return { ok: false, error: 'Invalid email or password.' };
        }
        return { ok: false, error: error?.message || 'Unable to sign in with Supabase Auth.' };
      }

      const session = buildSessionFromSupabaseUser(data.user);
      persistAuthSession(session);
      appendLocalMetaActivity(session.userId, 'Signed in', 'Authenticated via Supabase Auth', {
        lastLoginAt: session.signedInAt
      });
      logAppActivity({
        category: 'AUTH',
        action: 'Signed In',
        summary: `${session.displayName} signed into workspace`,
        userId: session.userId,
        username: session.displayName,
        details: { role: session.role }
      });
      dispatchAuthUpdatedEvent();
      return { ok: true, session };
    } catch (err: any) {
      return {
        ok: false,
        error: err?.message || 'Authentication service is temporarily unavailable.'
      };
    }
  }

  // Offline local-dev fallback (only active when Supabase env vars are absent)
  if (!matched || passwordInput.length < 4) {
    return { ok: false, error: 'Invalid email or password.' };
  }

  const signedInAt = new Date().toISOString();
  const session: AuthSession = {
    userId: matched.id,
    username: matched.username,
    displayName: matched.displayName,
    role: matched.role,
    email: cleanEmail,
    signedInAt,
    authMode: 'local',
    ghost: matched.ghost || undefined
  };

  persistAuthSession(session);
  appendLocalMetaActivity(matched.id, 'Signed in', 'Local offline workspace session', {
    lastLoginAt: signedInAt
  });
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
  if (newPassword.length < 6) {
    return { ok: false, error: 'New password must be at least 6 characters.' };
  }
  if (newPassword !== confirmPassword) {
    return { ok: false, error: 'New password and confirmation do not match.' };
  }
  if (newPassword === currentPassword) {
    return { ok: false, error: 'New password must differ from your current password.' };
  }

  const session = getActiveAuthSession();
  if (!session || session.userId !== userId) {
    return { ok: false, error: 'Active account session not found.' };
  }

  const nowIso = new Date().toISOString();

  if (supabase && isSupabaseConfigured()) {
    try {
      const { error: verifyErr } = await supabase.auth.signInWithPassword({
        email: session.email,
        password: currentPassword
      });
      if (verifyErr) {
        return { ok: false, error: 'Current password is incorrect.' };
      }

      const { error: updateErr } = await supabase.auth.updateUser({
        password: newPassword
      });
      if (updateErr) {
        return {
          ok: false,
          error: updateErr.message || 'Failed to update password in Supabase Auth.'
        };
      }

      appendLocalMetaActivity(session.userId, 'Password changed', 'Updated in Supabase Auth', {
        passwordUpdatedAt: nowIso
      });
      logAppActivity({
        category: 'AUTH',
        action: 'Password Changed',
        summary: `${session.displayName} updated account password`,
        userId: session.userId,
        username: session.displayName,
        details: { cloudSynced: true }
      });
      dispatchAuthUpdatedEvent();
      return { ok: true, cloudSynced: true };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Password update failed.' };
    }
  }

  appendLocalMetaActivity(session.userId, 'Password changed', 'Local dev session', {
    passwordUpdatedAt: nowIso
  });
  logAppActivity({
    category: 'AUTH',
    action: 'Password Changed',
    summary: `${session.displayName} updated account password`,
    userId: session.userId,
    username: session.displayName,
    details: { cloudSynced: false }
  });
  dispatchAuthUpdatedEvent();
  return { ok: true, cloudSynced: false };
}

export function signOutUser(): void {
  const session = getActiveAuthSession();
  if (session) {
    appendLocalMetaActivity(session.userId, 'Signed out', 'Session ended');
    logAppActivity({
      category: 'AUTH',
      action: 'Signed Out',
      summary: `${session.displayName} signed out`,
      userId: session.userId,
      username: session.displayName
    });
  }
  persistAuthSession(null);
  dispatchAuthUpdatedEvent();
  if (supabase && isSupabaseConfigured()) {
    void supabase.auth.signOut().catch((err) => {
      console.warn('[AuthStore] Supabase signOut notice:', err);
    });
  }
}

let activeAccountRealtimeRefs = 0;
let unsubscribeAuthListener: (() => void) | null = null;
let removeWindowListeners: (() => void) | null = null;

export function subscribeAccountsRealtime(): () => void {
  if (typeof window === 'undefined') return () => {};
  purgeLegacyAccountCache();
  activeAccountRealtimeRefs += 1;

  if (activeAccountRealtimeRefs === 1) {
    const handleStorage = (ev: StorageEvent) => {
      if (
        ev.key === AUTH_SESSION_STORAGE_KEY ||
        ev.key === AUTH_META_STORAGE_KEY ||
        (ev.key && /^sb-.*-auth-token$/.test(ev.key))
      ) {
        dispatchAuthUpdatedEvent();
      }
    };
    window.addEventListener('storage', handleStorage);
    removeWindowListeners = () => {
      window.removeEventListener('storage', handleStorage);
    };

    if (supabase && isSupabaseConfigured()) {
      void supabase.auth.getSession().then(({ data }) => {
        const current = getActiveAuthSession();
        if (data?.session?.user) {
          const reconciled = buildSessionFromSupabaseUser(
            data.session.user,
            current?.signedInAt
          );
          persistAuthSession(reconciled);
          dispatchAuthUpdatedEvent();
        } else if (current?.authMode === 'supabase') {
          persistAuthSession(null);
          dispatchAuthUpdatedEvent();
        }
      });

      const { data: authSub } = supabase.auth.onAuthStateChange((event, supaSession) => {
        if (event === 'SIGNED_OUT' || !supaSession?.user) {
          if (getActiveAuthSession()?.authMode === 'supabase') {
            persistAuthSession(null);
            dispatchAuthUpdatedEvent();
          }
          return;
        }
        const current = getActiveAuthSession();
        const reconciled = buildSessionFromSupabaseUser(
          supaSession.user,
          current?.signedInAt
        );
        persistAuthSession(reconciled);
        dispatchAuthUpdatedEvent();
      });

      unsubscribeAuthListener = () => {
        authSub.subscription.unsubscribe();
      };
    }
  }

  return () => {
    activeAccountRealtimeRefs = Math.max(0, activeAccountRealtimeRefs - 1);
    if (activeAccountRealtimeRefs === 0) {
      if (unsubscribeAuthListener) {
        unsubscribeAuthListener();
        unsubscribeAuthListener = null;
      }
      if (removeWindowListeners) {
        removeWindowListeners();
        removeWindowListeners = null;
      }
    }
  };
}
