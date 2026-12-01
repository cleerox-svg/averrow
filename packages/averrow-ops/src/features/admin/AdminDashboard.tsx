import { useState, useEffect, type CSSProperties } from 'react';
import { accentText } from '@/lib/accent-text';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer,
} from 'recharts';
import {
  Mail, Rss, Download, Zap, AlertTriangle, Loader2, Check, X,
  ChevronDown, ChevronUp, BellRing, Activity, Database, Cpu, Shield, DollarSign,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

import { useSystemHealth } from '@/hooks/useSystemHealth';
import { useBudgetConfigMutation } from '@/hooks/useBudget';
import type { BudgetStatus } from '@/hooks/useBudget';
import { useDashboardSnapshot } from '@/hooks/useDashboardSnapshot';
import { useAdminAction } from '@/hooks/useAdminAction';
import { ActionError } from '@/components/ui/ActionError';
import { usePushConfig } from '@/hooks/usePushAdmin';
import { useAgents } from '@/hooks/useAgents';
import { api } from '@/lib/api';
import { SectionLabel } from '@/components/ui/SectionLabel';
import { Skeleton } from '@/components/ui/Skeleton';
import { CollapsibleSection } from '@/components/ui/CollapsibleSection';
import { Badge, Button, Card, PageHeader, StatGrid, StatTile, Tabs, PageState } from '@/design-system/components';
import { Briefing } from '@/features/briefing/Briefing';
import { VerdictBand } from './components/VerdictBand';
import { Pipelines }        from './metrics/Pipelines';
import { D1Budget }         from './metrics/D1Budget';
import { AiSpend }          from './metrics/AiSpend';
import { GeoCoverage }      from './metrics/GeoCoverage';
import { FeedFailures }     from './metrics/FeedFailures';
import { MarketingVisibility } from './metrics/MarketingVisibility';

/* ─── Tabs (Tier 3 — /admin + /admin/metrics merge) ────────────────────── */
// Single tabbed surface. VerdictBand renders above the tabs and never
// unmounts; everything else is lazy-mounted (only the active tab's body is
// in the DOM) so heavy deep-dives (Briefing, the four cost/spend panels)
// don't fetch until selected. `/admin/metrics` stays alive as a redirect
// shim (see Metrics.tsx) mapping its old tab ids onto these new ones.
type AdminTabId =
  | 'overview'
  | 'pipelines'
  | 'feeds'
  | 'cost'
  | 'geo'
  | 'email'
  | 'market'
  | 'system'
  | 'briefing';

// Tab id was `operations` originally; renamed to `system` (post-launch fix
// pass) because `/admin/operations` (OperationsWorkspace) already owns the
// "Operations" name in the top-level nav — two unrelated destinations
// sharing a label. No external bookmarks target this brand-new tab (it
// didn't exist before Tier 3, and no legacy `/admin/metrics?tab=` id ever
// mapped to it — see Metrics.tsx), so the id rename is safe.
const ADMIN_TABS: ReadonlyArray<{ id: AdminTabId; label: string }> = [
  { id: 'overview',   label: 'Overview' },
  { id: 'pipelines',  label: 'Pipelines' },
  { id: 'feeds',      label: 'Feeds' },
  { id: 'cost',       label: 'Cost & Budget' },
  { id: 'geo',        label: 'Geo Coverage' },
  { id: 'email',      label: 'Email Security' },
  { id: 'market',     label: 'Marketing' },
  { id: 'system',     label: 'System' },
  { id: 'briefing',   label: 'Briefing' },
];

const DEFAULT_ADMIN_TAB: AdminTabId = 'overview';

function isValidAdminTabId(s: string | null): s is AdminTabId {
  return !!s && ADMIN_TABS.some((t) => t.id === s);
}

/* ─── Style tokens (resolved once, reused below) ───────────────────────── */

const textPrimary: CSSProperties = { color: 'var(--text-primary)' };
const textSecondary: CSSProperties = { color: 'var(--text-secondary)' };
const textTertiary: CSSProperties = { color: 'var(--text-tertiary)' };
const textMuted: CSSProperties = { color: 'var(--text-muted)' };
const mono: CSSProperties = { fontFamily: 'var(--font-mono)' };

const sectionEyebrow: CSSProperties = {
  fontFamily: 'var(--font-mono)',
  fontSize: 9,
  fontWeight: 700,
  letterSpacing: '0.22em',
  textTransform: 'uppercase',
  color: 'var(--text-tertiary)',
};

const dividerLine: CSSProperties = {
  border: 'none',
  height: 1,
  background: 'linear-gradient(90deg, transparent, color-mix(in srgb, var(--primary) 18%, transparent), transparent)',
  margin: '14px 0',
};

/* ─── Small helpers ────────────────────────────────────────────────────── */

function fmt(n: number): string {
  return n.toLocaleString();
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleString('default', { month: 'short' })} ${d.getDate()}`;
}

function CustomTooltip({ active, payload, label }: { active?: boolean; payload?: { value: number }[]; label?: string }) {
  if (!active || !payload?.length) return null;
  return (
    <div
      className="rounded-lg border px-3 py-2 backdrop-blur-sm"
      style={{ background: 'var(--bg-card)', borderColor: 'var(--border-strong)' }}
    >
      <div style={{ ...mono, fontSize: 10, ...textTertiary }}>{label}</div>
      <div style={{ ...mono, fontSize: 13, fontWeight: 700, ...textPrimary }}>{fmt(payload[0].value)} threats</div>
    </div>
  );
}

/* ─── Card eyebrow ─────────────────────────────────────────────────────── */

function CardEyebrow({ icon: Icon, label, right }: { icon?: LucideIcon; label: string; right?: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {Icon && <Icon size={12} style={{ color: 'var(--primary-text)' }} />}
        <div style={sectionEyebrow}>{label}</div>
      </div>
      {right}
    </div>
  );
}

/* ─── Budget panel — tighter, no endless agent list ────────────────────── */

function throttleColorVar(level: BudgetStatus['throttle_level']): string {
  switch (level) {
    case 'emergency': return 'var(--red)';
    case 'hard':      return 'var(--sev-high)';
    case 'soft':      return 'var(--sev-medium)';
    default:          return 'var(--green)';
  }
}

function ThrottleBadge({ level }: { level: BudgetStatus['throttle_level'] }) {
  switch (level) {
    case 'emergency': return <Badge severity="critical" label="Emergency" />;
    case 'hard':      return <Badge status="warning"    label="Hard" />;
    case 'soft':      return <Badge status="warning"    label="Soft" />;
    default:          return <Badge status="active"     label="Normal" />;
  }
}

function BudgetPanel() {
  // Tier 2a: reads the `budget` slice off the shared dashboard snapshot
  // instead of a standalone budget-status/breakdown fetch (the old
  // useBudgetStatus/useBudgetBreakdown hooks had no other consumers and
  // were removed — see useBudget.ts). Because useDashboardSnapshot shares
  // one TanStack Query cache entry with VerdictBand (and AdminDashboard
  // itself), mounting all three together still costs a single network
  // request, not three.
  const { data: snapshot } = useDashboardSnapshot();
  const budgetSlice = snapshot?.budget;
  const mutation = useBudgetConfigMutation();
  const [editing, setEditing] = useState(false);
  const [limitInput, setLimitInput] = useState('');
  const [showAll, setShowAll] = useState(false);

  if (!budgetSlice) return null;
  const budget = budgetSlice.status;

  const barPct = Math.min(budget.pct_used, 100);
  const accent = throttleColorVar(budget.throttle_level);
  // Server-capped to the top 8 spenders (handleAdminDashboard) — the
  // showAll/top-5 toggle below still makes sense at that size.
  const breakdownItems = budgetSlice.top_agents ?? [];
  const visibleItems = showAll ? breakdownItems : breakdownItems.slice(0, 5);

  return (
    <Card padding="20px">
      <CardEyebrow icon={DollarSign} label="AI Budget" right={<ThrottleBadge level={budget.throttle_level} />} />

      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 8 }}>
        <span style={{ fontFamily: 'var(--font-display)', fontSize: 28, fontWeight: 800, color: accentText(accent), lineHeight: 1, letterSpacing: -0.5 }}>
          ${budget.spent_this_month.toFixed(2)}
        </span>
        <span style={{ ...mono, fontSize: 11, ...textTertiary }}>
          of ${budget.config.monthly_limit_usd.toFixed(2)}
        </span>
      </div>

      <div
        style={{
          height: 6, borderRadius: 999, overflow: 'hidden',
          background: 'rgba(255,255,255,0.06)', marginBottom: 6,
        }}
      >
        <div
          style={{
            height: '100%', width: `${barPct}%`,
            background: `linear-gradient(90deg, ${accent}80, ${accent})`,
            boxShadow: `0 0 12px ${accent}60`,
            transition: 'width 300ms ease',
          }}
        />
      </div>
      <div style={{ ...mono, fontSize: 11, ...textSecondary, marginBottom: 16 }}>
        {budget.pct_used.toFixed(1)}% used
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, ...mono, fontSize: 11 }}>
        <KvRow label="Remaining" value={`$${budget.remaining.toFixed(2)}`} />
        <KvRow label="Daily burn" value={`$${budget.daily_burn_rate.toFixed(2)}/day`} />
        <KvRow
          label="Projected"
          value={`$${budget.projected_monthly.toFixed(2)}`}
          danger={budget.projected_monthly > budget.config.monthly_limit_usd}
        />
        <KvRow label="Days left" value={String(budget.days_in_month - budget.days_elapsed)} />
      </div>

      {breakdownItems.length > 0 && (
        <>
          <hr style={dividerLine} />
          <div style={sectionEyebrow}>Spend by Agent</div>
          <div style={{ marginTop: 8 }}>
            {visibleItems.map((a) => (
              <div
                key={a.agent_id}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  padding: '6px 0', borderBottom: '1px solid var(--border-base)', ...mono, fontSize: 11,
                }}
              >
                <span style={textPrimary}>{a.agent_id}</span>
                <span style={textSecondary}>
                  ${a.cost_usd.toFixed(3)} <span style={textMuted}>({a.calls})</span>
                </span>
              </div>
            ))}
          </div>
          {breakdownItems.length > 5 && (
            <button
              type="button"
              onClick={() => setShowAll(!showAll)}
              style={{
                marginTop: 8, ...mono, fontSize: 11, fontWeight: 600,
                color: 'var(--primary-text)', background: 'none', border: 'none', cursor: 'pointer', padding: 0,
              }}
            >
              {showAll ? 'Show top 5 only' : `Show all ${breakdownItems.length} agents`}
            </button>
          )}
        </>
      )}

      <hr style={dividerLine} />
      {!editing ? (
        <button
          type="button"
          onClick={() => { setEditing(true); setLimitInput(String(budget.config.monthly_limit_usd)); }}
          style={{
            ...mono, fontSize: 11, fontWeight: 600,
            color: 'var(--primary-text)', background: 'none', border: 'none', cursor: 'pointer', padding: 0,
          }}
        >
          Edit monthly limit →
        </button>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ ...mono, fontSize: 11, ...textTertiary }}>$</span>
          <input
            type="number"
            step="0.01"
            min="0"
            value={limitInput}
            onChange={(e) => setLimitInput(e.target.value)}
            style={{
              width: 80, padding: '4px 8px', border: '1px solid var(--border-strong)',
              borderRadius: 6, ...mono, fontSize: 12, ...textPrimary,
              background: 'var(--bg-elevated)', outline: 'none',
            }}
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              const val = parseFloat(limitInput);
              if (!isNaN(val) && val >= 0) mutation.mutate({ monthly_limit_usd: val });
              setEditing(false);
            }}
          >
            Save
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>Cancel</Button>
        </div>
      )}
    </Card>
  );
}

function KvRow({ label, value, danger }: { label: string; value: string; danger?: boolean }) {
  return (
    <div>
      <div style={{ ...textTertiary, marginBottom: 2 }}>{label}</div>
      <div style={{ color: danger ? 'var(--red)' : 'var(--text-primary)', fontWeight: 600 }}>{value}</div>
    </div>
  );
}

/* ─── Email Security Section ──────────────────────────────────────────── */

const GRADE_COLORS: Record<string, string> = {
  'A+': '#4ade80',
  'A':  '#2dd4bf',
  'B':  '#5eadb0',
  'C':  '#fbbf24',
  'D':  '#fb923c',
  'F':  '#f87171',
};

function EmailSecuritySection() {
  // Tier 2a fix pass: reads the `email_security` slice off the shared
  // dashboard snapshot instead of its own useQuery(['email-security-stats'])
  // — the slice already covers everything this section renders, so this
  // drops a request from the /admin landing rather than duplicating one
  // the snapshot already fetches. Shares the same query cache entry as
  // VerdictBand/BudgetPanel/MaintenanceSection via useDashboardSnapshot.
  const { data: snapshot } = useDashboardSnapshot();
  const emailSecurity = snapshot?.email_security;

  const scanAction = useAdminAction('/api/email-security/scan-all');

  const scanned = emailSecurity?.total_scanned ?? 0;
  const pending = emailSecurity?.total_unscanned ?? 0;
  const avgScore = emailSecurity?.average_score ?? 0;
  const total = scanned + pending;
  const grades = emailSecurity?.grade_distribution ?? [];
  const coveragePct = total > 0 ? (scanned / total) * 100 : 0;
  const maxGradeCount = Math.max(...grades.map((g) => g.count ?? 0), 1);

  return (
    <Card padding="20px">
      <CardEyebrow
        icon={Mail}
        label="Email Security Coverage"
        right={
          <>
            {scanAction.state === 'idle' && (
              <Button variant="ghost" size="sm" onClick={scanAction.confirm}>
                Scan all brands →
              </Button>
            )}
            {scanAction.state === 'confirming' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ ...mono, fontSize: 11, color: 'var(--primary-text)' }}>Scan all pending?</span>
                <Button variant="ghost" size="sm" onClick={scanAction.execute}>
                  <Check size={12} /> Confirm
                </Button>
                <Button variant="ghost" size="sm" onClick={scanAction.cancel}>
                  <X size={12} /> Cancel
                </Button>
              </div>
            )}
            {scanAction.state === 'loading' && (
              <span style={{ display: 'flex', alignItems: 'center', gap: 6, ...mono, fontSize: 11, color: 'var(--primary-text)' }}>
                <Loader2 size={12} className="animate-spin" /> Scanning...
              </span>
            )}
            {scanAction.state === 'success' && (
              <span style={{ display: 'flex', alignItems: 'center', gap: 6, ...mono, fontSize: 11, color: 'var(--green-text)' }}>
                <Check size={12} /> Queued for {pending} brands
              </span>
            )}
            {scanAction.state === 'error' && (
              <ActionError message={scanAction.error || 'Failed'} onRetry={() => void scanAction.execute()} onDismiss={scanAction.dismiss} />
            )}
          </>
        }
      />

      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 18, marginBottom: 18 }}>
        <Metric value={fmt(scanned)} label="scanned" />
        <Metric value={fmt(pending)} label="pending" />
        <Metric value={`${avgScore}/100`} label="avg score" />
      </div>

      {grades.length > 0 && (
        <>
          <div style={sectionEyebrow}>Grade Distribution</div>
          <div style={{
            display: 'grid', gap: 12, marginTop: 10,
            gridTemplateColumns: 'repeat(auto-fit, minmax(80px, 1fr))',
          }}>
            {grades.map((g) => {
              const color = GRADE_COLORS[g.grade] ?? '#78A0C8';
              const barWidth = Math.max((g.count / maxGradeCount) * 100, 4);
              const isF = g.grade === 'F';
              return (
                <div key={g.grade}>
                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 6 }}>
                    <span style={{
                      ...mono, fontSize: 13, fontWeight: 700, color,
                      textShadow: isF ? '0 0 16px rgba(248,113,113,0.6)' : undefined,
                    }}>
                      {g.grade}
                    </span>
                    <span style={{ ...mono, fontSize: 12, fontWeight: isF ? 700 : 500, color: isF ? color : 'var(--text-primary)' }}>
                      {fmt(g.count)}
                    </span>
                  </div>
                  <div style={{ height: 6, borderRadius: 999, background: 'rgba(255,255,255,0.06)', overflow: 'hidden' }}>
                    <div style={{ height: '100%', width: `${barWidth}%`, background: color, transition: 'width 300ms' }} />
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      <hr style={dividerLine} />

      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 6 }}>
        <span style={sectionEyebrow}>Scan Coverage</span>
        <span style={{ ...mono, fontSize: 11, ...textSecondary }}>
          {coveragePct.toFixed(1)}% &middot; {fmt(scanned)} / {fmt(total)}
        </span>
      </div>
      <div style={{ height: 6, borderRadius: 999, background: 'rgba(255,255,255,0.06)', overflow: 'hidden' }}>
        <div
          style={{
            height: '100%', width: `${Math.min(coveragePct, 100)}%`,
            background: 'linear-gradient(90deg, var(--primary-pressed), var(--primary))',
            transition: 'width 300ms',
          }}
        />
      </div>
    </Card>
  );
}

function Metric({ value, label }: { value: string; label: string }) {
  return (
    <div>
      <span style={{ ...mono, fontSize: 18, fontWeight: 700, ...textPrimary, marginRight: 6 }}>{value}</span>
      <span style={{ ...mono, fontSize: 11, ...textTertiary, textTransform: 'uppercase', letterSpacing: '0.12em' }}>
        {label}
      </span>
    </div>
  );
}

/* ─── Maintenance Operations (collapsible) ─────────────────────────────── */

export interface OperationConfig {
  label: string;
  icon: LucideIcon;
  badge: string;
  confirmText: string;
  endpoint: string;
}

export const OPERATIONS: OperationConfig[] = [
  {
    label: 'Force Feed Pull',
    icon: Rss,
    badge: 'Trigger all active feeds now',
    confirmText: 'Force-pull all active feeds now, ignoring schedules.',
    endpoint: '/api/feeds/trigger-all',
  },
  {
    label: 'Import Top Brands',
    icon: Download,
    badge: 'Import from Tranco list',
    confirmText: 'Import top 10K brands from Tranco domain list. May take several minutes.',
    endpoint: '/api/admin/import-tranco',
  },
  {
    label: 'Run 10× Feeds',
    icon: Zap,
    badge: '10 batches with 15s delays',
    confirmText: 'Run feeds 10 times in sequence. Only use for initial data loading.',
    endpoint: '/api/feeds/trigger-all',
  },
];

export function OperationCard({ op }: { op: OperationConfig }) {
  const action = useAdminAction(op.endpoint);
  const Icon = op.icon;
  return (
    <Card padding="16px">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <Icon size={14} style={{ color: 'var(--primary-text)' }} />
        <span style={{ ...mono, fontSize: 12, fontWeight: 700, ...textPrimary }}>{op.label}</span>
      </div>
      <div style={{ ...mono, fontSize: 11, ...textTertiary, marginBottom: 12 }}>{op.badge}</div>

      {action.state === 'idle' && (
        <Button variant="secondary" size="sm" onClick={action.confirm}>
          Run
        </Button>
      )}
      {action.state === 'confirming' && (
        <div>
          <div style={{ ...mono, fontSize: 11, color: 'var(--amber-text)', marginBottom: 8, lineHeight: 1.5 }}>
            {op.confirmText}
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <Button variant="primary" size="sm" onClick={action.execute}>
              <Check size={12} /> Confirm
            </Button>
            <Button variant="ghost" size="sm" onClick={action.cancel}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {action.state === 'loading' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, ...mono, fontSize: 11, color: 'var(--primary-text)' }}>
          <Loader2 size={12} className="animate-spin" /> Running…
        </div>
      )}
      {action.state === 'success' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, ...mono, fontSize: 11, color: 'var(--green-text)' }}>
          <Check size={12} /> Done
        </div>
      )}
      {action.state === 'error' && (
        <ActionError message={action.error || 'Failed'} onRetry={() => void action.execute()} onDismiss={action.dismiss} />
      )}
    </Card>
  );
}

function MaintenanceSection() {
  const [expanded, setExpanded] = useState(() => {
    try { return localStorage.getItem('dashboard-maintenance') === 'true'; }
    catch { return false; }
  });

  useEffect(() => {
    try { localStorage.setItem('dashboard-maintenance', String(expanded)); }
    catch { /* noop */ }
  }, [expanded]);

  // Same rationale as EmailSecuritySection above — reuse the snapshot's
  // `email_security` slice instead of a second independent
  // ['email-security-stats'] fetch (this was the OTHER consumer of that
  // query; without this the "drops one request" win above wouldn't
  // materialize, since this hook would still keep it alive).
  const { data: snapshot } = useDashboardSnapshot();
  const { data: systemHealth } = useSystemHealth();
  const unlinkedThreats = systemHealth?.threats?.total ?? 0;
  const pendingScans = snapshot?.email_security?.total_unscanned ?? 0;

  return (
    <Card padding={0}>
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        style={{
          width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: '16px 20px', background: 'transparent', border: 'none', cursor: 'pointer', textAlign: 'left',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Cpu size={14} style={{ color: 'var(--primary-text)' }} />
            <div style={sectionEyebrow}>Maintenance Operations</div>
          </div>
          <span style={{ display: 'flex', alignItems: 'center', gap: 4, ...mono, fontSize: 10, color: 'var(--amber-text)', letterSpacing: '0.16em', textTransform: 'uppercase' }}>
            <AlertTriangle size={11} /> Super Admin
          </span>
        </div>
        {expanded
          ? <ChevronUp size={16} style={{ color: 'var(--text-secondary)' }} />
          : <ChevronDown size={16} style={{ color: 'var(--text-secondary)' }} />}
      </button>

      {expanded && (
        <div style={{ padding: '0 20px 20px' }}>
          <div style={{
            display: 'grid', gap: 12,
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
          }}>
            {OPERATIONS.map((op) => <OperationCard key={op.label} op={op} />)}
          </div>
          <hr style={dividerLine} />
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 16, ...mono, fontSize: 11, ...textTertiary }}>
            <span>Unlinked threats: <strong style={textPrimary}>{fmt(unlinkedThreats)}</strong></span>
            <span style={textMuted}>·</span>
            <span>Pending email scans: <strong style={textPrimary}>{fmt(pendingScans)}</strong></span>
          </div>
        </div>
      )}
    </Card>
  );
}

/* ─── Pipelines tab — thin wrapper so useAgents() only fires when this ──
   tab is actually mounted, instead of unconditionally at the AdminDashboard
   top level (the only consumer is Pipelines). */

function PipelinesTab() {
  const { data: agentsList = [] } = useAgents();
  return <Pipelines agents={agentsList} />;
}

/* ─── Push bootstrap nudge ─────────────────────────────────────────────── */

function PushBootstrapCard() {
  const navigate = useNavigate();
  const { data: config, isLoading } = usePushConfig();
  if (isLoading || !config) return null;
  const fullyConfigured = config.push_enabled
    && config.vapid_public_key.length > 0
    && config.vapid_private_key_configured;

  // Discoverability (GM7): once configured, the bootstrap nudge used to vanish,
  // leaving /admin/push (off-nav by design) unreachable. Keep a compact
  // "configured" row with a Manage link so operators can still get back to it.
  if (fullyConfigured) {
    return (
      <Card variant="elevated" padding="12px 16px">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <BellRing size={14} style={{ color: 'var(--green-text)', flexShrink: 0 }} />
            <span style={{ ...mono, fontSize: 11, ...textTertiary }}>Push notifications · configured</span>
          </div>
          <Button variant="ghost" size="sm" onClick={() => navigate('/admin/push')}>
            Manage
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <Card variant="elevated" padding="16px">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <div
            style={{
              flexShrink: 0, width: 36, height: 36, borderRadius: 8,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              background: 'var(--primary-glow)', color: 'var(--primary-text)',
            }}
          >
            <BellRing size={16} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 600, ...textPrimary }}>Push notifications not configured</div>
            <div style={{ ...mono, fontSize: 11, marginTop: 2, ...textTertiary }}>
              {!config.vapid_public_key
                ? 'Generate a VAPID keypair to enable web push.'
                : !config.vapid_private_key_configured
                  ? 'Private key not set as Worker secret. Run wrangler secret put.'
                  : 'Enable push in the bootstrap panel to start delivering to subscribed devices.'}
            </div>
          </div>
        </div>
        <Button variant="primary" size="sm" onClick={() => navigate('/admin/push')}>
          Open bootstrap
        </Button>
      </div>
    </Card>
  );
}

/* ─── Main dashboard ───────────────────────────────────────────────────── */

export function AdminDashboard() {
  // P1 fix: this dashboard used to gate its ENTIRE return on
  // useSystemHealth().isLoading, which meant every other child fetch
  // (budget, push, email, briefing) couldn't fire until system-health
  // returned — a serial waterfall. Now only the pieces that actually need
  // `data` (top StatGrid, 14d Activity section, Compliance & Sessions,
  // Infrastructure tiles) are gated below; everything else (VerdictBand,
  // PushBootstrapCard, the ops Briefing, BudgetPanel,
  // EmailSecuritySection, MaintenanceSection) mounts immediately and
  // null-guards its own data via its own hook.
  //
  // Tier 2a: the top StatGrid + 14d Activity row now read off the
  // dashboard snapshot's `threat_health` slice instead of a dedicated
  // useSystemHealth() call — one fewer independent fetch, shared with
  // VerdictBand/BudgetPanel via the same query cache entry.
  // `threat_health` is null for plain admins (RBAC — see
  // handleAdminDashboard) and for any whole-snapshot fetch failure; both
  // read as "unavailable" below, never as fake zeros.
  const { data: snapshot, isLoading: snapshotLoading, isError: snapshotError, refetch: refetchSnapshot } = useDashboardSnapshot();
  const threatHealth = snapshot?.threat_health ?? null;
  const healthReady = !snapshotLoading && !snapshotError && !!threatHealth;

  // Migrations / audit / infrastructure are NOT part of the snapshot
  // contract (DashboardThreatHealthSlice only carries threats/agents_24h/
  // feeds_24h/active_sessions/trend_14d — see useDashboardSnapshot.ts), so
  // Compliance & Sessions and Infrastructure below stay on the full
  // system-health endpoint, independently gated.
  const { data: systemHealth, isLoading: systemHealthLoading, isError: systemHealthError } = useSystemHealth();
  const systemHealthReady = !systemHealthLoading && !systemHealthError && !!systemHealth;

  // useAgents() is NOT called here — it's gated to the Pipelines tab (see
  // PipelinesTab below) so it only fetches when that tab is actually
  // mounted, instead of firing on every Overview landing for a hook only
  // Pipelines consumes.

  const [classifying, setClassifying] = useState(false);
  const [classifyResult, setClassifyResult] = useState<string | null>(null);

  // Tier 3: the tab selection is URL-synced via `?tab=`, mirroring the old
  // Metrics.tsx pattern (see the redirect shim in Metrics.tsx for the
  // legacy `/admin/metrics?tab=*` -> `/admin?tab=*` id map). Unknown or
  // missing tab params normalize to `overview`.
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');
  const activeTab: AdminTabId = isValidAdminTabId(tabParam) ? tabParam : DEFAULT_ADMIN_TAB;

  useEffect(() => {
    if (tabParam !== activeTab) {
      const next = new URLSearchParams(searchParams);
      next.set('tab', activeTab);
      setSearchParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabParam]);

  const onTabChange = (id: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', id);
    setSearchParams(next);
  };

  // VerdictBand's "AI budget" contributor deep-links to /admin?tab=cost#budget-panel.
  // React Router's <Link> intercepts the click and pushState()s instead of
  // letting the browser do its native hash-scroll. VerdictBand renders at
  // the top of THIS SAME page, so the common case is a same-page click —
  // the route doesn't remount, only the tab/hash change — which a
  // mount-only effect ([]) would miss entirely. BudgetPanel now lives on
  // the lazy-mounted `cost` tab, so the scroll target only exists once
  // `activeTab === 'cost'` — depend on both `location.hash` (react-router
  // re-renders on hash-only navigation, unlike the native `hashchange`
  // event which pushState() doesn't fire) and `activeTab` so this re-runs
  // once the tab has actually switched and the element has mounted.
  const location = useLocation();
  useEffect(() => {
    if (location.hash === '#budget-panel' && activeTab === 'cost') {
      document.getElementById('budget-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [location.hash, activeTab]);

  async function handleClassifySaasTechniques() {
    setClassifying(true);
    setClassifyResult(null);
    let total = 0;
    try {
      while (true) {
        const res = await api.post<{
          processed: number;
          classified: number;
          remaining: number;
        }>('/api/admin/backfill-saas-techniques');
        total += res.data?.classified ?? 0;
        if ((res.data?.processed ?? 0) < 5000 || (res.data?.remaining ?? 0) === 0) break;
        await new Promise(r => setTimeout(r, 300));
      }
      setClassifyResult(`${total.toLocaleString()} threats classified`);
    } catch {
      setClassifyResult('Failed — check console');
    } finally {
      setClassifying(false);
    }
  }

  // threat_health-derived — drives the top StatGrid + 14d Activity row,
  // gated by `healthReady` above.
  const threats = threatHealth?.threats ?? { total: 0, today: 0, week: 0 };
  const agents = threatHealth?.agents_24h ?? { total: 0, successes: 0, errors: 0 };
  const feeds = threatHealth?.feeds_24h ?? { pulls: 0, ingested: 0 };
  const activeSessions = threatHealth?.active_sessions ?? 0;
  const trend = Array.isArray(threatHealth?.trend_14d) ? threatHealth.trend_14d : [];

  // Full system-health-derived — drives Compliance & Sessions and
  // Infrastructure, gated by `systemHealthReady` above (not covered by the
  // snapshot contract).
  const migrations = systemHealth?.migrations ?? { total: 0, last_run: null, last_name: null };
  const audit = systemHealth?.audit ?? { count: 0 };
  const sessions = systemHealth?.sessions ?? { count: 0 };
  const infra = systemHealth?.infrastructure ?? {
    mainDb: { name: null, sizeMb: null, tables: null, region: 'ENAM' },
    auditDb: { name: null, sizeKb: null, tables: null, region: 'ENAM' },
    worker: { name: 'averrow-worker', platform: 'Cloudflare Workers' },
    kvNamespaces: [],
    databases: undefined,
  };
  const databases = infra.databases;

  const successRate = agents.total > 0 ? Math.round((agents.successes / agents.total) * 100) : 100;
  const trendTotal = trend.reduce((s, t) => s + t.count, 0);
  const trendAvg = trend.length > 0 ? Math.round(trendTotal / trend.length) : 0;
  const trendPeak = trend.reduce((max, t) => (t.count > max.count ? t : max), { day: '', count: 0 });
  const chartData = trend.map((t) => ({ date: shortDate(t.day), threats: t.count }));
  const dbSizePercent = infra.mainDb.sizeMb != null
    ? Math.min((infra.mainDb.sizeMb / D1_CAP_FALLBACK_MB) * 100, 100)
    : undefined;

  return (
    <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: 28 }}>
      <PageHeader
        title="Admin Dashboard"
        subtitle="Platform health and operations"
      />

      {/* Single honest health verdict — worst-of across agents, AI budget,
          feeds, and pipelines. Replaces the old agents-errors-only pill.
          Always visible above the tabs — never unmounts. */}
      <VerdictBand />

      <Tabs
        tabs={ADMIN_TABS.map((t) => ({ id: t.id, label: t.label }))}
        activeTab={activeTab}
        onChange={onTabChange}
        variant="pills"
        linkedPanels
      />

      {/* Eight PERSISTENT tabpanel shells — one per ADMIN_TABS entry, always
          in the DOM so every `aria-controls="tabpanel-<id>"` the Tabs
          component emits (via `linkedPanels`) resolves to a real element,
          per Tabs.tsx's own doc-comment warning against dangling
          aria-controls. Only the active shell is visible (`hidden` +
          `display:none` on the rest); the actual content inside each shell
          stays lazy (`{activeTab === id && <Body/>}`) so the four cost/spend
          panels, Pipelines' useAgents() fetch, and the (heavy) Briefing
          widget still don't mount/fetch until their tab is selected. */}
      <div
        role="tabpanel"
        id="tabpanel-overview"
        aria-labelledby="tab-overview"
        hidden={activeTab !== 'overview'}
        style={activeTab === 'overview' ? { display: 'flex', flexDirection: 'column', gap: 28 } : { display: 'none' }}
      >
        {activeTab === 'overview' && (
          <>
            {/* TOP STAT ROW — needs the snapshot's `threat_health` slice,
                so it's gated on `healthReady` (dashboard-snapshot-derived). */}
            {healthReady ? (
              <StatGrid cols={4}>
                <StatTile label="Threats today" value={fmt(threats.today)} accent="var(--red)" sub={`${fmt(threats.total)} total`} />
                <StatTile label="Feed ingestion" value={fmt(feeds.ingested)} accent="var(--metric-accent)" sub="records (24h)" />
                <StatTile label="Agent runs" value={fmt(agents.total)} accent="var(--blue)" sub={`${fmt(agents.successes)} success / ${agents.errors} errors`} />
                <StatTile label="Active sessions" value={fmt(activeSessions)} accent="var(--green)" sub="authenticated" />
              </StatGrid>
            ) : snapshotError ? (
              // The snapshot request FAILED: say so ("Couldn't load") instead of
              // skeletons that never resolve.
              <StatGrid cols={4}>
                <StatTile label="Threats today" value={null} error />
                <StatTile label="Feed ingestion" value={null} error />
                <StatTile label="Agent runs" value={null} error />
                <StatTile label="Active sessions" value={null} error />
              </StatGrid>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-24 rounded-xl" />)}
              </div>
            )}

            {/* ACTIVITY ROW — chart spans 2/3, agent perf 1/3. Both derive
                from the snapshot's `threat_health` slice, so both stay
                gated together on `healthReady`. */}
            <section>
              <SectionLabel label="Activity (14d)" />
              {healthReady ? (
              <div style={{ display: 'grid', gap: 20, gridTemplateColumns: 'repeat(12, minmax(0, 1fr))' }}>
                <div style={{ gridColumn: 'span 12', minWidth: 0 }} className="lg:col-span-8">
                  <Card padding="20px" style={{ height: '100%' }}>
                    <CardEyebrow
                      icon={Activity}
                      label="Threat Ingestion · 14 Days"
                      right={
                        <span style={{ ...mono, fontSize: 11, ...textSecondary }}>
                          Total <strong style={textPrimary}>{fmt(trendTotal)}</strong>
                          {' · '}Avg <strong style={textPrimary}>{fmt(trendAvg)}</strong>/day
                          {trendPeak.day && <>{' · '}Peak <strong style={textPrimary}>{shortDate(trendPeak.day)}</strong></>}
                        </span>
                      }
                    />
                    <div style={{ height: 220 }}>
                      {chartData.length > 0 ? (
                        <ResponsiveContainer width="100%" height="100%">
                          <AreaChart data={chartData} margin={{ top: 4, right: 4, bottom: 0, left: -18 }}>
                            <defs>
                              <linearGradient id="amberGradient" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.35} />
                                <stop offset="100%" stopColor="var(--primary)" stopOpacity={0.02} />
                              </linearGradient>
                            </defs>
                            <XAxis
                              dataKey="date"
                              tick={{ fill: 'var(--text-tertiary)', fontSize: 10, fontFamily: 'var(--font-mono)' }}
                              axisLine={false}
                              tickLine={false}
                            />
                            <YAxis
                              tick={{ fill: 'var(--text-tertiary)', fontSize: 10, fontFamily: 'var(--font-mono)' }}
                              axisLine={false}
                              tickLine={false}
                              tickFormatter={(v: number) => (v >= 1000 ? `${(v / 1000).toFixed(0)}k` : String(v))}
                            />
                            <Tooltip content={<CustomTooltip />} />
                            <Area
                              type="monotone"
                              dataKey="threats"
                              stroke="var(--primary)"
                              strokeWidth={2}
                              fill="url(#amberGradient)"
                            />
                          </AreaChart>
                        </ResponsiveContainer>
                      ) : (
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', ...mono, fontSize: 12, ...textTertiary }}>
                          No trend data
                        </div>
                      )}
                    </div>
                  </Card>
                </div>

                <div style={{ gridColumn: 'span 12', minWidth: 0 }} className="lg:col-span-4">
                  <Card padding="20px" style={{ height: '100%' }}>
                    <CardEyebrow icon={Cpu} label="Agent Performance · 24h" />
                    <div style={{ display: 'flex', gap: 18, marginBottom: 14 }}>
                      <BigStat value={fmt(agents.total)} label="Runs" />
                      <BigStat value={fmt(agents.successes)} label="Success" tone="green" />
                      <BigStat value={String(agents.errors)} label="Errors" tone={agents.errors > 0 ? 'red' : undefined} />
                    </div>
                    <div style={{ height: 8, borderRadius: 999, background: 'rgba(255,255,255,0.06)', overflow: 'hidden', marginBottom: 6 }}>
                      <div
                        style={{
                          height: '100%', width: `${successRate}%`,
                          background: successRate >= 90
                            ? 'linear-gradient(90deg, var(--green-dim), var(--green))'
                            : successRate >= 50
                              ? 'linear-gradient(90deg, var(--amber-dim), var(--amber))'
                              : 'linear-gradient(90deg, var(--red-dim), var(--red))',
                          transition: 'width 300ms',
                        }}
                      />
                    </div>
                    <div style={{ ...mono, fontSize: 11, ...textSecondary, marginBottom: 14 }}>
                      {successRate}% success rate
                    </div>
                    <hr style={dividerLine} />
                    <div style={{ ...mono, fontSize: 11, ...textTertiary, lineHeight: 1.7 }}>
                      <div><strong style={textPrimary}>{fmt(feeds.pulls)}</strong> feed pulls</div>
                      <div><strong style={textPrimary}>{fmt(feeds.ingested)}</strong> records ingested</div>
                    </div>
                  </Card>
                </div>
              </div>
              ) : snapshotError ? (
                <PageState kind="error" layout="card" title="Couldn't load activity" onRetry={() => { void refetchSnapshot(); }} />
              ) : (
                <div style={{ display: 'grid', gap: 20, gridTemplateColumns: 'repeat(12, minmax(0, 1fr))' }}>
                  <div style={{ gridColumn: 'span 12', minWidth: 0 }} className="lg:col-span-8">
                    <Skeleton className="h-64 rounded-xl" />
                  </div>
                  <div style={{ gridColumn: 'span 12', minWidth: 0 }} className="lg:col-span-4">
                    <Skeleton className="h-64 rounded-xl" />
                  </div>
                </div>
              )}
            </section>
          </>
        )}
      </div>

      <div
        role="tabpanel"
        id="tabpanel-pipelines"
        aria-labelledby="tab-pipelines"
        hidden={activeTab !== 'pipelines'}
        style={activeTab === 'pipelines' ? { display: 'flex', flexDirection: 'column', gap: 28 } : { display: 'none' }}
      >
        {activeTab === 'pipelines' && <PipelinesTab />}
      </div>

      <div
        role="tabpanel"
        id="tabpanel-feeds"
        aria-labelledby="tab-feeds"
        hidden={activeTab !== 'feeds'}
        style={activeTab === 'feeds' ? { display: 'flex', flexDirection: 'column', gap: 28 } : { display: 'none' }}
      >
        {activeTab === 'feeds' && <FeedFailures />}
      </div>

      {/* COST & BUDGET — BudgetPanel stays open by default (VerdictBand's
          AI-budget contributor deep-links to `#budget-panel`); D1 Budget /
          AI Spend were each a full standalone page before Tier 3, so they
          default to COLLAPSED (CollapsibleSection, same localStorage-
          persisted pattern as MaintenanceSection) instead of stacking full
          pages under Budget every time this tab opens. AI Spend absorbed
          the standalone Cost Optimization tab in Tier 4 (same three
          dominant agents' cost, two window toggles = visible duplication)
          — its own "Cost-reduction levers" sub-section is collapsed by
          default inside AiSpend. */}
      <div
        role="tabpanel"
        id="tabpanel-cost"
        aria-labelledby="tab-cost"
        hidden={activeTab !== 'cost'}
        style={activeTab === 'cost' ? { display: 'flex', flexDirection: 'column', gap: 28 } : { display: 'none' }}
      >
        {activeTab === 'cost' && (
          <>
            <section id="budget-panel">
              <SectionLabel label="AI Budget" />
              <BudgetPanel />
            </section>
            <section>
              <CollapsibleSection storageKey="dashboard-cost-d1budget" icon={Database} label="D1 Budget" defaultExpanded={false}>
                <D1Budget />
              </CollapsibleSection>
            </section>
            <section>
              <CollapsibleSection storageKey="dashboard-cost-aispend" icon={DollarSign} label="AI Spend" defaultExpanded={false}>
                <AiSpend />
              </CollapsibleSection>
            </section>
          </>
        )}
      </div>

      <div
        role="tabpanel"
        id="tabpanel-geo"
        aria-labelledby="tab-geo"
        hidden={activeTab !== 'geo'}
        style={activeTab === 'geo' ? { display: 'flex', flexDirection: 'column', gap: 28 } : { display: 'none' }}
      >
        {activeTab === 'geo' && <GeoCoverage />}
      </div>

      <div
        role="tabpanel"
        id="tabpanel-email"
        aria-labelledby="tab-email"
        hidden={activeTab !== 'email'}
        style={activeTab === 'email' ? { display: 'flex', flexDirection: 'column', gap: 28 } : { display: 'none' }}
      >
        {activeTab === 'email' && <EmailSecuritySection />}
      </div>

      <div
        role="tabpanel"
        id="tabpanel-market"
        aria-labelledby="tab-market"
        hidden={activeTab !== 'market'}
        style={activeTab === 'market' ? { display: 'flex', flexDirection: 'column', gap: 28 } : { display: 'none' }}
      >
        {activeTab === 'market' && <MarketingVisibility />}
      </div>

      {/* SYSTEM — static/rarely-changing + action content, off the glance
          path: push bootstrap nudge, maintenance triggers, infrastructure
          tiles, compliance & sessions. Named `system` (not `operations`) to
          avoid colliding with the top-level `/admin/operations`
          (OperationsWorkspace) nav entry, which already owns "Operations". */}
      <div
        role="tabpanel"
        id="tabpanel-system"
        aria-labelledby="tab-system"
        hidden={activeTab !== 'system'}
        style={activeTab === 'system' ? { display: 'flex', flexDirection: 'column', gap: 28 } : { display: 'none' }}
      >
        {activeTab === 'system' && (
          <>
            <PushBootstrapCard />

            <MaintenanceSection />

            {/* INFRASTRUCTURE — single compact row instead of an endless
                column. Reads `infra`/`migrations` off the full
                system-health endpoint (not in the snapshot contract) —
                gated on `systemHealthReady`. */}
            <section>
              <SectionLabel label="Infrastructure" />
              {systemHealthReady ? (
              <Card padding="20px">
                <div
                  style={{
                    display: 'grid', gap: 20,
                    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                  }}
                >
                  {databases && databases.length > 0 ? (
                    databases.map((db) => {
                      const pct = db.sizeBytes != null && db.capBytes > 0
                        ? Math.min((db.sizeBytes / db.capBytes) * 100, 100)
                        : undefined;
                      return (
                        <InfraTile
                          key={db.store}
                          icon={Database}
                          title={db.name ?? db.store}
                          badge={<Badge status={db.store === 'core' ? 'active' : 'inactive'} label={dbStoreLabel(db.store)} size="xs" />}
                          progress={pct}
                          progressColor={dbBarColor(pct)}
                          progressText={pct != null ? `${pct.toFixed(1)}% of ${formatBytes(db.capBytes)} cap${capStateSuffix(pct)}` : undefined}
                          lines={[
                            `${formatBytes(db.sizeBytes)} · ${tablesLabel(db.tables)}`,
                            pct != null ? `${pct.toFixed(1)}% of ${formatBytes(db.capBytes)} cap${capStateSuffix(pct)}` : `Cap ${formatBytes(db.capBytes)}`,
                            db.store === 'core' ? `${migrations.total} migrations · ${infra.mainDb.region}` : null,
                            db.store === 'core'
                              ? (migrations.last_run ? `Last migration: ${shortDate(migrations.last_run)}` : 'Never migrated')
                              : null,
                            db.source === 'cf_api' ? 'source: Cloudflare' : db.source === 'pragma' ? 'source: estimate' : null,
                          ]}
                        />
                      );
                    })
                  ) : (
                    <>
                      <InfraTile
                        icon={Database}
                        title={infra.mainDb.name ?? '—'}
                        badge={<Badge status="active" label="PRIMARY" size="xs" />}
                        progress={dbSizePercent}
                        progressColor={dbBarColor(dbSizePercent)}
                        progressText={dbSizePercent != null ? `${dbSizePercent.toFixed(1)}% of cap${capStateSuffix(dbSizePercent)}` : undefined}
                        lines={[
                          `${infra.mainDb.sizeMb != null ? `${infra.mainDb.sizeMb} MB` : '—'} · ${tablesLabel(infra.mainDb.tables)}`,
                          `${migrations.total} migrations · ${infra.mainDb.region}`,
                          migrations.last_run
                            ? `Last migration: ${shortDate(migrations.last_run)}`
                            : 'Never migrated',
                        ]}
                      />
                      <InfraTile
                        icon={Database}
                        title={infra.auditDb.name ?? '—'}
                        badge={<Badge status="inactive" label="AUDIT" size="xs" />}
                        lines={[
                          `${infra.auditDb.sizeKb != null ? `${infra.auditDb.sizeKb} KB` : '—'} · ${tablesLabel(infra.auditDb.tables)}`,
                          `Region: ${infra.auditDb.region}`,
                        ]}
                      />
                    </>
                  )}
                  <InfraTile
                    icon={Cpu}
                    title={infra.worker.name}
                    badge={<Badge status="active" label="ACTIVE" size="xs" />}
                    lines={[infra.worker.platform, 'Region: ENAM']}
                    pulseColor="var(--green)"
                  />
                  <InfraTile
                    icon={Activity}
                    title={`KV · ${infra.kvNamespaces.length} ${infra.kvNamespaces.length === 1 ? 'namespace' : 'namespaces'}`}
                    badge={infra.kvNamespaces.length > 0
                      ? <Badge status="active" label="ACTIVE" size="xs" />
                      : <Badge status="inactive" label="UNKNOWN" size="xs" />}
                    lines={[
                      infra.kvNamespaces.length > 0 ? infra.kvNamespaces.map(k => k.name).join(', ') : 'No namespaces reported',
                      `${fmt(sessions.count)} active sessions`,
                    ]}
                  />
                  <InfraTile
                    icon={Shield}
                    title="Migrations"
                    badge={<Badge status="active" label="UP TO DATE" size="xs" />}
                    lines={[
                      `${migrations.total} migrations run`,
                      migrations.last_run ? `Last: ${shortDate(migrations.last_run)}` : 'No prior runs',
                      migrations.last_name ?? '—',
                    ]}
                  />
                </div>
              </Card>
              ) : (
                <Skeleton className="h-40 rounded-xl" />
              )}
            </section>

            {/* COMPLIANCE & SESSIONS — needs migrations/audit/sessions from
                the full system-health endpoint (not in the snapshot
                contract), so it's gated on `systemHealthReady`. */}
            <section>
              <SectionLabel label="Compliance & Sessions" />
              {systemHealthReady ? (
                <Card padding="20px">
                  <CardEyebrow
                    icon={Shield}
                    label="Compliance & Sessions"
                    right={
                      <Link
                        to="/admin/governance?tab=audit"
                        style={{ ...mono, fontSize: 11, fontWeight: 600, color: 'var(--link)', textDecoration: 'none' }}
                      >
                        Audit Log →
                      </Link>
                    }
                  />
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 14 }}>
                    <ComplianceItem ok label="Data residency: ENAM" />
                    <ComplianceItem ok label="Audit logging: Active" sub={`${fmt(audit.count)} events recorded`} />
                    <ComplianceItem ok label="Encryption at rest: D1 managed" />
                    <ComplianceItem ok label="TLS: Cloudflare managed" />
                    <ComplianceItem ok label="Auth: Google OAuth" />
                    <ComplianceItem ok label={`${fmt(sessions.count)} active sessions`} sub="1 total user · revoke from profile" />
                  </div>
                  <hr style={dividerLine} />
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={handleClassifySaasTechniques}
                      disabled={classifying}
                      loading={classifying}
                    >
                      {classifying ? 'Classifying…' : 'Classify SaaS Techniques'}
                    </Button>
                    {classifyResult && (
                      <span style={{ ...mono, fontSize: 11, color: 'var(--green-text)' }}>✓ {classifyResult}</span>
                    )}
                    <Link
                      to="/settings/security"
                      style={{ ...mono, fontSize: 11, color: 'var(--link)', textDecoration: 'none' }}
                    >
                      Revoke all sessions →
                    </Link>
                  </div>
                </Card>
              ) : (
                <Skeleton className="h-64 rounded-xl" />
              )}
            </section>
          </>
        )}
      </div>

      {/* BRIEFING — heavy (12-section dump), lazy on its own tab. */}
      <div
        role="tabpanel"
        id="tabpanel-briefing"
        aria-labelledby="tab-briefing"
        hidden={activeTab !== 'briefing'}
        style={activeTab === 'briefing' ? { display: 'flex', flexDirection: 'column', gap: 28 } : { display: 'none' }}
      >
        {activeTab === 'briefing' && (
          <section>
            <Briefing source="ops" />
          </section>
        )}
      </div>
    </div>
  );
}

