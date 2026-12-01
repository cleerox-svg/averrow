import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { api } from '@/lib/api';

/** One column in the run-status-blocks 2D timeline. Each tick is an
 *  hour bucket; `instances` are the (trigger, status)-deduped runs
 *  that landed in that bucket. Capped at 3 by the backend. */
export interface AgentTickInstance {
  /** Worst-case run outcome in this (bucket, trigger) group. */
  status: 'success' | 'failed' | 'partial' | 'running' | 'idle';
  /** 'cron' | 'flight_control' | 'event' | 'manual' | … */
  trigger: string;
  /** How many runs the row collapsed (12 cron firings/h for Navigator
   *  show as count=12 instead of 12 stacked tiles). */
  count: number;
  avg_duration_ms: number | null;
}
export interface AgentTick {
  /** UTC ISO 'YYYY-MM-DD HH:00:00' */
  bucket: string;
  /** 1–3 entries, ordered cron → flight_control → other. */
  instances: AgentTickInstance[];
}

export interface Agent {
  agent_id: string;
  name: string;
  display_name: string;
  description: string;
  color: string;
  status: string;
  schedule: string;
  jobs_24h: number;
  outputs_24h: number;
  error_count_24h: number;
  /** Hourly run counts over last 24h. Kept for any downstream chart
   *  that still expects the flat shape. */
  activity: number[];
  /** Hourly output counts over last 24h. Added 2026-05 so the cards'
   *  chart renders multi-series without 40 useAgentHealth fan-outs. */
  outputs_per_hour?: number[];
  /** Hourly error counts over last 24h. Same rationale. */
  errors_per_hour?: number[];
  /** Newer per-tick shape that drives RunStatusBlocks (last 5 hours,
   *  oldest → newest). Empty for any agent that hasn't run in 5h. */
  recent_ticks: AgentTick[];
  last_run_at: string | null;
  last_run_status: string | null;
  last_run_duration_ms: number | null;
  last_run_error: string | null;
  last_output_at: string | null;
  avg_duration_ms: number | null;
  // Circuit breaker fields
  circuit_enabled: number;
  circuit_state: 'closed' | 'tripped' | 'manual_pause';
  paused_reason: string | null;
  consecutive_failures: number;
  consecutive_failure_threshold: number | null;
  paused_at: string | null;
  paused_after_n_failures: number | null;
  /** AgentModule.status from the registry (PR 1). Missing on older
   *  responses; readers default it to 'active'. */
  lifecycle?: 'active' | 'paused' | 'shadow' | 'retired';
}

export interface AgentConfig {
  [key: string]: {
    schedule_label?: string;
    schedule?: string;
  };
}

export interface ApiUsage {
  tokens_24h: number;
  tokens_7d: number;
  tokens_30d: number;
  calls_today: number;
  daily_limit: number;
  estimated_cost_24h: string;
  estimated_cost_7d: string;
  estimated_cost_30d: string;
  agent_cost_30d: string;
  agent_calls_30d: number;
  ondemand_cost_30d: string;
  ondemand_calls_30d: number;
  api_key_configured: boolean;
}

export interface DashboardStats {
  users: {
    total: number;
    super_admins: number;
    admins: number;
    analysts: number;
    clients: number;
    active: number;
  };
  threats: {
    total: number;
    active: number;
  };
  sessions: {
    active: number;
  };
  agent_backlogs: {
    sentinel: number;
    analyst: number;
    cartographer: number;
    strategist: number;
    observer_last_run: string | null;
  };
  ai_attribution_pending: number;
  tranco_brand_count: number;
}

export interface PipelineStatus {
  name: string;
  pending: number;
  status: string;
  schedule: string;
}

export interface PipelineVerdict {
  /** Short uppercase label rendered as a pill, e.g. 'DRAINING',
   *  'GROWING', 'STEADY', 'STALE', 'CLEAR', 'UPDATED', 'STABLE',
   *  'EMPTY', 'SETUP'. Computed server-side so the encoding rule
   *  (backlog vs reference dataset) lives in one place. */
  label: string;
  /** Maps to Badge `status` so the pill picks up the existing
   *  design-system tones — green / amber / red / muted. */
  tone: 'success' | 'warning' | 'failed' | 'pending' | 'inactive';
}

