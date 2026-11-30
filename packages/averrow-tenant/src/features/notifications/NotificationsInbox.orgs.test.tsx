import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/utils';
import { Notifications } from './NotificationsInbox';
import type { Notification } from '@/lib/notifications';
import { userWith } from '@/features/tenant-switch/testFixtures';

let mockUser = userWith();
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: mockUser, loading: false }) }));
vi.mock('@/lib/notifications', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/notifications')>();
  return { ...actual, useTenantNotifications: vi.fn() };
});
vi.mock('@/lib/tenantSwitch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tenantSwitch')>();
  return { ...actual, switchOrg: vi.fn() };
});
import { useTenantNotifications } from '@/lib/notifications';
import { switchOrg } from '@/lib/tenantSwitch';

const note = (o: Partial<Notification> = {}): Notification => ({
  id: 'n1', user_id: 'u1', org_id: 5, type: 'alert_digest', severity: 'high',
  title: 'Digest ready', message: '3 new alerts', link: '/alerts', recommended_action: null,
  state: 'unread', group_key: null, snoozed_until: null, created_at: new Date().toISOString(), ...o,
});
const setNotes = (notifications: Notification[]) =>
  vi.mocked(useTenantNotifications).mockReturnValue({
    data: { notifications, unread_count: notifications.length }, isLoading: false, error: null, refetch: vi.fn(),
  } as never);

import { normalizeOrgId } from '@/lib/notifications';

describe('normalizeOrgId (API returns org_id as TEXT)', () => {
  it.each([['6', 6], [6, 6], [' 7 ', 7], [null, null], [undefined, null], ['', null], ['abc', null], [NaN, null]])(
    '%s -> %s', (input, out) => expect(normalizeOrgId(input)).toBe(out));
});

describe('Notifications inbox with several tenants', () => {
  beforeEach(() => { vi.clearAllMocks(); mockUser = userWith(); });

  it('labels each row with its tenant name', () => {
    setNotes([note({ id: 'a', org_id: 5, title: 'Own' }), note({ id: 'b', org_id: 6, title: 'Other' })]);
    renderWithProviders(<Notifications />);
    expect(screen.getByText('Northwind Wallet')).toBeInTheDocument();
    expect(screen.getByText('Harbor Pay')).toBeInTheDocument();
  });

  it('shows no tenant label for a single-tenant user', () => {
    mockUser = userWith({ organizations: [userWith().organizations![0]!] });
    setNotes([note()]);
    renderWithProviders(<Notifications />);
    expect(screen.queryByText('Northwind Wallet')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Switch to/ })).not.toBeInTheDocument();
  });

  it('offers no switch on a current-tenant row', () => {
    setNotes([note({ org_id: 5 })]);
    renderWithProviders(<Notifications />);
    expect(screen.queryByRole('button', { name: /Switch to/ })).not.toBeInTheDocument();
  });

  it('switches tenant first, then opens the link, for another tenant\'s notification', async () => {
    vi.mocked(switchOrg).mockResolvedValue(undefined);
    setNotes([note({ org_id: 6, link: '/alerts/12' })]);
    renderWithProviders(<Notifications />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Switch to Harbor Pay and open' }));
    expect(switchOrg).toHaveBeenCalledWith(6, undefined, '/alerts/12');
  });

  it('drops an unsafe link instead of passing it on', async () => {
    vi.mocked(switchOrg).mockResolvedValue(undefined);
    setNotes([note({ org_id: 6, link: '//evil.example' })]);
    renderWithProviders(<Notifications />);
    await userEvent.setup().click(screen.getByRole('button', { name: /Switch to Harbor Pay/ }));
    expect(switchOrg).toHaveBeenCalledWith(6, undefined, null);
  });

  it('shows a failed switch inline', async () => {
    vi.mocked(switchOrg).mockRejectedValue(new Error("You're no longer a member of that tenant."));
    setNotes([note({ org_id: 6 })]);
    renderWithProviders(<Notifications />);
    await userEvent.setup().click(screen.getByRole('button', { name: /Switch to Harbor Pay/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent("You're no longer a member of that tenant.");
  });
});
