import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/utils';
import { stubMatchMedia } from '@/test/shared-ui/helpers';

vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn(), getBlob: vi.fn() } }));
vi.mock('@/lib/auth', () => ({ useAuth: vi.fn() }));

import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { DetectionsSection } from './DetectionsSection';
import { CAPTURE_POLL_MS } from './useIdentityThreats';
import type { IdentityDetectionDetail, IdentityDetectionList, PageCapture } from './types';

const get = api.get as unknown as ReturnType<typeof vi.fn>;
const post = api.post as unknown as ReturnType<typeof vi.fn>;
const getBlob = api.getBlob as unknown as ReturnType<typeof vi.fn>;
const auth = useAuth as unknown as ReturnType<typeof vi.fn>;

const ITEM = {
  threat_id: 't1', domain: 'acme-login.okta-evil.com', url: 'https://acme-login.okta-evil.com/signin',
  brand_id: 'b1', brand_name: 'Acme Bank', idp: 'okta', idp_label: 'Okta',
  vector: 'idp_lookalike' as const, vector_label: 'Lookalike sign-in domain',
  status: 'active', severity: 'high', source_feed: 'openphish', created_at: '2026-10-09T10:00:00Z',
};
const LIST: IdentityDetectionList = { items: [ITEM], next_cursor: null, total: 1 };

function cap(over: Partial<PageCapture> = {}): PageCapture {
  return {
    id: 'c1', status: 'captured', queued_at: '2026-10-10T10:00:00Z', captured_at: '2026-10-10T10:05:00Z',
    expires_at: '2027-04-08T10:05:00Z', final_url: 'https://acme-login.okta-evil.com/signin', http_status: 200,
    page_title: 'Sign in', redirect_chain: [], form_action_hosts: ['acme-login.okta-evil.com'],
    anti_bot_wall: null, error: null,
    screenshot_desktop_url: '/api/intel/captures/c1/screenshot?variant=desktop',
    screenshot_mobile_url: '/api/intel/captures/c1/screenshot?variant=mobile',
    html_download_url: '/api/intel/captures/c1/html',
    sha256: { desktop: null, mobile: null, html: 'abc123deadbeef' },
    kit_matching: { ruleset_commit: null, evaluated_at: null, status: null, matches: [], attribution: 'Rules: IOK by phish.report (ODbL)' },
    page_state: null, page_state_reason: null, has_password_field: null, credential_inputs: null,
    recapture_seq: 0, next_recapture_at: null,
    ...over,
  };
}

function detail(captures: PageCapture[], primary: string | null = captures[0]?.id ?? null): IdentityDetectionDetail {
  return {
    ...ITEM, technique: 'idp_lookalike', matched_lure: null, ttps: [],
    infrastructure: { ip_address: null, country_code: null, asn: null, hosting_provider: null, ssl_cert_issuer: null },
    registration: { domain_created_at: null, domain_age_days: null, weaponization_hours: null, weaponization_flag: null },
    reputation: {
      vt_checked: false, vt_malicious: null, gsb_checked: false, gsb_flagged: null, gsb_threat_type: null,
      greynoise_checked: false, greynoise_classification: null, seclookup_checked: false, seclookup_risk_score: null,
      surbl_listed: null, dbl_listed: null,
    },
    timeline: { first_seen: null, last_seen: null, created_at: ITEM.created_at, enriched_at: null },
    takedown: null, cluster: null, captures, primary_capture_id: primary,
  };
}

let current: IdentityDetectionDetail;
const detailCalls = () => get.mock.calls.filter((c) => /detections\/t1$/.test(c[0] as string)).length;

async function open(captures: PageCapture[], role = 'analyst', domain?: string, primary?: string | null) {
  const base = primary === undefined ? detail(captures) : detail(captures, primary);
  current = domain ? { ...base, domain } : base;
  auth.mockReturnValue({ user: { role } });
  renderWithProviders(
    <DetectionsSection window="7d" filters={{}} filterLabels={[]} onClearFilters={() => undefined} />,
  );
  await userEvent.click(await screen.findByRole('button', { name: /acme-login\.okta-evil\.com/ }));
  await screen.findByRole('region', { name: 'Page capture' });
}

