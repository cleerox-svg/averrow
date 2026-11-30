import type { Ref } from 'react';
import { Menu } from 'lucide-react';
import { useAuth } from '@/lib/auth';
import { TenantNotificationBell } from './TenantNotificationBell';
import { TenantAccountMenu } from './TenantAccountMenu';

// Tenant TopBar: org context on the left; notification bell + account menu on
// the right, both the shared kit's components (same as averrow-ops). The
// account menu shows initials only, never the Google profile picture.

export function TopBar({ navOpen = false, onOpenNav, hamburgerRef }: { navOpen?: boolean; onOpenNav?: () => void; hamburgerRef?: Ref<HTMLButtonElement> }) {
  const { user } = useAuth();
  const orgName  = user?.organization?.name ?? 'Your Organization';

  return (
    <header className="relative z-30 h-14 shrink-0 flex items-center justify-between gap-2 px-4 md:px-6 border-b border-[var(--border-base)] bg-bg-page/80 backdrop-blur">
      {onOpenNav && (
        // Only ever opens: while the drawer is open this button sits inside
        // the inert page content, so closing goes through the drawer.
        <button
          type="button"
          ref={hamburgerRef}
          onClick={onOpenNav}
          aria-label="Open navigation"
          aria-controls="tenant-sidebar"
          aria-expanded={navOpen}
          className="md:hidden shrink-0 inline-flex h-11 w-11 -ml-2 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] hover:text-[var(--text-primary)] transition-colors ds-focusable"
        >
          <Menu size={20} />
        </button>
      )}
      <div className="min-w-0 flex-1">
        <div className="text-[12px] font-medium text-[var(--text-tertiary)]">Organization</div>
        <div className="text-sm font-semibold text-[var(--text-primary)] truncate">{orgName}</div>
      </div>

      {/* Same pair as ops' top bar: bell, then the account menu. Both turn into
          bottom sheets on phones (kit compact query), so both stay reachable. */}
      <div className="flex shrink-0 items-center gap-1">
        <TenantNotificationBell />
        <TenantAccountMenu />
      </div>
    </header>
  );
}

