import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { FeedActions, interpretFeedPull, isDecisionPause } from './Feeds';
import type { FeedOverview } from '@/hooks/useFeeds';

vi.mock('@/lib/api', () => ({ api: { post: vi.fn(), get: vi.fn() } }));
import { api } from '@/lib/api';

const post = api.post as unknown as ReturnType<typeof vi.fn>;

const PAUSED = { feed_name: 'google_safe_browsing', enabled: 0, paused_reason: 'auto:consecutive_failures' } as FeedOverview;
const RUNNING = { ...PAUSED, enabled: 1, paused_reason: null } as FeedOverview;

function setup(feed: FeedOverview = PAUSED) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  const ui = (f: FeedOverview) => (
    <QueryClientProvider client={qc}><FeedActions feed={f} /></QueryClientProvider>
  );
  const view = render(ui(feed));
  return { invalidate, rerenderFeed: (f: FeedOverview) => view.rerender(ui(f)) };
}

const trigger = () => screen.getByRole('button', { name: /^trigger$/i });
const confirm = (verb = 'run now') => screen.getByRole('button', { name: new RegExp(`^confirm ${verb} for`, 'i') });

describe('feed actions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks a named, labelled confirmation and sends nothing until Confirm', async () => {
    setup();
    await userEvent.click(trigger());
    expect(screen.getByText('Run now?')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(post).not.toHaveBeenCalled();
    expect(trigger()).toBeInTheDocument();
  });

  it('on success posts, announces the result in the card live region and invalidates', async () => {
    post.mockResolvedValue({ success: true, data: { itemsFetched: 5, itemsNew: 3, itemsDuplicate: 2, itemsError: 0 } });
    const { invalidate } = setup();
    await userEvent.click(trigger());
    await userEvent.click(confirm());
    expect(post).toHaveBeenCalledWith('/api/feeds/google_safe_browsing/trigger');
    expect(await screen.findByRole('status')).toHaveTextContent('3 new');
    const keys = invalidate.mock.calls.map(c => (c[0] as { queryKey: unknown[] }).queryKey[0]);
    expect(keys).toEqual(expect.arrayContaining(['feeds-overview', 'feeds-aggregate-stats', 'feed-history']));
  });

  it('error: full text in a live region that holds only the message; refetches; Dismiss restores focus', async () => {
    post.mockResolvedValue({ success: false, error: 'Feed module not implemented', status: 501 });
    const { invalidate } = setup();
    await userEvent.click(trigger());
    await userEvent.click(confirm());
    const msg = await screen.findByText('Run now failed: Feed module not implemented');
    const region = msg.closest('[aria-live]') as HTMLElement;
    expect(region).not.toBeNull();
    expect(within(region).queryAllByRole('button')).toHaveLength(0);
    expect(region.querySelector('.line-clamp-3')).toBeNull();
    expect(invalidate).toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByText(/Run now failed/)).toBeNull());
    expect(trigger()).toHaveFocus();
  });

  it('Retry goes back through the confirm step, then re-sends', async () => {
    post.mockResolvedValueOnce({ success: false, error: 'boom' }).mockResolvedValueOnce({ success: true, data: { itemsNew: 1 } });
    setup();
    await userEvent.click(trigger());
    await userEvent.click(confirm());
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Run now?')).toBeInTheDocument();
    await userEvent.click(confirm());
    expect(await screen.findByRole('status')).toHaveTextContent('1 new');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('focuses Confirm on open, Escape cancels, focus returns to the trigger button', async () => {
    setup();
    await userEvent.click(screen.getByRole('button', { name: /^resume$/i }));
    expect(screen.getByRole('group', { name: 'Confirm resume for google_safe_browsing' })).toBeInTheDocument();
    expect(confirm('resume')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(post).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /^resume$/i })).toHaveFocus();
  });

  it('Retry puts focus on Confirm, and on the action button once the run settles', async () => {
    post.mockResolvedValueOnce({ success: false, error: 'boom' }).mockResolvedValueOnce({ success: true, data: { itemsNew: 1 } });
    setup();
    await userEvent.click(trigger());
    await userEvent.click(confirm());
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(confirm()).toHaveFocus();
    await userEvent.click(confirm());
    await screen.findByText('1 new');
    expect(trigger()).toHaveFocus();
  });

  it('siblings are disabled while a confirm is open', async () => {
    setup();
    await userEvent.click(trigger());
    expect(screen.getByRole('button', { name: /^resume$/i })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: /^resume$/i })).toBeEnabled();
  });

  it('a failure renders below the action row and does not move the buttons', async () => {
    post.mockResolvedValue({ success: false, error: 'x'.repeat(200) });
    setup();
    const row = screen.getByRole('button', { name: /^resume$/i }).closest('[class*="flex-wrap"]') as HTMLElement;
    await userEvent.click(trigger());
    await userEvent.click(confirm());
    const msg = await screen.findByText(/Run now failed/);
    expect(row.contains(msg)).toBe(false);
    expect(row.contains(screen.getByRole('button', { name: /^resume$/i }))).toBe(true);
    expect(row.contains(trigger())).toBe(true);
  });

  it('a pull that ran but only produced errors is an error, not a green check', async () => {
    post.mockResolvedValue({ success: true, data: { itemsFetched: 4, itemsNew: 0, itemsDuplicate: 0, itemsError: 4 } });
    setup();
    await userEvent.click(trigger());
    await userEvent.click(confirm());
    expect(await screen.findByText(/Pull ran but 4 items failed/)).toBeInTheDocument();
  });

  it('Resume success: the announcement survives the Pause/Resume swap and focus moves to Pause', async () => {
    post.mockResolvedValue({ success: true });
    const { rerenderFeed } = setup(PAUSED);
    await userEvent.click(screen.getByRole('button', { name: /^resume$/i }));
    await userEvent.click(confirm('resume'));
    expect(await screen.findByRole('status')).toHaveTextContent('Resumed');
    // The refetch flips the card: Resume unmounts, Pause mounts.
    rerenderFeed(RUNNING);
    const pause = await screen.findByRole('button', { name: /^pause$/i });
    await waitFor(() => expect(pause).toHaveFocus());
    expect(screen.getByRole('status')).toHaveTextContent('Resumed');
  });
});

