import { useState, type ReactNode } from 'react';
import { AlertTriangle, ChevronRight, Download } from 'lucide-react';
import { CopyField, Dialog, Tabs } from '@averrow/shared/ui';
import { Badge, Button } from '@/design-system/components';
import { useAuth } from '@/lib/auth';
import { roleHasPermission } from '@/lib/permissions';
import { formatDateTime, formatSpan, isFuture, parseUtc, relativeTime, relativeTimeSigned } from '@/lib/time';
import { CaptureError, useCaptureNow } from './useIdentityThreats';
import { KitMatchBlock } from './KitMatch';
import { downloadAuthedFile, useAuthedBlobUrl } from './useCaptureBlob';
import { hasPendingCapture } from './useIdentityThreats';
import type { IdentityDetectionDetail, PageCapture, PageCaptureStatus, PageState } from './types';

const LABEL_CLS = 'font-mono text-[11px] font-bold uppercase tracking-[0.18em]';
const MUTED = { color: 'var(--text-secondary)' } as const;

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try { return new URL(url.includes('://') ? url : `https://${url}`).hostname.toLowerCase(); } catch { return null; }
}

/**
 * Display-only registrable-domain approximation (last two labels, three when
 * the second-to-last is a generic SLD under a 2-letter ccTLD, e.g. co.uk).
 * Not a Public Suffix List lookup; never use for security decisions.
 */
const GENERIC_SLDS = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac']);
// Shared-hosting platforms where every tenant is a different site, so the
// registrable unit is one label deeper (acme.pages.dev, not pages.dev).
// Short subset mirroring SHARED_HOSTING_DOMAINS in
// packages/averrow-worker/src/lib/safeDomains.ts; display-only.
const SHARED_HOSTING = new Set([
  'pages.dev', 'workers.dev', 'github.io', 'gitlab.io', 'web.app', 'firebaseapp.com',
  'netlify.app', 'vercel.app', 'herokuapp.com', 'blogspot.com', 'wordpress.com',
  'azurewebsites.net', 'azurestaticapps.net', 'appspot.com', 'run.app', 'onrender.com',
  'fly.dev', 'glitch.me', 'repl.co', 'r2.dev', 'weebly.com', 'wixsite.com',
  'myshopify.com', 'ngrok.io', 'ngrok-free.app', 'duckdns.org', 'sites.google.com',
]);

export function registrableDomain(host: string): string {
  const labels = host.toLowerCase().split('.').filter(Boolean);
  for (let i = 1; i < labels.length; i++) {
    if (SHARED_HOSTING.has(labels.slice(i).join('.'))) return labels.slice(i - 1).join('.');
  }
  if (labels.length <= 2) return labels.join('.');
  const take = labels[labels.length - 1].length === 2 && GENERIC_SLDS.has(labels[labels.length - 2]) ? 3 : 2;
  return labels.slice(-take).join('.');
}

/** True when the capture ended on a different site than the detection's own domain. */
export function isOffsiteHost(finalHost: string | null, detectionHost: string | null): boolean {
  if (!finalHost || !detectionHost) return false;
  return registrableDomain(finalHost) !== registrableDomain(detectionHost);
}

/** The scanner was bounced to a decoy page: the screenshot is not the kit. */
export function isDecoyCapture(c: PageCapture): boolean {
  return c.status === 'blocked' && c.anti_bot_wall === 'offsite_redirect';
}

const NOT_THE_KIT = 'so this capture may not show the suspected phishing page.';
function antiBotMessage(wall: string | null): string {
  switch (wall) {
    case 'cf_challenge': return `Our scanner hit a Cloudflare challenge, ${NOT_THE_KIT}`;
    case 'blank_page': return `The page returned blank content to our scanner (a common way kits hide from automated scans), ${NOT_THE_KIT}`;
    case null: return `The page hid behind an anti-bot check, ${NOT_THE_KIT}`;
    default: return `The page hid behind an anti-bot check (${wall}), ${NOT_THE_KIT}`;
  }
}

/** Form-action hosts on a different site (registrable domain) than the page's host. */
export function offDomainHosts(pageHost: string | null, hosts: string[]): string[] {
  if (!pageHost) return [];
  return hosts.filter((h) => isOffsiteHost(h.toLowerCase(), pageHost));
}

