// /feeds — Feed Intake page.
//
// Triage-focused card grid built around at-a-glance failure
// detection and inline action (Trigger / Pause / Resume).
//
// Per-card surfaces:
//   - Failure-pattern badge (auto-paused, high failure rate,
//     ingestion-stuck), derived from FeedOverview fields
//   - Decommission flag (no successful pull in 14d)
//   - 24h pulls/ingested/errors mini-sparkline (rides on the same
//     /api/feeds/overview payload — no per-card fan-out)
//   - Click-to-expand inline detail panel with config + last error
//     + recent-pulls history (last 20)
//   - Inline Trigger / Pause / Resume buttons

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useFeeds, useFeedStats, useFeedHistory } from '@/hooks/useFeeds';
import type { FeedOverview, FeedPullRecord } from '@/hooks/useFeeds';
import { useAdminAction } from '@/hooks/useAdminAction';
import { Button as KitButton } from '@averrow/shared/ui';
import { ConfirmAction } from '@/components/ui/ConfirmAction';
import {
  Card,
  StatTile,
  StatGrid,
  PageHeader,
  Badge,
  FilterBar,
  PageState,
} from '@/design-system/components';
import { LiveIndicator } from '@/components/ui/LiveIndicator';
import { CardGridLoader } from '@/components/ui/ListLoaders';
import { relativeTime } from '@/lib/time';
import { Rss, AlertTriangle, ChevronDown, Pause, Activity, Clock, Play, RotateCw, Loader2, Check, X } from 'lucide-react';

// Same humanizer used by /feeds — keep them in sync if the v2 list
// gains new entries. (We could lift to a shared util once a third
// caller appears.)
const CRON_LABEL: Record<string, string> = {
  '*/5 * * * *':   'Every 5 min',
  '*/15 * * * *':  'Every 15 min',
  '*/30 * * * *':  'Every 30 min',
  '0 * * * *':     'Hourly',
  '0 */2 * * *':   'Every 2 h',
  '0 */4 * * *':   'Every 4 h',
  '0 */6 * * *':   'Every 6 h',
  '0 */12 * * *':  'Every 12 h',
  '0 0 * * *':     'Daily',
  '0 0 * * 0':     'Weekly',
  '0 0 1 * *':     'Monthly',
};
function humanCron(cron: string): string {
  return CRON_LABEL[cron] ?? cron;
}

// Failure-pattern detection — derived from existing fields, no new
// backend data needed. Worst-first match wins.
type FailurePattern =
  | { severity: 'critical'; label: string; reason: string }
  | { severity: 'high';     label: string; reason: string }
  | { severity: 'medium';   label: string; reason: string }
  | null;

function failurePatternFor(f: FeedOverview): FailurePattern {
  if (f.paused_reason === 'auto:consecutive_failures') {
    return {
      severity: 'critical',
      label:    'Auto-paused',
      reason:   `${f.consecutive_failures ?? 0} consecutive failures`,
    };
  }
  if (isDecisionPause(f.paused_reason)) {
    return {
      severity: 'medium',
      label:    'Retired / decision pause',
      reason:   `Reason: ${(f.paused_reason ?? '').slice('manual:'.length).trim() || 'recorded decision'}`,
    };
  }
  if (f.paused_reason === 'manual') {
    return {
      severity: 'medium',
      label:    'Paused',
      reason:   'Manually disabled',
    };
  }
  if ((f.consecutive_failures ?? 0) >= 3) {
    return {
      severity: 'high',
      label:    'Failing',
      reason:   `${f.consecutive_failures} consecutive failures`,
    };
  }
  if (f.total_pulls > 10 && f.total_ingested === 0) {
    return {
      severity: 'high',
      label:    'No ingestion',
      reason:   '10+ pulls, 0 records ingested',
    };
  }
  const total = f.successes + f.errors;
  if (total >= 10 && f.errors / total > 0.30) {
    return {
      severity: 'high',
      label:    'High error rate',
      reason:   `${Math.round((f.errors / total) * 100)}% errors`,
    };
  }
  return null;
}

