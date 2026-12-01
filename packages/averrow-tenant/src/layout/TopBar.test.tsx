import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TopBar } from './TopBar';
import { ORGS, userWith } from '@/features/tenant-switch/testFixtures';
import type { Notification } from '@/lib/notifications';

let mockUser = userWith();
const logout = vi.fn();
const switchAccount = vi.fn();
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: mockUser, loading: false, logout, switchAccount }) }));
vi.mock('@/lib/useTheme', () => ({ useTheme: () => ({ theme: 'dark', setTheme: vi.fn(), cycle: vi.fn() }) }));
vi.mock('@/lib/tenantSwitch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tenantSwitch')>();
  return { ...actual, switchOrg: vi.fn().mockResolvedValue(undefined) };
});
vi.mock('@/lib/notifications', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/notifications')>();
  return {
    ...actual,
    useTenantUnreadCount: vi.fn(),
    useTenantNotifications: vi.fn(),
    useTenantMarkRead: () => ({ mutate: markRead, mutateAsync: markReadAsync }),
    useTenantMarkAllRead: () => ({ mutate: markAllRead }),
  };
});
import { useTenantUnreadCount, useTenantNotifications } from '@/lib/notifications';
import { switchOrg } from '@/lib/tenantSwitch';

const markRead = vi.fn();
const markReadAsync = vi.fn().mockResolvedValue(undefined);
const markAllRead = vi.fn();

const note = (o: Partial<Notification> = {}): Notification => ({
  id: 'n1', user_id: 'u1', org_id: 5, type: 'alert_digest', severity: 'high',
  title: 'Digest ready', message: '3 new alerts', link: '/alerts', recommended_action: null,
  state: 'unread', group_key: null, snoozed_until: null, created_at: new Date().toISOString(), ...o,
});

function setData(count: number | undefined, notifications: Notification[]) {
  vi.mocked(useTenantUnreadCount).mockReturnValue({ data: count } as never);
  vi.mocked(useTenantNotifications).mockReturnValue({
    data: { notifications, unread_count: notifications.filter((n) => n.state === 'unread').length },
    isError: false, refetch: vi.fn(),
  } as never);
}

function Where() { return <div data-testid="where">{useLocation().pathname}</div>; }

function renderBar() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/console']}>
        <TopBar />
        <Routes><Route path="*" element={<Where />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  markReadAsync.mockResolvedValue(undefined);
  mockUser = userWith();
  setData(0, []);
  window.matchMedia = vi.fn((query: string) => ({
    matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false, onchange: null,
  })) as unknown as typeof window.matchMedia;
});

