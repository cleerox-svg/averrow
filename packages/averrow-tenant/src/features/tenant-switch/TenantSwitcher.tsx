// Sidebar tenant switcher (option B). Current tenant + role in the sidebar
// header; the menu lists every tenant (check on the current one) and ends with
// "All tenants…" -> /choose. Hidden for a login with fewer than two tenants.
// On phones the same items open as a bottom sheet (ResponsiveMenu), and since
// the sidebar is the mobile nav drawer, the switcher is reachable there too.

import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, ChevronsUpDown, LayoutGrid } from 'lucide-react';
import { ResponsiveMenu, MenuItem, MenuSeparator } from '@averrow/shared/ui';
import type { SharedAuthOrganizationSummary } from '@averrow/shared/auth';
import { useAuth } from '@/lib/auth';
import { switchOrg } from '@/lib/tenantSwitch';
import { TenantAvatar } from './TenantAvatar';

const sentenceCase = (v: string) => (v ? v.charAt(0).toUpperCase() + v.slice(1) : v);

export const openAlertsLabel = (n: number | null): string | null =>
  n == null ? null : `${n} open ${n === 1 ? 'alert' : 'alerts'}`;

export function TenantSwitcher() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingName, setPendingName] = useState<string | null>(null);

  const orgs = user?.organizations ?? [];
  if (orgs.length < 2) return null;

  const currentId = user?.organization?.id ?? null;
  const current: SharedAuthOrganizationSummary | undefined =
    orgs.find((o) => o.id === currentId)
    ?? (user?.organization ? { ...user.organization, primary_brand: null, open_alerts: null } : undefined);

  const pick = (org: SharedAuthOrganizationSummary) => {
    if (org.id === currentId || pendingName) return;
    setError(null);
    setPendingName(org.name);
    // Success navigates away (full reload). On failure the sidebar (and the
    // mobile drawer, which only closes on a route change) stays open with the error.
    switchOrg(org.id).catch((e: unknown) => {
      setError(e instanceof Error ? e.message : "Couldn't switch tenant. Try again.");
      setPendingName(null);
    });
  };

  const trigger = (
    <button
      type="button"
      aria-label={pendingName ? `Switching to ${pendingName}` : `Switch tenant. Current: ${current?.name ?? 'none selected'}`}
      aria-busy={pendingName ? true : undefined}
      className="ds-focusable flex min-h-11 w-full items-center gap-2.5 rounded-xl border border-[var(--border-base)] bg-bg-card p-2 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] motion-reduce:transition-none"
    >
      {current ? <TenantAvatar org={current} size={32} /> : null}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold text-[var(--text-primary)]">{current?.name ?? 'Choose a tenant'}</span>
        <span className="block truncate text-[12px] text-[var(--text-tertiary)]">
          {pendingName ? `Switching to ${pendingName}…` : `${current?.role ? `${sentenceCase(current.role)} · ` : ''}switch tenant`}
        </span>
      </span>
      <ChevronsUpDown size={14} aria-hidden="true" className="shrink-0 text-[var(--text-tertiary)]" />
    </button>
  );

  return (
    <div className="px-3 pt-3">
      <ResponsiveMenu
        title="Switch tenant"
        trigger={trigger}
        open={open}
        onOpenChange={setOpen}
        align="start"
        width="min(300px, calc(100vw - 24px))"
      >
        {orgs.map((org) => {
          const isCurrent = org.id === currentId;
          const alerts = openAlertsLabel(org.open_alerts);
          return (
            <MenuItem
              key={org.id}
              onSelect={() => pick(org)}
              trailing={isCurrent ? (
                <>
                  <Check size={16} aria-hidden="true" className="text-[var(--primary-text)]" />
                  <span className="sr-only">Current tenant</span>
                </>
              ) : undefined}
              data-testid={`tenant-option-${org.id}`}
            >
              <span className="flex items-center gap-2.5">
                <TenantAvatar org={org} size={28} />
                <span className="min-w-0">
                  <span className="block truncate text-[13px] font-semibold">{org.name}</span>
                  <span className="block truncate text-[12px] font-normal text-[var(--text-tertiary)]">
                    {sentenceCase(org.role)}{alerts ? ` · ${alerts}` : ''}
                  </span>
                </span>
              </span>
            </MenuItem>
          );
        })}
        <MenuSeparator />
        <MenuItem icon={<LayoutGrid />} onSelect={() => navigate('/choose')}>
          All tenants…
        </MenuItem>
      </ResponsiveMenu>
      {error && (
        <p role="alert" className="mt-1.5 px-1 text-[12px] text-[var(--sev-critical-text)]">{error}</p>
      )}
    </div>
  );
}
