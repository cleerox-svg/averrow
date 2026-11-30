// Tenant notification bell: the shared kit's NotificationBell (the one ops uses)
// fed from the tenant's existing user-scoped notification endpoints. With 2+
// tenants each row carries its tenant name, and a row from another tenant
// switches there first (switchOrg: full reload) and then opens its link.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Bell, Settings, X } from 'lucide-react';
import { NotificationBell as KitNotificationBell, type ShellRenderLink } from '@averrow/shared/ui';
import { useAuth } from '@/lib/auth';
import {
  useTenantNotifications, useTenantUnreadCount, useTenantMarkRead, useTenantMarkAllRead,
  type Notification,
} from '@/lib/notifications';
import { switchOrg, safeTenantPath } from '@/lib/tenantSwitch';

const renderLink: ShellRenderLink = (p) => (
  <Link
    to={p.href}
    replace={p.replace}
    className={p.className}
    onClick={p.onClick}
    aria-label={p['aria-label']}
    title={p.title}
    data-testid={p['data-testid']}
  >
    {p.children}
  </Link>
);

/** Unread count + whether an unread critical exists (turns the badge red). */
export function useTenantUnreadSummary(open = false) {
  const { data: count } = useTenantUnreadCount();
  const unread = count ?? 0;
  const list = useTenantNotifications({ enabled: open || unread > 0 });
  const refetch = list.refetch;
  useEffect(() => {
    if (unread > 0) void refetch({ cancelRefetch: false });
  }, [unread, refetch]);
  const hasCritical = (list.data?.notifications ?? []).some((n) => n.state === 'unread' && n.severity === 'critical');
  return { count, hasCritical, list };
}

const MARK_READ_WAIT_MS = 1000;

type BellItem = Notification & { contextLabel: string | null };

export function TenantNotificationBell() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  // One tenant switch at a time: a second tap while one is in flight is ignored.
  const switching = useRef(false);
  const { count, hasCritical, list } = useTenantUnreadSummary(open);
  const markRead = useTenantMarkRead();
  const markAllRead = useTenantMarkAllRead();

  const orgs = useMemo(() => user?.organizations ?? [], [user?.organizations]);
  const multiOrg = orgs.length >= 2;
  const currentOrgId = user?.organization?.id ?? null;

  const items: BellItem[] = useMemo(
    () => (list.data?.notifications ?? []).map((n) => ({
      ...n,
      contextLabel: multiOrg && n.org_id != null ? orgs.find((o) => o.id === n.org_id)?.name ?? null : null,
    })),
    [list.data, multiOrg, orgs],
  );

  const handleActivate = (n: BellItem, close: () => void, replace: boolean) => {
    const path = safeTenantPath(n.link);
    const otherOrg = multiOrg && n.org_id != null && n.contextLabel !== null && n.org_id !== currentOrgId;
    if (otherOrg && n.org_id != null) {
      if (switching.current) return;
      switching.current = true;
      const orgId = n.org_id;
      setSwitchError(null);
      void (async () => {
        // The switch is a full navigation and would abort an in-flight mark-read:
        // let it finish first, but never hold the switch for more than a second.
        if (n.state === 'unread') {
          await Promise.race([
            markRead.mutateAsync(n.id).catch(() => undefined),
            new Promise((r) => setTimeout(r, MARK_READ_WAIT_MS)),
          ]);
        }
        try {
          await switchOrg(orgId, undefined, path);
        } catch (e) {
          setSwitchError(e instanceof Error ? e.message : "Couldn't switch tenant. Try again.");
          switching.current = false;
        }
      })();
      return;
    }
    if (n.state === 'unread') markRead.mutate(n.id);
    if (path) {
      navigate(path, replace ? { replace: true } : undefined);
      close();
    }
  };

  return (
    <KitNotificationBell
      items={items}
      unreadCount={count}
      panelUnreadCount={list.data?.unread_count ?? 0}
      hasCritical={hasCritical}
      loading={!list.data && !list.isError}
      error={list.isError}
      errorHasStaleData={!!list.data}
      onRetry={() => { void list.refetch(); }}
      onMarkAllRead={() => markAllRead.mutate()}
      onActivate={(n, { close, replace }) => handleActivate(n, close, replace)}
      renderBanner={() => switchError ? (
        <p role="alert" className="mx-4 mt-3 rounded-[10px] border border-[var(--sev-critical-border)] bg-[var(--sev-critical-bg)] px-3 py-2 text-[13px] text-[var(--sev-critical-text)]">
          {switchError}
        </p>
      ) : null}
      rowActions="none"
      footerLinks={[
        { key: 'all', label: 'View all', href: '/notifications', tone: 'primary' },
        { key: 'settings', label: 'Notification settings', href: '/account/notifications', tone: 'secondary' },
      ]}
      settingsHref="/account/notifications"
      renderLink={renderLink}
      onOpenChange={setOpen}
      icon={<Bell aria-hidden="true" className="h-5 w-5" />}
      settingsIcon={<Settings aria-hidden="true" className="h-[18px] w-[18px]" />}
      closeIcon={<X aria-hidden="true" className="h-5 w-5" />}
      emptyIcon={<Bell />}
    />
  );
}
