// Tenant tile avatar: the primary brand's logo, else the site icon of its
// domain, else the tenant's initial. The shared <Avatar> falls back to the
// initial on a single failed URL; this adds the middle step by probing the
// candidates in order (a logo host outside the page's img-src CSP errors out
// and the favicon is tried next).

import { useEffect, useState } from 'react';
import { Avatar } from '@averrow/shared/ui';
import type { SharedAuthOrganizationSummary } from '@averrow/shared/auth';

export function faviconUrlFor(domain: string, size = 64): string {
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=${size}`;
}

export function TenantAvatar({
  org, size = 40, className,
}: { org: Pick<SharedAuthOrganizationSummary, 'name' | 'primary_brand'>; size?: number; className?: string }) {
  const logo = org.primary_brand?.logo_url ?? null;
  const domain = org.primary_brand?.canonical_domain ?? null;
  const [resolved, setResolved] = useState<string | null>(null);

  useEffect(() => {
    const candidates = [logo, domain ? faviconUrlFor(domain) : null].filter((u): u is string => !!u);
    let cancelled = false;
    setResolved(null);
    const tryAt = (i: number) => {
      if (cancelled || i >= candidates.length) return;
      const probe = new Image();
      probe.referrerPolicy = 'no-referrer';
      probe.onload = () => { if (!cancelled) setResolved(candidates[i] ?? null); };
      probe.onerror = () => tryAt(i + 1);
      probe.src = candidates[i] as string;
    };
    tryAt(0);
    return () => { cancelled = true; };
  }, [logo, domain]);

  return (
    <Avatar
      name={org.name}
      faviconUrl={resolved}
      color="var(--primary)"
      size={size}
      radius={Math.round(size * 0.24)}
      className={className}
    />
  );
}