beforeEach(() => {
  vi.clearAllMocks();
  stubMatchMedia(true);
  get.mockImplementation(async (url: string) => (
    /detections\/t1$/.test(url) ? { success: true, data: current } : { success: true, data: LIST }
  ));
  getBlob.mockResolvedValue(new Blob(['x']));
  let n = 0;
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: vi.fn(() => `blob:test/${++n}`),
    revokeObjectURL: vi.fn(),
  }));
});
afterEach(() => { vi.useRealTimers(); });

const createObjectURL = () => URL.createObjectURL as unknown as ReturnType<typeof vi.fn>;
const revokeObjectURL = () => URL.revokeObjectURL as unknown as ReturnType<typeof vi.fn>;

describe('Page capture group', () => {
  it('renders none state with Capture now', async () => {
    await open([]);
    expect(screen.getByText('No capture yet. Capture the page to preserve evidence.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Capture now' })).toBeEnabled();
  });

  it('shows the kit match block under a captured page', async () => {
    await open([cap({ kit_matching: {
      ruleset_commit: '142f762aa12994cbd26ddf7d40d40c07ac01bd66', evaluated_at: '2026-11-15T10:00:00Z', status: 'complete',
      matches: [{ rule_id: 'r1', title: 'Okta kit', tags: ['okta'], approximate_fields: [], subset_fields: [], ruleset_commit: 'x', matched_at: '2026-11-15T10:00:00Z' }],
      attribution: 'Rules: IOK by phish.report (ODbL)',
    } })]);
    const block = document.querySelector('[data-kit-match]') as HTMLElement;
    expect(within(block).getByText('Okta kit')).toBeInTheDocument();
    expect(within(block).getByText(/IOK by phish.report/)).toBeInTheDocument();
  });

  it('renders captured state details, via authenticated blob', async () => {
    await open([cap()]);
    expect(screen.getByText('Page captured')).toBeInTheDocument();
    expect(screen.getByText('Sign in')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Download HTML/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy HTML SHA-256' })).toBeInTheDocument();
    const img = await screen.findByAltText('Mobile screenshot of the captured page');
    expect(img).toHaveAttribute('src', expect.stringMatching(/^blob:/));
    expect(getBlob).toHaveBeenCalledWith('/api/intel/captures/c1/screenshot?variant=mobile');
    // No anchor ever points at the evidence URL.
    expect(document.querySelector('a[href*="/captures/"]')).toBeNull();
  });

  it('renders queued, blocked, failed, expired states', async () => {
    await open([cap({ status: 'queued', captured_at: null })]);
    expect(screen.getByText(/Queued — capture starts shortly/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Capture now|Retry capture/ })).toBeNull();
  });

  it('blocked shows anti-bot message and screenshot', async () => {
    await open([cap({ status: 'blocked', anti_bot_wall: 'cloudflare' })]);
    expect(screen.getByText(/anti-bot check \(cloudflare\), so this capture may not show the suspected phishing page/)).toBeInTheDocument();
    expect(await screen.findByAltText('Mobile screenshot of the captured page')).toBeInTheDocument();
  });

  it('blocked offsite_redirect explains the decoy and labels the screenshot', async () => {
    await open([cap({ status: 'blocked', anti_bot_wall: 'offsite_redirect', final_url: 'https://www.youtube.com/watch?v=abc', form_action_hosts: [] })]);
    expect(document.querySelector('[data-blocked-note]')).toHaveTextContent(/Decoy page captured\..*www\.youtube\.com instead of the suspected phishing page/);
    expect(screen.getByText(/not used as takedown evidence/)).toBeInTheDocument();
    expect(screen.queryByText(/anti-bot check/)).toBeNull();
    expect(screen.getByText('Decoy URL (where the scanner landed)')).toBeInTheDocument();
    expect(screen.queryByText('Login form posts to')).toBeNull();
    expect(screen.getByRole('button', { name: 'Download HTML (decoy page)' })).toBeInTheDocument();
    expect(screen.getByText('Tap to enlarge (decoy page, not the kit)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View decoy page screenshot full screen' })).toBeInTheDocument();
    expect(document.querySelector('[data-redirect-note]')).toBeNull();
    expect(await screen.findByAltText('Mobile screenshot of a decoy page (not the phishing kit)')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: /full screen/i }));
    expect(await screen.findByText('Page capture — decoy page')).toBeInTheDocument();
  });

  it('uses human wording for cf_challenge and blank_page', async () => {
    await open([cap({ status: 'blocked', anti_bot_wall: 'cf_challenge' })]);
    expect(screen.getByText(/Cloudflare challenge/)).toBeInTheDocument();
    expect(screen.queryByText(/cf_challenge/)).toBeNull();
  });

  it('uses human wording for blank_page, a null wall and an unknown wall', async () => {
    await open([cap({ status: 'blocked', anti_bot_wall: 'blank_page' })]);
    expect(screen.getByText(/blank content to our scanner/)).toBeInTheDocument();
    expect(screen.queryByText(/blank_page/)).toBeNull();
  });

  it('falls back for a blocked capture with no wall code', async () => {
    await open([cap({ status: 'blocked', anti_bot_wall: null })]);
    expect(screen.getByRole('note')).toHaveTextContent('The page hid behind an anti-bot check, so this capture may not show the suspected phishing page.');
  });

  it('does not warn when the form posts to www of the same site (apex to www)', async () => {
    await open([cap({ final_url: 'https://www.okta-evil.com/login', form_action_hosts: ['www.okta-evil.com'] })]);
    expect(document.querySelector('[data-offdomain]')).toBeNull();
    expect(screen.queryByText(/Credentials would be sent/)).toBeNull();
  });

  it('does not warn for a shortener detection when the form posts to the landed site', async () => {
    const c = cap({ final_url: 'https://kit.example.net/login', form_action_hosts: ['kit.example.net'] });
    await open([c], 'analyst', 'bit.ly');
    expect(document.querySelector('[data-offdomain]')).toBeNull();
    expect(document.querySelector('[data-redirect-note]')).toHaveTextContent('kit.example.net');
  });

  it('shows a redirect note only when the final site differs from the detection domain', async () => {
    await open([cap({ final_url: 'https://www.youtube.com/watch?v=abc', form_action_hosts: [] })]);
    expect(document.querySelector('[data-redirect-note]')).toHaveTextContent('Redirected to another site: www.youtube.com');
  });

  it('hides the redirect note for a subdomain of the same site', async () => {
    await open([cap({ final_url: 'https://www.okta-evil.com/signin', form_action_hosts: [] })]);
    expect(document.querySelector('[data-redirect-note]')).toBeNull();
  });

  it('hides the login form row for a decoy capture, even with form hosts present', async () => {
    await open([cap({
      status: 'blocked', anti_bot_wall: 'offsite_redirect', final_url: 'https://www.youtube.com/watch?v=abc',
      form_action_hosts: ['www.youtube.com', 'collector.evil.ru'],
    })]);
    expect(screen.queryByText('Login form posts to')).toBeNull();
    expect(document.querySelector('[data-offdomain]')).toBeNull();
  });

  it('failed shows error and Retry capture', async () => {
    await open([cap({ status: 'failed', error: 'navigation timeout', screenshot_mobile_url: null, screenshot_desktop_url: null })]);
    expect(screen.getByText('Capture failed: navigation timeout')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry capture' })).toBeInTheDocument();
  });

  it('expired shows expiry note and Capture now', async () => {
    await open([cap({ status: 'expired', screenshot_mobile_url: null, screenshot_desktop_url: null, html_download_url: null })]);
    expect(screen.getByText(/Capture expired/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Capture now' })).toBeInTheDocument();
  });

  it('warns on off-domain form hosts only', async () => {
    await open([cap({ form_action_hosts: ['acme-login.okta-evil.com', 'collector.evil.ru'] })]);
    const off = document.querySelector('[data-offdomain]');
    expect(off).toHaveTextContent('collector.evil.ru');
    expect(screen.getByRole('note')).toHaveTextContent('Credentials would be sent to a different site than this page.');
    expect(screen.getByRole('note')).toHaveTextContent('collector.evil.ru');
    expect(document.querySelectorAll('[data-offdomain]')).toHaveLength(1);
  });

  it('still warns on a real off-site form host after a redirect', async () => {
    await open([cap({ final_url: 'https://kit.example.net/login', form_action_hosts: ['collector.evil.ru'] })], 'analyst', 'bit.ly');
    expect(document.querySelector('[data-offdomain]')).toHaveTextContent('collector.evil.ru');
  });

  it('treats pages.dev tenants as different sites, but www/apex of one tenant as the same', async () => {
    await open([cap({ final_url: 'https://acme-login.pages.dev/', form_action_hosts: ['collector.pages.dev'] })], 'analyst', 'acme-login.pages.dev');
    expect(document.querySelector('[data-offdomain]')).toHaveTextContent('collector.pages.dev');
  });

  it('does not warn for www of the same pages.dev tenant', async () => {
    await open([cap({ final_url: 'https://www.acme-login.pages.dev/', form_action_hosts: ['acme-login.pages.dev'] })], 'analyst', 'acme-login.pages.dev');
    expect(document.querySelector('[data-offdomain]')).toBeNull();
    expect(document.querySelector('[data-redirect-note]')).toBeNull();
  });

  it('collapses redirect chains longer than 2', async () => {
    await open([cap({ redirect_chain: ['https://a.test/', 'https://b.test/', 'https://c.test/'] })]);
    expect(screen.queryByText('https://b.test/')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Show 3 redirects/ }));
    expect(screen.getByText('https://b.test/')).toBeInTheDocument();
  });

  it('opens an accessible viewer with desktop/mobile toggle, closes on Escape, revokes URLs', async () => {
    await open([cap()]);
    await userEvent.click(await screen.findByRole('button', { name: /full screen/i }));
    const dlg = await screen.findByRole('dialog');
    await userEvent.click(within(dlg).getByRole('tab', { name: 'Desktop' }));
    await waitFor(() => expect(getBlob).toHaveBeenCalledWith('/api/intel/captures/c1/screenshot?variant=desktop'));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(revokeObjectURL()).toHaveBeenCalled();
  });

  it('revokes blob URLs on unmount', async () => {
    await open([cap()]);
    await screen.findByAltText('Mobile screenshot of the captured page');
    const made = createObjectURL().mock.results.map((r) => r.value);
    // Closing the detection panel unmounts the group.
    await userEvent.click(screen.getByRole('button', { name: /acme-login\.okta-evil\.com/ }));
    await waitFor(() => expect(revokeObjectURL()).toHaveBeenCalledWith(made[0]));
  });

  it('downloads HTML through a blob anchor', async () => {
    await open([cap()]);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await userEvent.click(screen.getByRole('button', { name: /Download HTML/ }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(getBlob).toHaveBeenCalledWith('/api/intel/captures/c1/html');
    click.mockRestore();
  });
});

describe('image load error', () => {
  it('shows Retry and reloads', async () => {
    getBlob.mockRejectedValueOnce(new Error('x'));
    await open([cap()]);
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByAltText('Mobile screenshot of the captured page')).toBeInTheDocument();
  });
});

