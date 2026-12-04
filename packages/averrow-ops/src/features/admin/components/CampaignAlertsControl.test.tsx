import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mocks = vi.hoisted(() => ({ showToast: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));
vi.mock('@/components/ui/Toast', () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}));

import { api } from '@/lib/api';
import { CampaignAlertsControl } from './CampaignAlertsControl';
import type { AdminOrg } from '@/hooks/useAdminOrgs';

const patch = api.patch as ReturnType<typeof vi.fn>;

function org(over: Partial<AdminOrg>): AdminOrg {
  return {
    id: 1, name: 'Acme', slug: 'acme', plan: 'business', status: 'active',
    max_brands: 1, max_members: 3, created_at: '', updated_at: null,
    member_count: 0, brand_count: 0, ...over,
  };
}

function renderControl(o: AdminOrg, canEdit = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <CampaignAlertsControl orgId="org1" org={o} canEdit={canEdit} />
    </QueryClientProvider>,
  );
}

describe('CampaignAlertsControl', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows Off and sends override true when switched on', async () => {
    patch.mockResolvedValue({ success: true, data: {} });
    renderControl(org({ campaign_alerts_enabled: false, campaign_alerts_reason: 'none' }));
    expect(screen.getByText('Off')).toBeTruthy();
    const sw = screen.getByRole('switch', { name: /alert on campaigns/i });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    await userEvent.click(sw);
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/admin/organizations/org1', { campaign_alerts_override: true }));
    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledWith('Campaign alerts enabled for Acme', 'success'));
  });

  it('shows override state and sends null when switched off', async () => {
    patch.mockResolvedValue({ success: true, data: {} });
    renderControl(org({ campaign_alerts_override: 1, campaign_alerts_enabled: true, campaign_alerts_reason: 'override' }));
    expect(screen.getByText('On via override')).toBeTruthy();
    const sw = screen.getByRole('switch');
    expect(sw.getAttribute('aria-checked')).toBe('true');
    await userEvent.click(sw);
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/admin/organizations/org1', { campaign_alerts_override: null }));
  });

  it('is checked and disabled on the Enterprise plan', async () => {
    renderControl(org({ plan: 'enterprise', campaign_alerts_enabled: true, campaign_alerts_reason: 'plan' }));
    expect(screen.getByText('On via plan')).toBeTruthy();
    const sw = screen.getByRole('switch') as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    expect(sw.getAttribute('aria-checked')).toBe('true');
    await userEvent.click(sw);
    expect(patch).not.toHaveBeenCalled();
  });

  it('is read-only for non super admins', () => {
    renderControl(org({ campaign_alerts_enabled: false, campaign_alerts_reason: 'none' }), false);
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
  });

  it('falls back to plan when backend fields are absent', () => {
    renderControl(org({ plan: 'enterprise' }));
    expect(screen.getByText('On via plan')).toBeTruthy();
  });

  it('toasts an error and keeps state when the PATCH fails', async () => {
    patch.mockResolvedValue({ success: false, error: 'nope' });
    renderControl(org({ campaign_alerts_reason: 'none', campaign_alerts_enabled: false }));
    await userEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledWith('nope', 'error'));
  });

  it('offers Clear override on Enterprise with a leftover override', async () => {
    patch.mockResolvedValue({ success: true, data: {} });
    renderControl(org({ plan: 'enterprise', campaign_alerts_override: 1, campaign_alerts_enabled: true, campaign_alerts_reason: 'plan' }));
    expect(screen.getByText(/override is also set/i)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Clear override' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/admin/organizations/org1', { campaign_alerts_override: null }));
  });

  it('hides Clear override without a leftover override or for non super admins', () => {
    const { unmount } = renderControl(org({ plan: 'enterprise', campaign_alerts_override: null, campaign_alerts_reason: 'plan', campaign_alerts_enabled: true }));
    expect(screen.queryByRole('button', { name: 'Clear override' })).toBeNull();
    unmount();
    renderControl(org({ plan: 'enterprise', campaign_alerts_override: 1, campaign_alerts_reason: 'plan', campaign_alerts_enabled: true }), false);
    expect(screen.queryByRole('button', { name: 'Clear override' })).toBeNull();
  });

  it('shows Off with billing help when billing is blocked, and lets the override be pre-set', async () => {
    patch.mockResolvedValue({ success: true, data: {} });
    renderControl(org({
      campaign_alerts_billing_ok: false, billing_status: 'past_due',
      campaign_alerts_enabled: false, campaign_alerts_reason: 'none',
    }));
    expect(screen.getByText('Off')).toBeTruthy();
    expect(screen.getByText(/billing is past_due\. Campaign alerts resume when billing is active\./)).toBeTruthy();
    expect(screen.getByText(/override takes effect once billing is active/i)).toBeTruthy();
    const sw = screen.getByRole('switch') as HTMLButtonElement;
    expect(sw.disabled).toBe(false);
    expect(sw.getAttribute('aria-checked')).toBe('false');
    await userEvent.click(sw);
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/admin/organizations/org1', { campaign_alerts_override: true }));
  });

  it('billing-blocked with an override set shows the switch on but the badge Off', () => {
    renderControl(org({ campaign_alerts_billing_ok: false, billing_status: 'canceled', campaign_alerts_override: 1, campaign_alerts_enabled: false, campaign_alerts_reason: 'none' }));
    expect(screen.getByText('Off')).toBeTruthy();
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  });

  it('billing-blocked Enterprise stays plan-locked without the override note', () => {
    renderControl(org({ plan: 'enterprise', campaign_alerts_billing_ok: false, billing_status: 'incomplete', campaign_alerts_enabled: false, campaign_alerts_reason: 'none' }));
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/override takes effect/i)).toBeNull();
  });

  it('treats a missing billing flag as ok', () => {
    renderControl(org({ plan: 'enterprise', campaign_alerts_reason: 'plan', campaign_alerts_enabled: true }));
    expect(screen.getByText('On via plan')).toBeTruthy();
  });
});
