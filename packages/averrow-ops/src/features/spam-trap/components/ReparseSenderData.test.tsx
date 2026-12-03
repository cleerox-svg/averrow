import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/utils';

const mocks = vi.hoisted(() => ({ role: 'super_admin' as string }));

vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ user: { id: 'u1', role: mocks.role } }),
}));

import { api } from '@/lib/api';
import { ReparseSenderData } from './ReparseSenderData';

const post = api.post as ReturnType<typeof vi.fn>;

// The worker's real shape: `{ success: true, ...page }`, fields top-level.
const page = (over: Record<string, unknown>) => ({
  success: true,
  dry_run: false, scanned: 200, updated: 5, cursor: 0, next_cursor: null, done: true, ...over,
});

async function start() {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Re-parse sender data' }));
  const dialog = await screen.findByRole('dialog');
  const buttons = dialog.querySelectorAll('button');
  const confirm = Array.from(buttons).find((b) => b.textContent === 'Re-parse sender data');
  if (!confirm) throw new Error('confirm button missing');
  await user.click(confirm);
}

describe('ReparseSenderData', () => {
  beforeEach(() => {
    post.mockReset();
    mocks.role = 'super_admin';
  });

  it.each(['admin', 'analyst', 'support', 'client'])('is hidden for %s', (role) => {
    mocks.role = role;
    renderWithProviders(<ReparseSenderData />);
    expect(screen.queryByRole('button', { name: 'Re-parse sender data' })).not.toBeInTheDocument();
  });

  it('loops pages until done and reports totals', async () => {
    post
      .mockResolvedValueOnce(page({ scanned: 200, updated: 5, next_cursor: 200, done: false }))
      .mockResolvedValueOnce(page({ scanned: 40, updated: 2, cursor: 200, next_cursor: null, done: true }));
    renderWithProviders(<ReparseSenderData />);
    await start();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Done: 240 captures checked, 7 updated'));
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0]![0]).toBe('/api/spam-trap/reparse-auth?cursor=0&limit=200');
    expect(post.mock.calls[1]![0]).toBe('/api/spam-trap/reparse-auth?cursor=200&limit=200');
  });

  it('shows the worker error message when a page answers success:false', async () => {
    post.mockResolvedValueOnce({ success: false, error: 'boom' });
    renderWithProviders(<ReparseSenderData />);
    await start();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('boom'));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('stops and shows the error when a page fails', async () => {
    post
      .mockResolvedValueOnce(page({ next_cursor: 200, done: false }))
      .mockRejectedValueOnce(new Error('D1 overloaded'));
    renderWithProviders(<ReparseSenderData />);
    await start();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('D1 overloaded'));
    expect(post).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('status')).toHaveTextContent('Stopped after 1 page. Earlier pages were saved');
    expect(screen.getByRole('button', { name: 'Re-parse sender data' })).not.toHaveAttribute('aria-disabled', 'true');
  });
});
