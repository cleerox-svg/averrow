import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Shell } from './Shell';
import { userWith } from '@/features/tenant-switch/testFixtures';

let mockUser = userWith({ organization: null, org_selection_required: true });
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ user: mockUser, loading: false, logout: vi.fn() }),
}));
const useTenantModules = vi.fn(() => ({ data: { modules: [] }, isLoading: false }));
vi.mock('@/lib/modules', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/modules')>();
  return { ...actual, useTenantModules: () => useTenantModules() };
});
const useCanViewAudit = vi.fn(() => false);
vi.mock('@/lib/auditLog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auditLog')>();
  return { ...actual, useCanViewAudit: () => useCanViewAudit() };
});
vi.mock('@/lib/useTheme', () => ({ useTheme: () => ({ theme: 'dark', cycle: vi.fn() }) }));

function ChooseProbe() {
  const loc = useLocation();
  return <div>picker from={(loc.state as { from?: string } | null)?.from}</div>;
}

function renderAt(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const utils = render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="choose" element={<ChooseProbe />} />
          <Route element={<Shell />}>
            <Route path="*" element={<div>page content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...utils, fetchSpy, qc };
}

describe('Shell tenant-selection gate', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.restoreAllMocks(); });

  it('redirects to /choose keeping the requested path, and renders/fetches nothing org-scoped', () => {
    mockUser = userWith({ organization: null, org_selection_required: true });
    const { fetchSpy } = renderAt('/alerts/9?x=1');
    expect(screen.getByText('picker from=/alerts/9?x=1')).toBeInTheDocument();
    expect(screen.queryByText('page content')).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Primary' })).not.toBeInTheDocument();
    expect(useTenantModules).not.toHaveBeenCalled();
    expect(useCanViewAudit).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('renders the app once an org is chosen', () => {
    mockUser = userWith();
    renderAt('/alerts');
    expect(screen.getByText('page content')).toBeInTheDocument();
    expect(useTenantModules).toHaveBeenCalled();
  });

  it('keeps the existing no-org state for a user with no organizations', () => {
    mockUser = userWith({ organization: null, organizations: [], org_selection_required: false });
    renderAt('/alerts');
    expect(screen.getByText('page content')).toBeInTheDocument();
    expect(screen.queryByText(/picker from/)).not.toBeInTheDocument();
  });
});
