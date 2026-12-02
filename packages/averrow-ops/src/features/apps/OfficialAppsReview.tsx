// Averrow — Official apps review (Coverage workspace tab)
// Staff review of App Store apps the auto-fill could not confirm as official.
// Approve adds the app (and its developer id) to the brand's official_apps;
// reject records the decision so the app is never auto-filled later.
// The server is the authority: 403 / 409 are surfaced, not pre-empted.

import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Badge, Button, Card, FilterBar, PageState, Select, StatGrid, StatTile, pageStateKind } from '@/design-system/components';
import { ConfirmDialog } from '@averrow/shared/ui';
import { useToast } from '@/components/ui/Toast';
import { useAuth } from '@/lib/auth';
import { relativeTime } from '@/lib/time';
import {
  CandidateDecisionError, useDecideOfficialCandidate, useOfficialCandidates, type OfficialCandidate,
} from '@/hooks/useOfficialCandidates';
import {
  CANDIDATE_STATUSES, canDecideOfficialCandidates, listingUrl, reasonLabel, sellerHost, summarizeEvidence,
  type CandidateStatus, type EvidenceTone,
} from '@/lib/official-candidates';

type StatusFilter = CandidateStatus | '';
type SortMode = 'brand' | 'count';

const STATUS_LABELS: Record<CandidateStatus, string> = {
  pending: 'Pending', approved: 'Approved', rejected: 'Rejected', auto_filled: 'Auto-filled',
};

const TONE_VARIANT: Record<EvidenceTone, 'success' | 'high' | 'default'> = {
  good: 'success', bad: 'high', neutral: 'default',
};

const STATUS_VARIANT: Record<CandidateStatus, 'success' | 'critical' | 'default' | 'info'> = {
  pending: 'info', approved: 'success', rejected: 'critical', auto_filled: 'default',
};

interface Decision { candidate: OfficialCandidate; decision: 'approve' | 'reject' }

