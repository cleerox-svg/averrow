import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const mocks = vi.hoisted(() => ({ showToast: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ user: { id: 'u1', role: 'super_admin' }, isSuperAdmin: true }),
}));
vi.mock('@/components/ui/Toast', () => ({
  useToast: () => ({ showToast: mocks.showToast }),
  ToastProvider: ({ children }: { children: React.ReactNode }) => children,
}));

import { api } from '@/lib/api';
import { SuperAdminOrgs } from './SuperAdminOrgs';

const get = api.get as ReturnType<typeof vi.fn>;
const patch = api.patch as ReturnType<typeof vi.fn>;

function orgDetail(status: string) {
  return {
    id: 'org1', name: 'Acme', slug: 'acme', plan: 'free', status,
    max_brands: 1, max_members: 3, member_count: 0, brand_count: 0,
    created_at: '2026-01-01 00:00:00', members: [], brands: [], invitations: [],
  };
}

function mockOrg(status: string) {
  get.mockImplementation(async (path: string) => {
    if (path.includes('/api/admin/organizations/org1')) return { success: true, data: orgDetail(status) };
    if (path.includes('/api/admin/organizations')) return { success: true, data: [orgDetail(status)], total: 1 };
    return { success: true, data: [] };
  });
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/admin/orgs?org=org1']}>
        <SuperAdminOrgs />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('SuperAdminOrgs suspend / reactivate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('suspends an active org via ConfirmDialog with status "suspended"', async () => {
    mockOrg('active');
    patch.mockResolvedValue({ success: true, data: {} });
    renderPage();
    await userEvent.click(await screen.findByRole('tab', { name: /settings/i }));
    await userEvent.click(await screen.findByRole('button', { name: 'Suspend organization' }));
    expect(await screen.findByText(/can't sign back in/i)).toBeTruthy();
    expect(patch).not.toHaveBeenCalled();
    const buttons = screen.getAllByRole('button', { name: 'Suspend organization' });
    await userEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/admin/organizations/org1', { status: 'suspended' }));
    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledWith('Acme suspended', 'success'));
  });

  it('reactivates a suspended org with status "active"', async () => {
    mockOrg('suspended');
    patch.mockResolvedValue({ success: true, data: {} });
    renderPage();
    await userEvent.click(await screen.findByRole('tab', { name: /settings/i }));
    await userEvent.click(await screen.findByRole('button', { name: 'Reactivate organization' }));
    expect(await screen.findByText(/need to sign in again/i)).toBeTruthy();
    const buttons = screen.getAllByRole('button', { name: 'Reactivate organization' });
    await userEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/admin/organizations/org1', { status: 'active' }));
    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledWith('Acme reactivated', 'success'));
  });

  it('shows a persistent warning when suspension reports revocation_pending', async () => {
    let status = 'active';
    get.mockImplementation(async (path: string) => {
      if (path.includes('/api/admin/organizations/org1')) return { success: true, data: orgDetail(status) };
      if (path.includes('/api/admin/organizations')) return { success: true, data: [orgDetail(status)], total: 1 };
      return { success: true, data: [] };
    });
    patch.mockImplementation(async () => { status = 'suspended'; return { success: true, data: {}, revocation_pending: true }; });
    renderPage();
    await userEvent.click(await screen.findByRole('tab', { name: /settings/i }));
    await userEvent.click(await screen.findByRole('button', { name: 'Suspend organization' }));
    const buttons = screen.getAllByRole('button', { name: 'Suspend organization' });
    await userEvent.click(buttons[buttons.length - 1]);
    expect(await screen.findByText(/Use Sign out everywhere/i)).toBeTruthy();
    expect(await screen.findByText('Organization status')).toBeTruthy();
  });
});
