// Averrow — Official apps review (Coverage workspace tab)
// Staff review of App Store apps the auto-fill could not confirm as official.
// Approve adds the app (and its developer id) to the brand's official_apps;
// reject records the decision so the app is never auto-filled later.
// The server is the authority: 403 / 409 are surfaced, not pre-empted.

import { useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Badge, Button, Card, FilterBar, PageState, StatGrid, StatTile, pageStateKind } from '@/design-system/components';
import { ConfirmDialog, Select } from '@averrow/shared/ui';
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

// The kit's inline Select sizes to its longest option; on a phone it must fill the
// card instead (stacked under the search) and truncate long labels.
const SELECT_WRAP = 'min-w-0 max-w-full sm:w-auto [&>.ds-select-wrap]:block [&>.ds-select-wrap]:w-full [&>.ds-select-wrap]:min-w-0 sm:[&>.ds-select-wrap]:inline-block sm:[&>.ds-select-wrap]:w-auto';
const SELECT_CLS = 'w-full min-w-0 max-w-full truncate sm:w-auto sm:min-w-[148px] sm:max-w-[16rem] text-left [text-align-last:left]';

interface Decision { candidate: OfficialCandidate; decision: 'approve' | 'reject' }

/** The name shown for an app everywhere (row, buttons, dialog). */
function appLabel(c: OfficialCandidate): string {
  return c.app_name ?? c.bundle_id ?? c.app_id;
}