export function captureBadge(status: PageCaptureStatus): ReactNode {
  switch (status) {
    case 'queued': return <Badge status="pending">Queued</Badge>;
    case 'capturing': return <Badge status="running" pulse>Capturing</Badge>;
    case 'captured': return <Badge status="success">Captured</Badge>;
    case 'blocked': return <Badge status="warning">Blocked</Badge>;
    case 'failed': return <Badge status="failed">Failed</Badge>;
    case 'expired': return <Badge status="inactive">Expired</Badge>;
  }
}

// ── Page state (what the capture actually shows) ───────────────────────────

const TAKEDOWN_REASONS: Record<string, string> = {
  cf_phishing_interstitial: 'Cloudflare phishing warning',
  suspension_notice: 'Host suspended the site',
  http_404: 'Page not found',
};

/** Short badge label for a capture's page state (badges never wrap). Null = captured before classification existed. */
export function pageStateLabel(state: PageState | null): string {
  switch (state) {
    case 'live_login': return 'Live fake login page';
    case 'takedown': return 'Taken down';
    case 'blocked': return 'Blocked by the kit';
    case 'parked_or_empty': return 'Parked / empty page';
    case 'unreachable': return 'Unreachable';
    default: return 'Page captured';
  }
}

/** Neutral `other` reasons worth naming (a real login form that names no impersonated brand or IdP). */
const OTHER_REASONS: Record<string, string> = {
  login_page: 'Has a login form, but names no brand or IdP',
};

/** Plain-words reason for a takedown screen or a notable neutral page; rendered as wrapping text beside the badge. */
export function pageStateReason(state: PageState | null, reason: string | null): string | null {
  if (!reason) return null;
  if (state === 'takedown') return TAKEDOWN_REASONS[reason] ?? null;
  if (state === 'other') return OTHER_REASONS[reason] ?? null;
  return null;
}

export function pageStateBadge(state: PageState | null): ReactNode {
  const label = pageStateLabel(state);
  switch (state) {
    case 'live_login': return <Badge severity="critical">{label}</Badge>;
    case 'takedown': return <Badge status="healthy">{label}</Badge>;
    default: return <Badge status="inactive">{label}</Badge>;
  }
}

/** Badge for a capture: its classified state when finished, else the lifecycle status. */
function stateBadge(c: PageCapture): ReactNode {
  if (c.status === 'captured') return pageStateBadge(c.page_state);
  if (c.status === 'blocked' && c.page_state) return pageStateBadge(c.page_state);
  return captureBadge(c.status);
}

function ReasonText({ c }: { c: PageCapture }) {
  const why = pageStateReason(c.page_state, c.page_state_reason);
  return why ? <span data-state-reason className="text-[13px]" style={MUTED}>{why}</span> : null;
}

const captureTime = (c: PageCapture): number => parseUtc(c.captured_at ?? c.queued_at).getTime();
const captureIso = (c: PageCapture): string => c.captured_at ?? c.queued_at;

// A 404/410/451 is not proof of takedown (kits answer 404 to hide); only these are.
const DEFINITIVE_TAKEDOWN_REASONS = new Set(['cf_phishing_interstitial', 'suspension_notice']);

/** The earliest definitive takedown capture that came after the main (live) one, for the "Live → taken down" line. */
export function takedownAfter(primary: PageCapture | undefined, captures: PageCapture[]): PageCapture | null {
  if (!primary || primary.page_state !== 'live_login') return null;
  const t0 = captureTime(primary);
  return captures
    .filter((c) => c.page_state === 'takedown' && DEFINITIVE_TAKEDOWN_REASONS.has(c.page_state_reason ?? '') && captureTime(c) > t0)
    .sort((a, b) => captureTime(a) - captureTime(b))[0] ?? null;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-0 py-1 text-[13px] sm:grid-cols-[140px_1fr] sm:gap-2">
      <dt style={MUTED}>{label}</dt>
      <dd className="m-0 min-w-0 font-mono" style={{ color: 'var(--text-primary)', overflowWrap: 'anywhere' }}>{children}</dd>
    </div>
  );
}

function When({ iso }: { iso: string | null }) {
  if (!iso) return <>—</>;
  return <span title={formatDateTime(iso)}>{relativeTime(iso)}</span>;
}

// ── Viewer ─────────────────────────────────────────────────────────────────

