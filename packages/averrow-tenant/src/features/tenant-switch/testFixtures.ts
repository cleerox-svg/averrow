import type { SharedAuthOrganizationSummary, SharedAuthUser } from '@averrow/shared/auth';

export const ORGS: SharedAuthOrganizationSummary[] = [
  { id: 5, name: 'Northwind Wallet', slug: 'northwind', plan: 'professional', role: 'admin',
    primary_brand: { id: 'b1', name: 'Ledger', canonical_domain: 'ledger.com', logo_url: null }, open_alerts: 18, brand_count: 2 },
  { id: 6, name: 'Harbor Pay', slug: 'harbor', plan: 'business', role: 'analyst',
    primary_brand: { id: 'b2', name: 'PayPal', canonical_domain: 'paypal.com', logo_url: null }, open_alerts: 1 },
  { id: 7, name: 'Meridian Group', slug: 'meridian', plan: 'professional', role: 'viewer',
    primary_brand: null, open_alerts: 0 },
];

export function userWith(over: Partial<SharedAuthUser> = {}): SharedAuthUser {
  return {
    id: 'u1', email: 'j.rivera@example.test', name: 'J. Rivera', role: 'client',
    organization: { id: 5, name: 'Northwind Wallet', slug: 'northwind', plan: 'professional', role: 'admin' },
    organizations: ORGS,
    org_selection_required: false,
    tenant_open_last: true,
    ...over,
  };
}