// Multi-series compact area chart for feed cards. Hand-rolled SVG
// (no Recharts) so 40+ cards stay cheap. Three series share the
// same y-scale so they're comparable. Same visual identity as the
// agents-v3 CardHealthChart pattern. Errors series only renders
// when the feed actually has errors in the 24h window.
function FeedCardSparkline({
  pulls, ingested, errors, runsColor, width = 120, height = 40,
}: {
  pulls:     number[];
  ingested?: number[];
  errors?:   number[];
  runsColor: string;
  width?:    number;
  height?:   number;
}) {
  if (!pulls || pulls.length === 0) return null;
  const N = pulls.length;
  const peak = Math.max(
    ...pulls,
    ...(ingested ?? []),
    ...(errors   ?? []),
    1,
  );
  const stepX = N > 1 ? width / (N - 1) : width;

  function paths(series: number[]) {
    const points = series.map((v, i) => {
      const x = i * stepX;
      const y = height - (v / peak) * (height - 2) - 1;
      return { x, y };
    });
    const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
    const area = `${line} L ${(N - 1) * stepX} ${height} L 0 ${height} Z`;
    return { line, area };
  }

  const seed = Math.random().toString(36).slice(2, 9);
  const gradPulls    = `feed-pulls-${seed}`;
  const gradIngested = `feed-ing-${seed}`;
  const gradErrors   = `feed-err-${seed}`;

  const pullsP    = paths(pulls);
  const ingestedP = ingested && ingested.some(v => v > 0) ? paths(ingested) : null;
  const errorsP   = errors   && errors.some(v => v > 0)   ? paths(errors)   : null;

  return (
    <svg width={width} height={height} className="overflow-visible">
      <defs>
        <linearGradient id={gradPulls} x1="0" y1="0" x2="0" y2="1">
          <stop offset="5%"  stopColor={runsColor} stopOpacity={0.40} />
          <stop offset="95%" stopColor={runsColor} stopOpacity={0} />
        </linearGradient>
        <linearGradient id={gradIngested} x1="0" y1="0" x2="0" y2="1">
          <stop offset="5%"  stopColor="#22D3EE" stopOpacity={0.30} />
          <stop offset="95%" stopColor="#22D3EE" stopOpacity={0} />
        </linearGradient>
        <linearGradient id={gradErrors} x1="0" y1="0" x2="0" y2="1">
          <stop offset="5%"  stopColor="var(--sev-high)" stopOpacity={0.40} />
          <stop offset="95%" stopColor="var(--sev-high)" stopOpacity={0} />
        </linearGradient>
      </defs>
      <path d={pullsP.area} fill={`url(#${gradPulls})`} />
      <path d={pullsP.line} stroke={runsColor} strokeWidth={1.3} fill="none" strokeLinejoin="round" />
      {ingestedP && (
        <>
          <path d={ingestedP.area} fill={`url(#${gradIngested})`} />
          <path d={ingestedP.line} stroke="#22D3EE" strokeWidth={1.1} fill="none" strokeLinejoin="round" opacity={0.85} />
        </>
      )}
      {errorsP && (
        <>
          <path d={errorsP.area} fill={`url(#${gradErrors})`} />
          <path d={errorsP.line} stroke="var(--sev-high)" strokeWidth={1.1} fill="none" strokeLinejoin="round" />
        </>
      )}
    </svg>
  );
}

function isDecommissionCandidate(f: FeedOverview): boolean {
  if (!f.last_completed) return false;
  const ageMs = Date.now() - new Date(f.last_completed).getTime();
  const fourteenDays = 14 * 24 * 60 * 60 * 1000;
  return ageMs > fourteenDays;
}

/** A `manual:<reason>` pause is a recorded decision (retired feed). The
 *  backend refuses Resume / Trigger for it without ?force=1, and the UI
 *  deliberately has no force path — show the reason instead. */
export function isDecisionPause(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && reason.startsWith('manual:');
}

interface FeedPullResult {
  itemsFetched?: number;
  itemsNew?: number;
  itemsDuplicate?: number;
  itemsError?: number;
  warning?: string;
}

/** A trigger that returned HTTP 200 can still be a pull that only produced
 *  errors; that is not a green check. */
