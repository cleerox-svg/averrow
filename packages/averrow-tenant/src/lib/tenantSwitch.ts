// Tenant switching (option B). One login can belong to several tenant orgs;
// the server remembers the chosen one on the session (POST /api/auth/switch-org
// issues a new access token and updates the session's active org; the
// refresh cookie is not rotated).
//
// The client side of a switch is deliberately blunt: new token in memory, wipe
// every cache, tell the other tabs, then a FULL page load of /tenant/. A
// reload is the only way to be sure no module-level state, in-flight request
// or cached row from the previous tenant survives.

import { apiPost, ApiHttpError, setToken, signalAuthLost } from './api';
import { queryClient } from './queryClient';

/** localStorage key AuthProvider caches the user under (see lib/auth.tsx). */
export const USER_CACHE_KEY = 'averrow-tenant-user';
export const SESSION_CHANNEL = 'averrow-tenant-session';
/** Fallback transport for browsers without BroadcastChannel (a `storage` event). */
export const SESSION_STORAGE_KEY = 'averrow-tenant-session-event';

/** Generated once per page load; tags our own broadcasts so this tab ignores them. */
export const TAB_ID: string =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** Set once this tab has started its own switch navigation: it must not be reloaded out from under it. */
let navigating = false;
/** Test hook. */
export function resetNavigatingForTests(): void { navigating = false; }

export interface OrgSwitchedMessage { type: 'org-switched'; org_id: number; from?: string }

/** Thin wrappers so tests can observe navigation (jsdom's location is unforgeable). */
export const pageNav = {
  assign: (url: string): void => { window.location.assign(url); },
  reload: (): void => { window.location.reload(); },
};

interface SwitchOrgResponse { access_token: string; expires_in: number; me: unknown }

/**
 * Basename-relative in-app path from a notification / `from` link, or null if
 * it isn't a plain same-app path. Accepts `/alerts/5?x=1` and `/tenant/alerts/5`.
 * Rejects anything that could leave the origin or the app (`//host`, `http:`,
 * backslashes, control chars).
 */
export function safeTenantPath(link: string | null | undefined): string | null {
  if (!link) return null;
  let p = link.trim();
  if (p === '/tenant' || p.startsWith('/tenant/') || p.startsWith('/tenant?')) p = p.slice('/tenant'.length) || '/';
  if (!p.startsWith('/') || p.startsWith('//')) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(p)) return null;
  if (!/^\/[A-Za-z0-9\-._~/%?=&#:+,@!$'()*;]*$/.test(p)) return null;
  return p;
}

/** Message for a failed switch; 404 = no longer a member, 403 = staff. */
export function switchOrgErrorMessage(e: unknown): string {
  if (e instanceof ApiHttpError) {
    if (e.status === 404) return "You're no longer a member of that tenant.";
    if (e.status === 403) return "Staff accounts can't switch tenants.";
    if (e.status === 401 && e.refreshTransient) return "Couldn't switch tenants right now — check your connection and try again.";
    if (e.status === 401) return 'Your session has ended. Sign in again.';
    if (e.status === 429) return 'Too many tenant switches — wait a minute and try again.';
  }
  return e instanceof Error && e.message ? e.message : "Couldn't switch tenant. Try again.";
}

function broadcastOrgSwitched(orgId: number): void {
  const msg: OrgSwitchedMessage = { type: 'org-switched', org_id: orgId, from: TAB_ID };
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel(SESSION_CHANNEL);
      ch.postMessage(msg);
      ch.close();
      return;
    } catch { /* fall through to the storage event */ }
  }
  try {
    // A `storage` event fires in OTHER tabs when the value changes.
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ ...msg, t: Date.now() }));
    localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch { /* storage blocked: other tabs reload on their next 401 / visit */ }
}

function parseOrgSwitched(raw: unknown): OrgSwitchedMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (m.type !== 'org-switched' || typeof m.org_id !== 'number') return null;
  return { type: 'org-switched', org_id: m.org_id, from: typeof m.from === 'string' ? m.from : undefined };
}

/** Subscribe to other tabs' switches. Returns an unsubscribe function. */
export function listenForOrgSwitch(onSwitch: (orgId: number) => void): () => void {
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(SESSION_CHANNEL);
      channel.onmessage = (e: MessageEvent) => {
        const m = parseOrgSwitched(e.data);
        if (m && m.from !== TAB_ID && !navigating) onSwitch(m.org_id);
      };
    } catch { channel = null; }
  }
  const onStorage = (e: StorageEvent) => {
    if (e.key !== SESSION_STORAGE_KEY || !e.newValue) return;
    try {
      const m = parseOrgSwitched(JSON.parse(e.newValue));
      if (m && m.from !== TAB_ID && !navigating) onSwitch(m.org_id);
    } catch { /* ignore malformed */ }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener('storage', onStorage);
    channel?.close();
  };
}

/**
 * Switch the session to `orgId`. Throws (with a user-presentable message) on
 * failure; on success it never returns normally in a browser: it navigates.
 *
 * @param remember  Persist "open my last tenant next time"; omit to leave the saved choice alone.
 * @param redirectTo  Basename-relative path to land on after the reload (validated).
 */
export async function switchOrg(orgId: number, remember?: boolean, redirectTo?: string | null): Promise<void> {
  let data: SwitchOrgResponse;
  try {
    const res = await apiPost<SwitchOrgResponse>('/api/auth/switch-org', {
      org_id: orgId,
      ...(remember === undefined ? {} : { remember }),
    });
    data = res.data;
  } catch (e) {
    // apiPost already refreshed the access token once on a 401 and retried once
    // (e.g. "Access token about to expire; refresh first"). A 401 that is still
    // here means the session is dead: end it through the existing auth flow.
    // (A refresh that merely FAILED, with a network error or 5xx, keeps the user signed in.)
    if (e instanceof ApiHttpError && e.status === 401 && !e.refreshTransient) signalAuthLost();
    throw new Error(switchOrgErrorMessage(e));
  }
  if (!data?.access_token) throw new Error("Couldn't switch tenant. Try again.");

  setToken(data.access_token);
  queryClient.clear();
  try { localStorage.removeItem(USER_CACHE_KEY); } catch { /* storage blocked */ }
  // From here this tab is navigating itself; its own listener must stay quiet.
  navigating = true;
  broadcastOrgSwitched(orgId);
  const target = safeTenantPath(redirectTo);
  pageNav.assign(`/tenant${target && target !== '/' ? target : '/'}`);
}