export interface PipelineEntry {
  id: string;
  label: string;
  /** One-line plain-English subtitle ("what does this pipeline do?")
   *  surfaced under the label on the Agents-Monitor card. Optional —
   *  older v2 cache payloads don't include it. */
  description?: string;
  agent: string;
  schedule: string;
  /** External HTTP endpoints this pipeline calls (DNS resolvers,
   *  third-party APIs, etc.). Surfaced as small chips on the
   *  Pipeline Automation card. */
  endpoints: Array<{ name: string; url: string }> | null;
  count: number;
  prev_count: number | null;
  trend: number | null;
  trend_direction: 'up' | 'down' | 'flat' | 'unknown';
  /** One-word health verdict that replaces the cryptic trend-arrow
   *  text on the card. Computed server-side. Optional during the
   *  cache-bump window (older payloads stored under v2). */
  verdict?: PipelineVerdict;
  last_measured_at: string | null;
  agent_last_run_at: string | null;
  agent_last_status: string | null;
  agent_records_processed: number | null;
  /** 24h backlog history (oldest → newest). Added 2026-05 so cards
   *  can render a per-pipeline sparkline without per-card fan-out
   *  to usePipelineDetail. Optional because older cached payloads
   *  won't include it. */
  sparkline?: Array<{ count: number; recorded_at: string }>;
}

export function useAgents(opts: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: ['agents'],
    queryFn: async () => {
      const res = await api.get<Agent[]>('/api/agents');
      if (res.success === false) throw new Error(res.error ?? 'Failed to load agents');
      return res.data || [];
    },
    enabled: opts.enabled !== false,
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });
}

export function useAgentConfig() {
  return useQuery({
    queryKey: ['agent-config'],
    queryFn: async () => {
      const res = await api.get<AgentConfig>('/api/admin/agents/config');
      return res.data || {};
    },
    placeholderData: keepPreviousData,
  });
}