export function interpretFeedPull(data: FeedPullResult | undefined): { ok: boolean; message?: string } {
  if (!data || typeof data !== 'object') return { ok: true };
  const created = data.itemsNew ?? 0;
  const dupes = data.itemsDuplicate ?? 0;
  const errs = data.itemsError ?? 0;
  if (errs > 0 && created + dupes === 0) {
    return { ok: false, message: `Pull ran but ${errs} item${errs === 1 ? '' : 's'} failed` };
  }
  const parts = [`${created} new`];
  if (errs > 0) parts.push(`${errs} errors`);
  if (data.warning) parts.push(data.warning);
  return { ok: true, message: parts.join(' · ') };
}

const SUCCESS_DEFAULT: Record<'trigger' | 'pause' | 'unpause', string> = {
  trigger: 'Done',
  pause:   'Paused',
  unpause: 'Resumed',
};

const ACTION_VERB: Record<'trigger' | 'pause' | 'unpause', string> = {
  trigger: 'Run now',
  pause:   'Pause',
  unpause: 'Resume',
};

// Action button: idle -> confirming ("<Verb>?" + labelled Confirm / Cancel)
// -> loading -> success | error. The error text stays visible (inline, not a
// tooltip) until dismissed or the next attempt. Callers MUST key each
// instance by action: Pause and Resume share a slot in the card, and without
// a key React reuses one instance, so a finished Resume's green check shows
// up on the Pause button that replaces it.
export function FeedActionButton({
  feedName, action, label, icon, tone, onSuccess, onPhase, onError, onStale, disabled,
}: {
  feedName: string;
  action:   'trigger' | 'pause' | 'unpause';
  label:    string;
  icon:     React.ReactNode;
  tone:     'primary' | 'green' | 'sev-high';
  /** Success text goes to the CARD's live region (it survives the
   *  Pause/Resume swap that unmounts this button). */
  onSuccess?: (message: string, action: 'trigger' | 'pause' | 'unpause') => void;
  /** Open/running phase, so the card can make the sibling actions inert. */
  onPhase?: (action: 'trigger' | 'pause' | 'unpause', active: boolean) => void;
  /** This button unmounted while its confirm was open (the card flipped). */
  onStale?: () => void;
  /** Failure (text + how to retry / dismiss), rendered by the card BELOW the
   *  action row so a failure never moves the buttons; null when cleared. */
  onError?: (action: 'trigger' | 'pause' | 'unpause', info: FeedActionError | null) => void;
  /** Another action in this card is open or running. */
  disabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const a = useAdminAction<FeedPullResult>(`/api/feeds/${feedName}/${action}`, {
    interpret: action === 'trigger' ? interpretFeedPull : undefined,
    onSuccess: (_d, message) => onSuccess?.(message || SUCCESS_DEFAULT[action], action),
    // Also after a failure: the backend writes feed_status / pull history
    // when a pull fails or times out, so the card must refetch either way.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['feeds-overview'] });
      void queryClient.invalidateQueries({ queryKey: ['feeds-aggregate-stats'] });
      void queryClient.invalidateQueries({ queryKey: ['feed-history', feedName] });
    },
  });
  const color =
    tone === 'primary'  ? 'var(--primary-as-text)' :
    tone === 'green'    ? 'var(--green-text)' :
                          'var(--sev-high-text)';
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  const verb = ACTION_VERB[action];

  // Dismissing an error returns focus to the idle button (ConfirmAction
  // handles the confirm-group transitions itself).
  const idleRef = useRef<HTMLButtonElement>(null);
  const prevState = useRef(a.state);
  useEffect(() => {
    if (prevState.current === 'error' && a.state === 'idle') idleRef.current?.focus();
    prevState.current = a.state;
  }, [a.state]);

  const busy = a.state === 'loading';
  const errorText = a.state === 'error' ? `${verb} failed: ${a.error}` : '';

  const { confirm, dismiss } = a;
  useEffect(() => {
    onPhase?.(action, a.state === 'confirming' || a.state === 'loading');
    // Always release the siblings when this button goes away (the card flips
    // Pause <-> Resume on a refetch), or they would stay disabled.
    return () => onPhase?.(action, false);
  }, [a.state, action, onPhase]);

  // A confirm that is open when the button unmounts never acts: tell the card
  // so it can say why the question vanished.
  const stateRef = useRef(a.state);
  stateRef.current = a.state;
  useEffect(() => () => { if (stateRef.current === 'confirming') onStale?.(); }, [onStale]);

  // No cleanup on purpose: a failure outlives its button (Pause returning 409
  // because someone else paused it swaps the button before the text is read).
  // It clears when this action leaves the error state, or the card clears it.
  useEffect(() => {
    if (errorText) onError?.(action, { text: errorText, retry: confirm, dismiss });
    else onError?.(action, null);
  }, [errorText, action, confirm, dismiss, onError]);

  return (
    <div onClick={stop}>
      <ConfirmAction
        label={label}
        icon={icon}
        color={color}
        question={`${verb}?`}
        groupLabel={`Confirm ${verb.toLowerCase()} for ${feedName}`}
        confirmLabel={`Confirm ${verb.toLowerCase()} for ${feedName}`}
        confirming={a.state === 'confirming'}
        pending={busy}
        pendingLabel={`${verb}…`}
        disabled={disabled}
        onStart={a.confirm}
        onConfirm={() => { void a.execute(); }}
        onCancel={a.cancel}
        idleRef={idleRef}
        idleProps={{ 'data-feed-action': action }}
      />
    </div>
  );
}

