import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { TenantSwitcher } from './TenantSwitcher';
import { ORGS, userWith } from './testFixtures';

let mockUser = userWith();
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: mockUser, loading: false }) }));
vi.mock('@/lib/tenantSwitch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tenantSwitch')>();
  return { ...actual, switchOrg: vi.fn() };
});
import { switchOrg } from '@/lib/tenantSwitch';

function renderSwitcher() {
  return render(
    <MemoryRouter initialEntries={['/console']}>
      <Routes>
        <Route path="console" element={<TenantSwitcher />} />
        <Route path="choose" element={<div>picker page</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUser = userWith();
  window.matchMedia = vi.fn((query: string) => ({
    matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false, onchange: null,
  })) as unknown as typeof window.matchMedia;
});

describe('TenantSwitcher', () => {
  it('is hidden for fewer than two tenants', () => {
    mockUser = userWith({ organizations: [ORGS[0]!] });
    const { container } = renderSwitcher();
    expect(container).toBeEmptyDOMElement();
  });

  it('is hidden for a user with no organizations (staff)', () => {
    mockUser = userWith({ organization: null, organizations: [] });
    const { container } = renderSwitcher();
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the current tenant with role and the "switch tenant" cue', () => {
    renderSwitcher();
    const trigger = screen.getByRole('button', { name: /Switch tenant\. Current: Northwind Wallet/ });
    expect(trigger).toHaveTextContent('Admin · switch tenant');
  });

  it('lists every tenant with role and open alerts, a check on the current one, and All tenants…', async () => {
    renderSwitcher();
    await userEvent.setup().click(screen.getByRole('button', { name: /Switch tenant/ }));
    const menu = await screen.findByRole('menu');
    const items = within(menu).getAllByRole('menuitem');
    expect(items).toHaveLength(ORGS.length + 1);
    const current = within(menu).getByTestId('tenant-option-5');
    expect(current).toHaveTextContent('Admin · 18 open alerts');
    expect(within(current).getByText('Current tenant')).toBeInTheDocument();
    const other = within(menu).getByTestId('tenant-option-6');
    expect(other).toHaveTextContent('Analyst · 1 open alert');
    expect(within(other).queryByText('Current tenant')).not.toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'All tenants…' })).toBeInTheDocument();
  });

  it('switches to the chosen tenant, but not to the current one', async () => {
    vi.mocked(switchOrg).mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderSwitcher();
    await user.click(screen.getByRole('button', { name: /Switch tenant/ }));
    await user.click(await screen.findByTestId('tenant-option-5'));
    expect(switchOrg).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /Switch tenant/ }));
    await user.click(await screen.findByTestId('tenant-option-7'));
    expect(switchOrg).toHaveBeenCalledWith(7);
  });

  it('shows a failed switch inline', async () => {
    vi.mocked(switchOrg).mockRejectedValue(new Error("You're no longer a member of that tenant."));
    const user = userEvent.setup();
    renderSwitcher();
    await user.click(screen.getByRole('button', { name: /Switch tenant/ }));
    await user.click(await screen.findByTestId('tenant-option-6'));
    expect(await screen.findByRole('alert')).toHaveTextContent("You're no longer a member of that tenant.");
  });

  it('All tenants… goes to /choose', async () => {
    const user = userEvent.setup();
    renderSwitcher();
    await user.click(screen.getByRole('button', { name: /Switch tenant/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'All tenants…' }));
    expect(await screen.findByText('picker page')).toBeInTheDocument();
  });
});

describe('TenantSwitcher pending state', () => {
  it('shows Switching to X… with aria-busy while the switch runs, and recovers on failure', async () => {
    let reject!: (e: Error) => void;
    vi.mocked(switchOrg).mockReturnValue(new Promise<void>((_, r) => { reject = r; }));
    const user = userEvent.setup();
    renderSwitcher();
    await user.click(screen.getByRole('button', { name: /Switch tenant/ }));
    await user.click(await screen.findByTestId('tenant-option-6'));
    const busy = screen.getByRole('button', { name: 'Switching to Harbor Pay' });
    expect(busy).toHaveAttribute('aria-busy', 'true');
    expect(busy).toHaveTextContent('Switching to Harbor Pay…');
    reject(new Error('nope'));
    expect(await screen.findByRole('alert')).toHaveTextContent('nope');
    expect(screen.getByRole('button', { name: /Switch tenant/ })).not.toHaveAttribute('aria-busy');
  });
});
