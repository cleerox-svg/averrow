import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), role: 'admin' }));
vi.mock('@/lib/api', () => ({ api: { get: mocks.get, post: mocks.post } }));
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: { role: mocks.role } }) }));

import { renderWithProviders } from '@/test/utils';
import { OfficialAppsReview } from './OfficialAppsReview';

function cand(over: Record<string, unknown> = {}) {
  return {
    id: 'c1', brand_id: 'b1', brand_name: 'Acme', listing_id: 'l1', platform: 'ios', app_id: '111',
    bundle_id: 'com.acme.app', app_name: 'Acme Pay', developer_name: 'Acme Inc', developer_id: '999',
    reason: 'seller_not_canonical',
    evidence: { developer_strict: true, seller_on_canonical: false, seller_url: 'https://seller.example.net/x', rating_count: 12 },
    status: 'pending', decided_by: null, decided_at: null, created_at: '2026-11-30T10:00:00Z',
    ...over,
  };
}

function listing(rows: unknown[]) {
  mocks.get.mockResolvedValue({ success: true, data: rows, total: rows.length });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.role = 'admin';
});

describe('OfficialAppsReview list', () => {
  it('renders brand groups, reason label, seller host, evidence and a validated link', async () => {
    listing([
      cand(),
      cand({ id: 'c2', brand_id: 'b2', brand_name: 'Zed', app_id: '222', app_name: 'Zed App', reason: 'no_domain_association', evidence: { app_url: 'javascript:alert(1)' } }),
    ]);
    renderWithProviders(<OfficialAppsReview />);
    expect(await screen.findByText('Acme Pay')).toBeInTheDocument();
    expect(screen.getByText('Seller site is not on the brand domain')).toBeInTheDocument();
    expect(screen.getByText('seller.example.net')).toBeInTheDocument();
    expect(screen.getByText('Developer name matches')).toBeInTheDocument();
    expect(screen.getByText('App not tied to the brand domain (no app-site association)')).toBeInTheDocument();
    const links = screen.getAllByRole('link', { name: /View App Store listing/ });
    expect(links).toHaveLength(2); // both ios ids are numeric, so both derive a safe link
    expect(links[0]).toHaveAttribute('href', 'https://apps.apple.com/app/id111');
    expect(links[0]).toHaveAttribute('rel', expect.stringContaining('noopener'));
    expect(document.querySelector('a[href^="javascript"]')).toBeNull();
    const url = mocks.get.mock.calls[0]![0] as string;
    expect(url).toContain('status=pending');
  });

  it('shows no link for a non-numeric id and filters by brand and search', async () => {
    listing([
      cand({ app_id: 'abc' }),
      cand({ id: 'c2', brand_id: 'b2', brand_name: 'Zed', app_name: 'Zed App' }),
    ]);
    renderWithProviders(<OfficialAppsReview />);
    await screen.findByText('Acme Pay');
    expect(screen.getByText('No store link')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Filter by brand'), 'b2');
    expect(screen.queryByText('Acme Pay')).toBeNull();
    expect(screen.getByText('Zed App')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Filter by brand'), '');
    await userEvent.type(screen.getByLabelText('Search candidates'), 'acme pay');
    expect(screen.queryByText('Zed App')).toBeNull();
    expect(screen.getByText('Acme Pay')).toBeInTheDocument();
  });

  it('refetches with the chosen status', async () => {
    listing([cand()]);
    renderWithProviders(<OfficialAppsReview />);
    await screen.findByText('Acme Pay');
    await userEvent.click(screen.getByRole('button', { name: 'Rejected' }));
    await waitFor(() => expect(mocks.get.mock.calls.some(([u]) => String(u).includes('status=rejected'))).toBe(true));
  });

  it('prefers a valid row app_url and ignores an unsafe one', async () => {
    listing([
      cand({ app_url: 'https://apps.apple.com/us/app/acme/id111' }),
      cand({ id: 'c2', app_id: '222', app_name: 'Other', app_url: 'javascript:alert(1)' }),
    ]);
    renderWithProviders(<OfficialAppsReview />);
    await screen.findByText('Acme Pay');
    const links = screen.getAllByRole('link', { name: /View App Store listing/ });
    expect(links[0]).toHaveAttribute('href', 'https://apps.apple.com/us/app/acme/id111');
    expect(links[1]).toHaveAttribute('href', 'https://apps.apple.com/app/id222');
    expect(links[0]).toHaveTextContent('(opens in a new tab)');
  });

  it('shows the empty, error and loading states', async () => {
    listing([]);
    const { unmount } = renderWithProviders(<OfficialAppsReview />);
    expect(await screen.findByText('Nothing waiting for review')).toBeInTheDocument();
    unmount();
    mocks.get.mockRejectedValue(new Error('boom'));
    renderWithProviders(<OfficialAppsReview />);
    expect(await screen.findByText("Couldn't load candidates")).toBeInTheDocument();
  });
});

describe('OfficialAppsReview brand deep link', () => {
  it('keeps a brand with no rows selectable and offers Clear brand filter', async () => {
    window.history.pushState({}, '', '/?brand_id=b9');
    listing([cand()]);
    renderWithProviders(<OfficialAppsReview />);
    expect(await screen.findByText('No candidates match')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'b9' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear brand filter' }));
    expect(await screen.findByText('Acme Pay')).toBeInTheDocument();
    window.history.pushState({}, '', '/');
  });
});

describe('OfficialAppsReview decisions', () => {
  async function open(name: 'Approve' | 'Reject') {
    listing([cand()]);
    renderWithProviders(<OfficialAppsReview />);
    await screen.findByText('Acme Pay');
    await userEvent.click(screen.getByRole('button', { name: new RegExp(`${name} Acme Pay`) }));
    return screen.findByRole('dialog');
  }

  it('approve explains the developer-wide effect and posts on confirm', async () => {
    mocks.post.mockResolvedValue({ success: true, data: { id: 'c1', brand_id: 'b1', status: 'approved', official_apps_added: 1 } });
    const dialog = await open('Approve');
    expect(within(dialog).getByText(/marks every app from that developer as official/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve and add developer' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/admin/app-store/official-candidates/c1/approve'));
    // the list is invalidated, so it is fetched again
    await waitFor(() => expect(mocks.get.mock.calls.length).toBeGreaterThan(1));
  });

  it('names the app by bundle id when it has no name, and moves focus to the next row', async () => {
    listing([
      cand({ id: 'c1', app_name: null, bundle_id: 'com.acme.one' }),
      cand({ id: 'c2', app_id: '222', app_name: 'Second App' }),
    ]);
    mocks.post.mockResolvedValue({ success: true, data: { id: 'c1', brand_id: 'b1', status: 'approved', official_apps_added: 1 } });
    renderWithProviders(<OfficialAppsReview />);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve com.acme.one' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Approve com.acme.one as official?')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve and add developer' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reject Second App' })));
  });

  it('reject posts to the reject route', async () => {
    mocks.post.mockResolvedValue({ success: true, data: { id: 'c1', brand_id: 'b1', status: 'rejected', official_apps_added: 0 } });
    const dialog = await open('Reject');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reject candidate' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/admin/app-store/official-candidates/c1/reject'));
  });

  it('403 keeps the dialog open with a permission message', async () => {
    mocks.post.mockResolvedValue({ success: false, error: 'Brand not in your monitored list', status: 403 });
    const dialog = await open('Approve');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve and add developer' }));
    expect(await screen.findByText(/don.t have permission/)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('409 closes the dialog, tells the user and refreshes the list', async () => {
    mocks.post.mockResolvedValue({ success: false, error: 'Candidate is already approved', status: 409 });
    const dialog = await open('Approve');
    const before = mocks.get.mock.calls.length;
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve and add developer' }));
    expect(await screen.findByText(/already decided this candidate/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(mocks.get.mock.calls.length).toBeGreaterThan(before));
  });

  it('disables approve and reject for the read-only auditor seat', async () => {
    mocks.role = 'auditor';
    listing([cand()]);
    renderWithProviders(<OfficialAppsReview />);
    await screen.findByText('Acme Pay');
    expect(screen.getByRole('button', { name: /Approve Acme Pay/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Reject Acme Pay/ })).toBeDisabled();
    expect(screen.getByText('Read-only access')).toBeInTheDocument();
  });

  it('shows no actions on decided rows', async () => {
    listing([cand({ status: 'approved', decided_at: '2026-12-01T00:00:00Z' })]);
    renderWithProviders(<OfficialAppsReview />);
    await screen.findByText('Acme Pay');
    expect(screen.queryByRole('button', { name: /Approve Acme Pay/ })).toBeNull();
  });
});