describe('feed actions when the card flips under them', () => {
  beforeEach(() => vi.clearAllMocks());

  it('a confirm open when its button unmounts re-enables the siblings, sends nothing, and says why', async () => {
    const { rerenderFeed } = setup(PAUSED);
    await userEvent.click(screen.getByRole('button', { name: /^resume$/i }));
    expect(trigger()).toBeDisabled();
    rerenderFeed(RUNNING);
    expect(await screen.findByRole('button', { name: /^pause$/i })).toBeEnabled();
    expect(trigger()).toBeEnabled();
    expect(post).not.toHaveBeenCalled();
    expect(screen.getByText(/Feed state changed/)).toBeInTheDocument();
  });

  it('a running action whose button unmounts re-enables the siblings', async () => {
    post.mockReturnValue(new Promise(() => {}));
    const { rerenderFeed } = setup(PAUSED);
    await userEvent.click(screen.getByRole('button', { name: /^resume$/i }));
    await userEvent.click(confirm('resume'));
    expect(trigger()).toBeDisabled();
    rerenderFeed(RUNNING);
    await screen.findByRole('button', { name: /^pause$/i });
    expect(trigger()).toBeEnabled();
  });

  it('a failure survives the button swap, can only be dismissed, and Dismiss clears it', async () => {
    post.mockResolvedValue({ success: false, error: 'Already running', status: 409 });
    const { rerenderFeed } = setup(PAUSED);
    await userEvent.click(screen.getByRole('button', { name: /^resume$/i }));
    await userEvent.click(confirm('resume'));
    await screen.findByText('Resume failed: Already running');
    rerenderFeed(RUNNING);
    await screen.findByRole('button', { name: /^pause$/i });
    expect(screen.getByText('Resume failed: Already running')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/Resume failed/)).toBeNull();
  });

  it('does not steal focus after the operator started another action', async () => {
    post.mockResolvedValue({ success: true });
    const { rerenderFeed } = setup(PAUSED);
    await userEvent.click(screen.getByRole('button', { name: /^resume$/i }));
    await userEvent.click(confirm('resume'));
    await screen.findByText('Resumed');
    await userEvent.click(trigger());
    expect(confirm()).toHaveFocus();
    rerenderFeed(RUNNING);
    await screen.findByRole('button', { name: /^pause$/i });
    expect(confirm()).toHaveFocus();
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
