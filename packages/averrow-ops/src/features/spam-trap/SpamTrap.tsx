// Spam Trap top-level page.
//
// Wave-4 PR-AE: restructured from a 2x2 panel grid to a tab-based
// layout so the new Trends / Correlations / Strategy datasets each
// get a first-class slot rather than being buried under the
// existing 2x2 of operational panels. Bundles Wave-1 item 1.2
// (page-level tabs), Wave-3 item 3.3 (Strategy view), and the
// Wave-4 Capture Rate + Correlation surfaces.
//
// Tab layout:
//   Operations   — original 2x2 panel grid (Network / Captures /
//                  Campaigns / Threat Actors). Default tab so the
//                  existing operator workflow is unchanged.
//   Trends       — weekly captures × channel + cohort time-to-first-
//                  catch + per-channel productive rate.
//   Correlations — public abuse-mailbox captures with overlap counts
//                  against the seeded-honeypot universe (the "covert
//                  spam trap" payoff from Wave 2 PR-AC's cross-link).
//   Strategy     — seed_strategist agent state: last run, recent
//                  auto-prune count, recent diagnostic outputs.
//
// The header stats strip + 30-day sparkline (PR-AB) stays at the
// top of every tab — it's the at-a-glance summary regardless of
// which deeper tab the operator is in.

import { useState } from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '@/lib/auth';
import {
  useSpamTrapAddresses,
  useSpamTrapStats,
  useSpamTrapDaily,
  useSpamTrapInsights,
} from '@/hooks/useSpamTrap';
import { HoneypotNetworkPanel } from './components/HoneypotNetworkPanel';
import { CaptureForensicsPanel } from './components/CaptureForensicsPanel';
import { CampaignPanel } from './components/CampaignPanel';
import { ThreatActorPanel } from './components/ThreatActorPanel';
import { ReparseSenderData } from './components/ReparseSenderData';
import { TrendsTab, CorrelationsTab, StrategyTab } from './components/InsightsTabs';
import { relativeTime } from '@/lib/time';
import { Sparkline, StatTile, PageState } from '@/design-system/components';

type TabKey = 'operations' | 'trends' | 'correlations' | 'strategy';

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'operations',   label: 'OPERATIONS'   },
  { key: 'trends',       label: 'TRENDS'       },
  { key: 'correlations', label: 'CORRELATIONS' },
  { key: 'strategy',     label: 'STRATEGY'     },
];