function BigStat({ value, label, tone }: { value: string; label: string; tone?: 'green' | 'red' }) {
  const color = tone === 'green' ? 'var(--green)' : tone === 'red' ? 'var(--red)' : 'var(--text-primary)';
  return (
    <div>
      <div style={{
        fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 800, lineHeight: 1, color,
      }}>
        {value}
      </div>
      <div style={{ ...sectionEyebrow, marginTop: 6 }}>{label}</div>
    </div>
  );
}

const D1_CAP_FALLBACK_MB = 10 * 1024;

function formatBytes(n: number | null): string {
  if (n == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${i === 0 ? v : v.toFixed(2)} ${units[i]}`;
}

function dbStoreLabel(store: string): string {
  switch (store) {
    case 'core': return 'PRIMARY';
    case 'audit': return 'AUDIT';
    case 'geo': return 'GEO';
    case 'dnsq': return 'DNS QUEUE';
    case 'telemetry': return 'TELEMETRY';
    case 'archive': return 'ARCHIVE';
    default: return store.toUpperCase();
  }
}

function dbBarColor(pct: number | undefined): string {
  if (pct == null) return 'var(--blue)';
  if (pct >= 80) return 'var(--sev-critical)';
  if (pct >= 50) return 'var(--sev-medium)';
  return 'var(--blue)';
}

function tablesLabel(n: number | null | undefined): string {
  if (n == null) return '— tables';
  return `${n} ${n === 1 ? 'table' : 'tables'}`;
}

/** Text cue for the cap thresholds, so the bar's state isn't conveyed by colour alone. */
function capStateSuffix(pct: number | undefined): string {
  if (pct == null) return '';
  if (pct >= 80) return ' · critical';
  if (pct >= 50) return ' · high';
  return '';
}

function InfraTile({
  icon: Icon, title, badge, progress, progressColor, progressText, lines, pulseColor,
}: {
  icon: LucideIcon;
  title: string;
  badge?: React.ReactNode;
  progress?: number;
  progressColor?: string;
  progressText?: string;
  lines: (string | null)[];
  pulseColor?: string;
}) {
  return (
    <div style={{
      borderRadius: 10, border: '1px solid var(--border-base)',
      background: 'var(--bg-elevated)', padding: 14,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          {pulseColor ? (
            <span style={{
              width: 8, height: 8, borderRadius: 999, background: pulseColor,
              boxShadow: `0 0 10px ${pulseColor}`, flexShrink: 0,
            }} />
          ) : (
            <Icon size={13} style={{ color: 'var(--primary-text)' }} />
          )}
          <span title={title} style={{
            ...mono, fontSize: 12, fontWeight: 700, ...textPrimary,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {title}
          </span>
        </div>
        {badge}
      </div>
      {progress != null && (
        <div
          role="progressbar"
          aria-label={`${title} storage used`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress)}
          aria-valuetext={progressText}
          style={{ height: 4, borderRadius: 999, background: 'var(--border-base)', overflow: 'hidden', marginBottom: 8 }}
        >
          <div style={{
            height: '100%', width: `${progress}%`, minWidth: progress > 0 ? 2 : 0,
            // progressColor is a var(--…) token, so a hex-alpha suffix would be invalid CSS.
            background: progressColor
              ? `linear-gradient(90deg, color-mix(in srgb, ${progressColor} 33%, transparent), ${progressColor})`
              : 'var(--primary)',
            transition: 'width 300ms',
          }} />
        </div>
      )}
      <div style={{ ...mono, fontSize: 11, ...textSecondary, lineHeight: 1.6 }}>
        {lines.filter(Boolean).map((line, i) => (
          <div key={i} style={i === 0 ? undefined : textTertiary}>{line}</div>
        ))}
      </div>
    </div>
  );
}

function ComplianceItem({ ok, label, sub }: { ok: boolean; label: string; sub?: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
      <span style={{
        flexShrink: 0, width: 18, height: 18, borderRadius: 999,
        display: 'flex', alignItems: 'center', justifyContent: 'center', marginTop: 1,
        background: ok ? 'rgba(60,184,120,0.15)' : 'rgba(248,113,113,0.15)',
        color: ok ? 'var(--green)' : 'var(--red)',
        fontSize: 11, fontWeight: 700,
      }}>
        {ok ? '✓' : '!'}
      </span>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 500, ...textPrimary }}>{label}</div>
        {sub && <div style={{ ...mono, fontSize: 11, ...textTertiary, marginTop: 2 }}>{sub}</div>}
      </div>
    </div>
  );
}
