import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ChooseTenant } from './ChooseTenant';
import { ORGS, userWith } from './testFixtures';

const logout = vi.fn();
let mockUser = userWith({ organization: null, org_selection_required: true });
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ user: mockUser, loading: false, logout }),
}));
vi.mock('@/lib/tenantSwitch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tenantSwitch')>();
  return { ...actual, switchOrg: vi.fn() };
});
import { switchOrg } from '@/lib/tenantSwitch';

function renderPicker(state?: unknown) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: '/choose', state }]}>
      <Routes>
        <Route path="choose" element={<ChooseTenant />} />
        <Route path="/" element={<div>app home</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ChooseTenant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUser = userWith({ organization: null, org_selection_required: true });
  });

  it('renders the heading, one tile per tenant with role and alert count, and the footer', () => {
    renderPicker();
    expect(screen.getByRole('heading', { name: 'Choose a tenant' })).toBeInTheDocument();
    expect(screen.getByText('You manage 3 tenants. You can switch at any time from the sidebar.')).toBeInTheDocument();
    for (const o of ORGS) expect(screen.getByRole('button', { name: new RegExp(`^${o.name}`) })).toBeInTheDocument();
    const harbor = screen.getByRole('button', { name: /^Harbor Pay/ });
    expect(within(harbor).getByText(/paypal\.com/)).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: /^Northwind Wallet/ })).getByText(/ledger\.com · 2 brands/)).toBeInTheDocument();
    expect(within(harbor).getByText('Analyst')).toBeInTheDocument();
    expect(within(harbor).getByText('1 open alert')).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: /^Northwind Wallet/ })).getByText('18 open alerts')).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: /^Meridian Group/ })).getByText('No open alerts')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Open my last tenant next time' })).toBeChecked();
    expect(screen.getByText('j.rivera@example.test')).toBeInTheDocument();
  });

  it('switches with the remember toggle value, and honours a flipped toggle', async () => {
    vi.mocked(switchOrg).mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderPicker();
    await user.click(screen.getByRole('switch', { name: 'Open my last tenant next time' }));
    await user.click(screen.getByRole('button', { name: /^Harbor Pay/ }));
    expect(switchOrg).toHaveBeenCalledWith(6, false, null);
  });

  it('lands on the page the user asked for (from) after choosing', async () => {
    vi.mocked(switchOrg).mockResolvedValue(undefined);
    renderPicker({ from: '/alerts/9?x=1' });
    await userEvent.setup().click(screen.getByRole('button', { name: /^Northwind Wallet/ }));
    expect(switchOrg).toHaveBeenCalledWith(5, true, '/alerts/9?x=1');
  });

  it('shows a failed switch inline and re-enables the tiles', async () => {
    vi.mocked(switchOrg).mockRejectedValue(new Error("You're no longer a member of that tenant."));
    renderPicker();
    await userEvent.setup().click(screen.getByRole('button', { name: /^Meridian Group/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent("You're no longer a member of that tenant.");
    await waitFor(() => expect(screen.getByRole('button', { name: /^Meridian Group/ })).toBeEnabled());
  });

  it('signs out from the footer', async () => {
    renderPicker();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign out' }));
    expect(logout).toHaveBeenCalled();
  });

  it('marks the current tile and names tiles by their visible text', () => {
    mockUser = userWith();
    renderPicker();
    const current = screen.getByRole('button', { name: /^Northwind Wallet.*Admin.*Current.*18 open alerts/ });
    expect(current).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('button', { name: /^Harbor Pay/ })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('main')).toBeInTheDocument();
  });

  it('pending: tiles stay focusable (aria-disabled) and the pending one is aria-busy', async () => {
    vi.mocked(switchOrg).mockReturnValue(new Promise(() => {}));
    renderPicker();
    await userEvent.setup().click(screen.getByRole('button', { name: /^Harbor Pay/ }));
    const pending = screen.getByRole('button', { name: /^Opening Harbor Pay/ });
    expect(pending).toHaveAttribute('aria-busy', 'true');
    expect(pending).not.toBeDisabled();
    expect(pending).toHaveAttribute('aria-disabled', 'true');
    await userEvent.setup().click(screen.getByRole('button', { name: /^Meridian Group/ }));
    expect(switchOrg).toHaveBeenCalledTimes(1);
  });

  it('exactly one membership but selection required: selects it, no redirect loop', async () => {
    vi.mocked(switchOrg).mockReturnValue(new Promise(() => {}));
    mockUser = userWith({ organization: null, organizations: [ORGS[0]!], org_selection_required: true });
    renderPicker({ from: '/alerts' });
    expect(screen.getByRole('status')).toHaveTextContent('Opening Northwind Wallet…');
    expect(screen.queryByText('app home')).not.toBeInTheDocument();
    await waitFor(() => expect(switchOrg).toHaveBeenCalledWith(5, undefined, '/alerts'));
    expect(switchOrg).toHaveBeenCalledTimes(1);
  });

  it('one membership: a failed auto-select shows the error and a Sign out', async () => {
    vi.mocked(switchOrg).mockRejectedValue(new Error("You're no longer a member of that tenant."));
    mockUser = userWith({ organization: null, organizations: [ORGS[0]!], org_selection_required: true });
    renderPicker();
    expect(await screen.findByRole('alert')).toHaveTextContent("You're no longer a member");
    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign out' }));
    expect(logout).toHaveBeenCalled();
  });

  it('zero memberships but selection required: no-tenant state with Sign out, no redirect', () => {
    mockUser = userWith({ organization: null, organizations: [], org_selection_required: true });
    renderPicker();
    expect(screen.getByRole('heading', { name: 'No tenant available' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
    expect(screen.queryByText('app home')).not.toBeInTheDocument();
    expect(switchOrg).not.toHaveBeenCalled();
  });

  it('sends a single-tenant login straight into the app', () => {
    mockUser = userWith({ organizations: [ORGS[0]!], org_selection_required: false });
    renderPicker();
    expect(screen.getByText('app home')).toBeInTheDocument();
  });
});