export function SpamTrap() {
  const { isSuperAdmin, loading: authLoading } = useAuth();
  const { data: addresses, isError: addressesError } = useSpamTrapAddresses();
  const { data: stats, isError: statsError } = useSpamTrapStats();
  const { data: daily, isError: dailyError } = useSpamTrapDaily();
  const { data: insights } = useSpamTrapInsights();
  const [activeTab, setActiveTab] = useState<TabKey>('operations');

  if (authLoading) return <PageState kind="loading" />;
  if (!isSuperAdmin) return <Navigate to="/" replace />;

  // A tile whose query has not settled passes null ("—"); one whose query
  // failed passes `error` ("Couldn't load"). Never a fake 0 / "never".
  const addrFailed = addresses === undefined && addressesError;
  const statsFailed = stats === undefined && statsError;
  const dailyFailed = daily === undefined && dailyError;
  const tileValue = <T,>(value: T, unsettled: boolean): T | null => (unsettled ? null : value);

  const seedCount = addresses?.length ?? 0;
  const domainCount = addresses
    ? new Set(addresses.map((a) => a.domain)).size
    : 0;
  const captureCount = stats?.total_captures ?? 0;
  const catchRate =
    seedCount > 0 ? ((captureCount / seedCount) * 100).toFixed(1) + '%' : '—';

  const last30daily = (daily ?? []).slice(-30);
  const sparklineValues = last30daily.map((d) => d.total ?? 0);
  const last7sum = last30daily.slice(-7).reduce((s, d) => s + (d.total ?? 0), 0);
  const last7Rate = seedCount > 0 ? ((last7sum / seedCount) * 100).toFixed(1) + '%' : '—';
  const lastCatchAt = (addresses ?? [])
    .map((a) => a.last_catch_at)
    .filter((x): x is string => Boolean(x))
    .sort()
    .pop() ?? null;
  const lastCatch = lastCatchAt ? relativeTime(lastCatchAt) : 'never';

  return (
    <div className="p-6 space-y-6 animate-fade-in">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-[var(--text-primary)]">Spam Trap</h1>
          <p className="text-white/55 text-sm font-mono mt-1">
            THREAT ACTOR INTELLIGENCE · HONEYPOT NETWORK
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <ReparseSenderData />
          <div className="flex items-center gap-2">
            <span className="dot-pulse dot-pulse-green" />
            <span className="text-xs font-mono text-white/55">HONEYPOT ACTIVE</span>
          </div>
        </div>
      </div>

      {/* Stats strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <StatTile label="Seeds deployed"   value={tileValue(seedCount, addresses === undefined)}   error={addrFailed} accent="var(--metric-accent)" />
        <StatTile label="Domains"          value={tileValue(domainCount, addresses === undefined)} error={addrFailed} accent="var(--metric-accent)" />
        <StatTile label="Captures"         value={tileValue(captureCount, stats === undefined)}    error={statsFailed} accent="#fb923c" />
        <StatTile label="Catch rate · all" value={tileValue(catchRate, addresses === undefined || stats === undefined)} error={addrFailed || statsFailed} accent="#4ADE80" />
        <StatTile label="Catch rate · 7d"  value={tileValue(last7Rate, addresses === undefined || daily === undefined)} error={addrFailed || dailyFailed} accent="#4ADE80" />
        <StatTile label="Last catch"       value={tileValue(lastCatch, addresses === undefined)}   error={addrFailed} accent="var(--text-secondary)" />
      </div>

      {/* 30-day sparkline */}
      {sparklineValues.length > 1 && (
        <div
          className="rounded-xl px-4 py-3 flex items-center gap-4"
          style={{
            background: 'var(--bg-card)',
            backdropFilter: 'blur(12px)',
            WebkitBackdropFilter: 'blur(12px)',
            border: '1px solid var(--border-base)',
            boxShadow: '0 4px 24px rgba(0,0,0,0.4), inset 0 1px 0 var(--border-base)',
          }}
        >
          <div className="shrink-0">
            <div className="text-[9px] font-mono uppercase tracking-widest text-white/55">
              Catches · 30 days
            </div>
            <div className="text-xl font-bold tabular-nums text-[var(--text-primary)] mt-1">
              {sparklineValues.reduce((s, v) => s + v, 0)}
            </div>
          </div>
          <div className="flex-1 min-w-0">
            <Sparkline
              data={sparklineValues}
              color="var(--sev-high)"
              height={36}
              fill
            />
          </div>
        </div>
      )}

      {/* Tab bar */}
      <div className="flex items-center gap-1 border-b border-white/[0.06]">
        {TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => setActiveTab(t.key)}
            className={`px-3 py-2 text-[10px] font-mono uppercase tracking-wider transition-colors border-b-2 ${
              activeTab === t.key
                ? 'text-[var(--text-primary)] border-[var(--primary)]'
                : 'text-white/55 hover:text-white/75 border-transparent'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Tab body */}
      {activeTab === 'operations' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <HoneypotNetworkPanel />
          <CaptureForensicsPanel />
          <CampaignPanel />
          <ThreatActorPanel />
        </div>
      )}
      {activeTab === 'trends'       && <TrendsTab       insights={insights ?? null} />}
      {activeTab === 'correlations' && <CorrelationsTab insights={insights ?? null} />}
      {activeTab === 'strategy'     && <StrategyTab     insights={insights ?? null} />}
    </div>
  );
}
