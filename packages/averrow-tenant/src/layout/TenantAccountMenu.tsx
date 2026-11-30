// Tenant account menu: the shared kit's AccountMenu, configured as ops'
// UserAvatar does (initials via parseInitials, never avatar_url; same link
// order and tones where an entry applies to the tenant app). Tenant extras:
// Billing, and "Switch tenant…" (-> /choose) when the user has 2+ tenants.
// No "Devices & App": the tenant has no service worker yet.

import { useNavigate } from 'react-router-dom';
import { Bell, CreditCard, LayoutGrid, LogOut, Monitor, Moon, ShieldCheck, Sun, User, UserPlus } from 'lucide-react';
import { AccountMenu, roleBadgeProps, type AccountMenuLink } from '@averrow/shared/ui';
import { parseInitials } from '@averrow/shared/avatar';
import { useAuth } from '@/lib/auth';
import { useTheme } from '@/lib/useTheme';
import { VERSION_LABEL, BUILD_SHA } from '@/lib/version';
import { useTenantUnreadSummary } from './TenantNotificationBell';

export function TenantAccountMenu() {
  const { user, logout, switchAccount } = useAuth();
  const navigate = useNavigate();
  const { theme, setTheme } = useTheme();
  const { count, hasCritical } = useTenantUnreadSummary();

  const name = user?.display_name ?? user?.name ?? user?.email ?? 'account';
  const initials = parseInitials(user?.display_name ?? user?.name ?? null, user?.email ?? null);
  // The role that matters in the tenant app is the one inside the org.
  const role = roleBadgeProps(user?.organization?.role ?? user?.role);

  const links: AccountMenuLink[] = [
    { key: 'profile', label: 'Profile', tone: 'amber', icon: <User />, onSelect: () => navigate('/account/profile') },
    { key: 'security', label: 'Security', tone: 'green', icon: <ShieldCheck />, onSelect: () => navigate('/account/security') },
    {
      key: 'notifications', label: 'Notifications', tone: 'blue', icon: <Bell />,
      onSelect: () => navigate('/account/notifications'),
      count: count ?? 0, countCritical: hasCritical,
    },
    { key: 'billing', label: 'Billing', tone: 'violet', icon: <CreditCard />, onSelect: () => navigate('/settings/billing') },
  ];
  if ((user?.organizations?.length ?? 0) >= 2) {
    links.push({ key: 'switch-tenant', label: 'Switch tenant…', tone: 'primary', icon: <LayoutGrid />, onSelect: () => navigate('/choose') });
  }

  return (
    <AccountMenu
      name={name}
      initials={initials}
      email={user?.email}
      role={role}
      hasPasskey={(user?.passkey_count ?? 0) > 0}
      links={links}
      themeValue={theme}
      onThemeChange={setTheme}
      themeIcons={{ auto: <Monitor />, dark: <Moon />, light: <Sun /> }}
      switchAccount={{
        label: 'Switch account…',
        description: 'Use a different Google account',
        icon: <UserPlus />,
        onSelect: () => { void switchAccount(); },
      }}
      signOut={{ label: 'Sign out', icon: <LogOut />, onSelect: () => { void logout(); } }}
      versionLabel={`${VERSION_LABEL} · ${BUILD_SHA}`}
    />
  );
}