interface FeedActionError { text: string; retry: () => void; dismiss: () => void }

/** The card's action row. Owns the success live region so it survives the
 *  Pause/Resume swap (the acting button unmounts when the refetch flips the
 *  card), and moves focus to the counterpart button after a pause/resume. */
type FeedActionName = 'trigger' | 'pause' | 'unpause';

export function FeedActions({ feed }: { feed: FeedOverview }) {
  const [announce, setAnnounce] = useState('');
  const [note, setNote] = useState('');
  const [active, setActive] = useState<Partial<Record<FeedActionName, boolean>>>({});
  const [errors, setErrors] = useState<Partial<Record<FeedActionName, FeedActionError>>>({});
  const rowRef = useRef<HTMLDivElement>(null);
  const focusCounterpart = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const running = Boolean(feed.enabled) && !feed.paused_reason;
  const decision = isDecisionPause(feed.paused_reason);

  // After a successful pause/resume the card flips: the other button mounts
  // and the acting one is gone, so hand focus to the newcomer.
  useEffect(() => {
    if (!focusCounterpart.current) return;
    const target = rowRef.current?.querySelector<HTMLButtonElement>(
      `[data-feed-action="${running ? 'pause' : 'unpause'}"]`,
    );
    if (target) {
      target.focus();
      focusCounterpart.current = false;
    }
  }, [running, decision]);

  const onSuccess = (message: string, action: FeedActionName) => {
    if (action !== 'trigger') focusCounterpart.current = true;
    setAnnounce(message);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { setAnnounce(''); focusCounterpart.current = false; }, 4000);
  };
  const onPhase = useCallback((action: FeedActionName, on: boolean) => {
    setActive(prev => (!!prev[action] === on ? prev : { ...prev, [action]: on }));
    if (on) {
      // A new action started: a pending focus hand-off must not steal focus,
      // and earlier failures / notes are superseded.
      focusCounterpart.current = false;
      setNote('');
      setErrors(prev => (Object.keys(prev).length ? {} : prev));
    }
  }, []);
  const onError = useCallback((action: FeedActionName, info: FeedActionError | null) => {
    setErrors(prev => {
      if (!info && !prev[action]) return prev;
      const next = { ...prev };
      if (info) next[action] = info; else delete next[action];
      return next;
    });
  }, []);
  const onStale = useCallback(() => setNote('Feed state changed, reopen to act'), []);

  // While one action is open (confirm) or running, its siblings are inert.
  const othersBusy = (me: FeedActionName) =>
    (Object.keys(active) as FeedActionName[]).some(k => k !== me && active[k]);
  const failures = (Object.keys(errors) as FeedActionName[]).map(k => ({ k, e: errors[k]! }));

  const common = { feedName: feed.feed_name, onSuccess, onPhase, onError, onStale } as const;
  // Retry needs the originating button; an orphaned failure can only be dismissed.
  const rendered = (k: FeedActionName) =>
    !decision && (k === 'trigger' || (k === 'pause' ? running : !running));

  return (
    <div className="pt-1 border-t" style={{ borderColor: 'var(--border-base)' }}>
      {/* Buttons stay in their own row; results and failures render BELOW it,
          so the control about to be tapped never moves. */}
      <div ref={rowRef} className="flex items-center gap-1 flex-wrap">
        {decision ? (
          <span className="font-mono text-[11px] py-2" style={{ color: 'var(--text-secondary)' }}>
            Retired by a recorded decision. To re-enable, use the feeds API with force=1 (see docs/THREAT_FEEDS.md).
          </span>
        ) : (
          <>
            <FeedActionButton
              key="trigger" {...common} action="trigger" label="Trigger"
              icon={<RotateCw size={12} />} tone="primary" disabled={othersBusy('trigger')}
            />
            {running ? (
              <FeedActionButton
                key="pause" {...common} action="pause" label="Pause"
                icon={<Pause size={12} />} tone="sev-high" disabled={othersBusy('pause')}
              />
            ) : (
              <FeedActionButton
                key="unpause" {...common} action="unpause" label="Resume"
                icon={<Play size={12} />} tone="green" disabled={othersBusy('unpause')}
              />
            )}
          </>
        )}
      </div>
      {/* Persistent live regions, message text only (buttons are outside). */}
      <div aria-live="polite" className="font-mono text-[11px] break-words" style={{ color: 'var(--sev-high-text)' }}>
        {failures.map(({ k, e }) => <div key={k}>{e.text}</div>)}
      </div>
      {failures.length > 0 && (
        <div className="flex items-center gap-1" onClick={(ev) => ev.stopPropagation()}>
          {failures.map(({ k, e }) => (
            <Fragment key={k}>
              {rendered(k) && (
                <KitButton type="button" variant="ghost" size="sm" onClick={e.retry}>Retry</KitButton>
              )}
              <KitButton type="button" variant="ghost" size="sm" onClick={() => { e.dismiss(); onError(k, null); }}>Dismiss</KitButton>
            </Fragment>
          ))}
        </div>
      )}
      <div aria-live="polite" role="status">
        {announce && (
          <span className="flex items-center gap-1 font-mono text-[11px]" style={{ color: 'var(--green-text)' }}>
            <Check size={12} aria-hidden="true" /> {announce}
          </span>
        )}
        {!announce && note && (
          <span className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>{note}</span>
        )}
      </div>
    </div>
  );
}

