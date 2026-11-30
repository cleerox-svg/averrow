// useAdminSetPrimaryBrand — request shape, refusal handling, and cache refresh.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useAdminSetPrimaryBrand } from './useAdminOrgs';

const mocks = vi.hoisted(() => ({ patch: vi.fn() }));

vi.mock('@/lib/api', () => ({ api: { patch: mocks.patch } }));

function setup() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { wrapper, invalidate };
}

afterEach(() => mocks.patch.mockReset());

describe('useAdminSetPrimaryBrand', () => {
  it('PATCHes the brand with is_primary: true and refreshes the org queries', async () => {
    mocks.patch.mockResolvedValue({ success: true, data: { org_id: 7, brand_id: 'b2', is_primary: true } });
    const { wrapper, invalidate } = setup();
    const { result } = renderHook(() => useAdminSetPrimaryBrand('7'), { wrapper });

    await act(async () => { await result.current.mutateAsync('b2'); });

    expect(mocks.patch).toHaveBeenCalledWith('/api/orgs/7/brands/b2', { is_primary: true });
    const keys = invalidate.mock.calls.map((c) => (c[0] as { queryKey: unknown[] }).queryKey);
    expect(keys).toContainEqual(['admin-org-detail', '7']);
    expect(keys).toContainEqual(['admin-orgs']);
  });

  it('rejects with the server error on a { success: false } envelope and does not refresh', async () => {
    mocks.patch.mockResolvedValue({ success: false, error: 'Brand not on this organization' });
    const { wrapper, invalidate } = setup();
    const { result } = renderHook(() => useAdminSetPrimaryBrand('7'), { wrapper });

    await act(async () => {
      await expect(result.current.mutateAsync('b9')).rejects.toThrow('Brand not on this organization');
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(invalidate).not.toHaveBeenCalled();
  });
});
