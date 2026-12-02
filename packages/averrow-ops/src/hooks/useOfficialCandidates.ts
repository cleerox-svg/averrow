// Staff review of App Store official-app candidates
// (GET /api/admin/app-store/official-candidates, POST .../:id/approve|reject).
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import type { CandidateStatus } from '@/lib/official-candidates';

export interface OfficialCandidate {
  id: string;
  brand_id: string;
  brand_name: string | null;
  listing_id: string | null;
  platform: string;
  app_id: string;
  /** Store listing URL when the backend provides it; validate before linking. */
  app_url?: string | null;
  bundle_id: string | null;
  app_name: string | null;
  developer_name: string | null;
  developer_id: string | null;
  reason: string;
  /** Parsed JSON object, or null when absent / unparseable. */
  evidence: unknown;
  status: CandidateStatus;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
}

export interface OfficialCandidatesResult {
  rows: OfficialCandidate[];
  total: number;
  /** True when the server holds more rows than were loaded. */
  truncated: boolean;
}

const PAGE = 200; // server max
const MAX_PAGES = 5;

/** Loads every row for a status (up to 1000) so brand filtering and grouping are exact. */
export function useOfficialCandidates(status: CandidateStatus | '', brandId = '') {
  return useQuery({
    queryKey: ['official-candidates', status, brandId],
    queryFn: async (): Promise<OfficialCandidatesResult> => {
      const byId = new Map<string, OfficialCandidate>();
      let total = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        const qs = new URLSearchParams({ limit: String(PAGE), offset: String(page * PAGE) });
        if (status) qs.set('status', status);
        if (brandId) qs.set('brand_id', brandId);
        const res = await api.get<OfficialCandidate[]>(`/api/admin/app-store/official-candidates?${qs.toString()}`);
        if (!res.success) throw new Error(res.error ?? 'Could not load official-app candidates');
        const batch = res.data ?? [];
        for (const r of batch) byId.set(r.id, r);
        total = res.total ?? byId.size;
        if (batch.length < PAGE || byId.size >= total) break;
      }
      const rows = [...byId.values()];
      return { rows, total, truncated: rows.length < total };
    },
    // Keep the previous rows while only the brand changes; never show another
    // status's rows (they would carry live buttons for the wrong list).
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === status ? prev : undefined),
  });
}

/** Failure of a decision call, carrying the HTTP status (403 / 409 are handled by the UI). */
export class CandidateDecisionError extends Error {
  readonly status: number;
  /** Machine code from the response body, e.g. 'merge_conflict'. */
  readonly code: string | null;
  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = 'CandidateDecisionError';
    this.status = status;
    this.code = code;
  }
}

export interface DecisionVars {
  id: string;
  brandId: string;
  decision: 'approve' | 'reject';
}

export interface DecisionResult {
  id: string;
  brand_id: string;
  status: CandidateStatus;
  official_apps_added: number;
}

export function useDecideOfficialCandidate() {
  const qc = useQueryClient();
  const refresh = (brandId: string) => {
    qc.invalidateQueries({ queryKey: ['official-candidates'] });
    qc.invalidateQueries({ queryKey: ['app-store-monitor', brandId] });
    qc.invalidateQueries({ queryKey: ['brand-extended', brandId] });
    qc.invalidateQueries({ queryKey: ['app-store-overview'] });
  };
  return useMutation({
    mutationFn: async (vars: DecisionVars): Promise<DecisionResult | null> => {
      const res = await api.post<DecisionResult>(
        `/api/admin/app-store/official-candidates/${encodeURIComponent(vars.id)}/${vars.decision}`,
      );
      if (!res.success) {
        const code = (res as { code?: unknown }).code;
        throw new CandidateDecisionError(
          res.error ?? `Request failed: ${res.status ?? 'error'}`,
          res.status ?? 0,
          typeof code === 'string' ? code : null,
        );
      }
      return res.data ?? null;
    },
    onSuccess: (_d, vars) => refresh(vars.brandId),
    // 409 means someone else decided it: the list is stale, so refresh it too.
    onError: (err, vars) => {
      // A merge conflict leaves the candidate pending: nothing is stale, the user retries.
      if (err instanceof CandidateDecisionError && err.status === 409 && err.code !== 'merge_conflict') refresh(vars.brandId);
    },
  });
}