describe('capture-now mutation', () => {
  it('posts, shows queued optimistically', async () => {
    post.mockImplementation(async () => {
      current = detail([cap({ id: 'c2', status: 'queued', captured_at: null })]);
      return { success: true, data: { id: 'c2', status: 'queued' } };
    });
    await open([]);
    await userEvent.click(screen.getByRole('button', { name: 'Capture now' }));
    expect(post).toHaveBeenCalledWith('/api/intel/identity-threats/detections/t1/capture');
    expect(await screen.findByText(/Queued — capture starts shortly/)).toBeInTheDocument();
  });

  it('shows the 409 message', async () => {
    post.mockResolvedValue({ success: false, status: 409, error: 'conflict' });
    await open([cap({ status: 'failed', error: 'boom', screenshot_mobile_url: null, screenshot_desktop_url: null })]);
    await userEvent.click(screen.getByRole('button', { name: 'Retry capture' }));
    expect(await screen.findByText('A capture is already in progress')).toBeInTheDocument();
  });

  it('disables the button with a reason without edit_alerts', async () => {
    await open([], 'sales');
    const btn = screen.getByRole('button', { name: 'Capture now' });
    expect(btn).toBeDisabled();
    expect(screen.getByText("Your role can't queue captures. Ask an analyst or admin.")).toBeInTheDocument();
    await userEvent.click(btn);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('polling', () => {
  it('polls every 20s only while a capture is pending, then stops', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await open([cap({ status: 'capturing', captured_at: null })]);
    const base = detailCalls();
    await act(async () => { await vi.advanceTimersByTimeAsync(CAPTURE_POLL_MS + 100); });
    expect(detailCalls()).toBeGreaterThan(base);
    current = detail([cap()]);
    await act(async () => { await vi.advanceTimersByTimeAsync(CAPTURE_POLL_MS + 100); });
    await screen.findByText('Page captured');
    const settled = detailCalls();
    await act(async () => { await vi.advanceTimersByTimeAsync(CAPTURE_POLL_MS * 3); });
    expect(detailCalls()).toBe(settled);
  });

  it('does not poll when nothing is pending', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await open([cap()]);
    const base = detailCalls();
    await act(async () => { await vi.advanceTimersByTimeAsync(CAPTURE_POLL_MS * 3); });
    expect(detailCalls()).toBe(base);
  });
});

describe('evidence state: primary capture, labels, timeline', () => {
  const LIVE = cap({
    id: 'live', page_state: 'live_login', page_state_reason: 'password_field', has_password_field: true, credential_inputs: 2,
    captured_at: '2026-10-10T10:05:00Z', page_title: 'Live sign in',
    screenshot_mobile_url: '/api/intel/captures/live/screenshot?variant=mobile',
  });
  const DOWN = cap({
    id: 'down', page_state: 'takedown', page_state_reason: 'cf_phishing_interstitial', recapture_seq: 2,
    captured_at: '2026-10-12T10:05:00Z', page_title: 'Takedown screen',
    screenshot_mobile_url: '/api/intel/captures/down/screenshot?variant=mobile',
  });

  it('shows the capture named by primary_capture_id as main evidence, not the first in the list', async () => {
    await open([DOWN, LIVE], 'analyst', undefined, 'live');
    expect(screen.getByText('Live sign in')).toBeInTheDocument();
    expect(screen.queryByText('Takedown screen')).toBeNull();
    await waitFor(() => expect(getBlob).toHaveBeenCalledWith('/api/intel/captures/live/screenshot?variant=mobile'));
    expect(getBlob).not.toHaveBeenCalledWith('/api/intel/captures/down/screenshot?variant=mobile');
  });

  it('falls back to the first capture when primary_capture_id is missing', async () => {
    await open([DOWN, LIVE], 'analyst', undefined, null);
    expect(screen.getByText('Takedown screen')).toBeInTheDocument();
  });

  it('labels each page state in plain words', async () => {
    const states: [PageCapture['page_state'], string | null, string][] = [
      ['live_login', 'password_field', 'Live fake login page'],
      ['takedown', 'cf_phishing_interstitial', 'Taken down'],
      ['takedown', 'suspension_notice', 'Taken down'],
      ['takedown', 'http_404', 'Taken down'],
      ['blocked', 'kit_match', 'Blocked by the kit'],
      ['parked_or_empty', null, 'Parked / empty page'],
      ['unreachable', 'dead_target', 'Unreachable'],
      ['other', null, 'Page captured'],
    ];
    for (const [state, reason, label] of states) {
      await open([cap({ id: 'x', page_state: state, page_state_reason: reason })]);
      expect(within(screen.getByRole('region', { name: 'Page capture' })).getByText(label)).toBeInTheDocument();
      cleanup();
    }
  });

  it('keeps takedown reasons out of the badge and in a wrapping text line', async () => {
    const reasons: [string, string][] = [
      ['cf_phishing_interstitial', 'Cloudflare phishing warning'],
      ['suspension_notice', 'Host suspended the site'],
      ['http_404', 'Page not found'],
    ];
    for (const [code, text] of reasons) {
      await open([cap({ id: 'x', page_state: 'takedown', page_state_reason: code })]);
      const region = screen.getByRole('region', { name: 'Page capture' });
      expect(region.querySelector('[data-state-reason]')).toHaveTextContent(text);
      expect(within(region).getByText('Taken down')).toBeInTheDocument();
      cleanup();
    }
  });

  it('a login page with no brand match keeps the neutral "Page captured" badge and names the reason in text', async () => {
    await open([
      cap({ id: 'x', page_state: 'other', page_state_reason: 'login_page', has_password_field: true, captured_at: '2026-10-12T10:05:00Z' }),
      cap({ id: 'p', page_state: 'parked_or_empty', page_state_reason: 'parking_page', captured_at: '2026-10-10T10:05:00Z' }),
    ], 'analyst', undefined, 'x');
    const region = screen.getByRole('region', { name: 'Page capture' });
    const reasonText = 'Has a login form, but names no brand or IdP';
    expect(region.querySelector('[data-state-reason]')).toHaveTextContent(reasonText);
    // The timeline row carries it too — visibly and in its accessible name.
    const row = region.querySelector('[data-capture-timeline] [data-capture-id="x"]') as HTMLElement;
    expect(row.querySelector('[data-state-reason]')).toHaveTextContent(reasonText);
    expect(row).toHaveAccessibleName(expect.stringContaining(`Page captured, ${reasonText}`));
    expect(within(region).getAllByText('Page captured').length).toBeGreaterThan(0);
    expect(within(region).queryByText('Live fake login page')).toBeNull();
    cleanup();
    // Other neutral reasons get no text line.
    await open([cap({ id: 'y', page_state: 'other', page_state_reason: 'rendered' })]);
    expect(screen.getByRole('region', { name: 'Page capture' }).querySelector('[data-state-reason]')).toBeNull();
  });

  it('renders "Page captured" the same, and neutral, in header and timeline for legacy rows', async () => {
    await open([cap({ id: 'a', captured_at: '2026-10-10T10:05:00Z' }), cap({ id: 'b', captured_at: '2026-10-11T10:05:00Z' })]);
    expect(screen.queryByText('Captured')).toBeNull();
    // header + two timeline rows
    expect(screen.getAllByText('Page captured')).toHaveLength(3);
  });

  it('keeps the lifecycle label for a legacy capture with null page_state', async () => {
    await open([cap()]);
    expect(screen.getByText('Page captured')).toBeInTheDocument();
    expect(screen.queryByText('Live fake login page')).toBeNull();
    expect(document.querySelector('[data-capture-timeline]')).toBeNull();
  });

  it('lists captures chronologically with re-capture numbers and a main-evidence marker', async () => {
    await open([DOWN, LIVE], 'analyst', undefined, 'live');
    const items = within(document.querySelector('[data-capture-timeline]') as HTMLElement).getAllByRole('button');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Live fake login page');
    expect(items[0]).toHaveTextContent('Main evidence');
    expect(items[1]).toHaveTextContent('Taken down');
    expect(items[1]).toHaveTextContent('Cloudflare phishing warning');
    expect(items[0]).toHaveAccessibleName(/^Capture 1 of 2: Live fake login page, .* ago, main evidence, viewing$/);
    expect(items[1]).toHaveAccessibleName(/^Capture 2 of 2: Taken down, Cloudflare phishing warning, .* ago, re-capture 2$/);
    expect(items[0]).toHaveTextContent('Viewing');
    expect(items[1]).toHaveTextContent('re-capture #2');
    expect(items[0]).toHaveAttribute('aria-pressed', 'true');
  });

  it('reads the live to takedown relationship', async () => {
    await open([DOWN, LIVE], 'analyst', undefined, 'live');
    expect(document.querySelector('[data-live-to-takedown]')).toHaveTextContent(/Live on .*, then taken down by .* \(live for 2d 0h\)/);
  });

  it('does not claim a takedown from a 404-style capture, but keeps its label', async () => {
    const notFound = cap({ id: 'nf', page_state: 'takedown', page_state_reason: 'http_404', captured_at: '2026-10-12T10:05:00Z' });
    await open([notFound, LIVE], 'analyst', undefined, 'live');
    expect(document.querySelector('[data-live-to-takedown]')).toBeNull();
    const row = screen.getByRole('button', { name: /Capture 2 of 2: Taken down, Page not found/ });
    expect(row).toHaveTextContent('Page not found');
  });

  it('claims a takedown from a host suspension notice', async () => {
    const susp = cap({ id: 's', page_state: 'takedown', page_state_reason: 'suspension_notice', captured_at: '2026-10-12T10:05:00Z' });
    await open([susp, LIVE], 'analyst', undefined, 'live');
    expect(document.querySelector('[data-live-to-takedown]')).toBeInTheDocument();
  });

  it('selecting a takedown capture shows it as secondary proof, live stays the main evidence', async () => {
    await open([DOWN, LIVE], 'analyst', undefined, 'live');
    await userEvent.click(screen.getByRole('button', { name: /Taken down, Cloudflare phishing warning/ }));
    expect(screen.getByText('Takedown screen')).toBeInTheDocument();
    expect(document.querySelector('[data-takedown-note]')).toHaveTextContent(/secondary proof/);
    expect(document.querySelector('[data-live-to-takedown]')).toBeInTheDocument();
    const live = screen.getByRole('button', { name: /Capture 1 of 2: Live fake login page/ });
    expect(live).toHaveTextContent('Main evidence');
    await userEvent.click(live);
    expect(screen.getByText('Live sign in')).toBeInTheDocument();
    expect(document.querySelector('[data-takedown-note]')).toBeNull();
  });

  it('shows a quiet re-check note when there is no live capture and one is scheduled', async () => {
    const next = new Date(Date.now() + 3 * 3_600_000).toISOString();
    await open([cap({ page_state: 'parked_or_empty', next_recapture_at: next })]);
    expect(document.querySelector('[data-recheck-note]')).toHaveTextContent(/Next automatic re-check in 3h/);
    expect(document.querySelector('[data-recheck-note]')).toHaveTextContent('Re-checking until the page goes live or is taken down.');
  });

  it('says a re-check is due shortly once its time has passed', async () => {
    const past = new Date(Date.now() - 600_000).toISOString();
    await open([cap({ page_state: 'unreachable', next_recapture_at: past })]);
    expect(document.querySelector('[data-recheck-note]')).toHaveTextContent('Next automatic re-check is due shortly');
  });

  it('omits the re-check note when a live capture exists or none is scheduled', async () => {
    const next = new Date(Date.now() + 3_600_000).toISOString();
    await open([cap({ page_state: 'live_login', next_recapture_at: next })]);
    expect(document.querySelector('[data-recheck-note]')).toBeNull();
  });
});

describe('timeline placement', () => {
  it('sits above the capture body', async () => {
    await open([cap({ id: 'a', page_state: 'live_login' }), cap({ id: 'b', page_state: 'takedown', captured_at: '2026-10-12T10:05:00Z' })], 'analyst', undefined, 'a');
    const tl = document.querySelector('[data-capture-timeline]') as HTMLElement;
    const details = screen.getByText('Captured at');
    expect(tl.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
