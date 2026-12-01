import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { FeedActionButton, interpretFeedPull, isDecisionPause } from './Feeds';

vi.mock('@/lib/api', () => ({ api: { post: vi.fn(), get: vi.fn() } }));
import { api } from '@/lib/api';

const post = api.post as unknown as ReturnType<typeof vi.fn>;

function setup(action: 'trigger' | 'pause' | 'unpause' = 'trigger') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  render(
    <QueryClientProvider client={qc}>
      <FeedActionButton feedName="google_safe_browsing" action={action} label="Go" icon={null} tone="primary" />
    </QueryClientProvider>,
  );
  return { invalidate };
}

describe('FeedActionButton', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks a named, labelled confirmation and sends nothing until Confirm', async () => {
    post.mockResolvedValue({ success: true, data: { itemsNew: 3 } });
    setup('trigger');
    await userEvent.click(screen.getByRole('button', { name: /go/i }));
    expect(screen.getByText('Run now?')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(post).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /go/i })).toBeInTheDocument();
  });

  it('on success posts, shows the result and invalidates the feed queries', async () => {
    post.mockResolvedValue({ success: true, data: { itemsFetched: 5, itemsNew: 3, itemsDuplicate: 2, itemsError: 0 } });
    const { invalidate } = setup('trigger');
    await userEvent.click(screen.getByRole('button', { name: /go/i }));
    await userEvent.click(screen.getByRole('button', { name: /^confirm/i }));
    expect(post).toHaveBeenCalledWith('/api/feeds/google_safe_browsing/trigger');
    expect(await screen.findByText('3 new')).toBeInTheDocument();
    const keys = invalidate.mock.calls.map(c => (c[0] as { queryKey: unknown[] }).queryKey[0]);
    expect(keys).toContain('feeds-overview');
    expect(keys).toContain('feeds-aggregate-stats');
  });

  it('shows the full error text inline, keeps it until dismissed, and still refetches', async () => {
    post.mockResolvedValue({ success: false, error: 'Feed module not implemented', status: 501 });
    const { invalidate } = setup('trigger');
    await userEvent.click(screen.getByRole('button', { name: /go/i }));
    await userEvent.click(screen.getByRole('button', { name: /^confirm run now for/i }));
    const region = await screen.findByRole('status');
    expect(region).toHaveTextContent('Run now failed: Feed module not implemented');
    expect(region.querySelector('.line-clamp-3')).toBeNull();
    // A failed trigger can still have changed feed_status server-side.
    const keys = invalidate.mock.calls.map(c => (c[0] as { queryKey: unknown[] }).queryKey[0]);
    expect(keys).toContain('feeds-overview');
    await new Promise(r => setTimeout(r, 300));
    expect(screen.getByRole('status')).toHaveTextContent('failed');
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.getByRole('status')).not.toHaveTextContent('failed'));
    expect(screen.getByRole('button', { name: /go/i })).toHaveFocus();
  });

  it('error offers Retry that re-sends the request', async () => {
    post.mockResolvedValueOnce({ success: false, error: 'boom' }).mockResolvedValueOnce({ success: true, data: { itemsNew: 1 } });
    setup('trigger');
    await userEvent.click(screen.getByRole('button', { name: /go/i }));
    await userEvent.click(screen.getByRole('button', { name: /^confirm/i }));
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('1 new')).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('focuses Confirm on open, Escape cancels, focus returns to the trigger button', async () => {
    setup('unpause');
    await userEvent.click(screen.getByRole('button', { name: /go/i }));
    expect(screen.getByRole('group', { name: 'Confirm resume for google_safe_browsing' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^confirm resume/i })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(post).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /go/i })).toHaveFocus();
  });

  it('a pull that ran but only produced errors is an error, not a green check', async () => {
    post.mockResolvedValue({ success: true, data: { itemsFetched: 4, itemsNew: 0, itemsDuplicate: 0, itemsError: 4 } });
    setup('trigger');
    await userEvent.click(screen.getByRole('button', { name: /go/i }));
    await userEvent.click(screen.getByRole('button', { name: /^confirm/i }));
    expect(await screen.findByRole('status')).toHaveTextContent('Pull ran but 4 items failed');
  });

  it('pause and resume name their own action in the confirm label', async () => {
    post.mockResolvedValue({ success: true });
    setup('unpause');
    await userEvent.click(screen.getByRole('button', { name: /go/i }));
    expect(screen.getByText('Resume?')).toBeInTheDocument();
  });
});

describe('feed helpers', () => {
  it('interpretFeedPull', () => {
    expect(interpretFeedPull(undefined).ok).toBe(true);
    expect(interpretFeedPull({ itemsNew: 2, itemsError: 1 })).toEqual({ ok: true, message: '2 new · 1 errors' });
    expect(interpretFeedPull({ itemsNew: 0, itemsDuplicate: 0, itemsError: 1 }).ok).toBe(false);
  });
  it('isDecisionPause only matches manual:<reason>', () => {
    expect(isDecisionPause('manual:retired')).toBe(true);
    expect(isDecisionPause('manual')).toBe(false);
    expect(isDecisionPause('auto:consecutive_failures')).toBe(false);
    expect(isDecisionPause(null)).toBe(false);
  });
});
