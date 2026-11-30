// Tenant Notifications inbox.
//
// Backed by GET /api/notifications (user-scoped, not org-scoped).
// Same backend that powers averrow-ops's notification bell.
//
// Phase B sprint 2 — viewer-only. Mark-read / snooze / done
// mutations port in subsequent sprints.

import { useState } from 'react';
import { Bell, Inbox, Clock, Building2, type LucideIcon } from 'lucide-react';
import { PageState, pageStateKind } from '@averrow/shared/ui';
import { useTenantNotifications, type Notification } from '@/lib/notifications';
import { cn } from '@/lib/cn';
import { useAuth } from '@/lib/auth';
import { switchOrg, safeTenantPath } from '@/lib/tenantSwitch';

export function Notifications() {
  const { data, isLoading, error, refetch } = useTenantNotifications();
  const { user } = useAuth();
  const orgs = user?.organizations ?? [];
  const multiOrg = orgs.length >= 2;
  const currentOrgId = user?.organization?.id ?? null;
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switchingId, setSwitchingId] = useState<string | null>(null);

  // A notification from another tenant: switch there first (full reload), then
  // land on its link. The link is validated as an in-app path (safeTenantPath).
  const openInOrg = async (n: Notification) => {
    if (n.org_id == null || switchingId) return;
    setSwitchError(null);
    setSwitchingId(n.id);
    try {
      await switchOrg(n.org_id, undefined, safeTenantPath(n.link));
    } catch (e) {
      setSwitchError(e instanceof Error ? e.message : "Couldn't switch tenant. Try again.");
      setSwitchingId(null);
    }
  };
  // Error only replaces the list when there is nothing to show; a failed
  // background refetch keeps the stale list on screen.
  const kind = pageStateKind({
    isLoading,
    isError: !!error && !data,
    isEmpty: !!data && data.notifications.length === 0,
  });

  return (
    <div className="max-w-4xl space-y-6">
      <header>
        <h1 className="text-[28px] font-bold text-[var(--text-primary)] tracking-tight">Notifications</h1>
        <p className="mt-1 text-sm text-[var(--text-tertiary)]">
          Personal feed: alert digests, briefings, and platform updates for your account.
        </p>
      </header>

      {data && (
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
          <RollupCard label="Unread" value={data.unread_count} icon={Bell} tone={data.unread_count > 0 ? 'warn' : 'neutral'} />
          <RollupCard label="Total" value={data.notifications.length} icon={Inbox} tone="neutral" />
          <RollupCard
            label="Snoozed"
            value={data.notifications.filter((n) => n.state === 'snoozed').length}
            icon={Clock}
            tone="neutral"
          />
        </div>
      )}

      {kind === 'loading' && <PageState kind="loading" layout="card" title="Loading notifications…" />}
      {kind === 'error' && (
        <PageState
          kind="error"
          layout="card"
          title="Couldn't load notifications"
          description={error?.message}
          onRetry={() => { void refetch(); }}
        />
      )}
      {kind === 'empty' && (
        <PageState
          kind="empty"
          layout="card"
          icon={<Inbox size={24} aria-hidden />}
          title="Inbox zero."
          description="No notifications waiting for you."
        />
      )}
      {error && data && (
        <PageState
          kind="error"
          layout="inline"
          title="Couldn't refresh notifications"
          description={`${error.message} Showing the last loaded list.`}
          onRetry={() => { void refetch(); }}
        />
      )}
      {switchError && (
        <p role="alert" className="rounded-lg border border-[var(--sev-critical-border)] bg-[var(--sev-critical-bg)] px-3 py-2 text-[13px] text-[var(--sev-critical-text)]">
          {switchError}
        </p>
      )}
      {data && data.notifications.length > 0 && (
        <section className="space-y-2">
          {data.notifications.map((n) => {
            const orgName = multiOrg && n.org_id != null ? orgs.find((o) => o.id === n.org_id)?.name ?? null : null;
            const otherOrg = orgName !== null && n.org_id !== currentOrgId;
            return (
              <NotificationRow
                key={n.id}
                notification={n}
                orgName={orgName}
                onOpenInOrg={otherOrg ? () => { void openInOrg(n); } : undefined}
                switching={switchingId === n.id}
                switchBusy={switchingId !== null}
              />
            );
          })}
        </section>
      )}
    </div>
  );
}

