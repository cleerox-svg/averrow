// Every tab follows a tenant switch made in another tab: on `org-switched`
// with a different org id this tab reloads (its token, cache and queries all
// belong to the old tenant). Mounted once, inside AuthProvider, so it also
// covers the picker and a tab with no org chosen yet.

import { useEffect } from 'react';
import { useAuth } from '@/lib/auth';
import { listenForOrgSwitch, pageNav } from '@/lib/tenantSwitch';

export function OrgSwitchSync(): null {
  const { user, loading } = useAuth();
  const ownOrgId = user?.organization?.id ?? null;
  const ready = !loading && !!user;

  useEffect(() => {
    if (!ready) return;
    return listenForOrgSwitch((orgId) => {
      if (orgId !== ownOrgId) pageNav.reload();
    });
  }, [ready, ownOrgId]);

  return null;
}