export function useApiUsage() {
  return useQuery({
    queryKey: ['api-usage'],
    queryFn: async () => {
      const res = await api.get<ApiUsage>('/api/admin/agents/api-usage');
      return res.data || null;
    },
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
}

export function useDashboardStats() {
  return useQuery({
    queryKey: ['admin-dashboard'],
    queryFn: async () => {
      const res = await api.get<DashboardStats>('/api/admin/stats');
      return res.data || null;
    },
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
}

export function usePipelineStatus(_agents?: Agent[] | undefined) {
  return useQuery({
    queryKey: ['pipeline-status-v2'],
    queryFn: async () => {
      const res = await api.get<PipelineEntry[]>('/api/admin/pipeline-status');
      return res.data ?? [];
    },
    placeholderData: keepPreviousData,
    // Backend caches this endpoint at ~5 min (see FeedFailures.tsx /
    // Pipelines.tsx comments on the same cadence) — match staleTime so a
    // remount doesn't refetch on top of the interval poller.
    refetchInterval: 300_000,
    staleTime: 300_000,
  });
}

export interface PipelineDetail {
  id: string;
  label: string;
  description: string;
  agent: string;
  schedule: string;
  endpoints: Array<{ name: string; url: string }> | null;
  why_grows: string | null;
  count: number | null;
  sparkline: Array<{ count: number; recorded_at: string }>;
  drained_last_hour: number | null;
  trend_direction: 'up' | 'down' | 'flat' | 'unknown';
  verdict: PipelineVerdict;
  last_run: {
    started_at: string;
    completed_at: string | null;
    duration_ms: number | null;
    status: string;
    records_processed: number | null;
    error_message: string | null;
  } | null;
  failure_rate_24h: {
    success: number;
    failed:  number;
    partial: number;
    total:   number;
    pct:     number;
  } | null;
  /** Geoip-only — recent refresh attempts list. */
  recent_attempts?: Array<{
    id: string;
    status: string;
    source_version: string | null;
    rows_written: number;
    started_at: string;
    completed_at: string | null;
    error_message: string | null;
  }>;
  /** Geoip-only — reference dataset shape (row count, freshness,
   *  in-flight refresh progress). Replaces the generic backlog/
   *  sparkline treatment for the GeoIP card since it isn't a
   *  draining queue. */
  reference_dataset?: {
    configured: boolean;
    row_count: number;
    shadow_row_count: number | null;
    shadow_table_present: boolean;
    source_version: string | null;
    last_refresh_at: string | null;
    last_refresh_age_hours: number | null;
    last_refresh_status: string | null;
    last_refresh_rows_written: number | null;
    last_refresh_duration_ms: number | null;
    last_refresh_error: string | null;
    currently_running: boolean;
    stale_threshold_days: number;
  };
}

export function usePipelineDetail(pipelineId: string | null) {
  return useQuery({
    queryKey: ['pipeline-detail', pipelineId],
    enabled: !!pipelineId,
    queryFn: async () => {
      if (!pipelineId) return null;
      const res = await api.get<PipelineDetail>(`/api/admin/pipeline-status/${pipelineId}`);
      // The API client rejects on 401 and on a first-attempt 5xx GET, but
      // it does not throw on a 4xx (or a 2xx error envelope) — it returns
      // the parsed body. A `{ success: false }` body can therefore still arrive here with
      // `data` undefined. Returning `?? null` made react-query resolve
      // the query *successfully* to null, which the detail panel renders
      // as an infinite "Loading detail…" (it can't tell loaded-empty from
      // still-loading) with no retry. Throw instead so `isError` fires,
      // the panel shows its error state, and react-query auto-retries.
      if (!res.success || !res.data) {
        throw new Error(res.error || 'Failed to load pipeline detail');
      }
      return res.data;
    },
    placeholderData: keepPreviousData,
    // Detail sheet refreshes every 30s so a triaging operator sees
    // live progress as a backlog drains. Cheap — the backend caches
    // for 60s anyway, so most polls hit KV.
    refetchInterval: 30_000,
  });
}

/** Body of a manual agent trigger: HTTP 200 even when the run itself failed. */
export interface AgentActionResult {
  status?: string;
  error?: string;
  reason?: string;
}

/** Human line for a finished trigger. A run that came back failed or
 *  circuit_open is reported as a failure, not a success. */
export function agentTriggerOutcome(r: AgentActionResult | null | undefined): { ok: boolean; message: string } {
  if (!r || !r.status) return { ok: true, message: 'Triggered' };
  if (r.status === 'failed') return { ok: false, message: r.error || 'Run failed' };
  if (r.status === 'circuit_open') return { ok: false, message: r.reason || 'Circuit open, run skipped' };
  if (r.status === 'partial') return { ok: true, message: 'Run finished with warnings' };
  return { ok: true, message: 'Run finished' };
}

export function useTriggerAgent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (agentId: string) => {
      const res = await api.post<AgentActionResult>(`/api/agents/${agentId}/trigger`);
      if (res.error || res.success === false) throw new Error(res.error || 'Request failed');
      return res.data ?? null;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['agents'] });
    },
  });
}

export function useResetAgentCircuit() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (agentId: string) => {
      const res = await api.post<AgentActionResult>(`/api/agents/${agentId}/reset-circuit`);
      if (res.error || res.success === false) throw new Error(res.error || 'Request failed');
      return res.data ?? null;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['agents'] });
    },
  });
}

export function useToggleAgent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ agentId, enabled }: { agentId: string; enabled: boolean }) => {
      const res = await api.post<AgentActionResult>(`/api/agents/${agentId}/toggle`, { enabled });
      if (res.error || res.success === false) throw new Error(res.error || 'Request failed');
      return res.data ?? null;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['agents'] });
    },
  });
}

export function useUpdateAgentThreshold() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ agentId, threshold }: { agentId: string; threshold: number | null }) => {
      const res = await api.put(`/api/agents/${agentId}/threshold`, { threshold });
      return res.data ?? null;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['agents'] });
    },
  });
}