function CandidateRow({ c, canDecide, onDecide }: {
  c: OfficialCandidate;
  canDecide: boolean;
  onDecide: (d: Decision) => void;
}) {
  const url = listingUrl(c.platform, c.app_id, c.evidence);
  const host = sellerHost(c.evidence);
  const facts = summarizeEvidence(c.evidence);
  const name = c.app_name ?? c.bundle_id ?? c.app_id;
  return (
    <li className="px-4 py-3 flex flex-col gap-2 md:flex-row md:items-start md:gap-4 border-b border-[var(--border-subtle)] last:border-b-0">
      <div className="flex-1 min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-[var(--text-primary)] break-words">{name}</span>
          {c.status !== 'pending' && <Badge variant={STATUS_VARIANT[c.status]}>{STATUS_LABELS[c.status]}</Badge>}
        </div>
        <div className="text-xs text-[var(--text-secondary)]">
          Developer: <span className="text-[var(--text-primary)]">{c.developer_name ?? 'Unknown'}</span>
          {' · '}Seller site: <span className="font-mono text-[var(--text-primary)]">{host ?? 'none recorded'}</span>
        </div>
        <div className="text-xs text-[var(--text-primary)]">{reasonLabel(c.reason)}</div>
        {facts.length > 0 && (
          <ul className="flex flex-wrap gap-1.5 pt-1" aria-label="Evidence">
            {facts.map((f) => (
              <li key={f.key}><Badge variant={TONE_VARIANT[f.tone]}>{f.label}</Badge></li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-[11px] text-[var(--text-muted)]">
          {url ? (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[var(--primary-text)] underline underline-offset-2"
            >
              View App Store listing
            </a>
          ) : (
            <span>No store link</span>
          )}
          <span>Found {relativeTime(c.created_at)}</span>
          {c.decided_at && <span>Decided {relativeTime(c.decided_at)}</span>}
        </div>
      </div>
      {c.status === 'pending' && (
        <div className="flex gap-2 flex-shrink-0">
          <Button
            size="sm"
            variant="secondary"
            disabled={!canDecide}
            title={canDecide ? undefined : 'Your role has read-only access'}
            aria-label={`Reject ${name}`}
            onClick={() => onDecide({ candidate: c, decision: 'reject' })}
          >
            Reject
          </Button>
          <Button
            size="sm"
            disabled={!canDecide}
            title={canDecide ? undefined : 'Your role has read-only access'}
            aria-label={`Approve ${name}`}
            onClick={() => onDecide({ candidate: c, decision: 'approve' })}
          >
            Approve
          </Button>
        </div>
      )}
    </li>
  );
}

export function OfficialAppsReview() {
  const { user } = useAuth();
  const { showToast } = useToast();
  const canDecide = canDecideOfficialCandidates(user?.role);
  const [params] = useSearchParams();
  const [status, setStatus] = useState<StatusFilter>('pending');
  const [brandId, setBrandId] = useState(params.get('brand_id') ?? '');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortMode>('brand');
  const [target, setTarget] = useState<Decision | null>(null);

  const query = useOfficialCandidates(status);
  const decide = useDecideOfficialCandidate();

  const rows = useMemo(() => query.data?.rows ?? [], [query.data]);

  const brandOptions = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of rows) m.set(r.brand_id, r.brand_name ?? r.brand_id);
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [rows]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (brandId && r.brand_id !== brandId) return false;
      if (!q) return true;
      return [r.brand_name, r.app_name, r.developer_name, r.bundle_id]
        .some((v) => (v ?? '').toLowerCase().includes(q));
    });
  }, [rows, brandId, search]);

  const groups = useMemo(() => {
    const m = new Map<string, { brandId: string; name: string; items: OfficialCandidate[] }>();
    for (const r of filtered) {
      const g = m.get(r.brand_id) ?? { brandId: r.brand_id, name: r.brand_name ?? r.brand_id, items: [] };
      g.items.push(r);
      m.set(r.brand_id, g);
    }
    const list = [...m.values()];
    list.sort((a, b) => (sort === 'count' && b.items.length !== a.items.length)
      ? b.items.length - a.items.length
      : a.name.localeCompare(b.name));
    return list;
  }, [filtered, sort]);

  const kind = pageStateKind({
    isLoading: query.isLoading,
    isError: query.isError && !query.data,
    isEmpty: filtered.length === 0,
  });

  async function confirmDecision() {
    if (!target) return;
    const { candidate, decision } = target;
    try {
      const res = await decide.mutateAsync({ id: candidate.id, brandId: candidate.brand_id, decision });
      const added = res?.official_apps_added ?? 0;
      showToast(
        decision === 'approve'
          ? (added > 0 ? 'Approved. Added to the official apps list.' : 'Approved. It was already on the official apps list.')
          : 'Rejected. It will not be auto-filled later.',
        'success',
      );
    } catch (err) {
      const status = err instanceof CandidateDecisionError ? err.status : 0;
      if (status === 409) {
        // Already decided elsewhere: nothing to retry, the list has been refreshed.
        showToast('Someone already decided this candidate. The list was refreshed.', 'info');
        return;
      }
      if (status === 403) {
        throw new Error('You don’t have permission to decide this brand’s candidates. Only admins, or analysts on a monitored brand, can.');
      }
      throw new Error(err instanceof Error && err.message ? err.message : 'Couldn’t save that decision. Try again.');
    }
  }

  const approving = target?.decision === 'approve';
  const dev = target?.candidate.developer_name;

  return (
    <div className="space-y-4">
      {query.data && status === 'pending' && (
        <StatGrid>
          <StatTile label="Pending review" value={query.data.total.toLocaleString()} accent="var(--blue)" />
          <StatTile label="Brands" value={brandOptions.length.toLocaleString()} accent="var(--blue)" />
        </StatGrid>
      )}

      <FilterBar
        size="md"
        filters={[
          ...CANDIDATE_STATUSES.map((s) => ({ value: s as StatusFilter, label: STATUS_LABELS[s] })),
          { value: '' as StatusFilter, label: 'All' },
        ]}
        active={status}
        onChange={(v) => { setStatus(v); setBrandId(''); }}
        search={{ value: search, onChange: setSearch, placeholder: 'Search brand, app or developer', label: 'Search candidates' }}
        searchAccessory={
          <div className="flex items-center gap-2">
            <Select
              aria-label="Filter by brand"
              value={brandId}
              onChange={(e) => setBrandId(e.target.value)}
              options={[{ value: '', label: 'All brands' }, ...brandOptions.map(([id, name]) => ({ value: id, label: name }))]}
            />
            <Select
              aria-label="Sort brands"
              value={sort}
              onChange={(e) => setSort(e.target.value as SortMode)}
              options={[{ value: 'brand', label: 'Brand A to Z' }, { value: 'count', label: 'Most candidates' }]}
            />
          </div>
        }
      />

      {!canDecide && (
        <PageState kind="locked" layout="inline" title="Read-only access" description="Your role can review candidates but not approve or reject them." />
      )}
      {query.isError && query.data && (
        <PageState kind="error" layout="inline" title="Couldn't refresh candidates" description="Showing the last loaded data." onRetry={() => { void query.refetch(); }} />
      )}
      {query.data?.truncated && (
        <PageState kind="empty" layout="inline" title="Showing the first 1,000 candidates" description="Narrow by status or search to see the rest." />
      )}

      {kind === 'loading' ? (
        <PageState kind="loading" layout="card" title="Loading candidates…" />
      ) : kind === 'error' ? (
        <PageState kind="error" layout="card" title="Couldn't load candidates" onRetry={() => { void query.refetch(); }} />
      ) : kind === 'empty' ? (
        <PageState
          kind={status === 'pending' && !search && !brandId ? 'clear' : 'empty'}
          layout="card"
          title={status === 'pending' && !search && !brandId ? 'Nothing waiting for review' : 'No candidates match'}
          description={status === 'pending' && !search && !brandId
            ? 'Every auto-fill candidate has been decided.'
            : 'Try another status, brand or search.'}
        />
      ) : (
        groups.map((g) => (
          <Card key={g.brandId}>
            <div className="px-4 py-2 flex items-center justify-between border-b border-[var(--border-base)]">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">{g.name}</h3>
              <span className="text-[11px] text-[var(--text-muted)]">
                {g.items.length.toLocaleString()} {g.items.length === 1 ? 'app' : 'apps'}
              </span>
            </div>
            <ul>
              {g.items.map((c) => (
                <CandidateRow key={c.id} c={c} canDecide={canDecide} onDecide={setTarget} />
              ))}
            </ul>
          </Card>
        ))
      )}

      <ConfirmDialog
        open={target !== null}
        onOpenChange={(o) => { if (!o) setTarget(null); }}
        title={approving
          ? `Approve ${target?.candidate.app_name ?? 'this app'} as official?`
          : `Reject ${target?.candidate.app_name ?? 'this app'}?`}
        description={approving
          ? `This adds the app to ${target?.candidate.brand_name ?? 'the brand'}’s official apps. It also adds the developer id${dev ? ` (${dev})` : ''}, which marks every app from that developer as official for this brand.`
          : 'The app is not added to official apps, and it will never be auto-filled for this brand later.'}
        consequence={approving ? 'Existing listings that match are re-classified as official.' : undefined}
        confirmLabel={approving ? 'Approve and add developer' : 'Reject candidate'}
        tone={approving ? 'primary' : 'danger'}
        onConfirm={confirmDecision}
      />
    </div>
  );
}