function Viewer({ capture, open, onOpenChange }: { capture: PageCapture; open: boolean; onOpenChange: (o: boolean) => void }) {
  const decoy = isDecoyCapture(capture);
  const [variant, setVariant] = useState<'mobile' | 'desktop'>(capture.screenshot_mobile_url ? 'mobile' : 'desktop');
  const path = variant === 'mobile' ? capture.screenshot_mobile_url : capture.screenshot_desktop_url;
  const img = useAuthedBlobUrl(path, open);
  const tabs = [
    ...(capture.screenshot_mobile_url ? [{ id: 'mobile', label: 'Mobile' }] : []),
    ...(capture.screenshot_desktop_url ? [{ id: 'desktop', label: 'Desktop' }] : []),
  ];
  return (
    <Dialog
      dismissOnBack
      open={open}
      onOpenChange={onOpenChange}
      title={decoy ? 'Page capture — decoy page' : 'Page capture'}
      description={capture.final_url ? <span style={{ overflowWrap: 'anywhere', wordBreak: 'break-all' }}>{capture.final_url}</span> : undefined}
      width="min(960px, calc(100vw - 32px))"
      presentation="dialog"
    >
      {tabs.length > 1 && (
        <div className="mb-3">
          <Tabs
            tabs={tabs}
            activeTab={variant}
            onChange={(id) => setVariant(id === 'desktop' ? 'desktop' : 'mobile')}
            variant="pills"
            size="md"
            activation="auto"
            aria-label="Screenshot size"
          />
        </div>
      )}
      <div className="flex justify-center overflow-auto" style={{ maxHeight: '70dvh' }}>
        {img.url ? (
          <img src={img.url} alt={`${variant === 'mobile' ? 'Mobile' : 'Desktop'} screenshot of ${decoy ? 'a decoy page (not the phishing kit)' : 'the captured page'}`} style={{ maxWidth: '100%', height: 'auto' }} />
        ) : img.error ? (
          <ImageError onRetry={img.retry} />
        ) : (
          <p className="m-0 text-[13px]" role="status" style={MUTED}>{img.loading ? 'Loading screenshot…' : 'No screenshot for this size.'}</p>
        )}
      </div>
    </Dialog>
  );
}

function ImageError({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="alert" className="text-[13px]" style={MUTED}>
      <p className="m-0 mb-1">Couldn't load the screenshot.</p>
      <Button type="button" variant="secondary" size="sm" onClick={onRetry}>Retry</Button>
    </div>
  );
}

// ── Body of a finished capture ─────────────────────────────────────────────