function CandidateRow({ c, canDecide, onDecide }: {
  c: OfficialCandidate;
  canDecide: boolean;
  onDecide: (d: Decision) => void;
}) {
  const url = listingUrl(c.platform, c.app_id, c.evidence, c.app_url);
  const host = sellerHost(c.evidence);
  const facts = summarizeEvidence(c.evidence);
  const name = appLabel(c);
  return (
    <li
      data-candidate-id={c.id}
      className="px-4 py-3 flex flex-col gap-2 md:flex-row md:items-start md:gap-4 border-b border-[var(--border-base)] last:border-b-0"
    >
      <div className="flex-1 min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-type-body font-semibold text-[var(--text-primary)] break-words">{name}</span>
          {c.status !== 'pending' && <Badge font="sans" variant={STATUS_VARIANT[c.status]}>{STATUS_LABELS[c.status]}</Badge>}
        </div>
        <div className="text-type-small text-[var(--text-secondary)]">
          Developer: <span className="text-[var(--text-primary)]">{c.developer_name ?? 'Unknown'}</span>
          {' · '}Seller site: <span className="font-mono text-[var(--text-primary)] break-all">{host ?? 'none recorded'}</span>
        </div>
        <div className="text-type-small text-[var(--text-secondary)]">
          Reason: <span className="text-[var(--text-primary)]">{reasonLabel(c.reason)}</span>
        </div>
        {facts.length > 0 && (
          <ul className="flex flex-wrap gap-1.5 pt-1" aria-label="Evidence">
            {facts.map((f) => (
              <li key={f.key}><Badge font="sans" variant={TONE_VARIANT[f.tone]}>{f.label}</Badge></li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-type-small text-[var(--text-muted)]">
          {url ? (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-[44px] items-center text-[var(--primary-text)] underline underline-offset-2 md:min-h-0"
            >
              View App Store listing<span className="sr-only"> (opens in a new tab)</span>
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
            aria-label={`Reject ${name}`}
            onClick={() => onDecide({ candidate: c, decision: 'reject' })}
          >
            Reject
          </Button>
          <Button
            size="sm"
            disabled={!canDecide}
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
  const roleCanDecide = canDecideOfficialCandidates(user?.role);
  const [params] = useSearchParams();
  const [status, setStatus] = useState<StatusFilter>('pending');
  const [brandId, setBrandId] = useState(params.get('brand_id') ?? '');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortMode>('brand');
  const [target, setTarget] = useState<Decision | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // Where focus goes when the confirm dialog closes after a successful decision.
  const focusAfterClose = useRef<{ row?: string; group?: string } | null>(null);
  // Brand names seen so far, so a brand with no rows in this status keeps its label.
  const knownBrands = useRef(new Map<string, string>());

  // `query` is the list shown (server-filtered by brand); `all` is the same status
  // across every brand, used for the brand options and the stat tiles. With no
  // brand chosen they are the same cached query.
  const query = useOfficialCandidates(status, brandId);
  const all = useOfficialCandidates(status, '');
  const decide = useDecideOfficialCandidate();

  const rows = useMemo(() => query.data?.rows ?? [], [query.data]);
  const allRows = useMemo(() => all.data?.rows ?? [], [all.data]);
  for (const r of allRows) knownBrands.current.set(r.brand_id, r.brand_name ?? r.brand_id);
  for (const r of rows) knownBrands.current.set(r.brand_id, r.brand_name ?? r.brand_id);

  // Brands that have rows in this status (the Brands tile counts these only).
  const brandsWithRows = useMemo(() => new Set(allRows.map((r) => r.brand_id)).size, [allRows]);

  const brandOptions = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of allRows) m.set(r.brand_id, r.brand_name ?? r.brand_id);
    // A ?brand_id= deep link to a brand with no rows in this status stays selectable.
    if (brandId && !m.has(brandId)) m.set(brandId, knownBrands.current.get(brandId) ?? brandId);
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [allRows, brandId]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (!q) return true;
      return [r.brand_name, r.app_name, r.developer_name, r.bundle_id]
        .some((v) => (v ?? '').toLowerCase().includes(q));
    });
  }, [rows, search]);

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
    // A brand/status switch holds the previous rows as placeholder: an empty result
    // then is not an answer yet, so keep showing loading.
    isLoading: query.isLoading || (query.isPlaceholderData && filtered.length === 0),
    isError: query.isError && !query.data,
    isEmpty: filtered.length === 0,
  });

  /** Next row in the same brand group, else that group's heading, else the next group's. */
  function planFocus(c: OfficialCandidate) {
    const gi = groups.findIndex((g) => g.brandId === c.brand_id);
    const g = groups[gi];
    if (!g) return null;
    const ri = g.items.findIndex((x) => x.id === c.id);
    const next = g.items[ri + 1];
    if (next) return { row: next.id };
    if (g.items.length > 1) return { group: g.brandId };
    const ng = groups[gi + 1] ?? groups[gi - 1];
    return ng ? { group: ng.brandId } : null;
  }

  function placeFocus(e: Event) {
    const plan = focusAfterClose.current;
    focusAfterClose.current = null;
    if (!plan) return; // cancelled: let the dialog restore focus to the opener
    e.preventDefault();
    setTimeout(() => {
      const root = rootRef.current;
      if (!root) return;
      let el: HTMLElement | null = null;
      if (plan.row) {
        el = root.querySelector<HTMLElement>(`[data-candidate-id="${CSS.escape(plan.row)}"] button:not([disabled])`);
      }
      if (!el && plan.group) {
        el = root.querySelector<HTMLElement>(`[data-brand-heading="${CSS.escape(plan.group)}"]`);
      }
      (el ?? root).focus();
    }, 0);
  }

  async function confirmDecision() {
    if (!target) return;
    const { candidate, decision } = target;
    const plan = planFocus(candidate);
    try {
      const res = await decide.mutateAsync({ id: candidate.id, brandId: candidate.brand_id, decision });
      const added = res?.official_apps_added ?? 0;
      focusAfterClose.current = plan ?? {};
      showToast(
        decision === 'approve'
          ? (added > 0 ? 'Approved. Added to the official apps list.' : 'Approved. It was already on the official apps list.')
          : 'Rejected. It will not be auto-filled later.',
        'success',
      );
    } catch (err) {
      const code = err instanceof CandidateDecisionError ? err.status : 0;
      if (code === 409 && err instanceof CandidateDecisionError && err.code === 'merge_conflict') {
        // Nothing was saved and the candidate is still pending: keep the dialog open.
        throw new Error('Couldn\u2019t save \u2014 the brand\u2019s official list changed at the same time. Try again.');
      }
      if (code === 409) {
        // Already decided elsewhere: nothing to retry, the list has been refreshed.
        focusAfterClose.current = plan ?? {};
        showToast('Someone already decided this candidate. The list was refreshed.', 'info');
        return;
      }
      if (code === 403) {
        throw new Error('You don’t have permission to decide this brand’s candidates. Only admins, or analysts on a monitored brand, can.');
      }
      throw new Error(err instanceof Error && err.message ? err.message : 'Couldn’t save that decision. Try again.');
    }
  }

  // Rows from a previous query (brand just changed) must not carry live buttons.
  const canDecide = roleCanDecide && !query.isPlaceholderData;
  const approving = target?.decision === 'approve';
  const dev = target?.candidate.developer_name;
  const targetName = target ? appLabel(target.candidate) : 'this app';
  const filtersActive = status === 'pending' && !search && !brandId;

  return (
    <div ref={rootRef} tabIndex={-1} className="space-y-4 outline-none">
      {all.data && status === 'pending' && (
        <StatGrid>
          <StatTile label="Pending review" value={all.data.total.toLocaleString()} accent="var(--blue)" />
          {!all.data.truncated && (
            <StatTile label="Brands" value={brandsWithRows.toLocaleString()} accent="var(--blue)" />
          )}
        </StatGrid>
      )}

      <FilterBar
        size="md"
        searchDivider={false}
        filterLabel="Status"
        filters={[
          ...CANDIDATE_STATUSES.map((s) => ({ value: s as StatusFilter, label: STATUS_LABELS[s] })),
          { value: '' as StatusFilter, label: 'All' },
        ]}
        active={status}
        onChange={setStatus}
        search={{ value: search, onChange: setSearch, placeholder: 'Search brand, app or developer', label: 'Search candidates' }}
      >
        <div className="grid min-w-0 max-w-full grid-cols-1 gap-2 sm:flex sm:flex-wrap sm:items-center">
          <div className={SELECT_WRAP}>
            <Select
              variant="inline"
              className={SELECT_CLS}
              aria-label="Filter by brand"
              value={brandId}
              onChange={(e) => setBrandId(e.target.value)}
            >
              <option value="">All brands</option>
              {brandOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </Select>
          </div>
          <div className={SELECT_WRAP}>
            <Select
              variant="inline"
              className={SELECT_CLS}
              aria-label="Sort brands"
              value={sort}
              onChange={(e) => setSort(e.target.value as SortMode)}
            >
              <option value="brand">Brand A to Z</option>
              <option value="count">Most candidates</option>
            </Select>
          </div>
        </div>
      </FilterBar>

      {!roleCanDecide && (
        <PageState kind="locked" layout="inline" title="Read-only access" description="Your role can review candidates but not approve or reject them." />
      )}
      {query.isError && query.data && (
        <PageState kind="error" layout="inline" title="Couldn't refresh candidates" description="Showing the last loaded data." onRetry={() => { void query.refetch(); }} />
      )}
      {query.data?.truncated && (
        <p role="status" className="m-0 text-type-small text-[var(--text-secondary)]">
          Showing the first {query.data.rows.length.toLocaleString()} of {query.data.total.toLocaleString()} candidates. Filter by status or brand to see the rest.
        </p>
      )}

      {kind === 'loading' ? (
        <PageState kind="loading" layout="card" title="Loading candidates…" />
      ) : kind === 'error' ? (
        <PageState kind="error" layout="card" title="Couldn't load candidates" onRetry={() => { void query.refetch(); }} />
      ) : kind === 'empty' ? (
        <PageState
          kind={filtersActive ? 'clear' : 'empty'}
          layout="card"
          title={filtersActive ? 'Nothing waiting for review' : 'No candidates match'}
          description={filtersActive
            ? 'Every auto-fill candidate has been decided.'
            : brandId
              ? `No candidates for ${brandOptions.find(([id]) => id === brandId)?.[1] ?? brandId} with these filters.`
              : 'Try another status or search.'}
          action={brandId ? { label: 'Clear brand filter', onClick: () => setBrandId(''), variant: 'secondary' } : undefined}
        />
      ) : (
        groups.map((g) => (
          <Card key={g.brandId} padding="none">
            <div className="px-4 py-2 flex items-center justify-between border-b border-[var(--border-base)]">
              <h3
                tabIndex={-1}
                data-brand-heading={g.brandId}
                className="m-0 text-type-body font-semibold text-[var(--text-primary)] outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
              >
                {g.name}
              </h3>
              <span className="text-type-small text-[var(--text-muted)]">
                {g.items.length.toLocaleString()} {g.items.length === 1 ? 'app' : 'apps'}
              </span>
            </div>
            <ul className="m-0 list-none p-0">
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
        onCloseAutoFocus={placeFocus}
        title={approving ? `Approve ${targetName} as official?` : `Reject ${targetName}?`}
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