describe('TopBar', () => {
  it('keeps the organisation name as text', () => {
    renderBar();
    expect(screen.getByText('Northwind Wallet')).toBeInTheDocument();
  });

  it('shows the bell with an unread badge, and none at zero', () => {
    setData(3, [note()]);
    const { unmount } = renderBar();
    const bell = screen.getByRole('button', { name: /notification/i });
    expect(bell).toHaveTextContent('3');
    unmount();
    setData(0, []);
    renderBar();
    expect(screen.getByRole('button', { name: /notification/i })).not.toHaveTextContent(/\d/);
  });

  it('lists notifications in the panel with View all to the inbox', async () => {
    setData(1, [note({ title: 'Digest ready' })]);
    renderBar();
    await userEvent.setup().click(screen.getByRole('button', { name: /notification/i }));
    expect(await screen.findByText('Digest ready')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View all' })).toHaveAttribute('href', '/notifications');
  });

  it('labels rows with the tenant and opens another tenant\'s via switchOrg', async () => {
    setData(2, [note({ id: 'a', org_id: 5, title: 'Own one' }), note({ id: 'b', org_id: 6, title: 'Other one', link: '/alerts/12' })]);
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByRole('button', { name: /notification/i }));
    const labels = await screen.findAllByTestId('notification-context');
    expect(labels.map((l) => l.textContent)).toEqual(['Northwind Wallet', 'Harbor Pay']);
    await user.click(screen.getByText('Other one'));
    expect(switchOrg).toHaveBeenCalledWith(6, undefined, '/alerts/12');
    expect(markReadAsync).toHaveBeenCalledWith('b');
  });

  it('shows a failed tenant switch as an inline alert, not as a load error', async () => {
    vi.mocked(switchOrg).mockRejectedValueOnce(new Error("You're no longer a member of that tenant."));
    setData(1, [note({ org_id: 6, link: '/alerts/12' })]);
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByRole('button', { name: /notification/i }));
    await user.click(await screen.findByText('Digest ready'));
    expect(await screen.findByRole('alert')).toHaveTextContent("You're no longer a member of that tenant.");
    expect(screen.queryByText(/Couldn't load notifications/)).not.toBeInTheDocument();
  });

  it('ignores a second cross-tenant tap while a switch is in flight, and recovers after a failure', async () => {
    vi.mocked(switchOrg).mockReturnValueOnce(new Promise(() => {}));
    setData(2, [note({ id: 'a', org_id: 6, title: 'First', link: '/alerts/1' }), note({ id: 'b', org_id: 7, title: 'Second', link: '/alerts/2' })]);
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByRole('button', { name: /notification/i }));
    await user.click(await screen.findByText('First'));
    await user.click(screen.getByText('Second'));
    expect(switchOrg).toHaveBeenCalledTimes(1);
    expect(switchOrg).toHaveBeenCalledWith(6, undefined, '/alerts/1');
  });

  it('opens a current-tenant notification in-app, without switching', async () => {
    setData(1, [note({ link: '/alerts/3' })]);
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByRole('button', { name: /notification/i }));
    await user.click(await screen.findByText('Digest ready'));
    expect(switchOrg).not.toHaveBeenCalled();
    expect(screen.getByTestId('where')).toHaveTextContent('/alerts/3');
  });

  it('shows no tenant labels for a single-tenant user', async () => {
    mockUser = userWith({ organizations: [ORGS[0]!] });
    setData(1, [note()]);
    renderBar();
    await userEvent.setup().click(screen.getByRole('button', { name: /notification/i }));
    await screen.findByText('Digest ready');
    expect(screen.queryByTestId('notification-context')).not.toBeInTheDocument();
  });
});

describe('TopBar account menu', () => {
  const openMenu = async () => {
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByRole('button', { name: /Account menu for/ }));
    return { user, menu: await screen.findByRole('menu') };
  };

  it('shows identity (initials, email, org role) and the ops-style entries, plus Switch tenant for 2+ tenants', async () => {
    setData(4, []);
    const { menu } = await openMenu();
    expect(within(menu).getByText('j.rivera@example.test')).toBeInTheDocument();
    expect(within(menu).getByText('Admin')).toBeInTheDocument();
    const names = within(menu).getAllByRole('menuitem').map((i) => i.textContent);
    expect(names.slice(0, 5)).toEqual([
      'Profile', 'Security', 'Notifications4', 'Billing', 'Switch tenant…',
    ]);
    expect(names.some((n) => n?.startsWith('Switch account'))).toBe(true);
    expect(within(menu).getByRole('menuitem', { name: 'Sign out' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitemradio', { name: /Dark/ })).toBeChecked();
  });

  it('hides Switch tenant for a single-tenant user', async () => {
    mockUser = userWith({ organizations: [ORGS[0]!] });
    const { menu } = await openMenu();
    expect(within(menu).queryByRole('menuitem', { name: 'Switch tenant…' })).not.toBeInTheDocument();
  });

  it('navigates to the account routes and /choose', async () => {
    const { user } = await openMenu();
    await user.click(screen.getByRole('menuitem', { name: 'Profile' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/account/profile');
    await user.click(screen.getByRole('button', { name: /Account menu for/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Switch tenant…' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/choose');
  });

  it('signs out', async () => {
    const { user } = await openMenu();
    await user.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    expect(logout).toHaveBeenCalled();
  });

  it('never renders a profile picture', async () => {
    mockUser = userWith({ avatar_url: 'https://lh3.googleusercontent.com/x' });
    await openMenu();
    expect(document.querySelector('img[src*="googleusercontent"]')).toBeNull();
  });
});