function FeedCardV3({
  feed, isSelected, onSelect,
}: {
  feed:       FeedOverview;
  isSelected: boolean;
  onSelect:   () => void;
}) {
  const pattern  = failurePatternFor(feed);
  const decom    = isDecommissionCandidate(feed);
  const total    = feed.successes + feed.errors;
  const errorPct = total > 0 ? Math.round((feed.errors / total) * 100) : 0;

  const variant: 'elevated' | 'critical' =
    pattern?.severity === 'critical' || (decom && !isDecisionPause(feed.paused_reason)) ? 'critical' : 'elevated';

  return (
    <Card
      variant={variant}
      className="p-4 flex flex-col gap-3 cursor-pointer transition-all"
      onClick={onSelect}
    >
      {/* Header */}
      <div className="flex items-center gap-3">
        <div
          className="flex-shrink-0 w-8 h-8 rounded-md grid place-items-center"
          style={{
            background: 'var(--bg-input)',
            color:      pattern ? 'var(--sev-high)' : 'var(--blue)',
          }}
        >
          {pattern?.severity === 'critical' || feed.paused_reason
            ? <Pause size={14} />
            : <Activity size={14} />}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-mono text-[13px] font-bold uppercase tracking-wide truncate" style={{ color: 'var(--text-primary)' }}>
              {feed.display_name || feed.feed_name}
            </span>
            {pattern && (
              <Badge severity={pattern.severity}>
                <AlertTriangle size={10} className="inline mr-1" />
                {pattern.label}
              </Badge>
            )}
            {!pattern && decom && (
              <Badge severity="high">
                <AlertTriangle size={10} className="inline mr-1" />
                Stale?
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-2 font-mono text-[10px] mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
            <Clock size={10} />
            {humanCron(feed.schedule_cron)} · last {relativeTime(feed.last_completed)}
          </div>
        </div>
        <ChevronDown
          size={14}
          style={{
            color:      'var(--text-tertiary)',
            transition: 'transform 0.18s ease',
            transform:  isSelected ? 'rotate(180deg)' : 'rotate(0deg)',
            flexShrink: 0,
          }}
        />
      </div>

      {/* Stats row + sparkline */}
      <div className="flex items-end justify-between gap-3">
        <div className="grid grid-cols-3 gap-2 text-[10px] font-mono flex-1">
          <div>
            <div style={{ color: 'var(--text-muted)' }}>PULLS</div>
            <div className="text-base" style={{ color: 'var(--text-primary)' }}>
              {feed.total_pulls.toLocaleString()}
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--text-muted)' }}>INGESTED</div>
            <div className="text-base" style={{ color: 'var(--text-primary)' }}>
              {feed.total_ingested.toLocaleString()}
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--text-muted)' }}>ERROR %</div>
            <div
              className="text-base"
              style={{ color: errorPct > 20 ? 'var(--sev-high)' : 'var(--text-primary)' }}
            >
              {errorPct}%
            </div>
          </div>
        </div>
        {feed.pulls_per_hour && feed.pulls_per_hour.length > 0 && (
          <div className="flex flex-col items-end gap-0.5 flex-shrink-0">
            <FeedCardSparkline
              pulls={feed.pulls_per_hour}
              ingested={feed.ingested_per_hour}
              errors={feed.errors_per_hour}
              runsColor={pattern ? 'var(--sev-high)' : 'var(--blue)'}
              width={120}
              height={36}
            />
            <div className="font-mono text-[8px] tracking-[0.12em] uppercase" style={{ color: 'var(--text-muted)' }}>
              24h · pulls · ingested
            </div>
          </div>
        )}
      </div>

      {pattern && (
        <div className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
          {pattern.reason}
        </div>
      )}

      {/* Inline actions — Trigger always available; Pause shows when
          the feed is currently running; Resume shows when paused
          (auto- or manual-paused). All buttons stopPropagation so a
          click doesn't bubble to the card's expand/collapse handler. */}
      <FeedActions feed={feed} />
    </Card>
  );
}

