// The real API returns notifications.org_id as TEXT ("6"). Runs the real hooks
// against a faked fetch so the normalisation at the hook boundary is covered.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/utils';
import { Notifications } from './NotificationsInbox';
import { TenantNotificationBell } from '@/layout/TenantNotificationBell';
import { userWith } from '@/features/tenant-switch/testFixtures';

vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: userWith(), loading: false }) }));
vi.mock('@/lib/tenantSwitch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tenantSwitch')>();
  return { ...actual, switchOrg: vi.fn().mockResolvedValue(undefined) };
});
import { switchOrg } from '@/lib/tenantSwitch';

const row = (o: Record<string, unknown>) => ({
  id: 'n', user_id: 'u1', type: 'alert_digest', severity: 'high', title: 'T', message: 'm', link: null,
  recommended_action: null, state: 'unread', group_key: null, snoozed_until: null,
  created_at: new Date().toISOString(), ...o,
});
const ROWS = [
  row({ id: 'a', org_id: '5', title: 'Own one', link: '/alerts' }),
  row({ id: 'b', org_id: '6', title: 'Other one', link: '/alerts/12' }),
  row({ id: 'c', org_id: null, title: 'Account one' }),
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(switchOrg).mockResolvedValue(undefined);
  window.matchMedia = vi.fn((query: string) => ({
    matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false, onchange: null,
  })) as unknown as typeof window.matchMedia;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    const body = url.includes('unread-count') ? { success: true, count: 2 } : { success: true, data: ROWS, unread_count: 2 };
    return new Response(JSON.stringify(body), { status: 200 });
  });
});
afterEach(() => vi.restoreAllMocks());

describe('string org_id from the API', () => {
  it('inbox: labels rows and offers cross-tenant switching', async () => {
    renderWithProviders(<Notifications />);
    expect(await screen.findByText('Own one')).toBeInTheDocument();
    expect(screen.getByText('Northwind Wallet')).toBeInTheDocument();
    expect(screen.getByText('Harbor Pay')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Switch to Harbor Pay and open' }));
    expect(switchOrg).toHaveBeenCalledWith(6, undefined, '/alerts/12');
  });

  it('bell: labels rows and switches tenant before opening another tenant\'s link', async () => {
    const user = userEvent.setup();
    renderWithProviders(<TenantNotificationBell />);
    await user.click(await screen.findByRole('button', { name: /notification/i }));
    const labels = await screen.findAllByTestId('notification-context');
    expect(labels.map((l) => l.textContent)).toEqual(['Northwind Wallet', 'Harbor Pay']);
    await user.click(screen.getByText('Other one'));
    expect(switchOrg).toHaveBeenCalledWith(6, undefined, '/alerts/12');
  });
});
