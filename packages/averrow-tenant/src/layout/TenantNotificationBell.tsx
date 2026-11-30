// Tenant notification bell: the shared kit's NotificationBell (the one ops uses)
// fed from the tenant's existing user-scoped notification endpoints. With 2+
// tenants each row carries its tenant name, and a row from another tenant
// switches there first (switchOrg: full reload) and then opens its link.

import { useEffect, useMemo, useState } from 'react';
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

type BellItem = Notification & { contextLabel: string | null };

export function TenantNotificationBell() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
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
    if (n.state === 'unread') markRead.mutate(n.id);
    const path = safeTenantPath(n.link);
    const otherOrg = multiOrg && n.org_id != null && n.contextLabel !== null && n.org_id !== currentOrgId;
    if (otherOrg && n.org_id != null) {
      setSwitchError(null);
      switchOrg(n.org_id, undefined, path).catch((e: unknown) => {
        setSwitchError(e instanceof Error ? e.message : "Couldn't switch tenant. Try again.");
      });
      return;
    }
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
      error={list.isError || !!switchError}
      errorHasStaleData={!!list.data}
      onRetry={() => { setSwitchError(null); void list.refetch(); }}
      onMarkAllRead={() => markAllRead.mutate()}
      onActivate={(n, { close, replace }) => handleActivate(n, close, replace)}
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