function FeedDetailPanelV3({ feed }: { feed: FeedOverview }) {
  return (
    <Card variant="elevated" className="p-5 col-span-full">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Left — config + status */}
        <div className="space-y-3">
          {feed.description && (
            <div>
              <div className="font-mono text-[9px] tracking-[0.18em] uppercase mb-1" style={{ color: 'var(--text-tertiary)' }}>
                What it does
              </div>
              <p className="text-sm leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {feed.description}
              </p>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3 font-mono text-[10px]">
            <Row label="Cron"      value={feed.schedule_cron} />
            <Row label="Schedule"  value={humanCron(feed.schedule_cron)} />
            <Row label="Batch"     value={feed.batch_size?.toString() ?? '—'} />
            <Row label="Rate cap"  value={feed.rate_limit?.toString() ?? '—'} />
            <Row label="Retries"   value={feed.retry_count?.toString() ?? '—'} />
            <Row label="Threshold" value={feed.consecutive_failure_threshold?.toString() ?? '—'} />
          </div>
          {feed.last_error && (
            <div>
              <div className="font-mono text-[9px] tracking-[0.18em] uppercase mb-1" style={{ color: 'var(--sev-high-text)' }}>
                Last error
              </div>
              <div className="font-mono text-[11px] p-2 rounded" style={{
                background: 'var(--sev-critical-bg)',
                color:      'var(--text-primary)',
                border:     '1px solid var(--sev-critical-border)',
              }}>
                {feed.last_error}
              </div>
            </div>
          )}
        </div>

        {/* Right — totals + source */}
        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-3">
            <Stat label="Pulls"    value={feed.total_pulls.toLocaleString()} />
            <Stat label="Successes" value={feed.successes.toLocaleString()} tone="green" />
            <Stat label="Errors"   value={feed.errors.toLocaleString()}    tone={feed.errors > 0 ? 'sev-high' : undefined} />
            <Stat label="Ingested" value={feed.total_ingested.toLocaleString()} />
            <Stat label="Rejected" value={feed.total_rejected.toLocaleString()} />
            <Stat label="Conseq. Fail" value={(feed.consecutive_failures ?? 0).toString()} tone={(feed.consecutive_failures ?? 0) > 0 ? 'sev-high' : undefined} />
          </div>
          {feed.source_url && (
            <div>
              <div className="font-mono text-[9px] tracking-[0.18em] uppercase mb-1" style={{ color: 'var(--text-tertiary)' }}>
                Source
              </div>
              <div className="font-mono text-[11px] truncate" style={{ color: 'var(--text-secondary)' }}>
                {feed.source_url}
              </div>
            </div>
          )}
          <div>
            <div className="font-mono text-[9px] tracking-[0.18em] uppercase mb-2" style={{ color: 'var(--text-tertiary)' }}>
              Recent pulls · last 20
            </div>
            <FeedHistorySection feedName={feed.feed_name} />
          </div>
        </div>
      </div>
    </Card>
  );
}

// Recent-pulls history list rendered inside the detail panel. Lazy
// fetch — `enabled: !!feedName` in useFeedHistory means this only
// fires when a card actually expands. Mirrors v2's recent-runs pane
// but with a denser layout (one line per pull, error inline below).
function FeedHistorySection({ feedName }: { feedName: string }) {
  const { data: history, isLoading } = useFeedHistory(feedName, 20);

  if (isLoading) {
    return (
      <div className="font-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>
        Loading history…
      </div>
    );
  }
  if (!history || history.length === 0) {
    return (
      <div className="font-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>
        No pull history yet
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {history.slice(0, 20).map(record => (
        <PullRow key={record.id} record={record} />
      ))}
    </div>
  );
}

function PullRow({ record }: { record: FeedPullRecord }) {
  const isSuccess = record.status === 'success';
  const isPartial = record.status === 'partial';
  const tone =
    isSuccess ? 'var(--green)' :
    isPartial ? 'var(--sev-medium)' :
                'var(--sev-high)';
  const when = new Date(record.started_at).toLocaleString('en-US', {
    month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit',
    hour12: false,
  });
  const dur = record.duration_ms != null
    ? `${(record.duration_ms / 1000).toFixed(1)}s`
    : '—';

  return (
    <div
      className="rounded px-2 py-1.5"
      style={{
        background: 'var(--bg-input)',
        border:     `1px solid ${isSuccess ? 'var(--border-base)' : 'var(--sev-critical-border)'}`,
      }}
    >
      <div className="flex items-center gap-2 font-mono text-[10px]">
        <span
          className="inline-block w-1.5 h-1.5 rounded-full flex-shrink-0"
          style={{ background: tone }}
        />
        <span style={{ color: 'var(--text-tertiary)' }} className="flex-1 truncate">
          {when}
        </span>
        <span style={{ color: 'var(--text-secondary)' }}>
          {record.records_ingested.toLocaleString()}
          {record.records_rejected > 0 && (
            <span style={{ color: 'var(--sev-medium-text)' }}>
              {' '}/ {record.records_rejected.toLocaleString()} rej
            </span>
          )}
        </span>
        <span style={{ color: 'var(--text-muted)', minWidth: 36, textAlign: 'right' }}>
          {dur}
        </span>
      </div>
      {!isSuccess && record.error_message && (
        <div
          className="font-mono text-[10px] mt-1 line-clamp-2"
          style={{ color: 'var(--sev-high-text)' }}
          title={record.error_message}
        >
          {record.error_message}
        </div>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div style={{ color: 'var(--text-muted)' }}>{label.toUpperCase()}</div>
      <div className="text-xs" style={{ color: 'var(--text-primary)' }}>{value}</div>
    </div>
  );
}
function Stat({ label, value, tone }: { label: string; value: string; tone?: 'green' | 'sev-high' }) {
  const color = tone === 'green' ? 'var(--green)' : tone === 'sev-high' ? 'var(--sev-high)' : 'var(--text-primary)';
  return (
    <div>
      <div className="font-mono text-[9px] tracking-[0.15em] uppercase" style={{ color: 'var(--text-muted)' }}>{label}</div>
      <div className="text-lg font-mono" style={{ color }}>{value}</div>
    </div>
  );
}

const NO_FEEDS: FeedOverview[] = [];

export function Feeds() {
  const {
    data: feedsData, isLoading, isError, isPlaceholderData, refetch,
  } = useFeeds();
  const feeds = feedsData ?? NO_FEEDS;
  const { data: stats, isError: statsError } = useFeedStats();
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');

  const failureCount = useMemo(
    () => feeds.filter(f => failurePatternFor(f) !== null).length,
    [feeds]
  );
  const pausedCount = useMemo(() => feeds.filter(f => !f.enabled).length, [feeds]);

  // Search + status filter over the 40+ cards. Failing feeds sort first
  // within the filtered set so the triage targets are always on top.
  const visibleFeeds = useMemo(() => {
    const q = search.trim().toLowerCase();
    return feeds
      .filter(f => {
        if (statusFilter === 'failing' && failurePatternFor(f) === null) return false;
        if (statusFilter === 'paused' && f.enabled) return false;
        if (statusFilter === 'active' && (!f.enabled || failurePatternFor(f) !== null)) return false;
        if (!q) return true;
        return (
          f.feed_name.toLowerCase().includes(q) ||
          f.display_name.toLowerCase().includes(q) ||
          (f.description ?? '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) =>
        Number(failurePatternFor(b) !== null) - Number(failurePatternFor(a) !== null));
  }, [feeds, search, statusFilter]);

  if (isLoading) return <CardGridLoader count={6} />;

  // A failed fetch is an error, never "no feeds". If a refetch fails while
  // the last good list is on screen, keep it and show an inline error.
  if (isError && (!feedsData || isPlaceholderData)) {
    return (
      <div className="animate-fade-in space-y-6">
        <PageHeader title="Feed Intake" actions={<LiveIndicator />} />
        <PageState kind="error" title="Couldn't load feeds" onRetry={() => { void refetch(); }} />
      </div>
    );
  }

  return (
    <div className="animate-fade-in space-y-6">
      <PageHeader
        title="Feed Intake"
        subtitle="Triage-focused with failure-pattern detection"
        actions={<LiveIndicator />}
      />

      <StatGrid cols={4}>
        <StatTile label="Active"       value={stats ? stats.active : null} error={statsError && !stats} accent="var(--green)" />
        <StatTile label="Disabled"     value={stats ? stats.disabled : null} error={statsError && !stats} />
        <StatTile label="Records (24h)" value={stats ? stats.total_ingested.toLocaleString() : null} error={statsError && !stats} />
        <StatTile
          label="Failure patterns"
          value={failureCount}
          accent={failureCount > 0 ? 'var(--sev-high)' : undefined}
        />
      </StatGrid>

      <FilterBar
        filters={[
          { value: 'all',     label: 'All',     count: feeds.length },
          { value: 'failing', label: 'Failing', count: failureCount },
          { value: 'paused',  label: 'Paused',  count: pausedCount },
          { value: 'active',  label: 'Healthy' },
        ]}
        active={statusFilter}
        onChange={setStatusFilter}
        search={{ value: search, onChange: setSearch, placeholder: 'Search feeds…' }}
      />

      {isError && (
        <PageState kind="error" layout="inline" title="Couldn't refresh feeds" description="Showing the last loaded list." onRetry={() => { void refetch(); }} />
      )}

      {feeds.length === 0 ? (
        <PageState
          kind="empty"
          icon={<Rss />}
          title="No feeds configured"
          description="Threat-intel feed sources haven't been wired yet."
        />
      ) : visibleFeeds.length === 0 ? (
        <PageState
          kind="empty"
          icon={<Rss />}
          title="No feeds match"
          description="Adjust the search or status filter."
        />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {visibleFeeds.map(feed => (
            <Fragment key={feed.feed_name}>
              <FeedCardV3
                feed={feed}
                isSelected={selected === feed.feed_name}
                onSelect={() =>
                  setSelected(prev => prev === feed.feed_name ? null : feed.feed_name)
                }
              />
              {selected === feed.feed_name && <FeedDetailPanelV3 feed={feed} />}
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