export interface AgentRun {
  id: string;
  agent_id: string;
  status: string;
  records_processed: number;
  outputs_generated: number;
  duration_ms: number | null;
  tokens_used: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  error_message: string | null;
  started_at: string;
  completed_at: string | null;
}

export interface AgentOutput {
  id: string;
  agent_id: string;
  type: string;
  summary: string;
  severity: string;
  details: string | null;
  related_brand_ids: string | null;
  related_campaign_id: string | null;
  related_provider_ids: string | null;
  created_at: string;
}

export interface AgentDetailResponse {
  agent: {
    name: string;
    displayName: string;
    description: string;
    color: string;
    trigger: string;
    requiresApproval: boolean;
  };
  runs: AgentRun[];
  outputs: AgentOutput[];
  stats: {
    total_runs: number;
    successes: number;
    failures: number;
    total_processed: number;
    total_outputs: number;
    avg_duration_ms: number | null;
  } | null;
}

export interface AgentHealthResponse {
  /** Per-hour run COUNTS (oldest → newest, length 24).
   *  Pre-2026-05 this was actually a sum of duration_ms — see the
   *  bug-fix in handleAgentHealth for the correction. */
  runs: number[];
  errors: number[];
  outputs: number[];
  /** Per-hour total run duration in ms. Optional because older
   *  cached responses won't include it. */
  duration_ms?: number[];
}

export function useAgentDetail(agentName: string) {
  return useQuery({
    queryKey: ['agent-detail', agentName],
    queryFn: async () => {
      const res = await api.get<AgentDetailResponse>(`/api/agents/${agentName}`);
      return res.data || null;
    },
    placeholderData: keepPreviousData,
    enabled: !!agentName,
    refetchInterval: 30_000,
  });
}

export function useAgentHealth(agentName: string) {
  return useQuery({
    queryKey: ['agent-health', agentName],
    queryFn: async () => {
      const res = await api.get<AgentHealthResponse>(`/api/agents/${agentName}/health`);
      return res.data || null;
    },
    placeholderData: keepPreviousData,
    enabled: !!agentName,
    refetchInterval: 30_000,
  });
}

// ─── Agent run history (paginated, filterable) ─────────────────
export interface AgentRunsParams {
  agent?: string;
  status?: string;
  window?: string;
  limit?: number;
  offset?: number;
}

export interface AgentRunsResponse {
  data: AgentRun[];
  total: number;
}

export function useAgentRuns(params: AgentRunsParams) {
  const qs = new URLSearchParams();
  if (params.agent) qs.set('agent', params.agent);
  if (params.status) qs.set('status', params.status);
  if (params.window) qs.set('window', params.window);
  if (params.limit) qs.set('limit', String(params.limit));
  if (params.offset) qs.set('offset', String(params.offset));
  const queryString = qs.toString();

  return useQuery({
    queryKey: ['agent-runs', queryString],
    queryFn: async () => {
      const res = await api.get<AgentRun[]>(`/api/agents/runs?${queryString}`);
      const rawData = res.data;
      return {
        data: Array.isArray(rawData) ? rawData : [],
        total: (res as unknown as { total?: number }).total ?? 0,
      };
    },
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });
}

// ─── Token usage by agent ──────────────────────────────────────
export interface TokenUsageEntry {
  agent_id: string;
  total_tokens: number;
  total_input_tokens: number;
  total_output_tokens: number;
  runs_with_tokens: number;
}

export function useAgentTokenUsage() {
  return useQuery({
    queryKey: ['agent-token-usage'],
    queryFn: async () => {
      const res = await api.get<TokenUsageEntry[]>('/api/agents/token-usage');
      return res.data || [];
    },
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
}

export function useAgentOutputsByName(agentName: string) {
  return useQuery({
    queryKey: ['agent-outputs', agentName],
    queryFn: async () => {
      const res = await api.get<AgentOutput[]>(`/api/agents/${agentName}/outputs?limit=5`);
      return res.data || [];
    },
    placeholderData: keepPreviousData,
    enabled: !!agentName,
  });
}