function CaptureDetails({ capture, detectionHost }: { capture: PageCapture; detectionHost: string | null }) {
  const [viewerOpen, setViewerOpen] = useState(false);
  const [chainOpen, setChainOpen] = useState(false);
  const [dlError, setDlError] = useState(false);
  const [dlBusy, setDlBusy] = useState(false);
  const thumbPath = capture.screenshot_mobile_url ?? capture.screenshot_desktop_url;
  const thumb = useAuthedBlobUrl(thumbPath);
  const decoy = isDecoyCapture(capture);
  const finalHost = hostOf(capture.final_url);
  const showRedirectNote = !decoy && (capture.status === 'captured' || capture.status === 'blocked') && isOffsiteHost(finalHost, detectionHost);
  // Forms resolve against the page we landed on; a decoy's hosts are not the kit's.
  const pageHost = finalHost ?? detectionHost;
  const off = offDomainHosts(pageHost, capture.form_action_hosts);
  const chain = capture.redirect_chain;
  const chainCollapsible = chain.length > 2;
  const sha = capture.sha256.html ?? capture.sha256.mobile ?? capture.sha256.desktop;
  const shaLabel = capture.sha256.html ? 'HTML SHA-256' : 'SHA-256';

  const onDownload = async () => {
    if (!capture.html_download_url) return;
    setDlBusy(true);
    setDlError(false);
    try { await downloadAuthedFile(capture.html_download_url, `capture-${capture.id}.html.txt`); } catch { setDlError(true); } finally { setDlBusy(false); }
  };

  return (
    <div>
      {thumbPath && (
        <div className="mb-2">
          {thumb.url ? (
            <>
              <button
                type="button"
                onClick={() => setViewerOpen(true)}
                aria-label={decoy ? 'View decoy page screenshot full screen' : 'View page capture full screen'}
                className="block min-h-[44px] w-full cursor-pointer overflow-hidden rounded-lg bg-transparent p-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
                style={{ border: '1px solid var(--border-base)' }}
              >
                <img
                  src={thumb.url}
                  alt={decoy ? 'Mobile screenshot of a decoy page (not the phishing kit)' : 'Mobile screenshot of the captured page'}
                  style={{ display: 'block', width: '100%', maxHeight: 240, objectFit: 'cover', objectPosition: 'top' }}
                />
              </button>
              <p className="m-0 mt-1 text-[12px]" style={MUTED}>{decoy ? 'Tap to enlarge (decoy page, not the kit)' : 'Tap to enlarge'}</p>
            </>
          ) : thumb.error ? (
            <ImageError onRetry={thumb.retry} />
          ) : (
            <p className="m-0 text-[13px]" role="status" style={MUTED}>Loading screenshot…</p>
          )}
          <Viewer capture={capture} open={viewerOpen} onOpenChange={setViewerOpen} />
        </div>
      )}
      <dl className="m-0">
        <Row label="Captured at"><When iso={capture.captured_at} /></Row>
        {capture.page_title && <Row label="Page title">{capture.page_title}</Row>}
        {capture.http_status !== null && <Row label="HTTP status">{capture.http_status}</Row>}
        <Row label={decoy ? 'Decoy URL (where the scanner landed)' : 'Final URL'}>
          {capture.final_url ?? '—'}
          {showRedirectNote && (
            <span data-redirect-note className="mt-1 block font-sans text-[12px]" style={MUTED}>
              Redirected to another site: <strong className="font-mono">{finalHost}</strong>
            </span>
          )}
        </Row>
        {!decoy && <Row label="Login form posts to">
          {capture.form_action_hosts.length === 0 ? 'No login form found' : (
            <>
              {off.length > 0 && (
                <div
                  role="note"
                  data-offdomain-note
                  className="mb-1 rounded-lg px-3 py-2 font-sans text-[13px]"
                  style={{ background: 'var(--sev-high-bg)', border: '1px solid var(--sev-high-border)', color: 'var(--sev-high-text)' }}
                >
                  <AlertTriangle aria-hidden="true" size={14} style={{ display: 'inline', marginRight: 6, verticalAlign: '-2px' }} />
                  <strong className="font-mono">{off.join(', ')}</strong>
                  <span className="block">Credentials would be sent to a different site than this page.</span>
                </div>
              )}
              <ul className="m-0 list-none p-0">
                {capture.form_action_hosts.map((h) => {
                  const isOff = off.includes(h);
                  return (
                    <li key={h} data-offdomain={isOff || undefined} style={isOff ? { color: 'var(--sev-high-text)', fontWeight: 700 } : undefined}>
                      {h}{isOff && <span className="sr-only"> (different from the page host)</span>}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </Row>}
        {chain.length > 0 && (
          <Row label="Redirects">
            {chainCollapsible && (
              <button
                type="button"
                aria-expanded={chainOpen}
                onClick={() => setChainOpen((o) => !o)}
                className="mb-1 inline-flex min-h-[44px] cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-sans text-[13px]"
                style={{ color: 'var(--primary-text)' }}
              >
                <ChevronRight aria-hidden="true" size={14} style={{ transform: chainOpen ? 'rotate(90deg)' : 'none' }} />
                {chainOpen ? 'Hide' : 'Show'} {chain.length} redirects
              </button>
            )}
            {(!chainCollapsible || chainOpen) && (
              <ol className="m-0 list-decimal pl-5">
                {chain.map((u, i) => <li key={`${i}-${u}`}>{u}</li>)}
              </ol>
            )}
          </Row>
        )}
        {capture.expires_at && <Row label="Expires"><span title={formatDateTime(capture.expires_at)}>{formatDateTime(capture.expires_at)}</span></Row>}
      </dl>
      {capture.html_download_url && (
        <div className="my-2">
          <Button type="button" variant="secondary" size="sm" onClick={() => { void onDownload(); }} loading={dlBusy}>
            <Download aria-hidden="true" size={14} /> Download HTML ({decoy ? 'decoy page' : 'evidence'})
          </Button>
          {dlError && <p role="alert" className="m-0 mt-1 text-[13px]" style={{ color: 'var(--sev-critical-text)' }}>Download failed. Try again.</p>}
        </div>
      )}
      {sha && <CopyField value={sha} label={shaLabel} />}
    </div>
  );
}

// ── Group ──────────────────────────────────────────────────────────────────

function Timeline({ captures, selectedId, primaryId, onSelect }: {
  captures: PageCapture[]; selectedId: string; primaryId: string | undefined; onSelect: (id: string) => void;
}) {
  const ordered = [...captures].sort((a, b) => captureTime(a) - captureTime(b));
  return (
    <div className="mb-3" data-capture-timeline>
      <h5 className={`${LABEL_CLS} m-0 mb-1`} style={MUTED}>Capture timeline</h5>
      <ul className="m-0 list-none p-0">
        {ordered.map((c, i) => {
          const selected = c.id === selectedId;
          const why = pageStateReason(c.page_state, c.page_state_reason);
          const name = c.status === 'captured' || (c.status === 'blocked' && c.page_state) ? pageStateLabel(c.page_state) : c.status;
          return (
            <li key={c.id}>
              <button
                type="button"
                onClick={() => onSelect(c.id)}
                aria-pressed={selected}
                aria-label={`Capture ${i + 1} of ${ordered.length}: ${name}${why ? `, ${why}` : ''}, ${relativeTime(captureIso(c))}${c.recapture_seq > 0 ? `, re-capture ${c.recapture_seq}` : ''}${c.id === primaryId ? ', main evidence' : ''}${selected ? ', viewing' : ''}`}
                data-capture-id={c.id}
                className={`flex min-h-[44px] w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border-0 px-2 py-1 text-left text-[13px] hover:bg-[var(--bg-elevated)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)] ${selected ? '' : 'bg-transparent'}`}
                style={{
                  color: 'var(--text-primary)',
                  ...(selected ? { background: 'var(--primary-tint)', boxShadow: 'inset 3px 0 0 var(--primary)' } : null),
                }}
              >
                {stateBadge(c)}
                {why && <span data-state-reason className="text-[13px]" style={MUTED}>{why}</span>}
                <span className="font-mono" style={MUTED}>{relativeTime(captureIso(c))}</span>
                {c.recapture_seq > 0 && <span style={MUTED}>re-capture #{c.recapture_seq}</span>}
                {c.id === primaryId && <span className="font-mono text-[11px] font-bold uppercase tracking-[0.12em]" style={{ color: 'var(--primary-text)' }}>Main evidence</span>}
                {selected && <span className="font-mono text-[11px] font-bold uppercase tracking-[0.12em]" style={{ color: 'var(--text-primary)' }}>Viewing</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function PageCaptureGroup({ d }: { d: IdentityDetectionDetail }) {
  const { user } = useAuth();
  const canCapture = roleHasPermission(user?.role, 'edit_alerts');
  const mutation = useCaptureNow(d.threat_id);
  const captures = d.captures ?? [];
  const primary = captures.find((c) => c.id === d.primary_capture_id) ?? captures[0];
  const [pickedId, setPickedId] = useState<string | null>(null);
  const shown = captures.find((c) => c.id === pickedId) ?? primary;
  // Newest by time, not list position: the list leads with the live capture.
  const latest = captures.length ? captures.reduce((a, b) => (captureTime(b) > captureTime(a) ? b : a)) : undefined;
  // Compare form hosts to the detection's own domain, not the final URL: a
  // cloaked kit redirects the scanner elsewhere, so final_url can be a decoy.
  const detectionHost = hostOf(d.domain);
  const pending = hasPendingCapture(captures);
  const shownPending = shown?.status === 'queued' || shown?.status === 'capturing';
  const hasLive = captures.some((c) => c.page_state === 'live_login');
  const taken = takedownAfter(primary, captures);
  const recheckAt = !hasLive && latest?.next_recapture_at ? latest.next_recapture_at : null;
  const secondaryTakedown = !!shown && !!primary && shown.id !== primary.id && shown.page_state === 'takedown' && hasLive;

  const errMsg = mutation.error
    ? (mutation.error instanceof CaptureError ? mutation.error.message : "Couldn't queue the capture")
    : null;

  const actionLabel = latest?.status === 'failed' ? 'Retry capture' : 'Capture now';
  const action = !pending && (
    <div className="mt-2">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        onClick={() => mutation.mutate()}
        loading={mutation.isPending}
        disabled={!canCapture}
        aria-describedby={!canCapture ? 'capture-perm-reason' : undefined}
      >
        {actionLabel}
      </Button>
      {!canCapture && (
        <p id="capture-perm-reason" className="m-0 mt-1 text-[12px]" style={MUTED}>
          Your role can't queue captures. Ask an analyst or admin.
        </p>
      )}
      {errMsg && <p role="alert" className="m-0 mt-1 text-[13px]" style={{ color: 'var(--sev-critical-text)' }}>{errMsg}</p>}
    </div>
  );

  const pendingLine = (c: PageCapture) => (
    <p className="m-0 text-[13px]" role="status" style={{ color: 'var(--text-primary)' }}>
      {c.status === 'queued' ? 'Queued — capture starts shortly, usually within 10 min' : 'Capturing… usually within 10 min'}
    </p>
  );

  let body: ReactNode;
  if (!shown) {
    body = <p className="m-0 text-[13px]" style={MUTED}>No capture yet. Capture the page to preserve evidence.</p>;
  } else if (shownPending) {
    body = pendingLine(shown);
  } else if (shown.status === 'failed') {
    body = <p className="m-0 text-[13px]" style={{ color: 'var(--sev-critical-text)', overflowWrap: 'anywhere' }}>Capture failed: {shown.error ?? 'unknown error'}</p>;
  } else if (shown.status === 'expired') {
    body = <p className="m-0 text-[13px]" style={MUTED}>Capture expired{shown.expires_at ? ` on ${formatDateTime(shown.expires_at)}` : ''}. Evidence has been deleted.</p>;
  } else {
    body = (
      <>
        {shown.status === 'blocked' && (
          <div
            role="note"
            data-blocked-note
            className="mb-2 rounded-lg px-3 py-2 text-[13px]"
            style={{ background: 'var(--sev-high-bg)', border: '1px solid var(--sev-high-border)', color: 'var(--sev-high-text)', overflowWrap: 'anywhere' }}
          >
            <AlertTriangle aria-hidden="true" size={14} style={{ display: 'inline', marginRight: 6, verticalAlign: '-2px' }} />
            {isDecoyCapture(shown)
              ? <><strong>Decoy page captured.</strong> The site sent our scanner to <strong className="font-mono">{hostOf(shown.final_url) ?? 'another site'}</strong> instead of the suspected phishing page (a common cloaking trick). The screenshot shows the decoy, not the kit, and is not used as takedown evidence.</>
              : antiBotMessage(shown.anti_bot_wall)}
          </div>
        )}
        {secondaryTakedown && (
          <p data-takedown-note className="m-0 mb-2 text-[13px]" style={MUTED}>
            This is a takedown screen, shown as secondary proof. The live page is the main evidence.
          </p>
        )}
        <CaptureDetails key={shown.id} capture={shown} detectionHost={detectionHost} />
        <KitMatchBlock kit={shown.kit_matching} />
      </>
    );
  }

  return (
    <section className="mb-3" aria-label="Page capture">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <h4 className={LABEL_CLS} style={{ ...MUTED, margin: 0 }}>Page capture</h4>
        {shown && stateBadge(shown)}
        {shown && <ReasonText c={shown} />}
      </div>
      {taken && primary && (
        <p data-live-to-takedown className="m-0 mb-2 text-[13px]" style={{ color: 'var(--text-primary)' }}>
          Live on {formatDateTime(captureIso(primary))}, then taken down by {formatDateTime(captureIso(taken))}
          {captureTime(taken) > captureTime(primary) && <> (live for {formatSpan(captureTime(taken) - captureTime(primary))})</>}
        </p>
      )}
      {captures.length > 1 && shown && (
        <Timeline captures={captures} selectedId={shown.id} primaryId={primary?.id} onSelect={setPickedId} />
      )}
      {pending && !shownPending && (
        <div className="mb-2">{pendingLine(captures.find((c) => c.status === 'queued' || c.status === 'capturing') as PageCapture)}</div>
      )}
      {body}
      {recheckAt && (
        <p data-recheck-note className="m-0 mt-2 text-[12px]" style={MUTED}>
          {isFuture(recheckAt) ? <>Next automatic re-check <span title={formatDateTime(recheckAt)}>{relativeTimeSigned(recheckAt)}</span></> : 'Next automatic re-check is due shortly'}
          <span className="block">Re-checking until the page goes live or is taken down.</span>
        </p>
      )}
      {action}
    </section>
  );
}
