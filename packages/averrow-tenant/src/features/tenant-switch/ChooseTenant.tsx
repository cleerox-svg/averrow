// /choose — tenant picker for a login that manages several tenants.
//
// Standalone page (outside <Shell/>): nothing org-scoped mounts here, so no
// tenant data is fetched until a tenant is chosen. Reached after sign-in when
// the session has no active org (org_selection_required), and from the
// sidebar switcher's "All tenants…".

import { useEffect, useId, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { Card, Badge, Switch } from '@averrow/shared/ui';
import { clearAppHint, HOME_NO_REDIRECT_URL } from '@averrow/shared/auth';
import type { SharedAuthOrganizationSummary } from '@averrow/shared/auth';
import { useAuth } from '@/lib/auth';
import { switchOrg, safeTenantPath } from '@/lib/tenantSwitch';
import { AverrowLogo } from '@/layout/AverrowLogo';
import { TenantAvatar } from './TenantAvatar';

const sentenceCase = (v: string) => (v ? v.charAt(0).toUpperCase() + v.slice(1) : v);

export function ChooseTenant() {
  const { user, loading, logout } = useAuth();
  const location = useLocation();
  const toggleId = useId();
  const errorId = useId();
  const orgs = user?.organizations ?? [];
  const [remember, setRemember] = useState<boolean>(user?.tenant_open_last ?? true);
  const [pendingId, setPendingId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Same logged-out guard as <Shell/>.
  useEffect(() => {
    if (!loading && !user) {
      clearAppHint();
      window.location.replace(HOME_NO_REDIRECT_URL);
    }
  }, [loading, user]);

  // The saved preference arrives with /me; follow it until the user touches the toggle.
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!touched && typeof user?.tenant_open_last === 'boolean') setRemember(user.tenant_open_last);
  }, [touched, user?.tenant_open_last]);

  if (loading || !user) {
    return (
      <div className="h-full flex items-center justify-center bg-bg-page">
        <div className="text-[12px] text-[var(--text-tertiary)]">
          {loading ? 'Loading…' : 'Redirecting to sign in…'}
        </div>
      </div>
    );
  }
  // Nothing to choose between: straight into the app (also covers staff).
  if (orgs.length < 2) return <Navigate to="/" replace />;

  const fromState = (location.state as { from?: unknown } | null)?.from;
  const from = typeof fromState === 'string' ? safeTenantPath(fromState) : null;
  const currentId = user.organization?.id ?? null;

  const choose = async (org: SharedAuthOrganizationSummary) => {
    if (pendingId !== null) return;
    setError(null);
    setPendingId(org.id);
    try {
      await switchOrg(org.id, remember, from === '/choose' ? null : from);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't switch tenant. Try again.");
      setPendingId(null);
    }
  };

  return (
    <div className="min-h-full bg-bg-page px-4 py-8 md:py-12" style={{ paddingInline: 'max(16px, env(safe-area-inset-left, 0px))' }}>
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
        <AverrowLogo />

        <header className="space-y-1.5">
          <h1 className="text-[26px] font-semibold tracking-tight text-[var(--text-primary)] md:text-[30px]">Choose a tenant</h1>
          <p className="max-w-[60ch] text-[14px] text-[var(--text-secondary)]">
            You manage {orgs.length} tenants. You can switch at any time from the sidebar.
          </p>
        </header>

        {error && (
          <p id={errorId} role="alert" className="rounded-lg border border-[var(--sev-critical-border)] bg-[var(--sev-critical-bg)] px-3 py-2 text-[13px] text-[var(--sev-critical-text)]">
            {error}
          </p>
        )}

        <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-label="Tenants">
          {orgs.map((org) => {
            const isCurrent = org.id === currentId;
            const pending = pendingId === org.id;
            const domain = org.primary_brand?.canonical_domain ?? null;
            return (
              <li key={org.id} className="min-w-0">
                <Card variant={isCurrent ? 'active' : 'base'} padding="none" className="h-full">
                  <button
                    type="button"
                    onClick={() => { void choose(org); }}
                    disabled={pendingId !== null}
                    aria-label={`Open ${org.name}`}
                    aria-describedby={error ? errorId : undefined}
                    className="ds-focusable flex h-full min-h-11 w-full flex-col gap-3 rounded-[inherit] p-4 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--primary)_6%,transparent)] disabled:cursor-wait disabled:opacity-70 motion-reduce:transition-none"
                  >
                    <TenantAvatar org={org} size={44} />
                    <span className="min-w-0">
                      <span className="block truncate text-[15px] font-semibold text-[var(--text-primary)]">
                        {pending ? `Opening ${org.name}…` : org.name}
                      </span>
                      {(domain || org.primary_brand?.name) && (
                        <span className="block truncate font-mono text-[12px] text-[var(--text-tertiary)]">
                          {domain ?? org.primary_brand?.name}
                        </span>
                      )}
                    </span>
                    <span className="mt-auto flex flex-wrap items-center gap-1.5">
                      <Badge status="inactive" size="xs" font="sans" label={sentenceCase(org.role)} />
                      {isCurrent && <Badge status="running" size="xs" font="sans" label="Current" />}
                      {org.open_alerts == null ? null : org.open_alerts > 0 ? (
                        <Badge severity="high" size="xs" font="sans" label={`${org.open_alerts} open ${org.open_alerts === 1 ? 'alert' : 'alerts'}`} />
                      ) : (
                        <Badge status="inactive" size="xs" font="sans" label="No open alerts" />
                      )}
                    </span>
                  </button>
                </Card>
              </li>
            );
          })}
        </ul>

        <footer className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 text-[13px] text-[var(--text-secondary)]">
          <div className="flex items-center gap-3">
            <Switch
              checked={remember}
              onCheckedChange={(v) => { setTouched(true); setRemember(v); }}
              aria-labelledby={toggleId}
            />
            <span id={toggleId}>Open my last tenant next time</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="min-w-0 truncate">Signed in as <span className="font-mono text-[var(--text-primary)]">{user.email}</span></span>
            <button
              type="button"
              onClick={() => { void logout(); }}
              className="ds-focusable inline-flex min-h-11 items-center rounded px-2 font-medium text-[var(--primary-text)] hover:underline md:min-h-0"
            >
              Sign out
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