function NotificationRow({
  notification: n, orgName, onOpenInOrg, switching, switchBusy,
}: {
  notification: Notification;
  /** Tenant label; only set when the user has 2+ tenants. */
  orgName?: string | null;
  /** Set for a notification that belongs to another tenant. */
  onOpenInOrg?: () => void;
  switching?: boolean;
  switchBusy?: boolean;
}) {
  const isUnread = n.state === 'unread';
  const Border =
    n.severity === 'critical' ? 'border-l-[var(--sev-critical)]' :
    n.severity === 'high'     ? 'border-l-[var(--sev-high)]'     :
    n.severity === 'medium'   ? 'border-l-[var(--sev-medium)]'   :
                                'border-l-[var(--border-base)]';

  return (
    <article
      className={cn(
        'rounded-r-xl rounded-l-none border-l-2 bg-bg-card p-4 transition-colors motion-reduce:transition-none',
        Border,
        isUnread ? 'bg-[color-mix(in_srgb,var(--primary)_5%,transparent)]' : '',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap mb-1">
            {isUnread && <span className="w-1.5 h-1.5 rounded-full bg-primary" aria-label="unread" />}
            <span className="text-[12px] text-[var(--text-tertiary)]">
              {n.type.replace(/_/g, ' ')}
            </span>
            <span aria-hidden="true" className="text-[12px] text-[var(--text-tertiary)]">·</span>
            <span className="text-[12px] text-[var(--text-tertiary)]">{n.severity}</span>
          </div>
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">{n.title}</h3>
          {orgName && (
            <p className="mt-1 inline-flex max-w-full items-center gap-1 rounded-full border border-[var(--border-base)] px-2 py-0.5 text-[12px] text-[var(--text-secondary)]">
              <Building2 size={12} aria-hidden="true" className="shrink-0" />
              <span className="truncate">{orgName}</span>
            </p>
          )}
          <p className="text-[13px] text-[var(--text-secondary)] mt-1 leading-relaxed">{n.message}</p>
          {n.recommended_action && (
            <p className="text-[12px] text-[var(--primary-text)] mt-2">→ {n.recommended_action}</p>
          )}
          {onOpenInOrg && (
            <button
              type="button"
              onClick={onOpenInOrg}
              disabled={switchBusy}
              className="ds-focusable mt-2 inline-flex min-h-11 items-center rounded-md px-1 text-[13px] font-medium text-[var(--primary-text)] hover:underline disabled:opacity-60 md:min-h-0"
            >
              {switching ? `Switching to ${orgName}…` : n.link ? `Switch to ${orgName} and open` : `Switch to ${orgName}`}
            </button>
          )}
        </div>
        <span className="text-[12px] font-mono text-[var(--text-tertiary)] flex-shrink-0">
          {relativeTime(n.created_at)}
        </span>
      </div>
    </article>
  );
}

function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return 'just now';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function RollupCard({
  label, value, icon: Icon, tone,
}: {
  label: string; value: number;
  icon: LucideIcon;
  tone: 'neutral' | 'warn';
}) {
  const accent = tone === 'warn' ? 'text-[var(--sev-medium-text)]' : 'text-[var(--text-primary)]';
  return (
    <div className="rounded-xl border border-[var(--border-base)] bg-bg-card p-4">
      <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--text-tertiary)] mb-1">
        <Icon size={11} /><span>{label}</span>
      </div>
      <div className={`text-3xl font-bold tabular-nums ${accent}`}>{value}</div>
    </div>
  );
}
