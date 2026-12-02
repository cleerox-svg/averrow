/**
 * Off-platform app-store search — the Worker side.
 *
 * Apple rate-limits the iTunes Search API per source IP, and the Worker
 * egresses from Cloudflare IPs shared with many tenants, so the search runs
 * on GitHub Actions (`.github/workflows/app-store-search.yml`,
 * `scripts/app-store-search.mjs`). These two endpoints are the runner's
 * whole interface; both accept ONLY a GitHub Actions OIDC token for that
 * workflow on master (`lib/github-oidc.ts`) — no shared secret, and they are
 * routed ahead of the AVERROW_INTERNAL_SECRET guards in index.ts.
 *
 *   GET  /api/internal/app-store/due?limit=N   — due brands (id + 1-2 server-
 *        derived terms); N counts SEARCHES, not brands
 *   POST /api/internal/app-store/ingest        — raw iTunes results per brand
 *        and term; each term must be one the server derives for that brand
 *        (lib/app-store-search-terms.ts), recomputed here, never trusted
 */

import type { Env } from "../types";
import { verifyAppStoreSearchRequest, type OidcVerifyDeps } from "../lib/github-oidc";
import { readCappedText } from "../lib/capped-body";
import {
  APPSTORE_DUE_DEFAULT_LIMIT,
  APPSTORE_DUE_MAX_LIMIT,
  APPSTORE_INGEST_MAX_BRANDS,
  appStoreIngestTermRejection,
  resolveIngestableAppStoreBrands,
  selectDueAppStoreSearches,
  type AppStoreSearchResultInput,
  type PrefetchedAppStoreSearch,
} from "../scanners/app-store-monitor";
import { MAX_APPSTORE_SEARCH_TERMS } from "../lib/app-store-search-terms";
import { normalizeITunesApp, sanitizeITunesRawApp, type ITunesApp, type ITunesRawApp } from "../feeds/itunes";
import { logger } from "../lib/logger";

export const APPSTORE_INGEST_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const APPSTORE_INGEST_MAX_APPS_PER_BRAND = 60;
const MAX_RUN_ID_CHARS = 100;
const RUN_ID_RE = /^[A-Za-z0-9._:-]+$/;
const MAX_BRAND_ID_CHARS = 64;
const MAX_TERM_CHARS = 200;
const MAX_ERROR_CHARS = 500;

/** Test seam: JWKS fetch / clock injection for the OIDC check. */
export type AppStoreSearchAuthDeps = Omit<OidcVerifyDeps, "kv" | "expected">;

function fail(status: number, error: string, extra: Record<string, unknown> = {}): Response {
  return Response.json({ success: false, error, ...extra }, { status });
}

async function authorize(request: Request, env: Env, deps: AppStoreSearchAuthDeps): Promise<Response | null> {
  const auth = await verifyAppStoreSearchRequest(request, env, deps);
  if (auth.ok) return null;
  logger.warn("app_store_search_auth_denied", { status: auth.status, reason: auth.reason });
  const label = auth.status === 403 ? "Forbidden" : auth.status === 503 ? "Auth unavailable" : "Unauthorized";
  return fail(auth.status, `${label}: ${auth.reason}`);
}

// ─── GET /api/internal/app-store/due ──────────────────────────────

export async function handleAppStoreDue(
  request: Request,
  env: Env,
  deps: AppStoreSearchAuthDeps = {},
): Promise<Response> {
  const denied = await authorize(request, env, deps);
  if (denied) return denied;

  const raw = new URL(request.url).searchParams.get("limit");
  let limit = APPSTORE_DUE_DEFAULT_LIMIT;
  if (raw !== null) {
    if (!/^\d{1,4}$/.test(raw)) return fail(400, "limit must be an integer");
    limit = Number(raw);
    if (limit < 1 || limit > APPSTORE_DUE_MAX_LIMIT) {
      return fail(400, `limit must be between 1 and ${APPSTORE_DUE_MAX_LIMIT}`);
    }
  }

  try {
    const nowIso = new Date().toISOString();
    const due = await selectDueAppStoreSearches(env, nowIso, limit);
    return Response.json({
      success: true,
      data: {
        generated_at: nowIso,
        // `term` (= terms[0]) keeps a runner from before 2026-12-02 working.
        brands: due.map((d) => ({ brand_id: d.brand.id, term: d.terms[0], terms: d.terms })),
        searches: due.reduce((n, d) => n + d.terms.length, 0),
      },
    });
  } catch (err) {
    logger.error("app_store_due_error", { error: err instanceof Error ? err.message : String(err) });
    return fail(500, "An internal error occurred");
  }
}

// ─── POST /api/internal/app-store/ingest ──────────────────────────

export type ParsedIngestResult = AppStoreSearchResultInput;

export interface ParsedIngestBody {
  run_id: string;
  results: ParsedIngestResult[];
}

type ParseOutcome = { ok: true; value: ParsedIngestBody } | { ok: false; error: string };

function isBoundedString(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= max;
}

type OneSearch = { ok: true; term: string; search: PrefetchedAppStoreSearch } | { ok: false; error: string };

/** One `{ term, status, apps | error, http_status }` search of a brand. */
function parseOneSearch(entry: unknown, at: string): OneSearch {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, error: `${at} must be an object` };
  const r = entry as Record<string, unknown>;
  if (!isBoundedString(r.term, MAX_TERM_CHARS)) return { ok: false, error: `${at}.term must be 1-${MAX_TERM_CHARS} chars` };

  let httpStatus: number | null = null;
  if (r.http_status !== undefined && r.http_status !== null) {
    if (typeof r.http_status !== "number" || !Number.isInteger(r.http_status) || r.http_status < 100 || r.http_status > 599) {
      return { ok: false, error: `${at}.http_status must be an HTTP status code` };
    }
    httpStatus = r.http_status;
  }
  if (r.error !== undefined && r.error !== null && (typeof r.error !== "string" || r.error.length > MAX_ERROR_CHARS)) {
    return { ok: false, error: `${at}.error must be a string of at most ${MAX_ERROR_CHARS} chars` };
  }

  if (r.status === "failed") {
    if (Array.isArray(r.apps) && r.apps.length > 0) return { ok: false, error: `${at}: a failed search carries no apps` };
    return {
      ok: true,
      term: r.term,
      search: {
        status: "failed",
        error: typeof r.error === "string" && r.error.length > 0 ? r.error : "search failed (no error text)",
        http_status: httpStatus,
      },
    };
  }
  if (r.status !== "ok") return { ok: false, error: `${at}.status must be 'ok' or 'failed'` };
  if (!Array.isArray(r.apps)) return { ok: false, error: `${at}.apps must be an array` };
  if (r.apps.length > APPSTORE_INGEST_MAX_APPS_PER_BRAND) {
    return { ok: false, error: `${at}.apps: at most ${APPSTORE_INGEST_MAX_APPS_PER_BRAND} apps per search` };
  }
  const apps: ITunesApp[] = [];
  for (const [j, rawApp] of r.apps.entries()) {
    const s = sanitizeITunesRawApp(rawApp);
    if (!s.ok) return { ok: false, error: `${at}.apps[${j}]: ${s.error}` };
    const app = normalizeITunesApp(s.app as ITunesRawApp);
    if (app) apps.push(app);
  }
  return { ok: true, term: r.term, search: { status: "ok", apps } };
}

/**
 * One brand's searches → one result: ok when any term answered (apps
 * de-duplicated by app id, first term first, each tagged in `app_terms`
 * with every term that returned it — live v1 classifies only the bare-name
 * term's apps; a term that failed beside one that answered is kept as
 * `partial_failure`, and every failed term in `failed_terms` — the ingest
 * treats a failed BARE-NAME term as a failed search), failed (first error)
 * only when every term failed.
 */
export function mergeSearches(searches: ReadonlyArray<{ term: string; search: PrefetchedAppStoreSearch }>): PrefetchedAppStoreSearch {
  const ok = searches.filter((s): s is { term: string; search: Extract<PrefetchedAppStoreSearch, { status: "ok" }> } => s.search.status === "ok");
  if (ok.length === 0) return searches[0]!.search;
  const appTerms: Record<string, string[]> = {};
  const apps: ITunesApp[] = [];
  for (const { term, search } of ok) {
    for (const app of search.apps) {
      const tags = appTerms[app.app_id];
      if (tags) {
        if (!tags.includes(term)) tags.push(term);
        continue;
      }
      appTerms[app.app_id] = [term];
      apps.push(app);
    }
  }
  const failedTerms = searches.flatMap((s) =>
    s.search.status === "failed" ? [{ term: s.term, error: s.search.error, http_status: s.search.http_status }] : []);
  const first = failedTerms[0];
  return first
    ? { status: "ok", apps, app_terms: appTerms, partial_failure: { error: first.error, http_status: first.http_status }, failed_terms: failedTerms }
    : { status: "ok", apps, app_terms: appTerms };
}

/**
 * Strict validation of the runner's body. Every cap is a rejection (never a
 * silent truncation) so a broken runner fails loudly. Raw iTunes objects go
 * through `sanitizeITunesRawApp` + `normalizeITunesApp`; non-software rows
 * and rows without an id / name are dropped, as before.
 */
export function parseAppStoreIngestBody(raw: unknown): ParseOutcome {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "body must be an object" };
  const body = raw as Record<string, unknown>;
  if (!isBoundedString(body.run_id, MAX_RUN_ID_CHARS) || !RUN_ID_RE.test(body.run_id)) {
    return { ok: false, error: `run_id must be 1-${MAX_RUN_ID_CHARS} chars of [A-Za-z0-9._:-]` };
  }
  if (!Array.isArray(body.results)) return { ok: false, error: "results must be an array" };
  if (body.results.length > APPSTORE_INGEST_MAX_BRANDS) {
    return { ok: false, error: `at most ${APPSTORE_INGEST_MAX_BRANDS} brands per request` };
  }

  const seen = new Set<string>();
  const results: ParsedIngestResult[] = [];
  for (const [i, entry] of body.results.entries()) {
    const at = `results[${i}]`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, error: `${at} must be an object` };
    const r = entry as Record<string, unknown>;
    if (!isBoundedString(r.brand_id, MAX_BRAND_ID_CHARS)) return { ok: false, error: `${at}.brand_id must be 1-${MAX_BRAND_ID_CHARS} chars` };
    if (seen.has(r.brand_id)) return { ok: false, error: `${at}.brand_id is duplicated` };
    seen.add(r.brand_id);
    // Two shapes: { term, status, apps | error } (one search, the runner
    // before 2026-12-02) or { searches: [{ term, status, apps | error }] }.
    let entries: unknown[];
    if (r.searches !== undefined) {
      if (r.term !== undefined || r.status !== undefined || r.apps !== undefined) {
        return { ok: false, error: `${at}: send either searches or term / status / apps, not both` };
      }
      if (!Array.isArray(r.searches) || r.searches.length < 1 || r.searches.length > MAX_APPSTORE_SEARCH_TERMS) {
        return { ok: false, error: `${at}.searches must hold 1-${MAX_APPSTORE_SEARCH_TERMS} searches` };
      }
      entries = r.searches;
    } else {
      entries = [r];
    }
    const terms: string[] = [];
    const searches: Array<{ term: string; search: PrefetchedAppStoreSearch }> = [];
    for (const [k, rawEntry] of entries.entries()) {
      const where = r.searches !== undefined ? `${at}.searches[${k}]` : at;
      const parsed = parseOneSearch(rawEntry, where);
      if (!parsed.ok) return parsed;
      if (terms.includes(parsed.term)) return { ok: false, error: `${where}.term is duplicated` };
      terms.push(parsed.term);
      searches.push({ term: parsed.term, search: parsed.search });
    }
    results.push({ brand_id: r.brand_id, terms, search: mergeSearches(searches) });
  }
  return { ok: true, value: { run_id: body.run_id, results } };
}

export async function handleAppStoreIngest(
  request: Request,
  env: Env,
  deps: AppStoreSearchAuthDeps = {},
): Promise<Response> {
  const denied = await authorize(request, env, deps);
  if (denied) return denied;

  const declared = Number(request.headers.get("Content-Length") ?? "");
  if (Number.isFinite(declared) && declared > APPSTORE_INGEST_MAX_BODY_BYTES) {
    return fail(413, `body exceeds ${APPSTORE_INGEST_MAX_BODY_BYTES} bytes`);
  }
  const text = await readCappedText(request, APPSTORE_INGEST_MAX_BODY_BYTES);
  if (text === null) return fail(413, `body exceeds ${APPSTORE_INGEST_MAX_BODY_BYTES} bytes`);

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail(400, "body is not valid JSON");
  }
  const parsed = parseAppStoreIngestBody(raw);
  if (!parsed.ok) return fail(400, parsed.error);
  const { run_id, results } = parsed.value;

  try {
    const nowIso = new Date().toISOString();
    const { brands, rejected: refused } = await resolveIngestableAppStoreBrands(env, results.map((r) => r.brand_id), nowIso);
    const byId = new Map(brands.map((b) => [b.id, b]));

    const rejected: Array<{ brand_id: string; reason: string }> = [];
    for (const r of results) {
      const brand = byId.get(r.brand_id);
      if (!brand) {
        rejected.push({ brand_id: r.brand_id, reason: refused.get(r.brand_id) ?? "unknown, not monitored, or not due" });
        continue;
      }
      // Each term must be one the server derives for this brand row.
      const termReason = appStoreIngestTermRejection(brand, r.terms);
      if (termReason) rejected.push({ brand_id: r.brand_id, reason: termReason });
    }
    // Mismatched brands (removed from the watchlist mid-run, no longer due,
    // renamed) are skipped and listed; the rest is processed. Only a batch in
    // which EVERY brand is rejected is refused as a whole (422).
    if (results.length > 0 && rejected.length === results.length) {
      return fail(422, "no brand in the batch may be ingested", { rejected });
    }
    const rejectedIds = new Set(rejected.map((r) => r.brand_id));
    const accepted = results.filter((r) => !rejectedIds.has(r.brand_id));

    // Ids + search results only: the agent re-loads every brand row from D1.
    const { runAppStoreIngestAgent } = await import("../agents/appStoreMonitor");
    const run = await runAppStoreIngestAgent(env, { run_id, results: accepted });

    if (run.status === "circuit_open") {
      return fail(503, `app_store_monitor is paused: ${run.reason ?? "circuit open"}`, { agent_run_id: run.runId });
    }
    if (run.status === "failed" || !run.result) {
      return fail(500, `ingest failed: ${run.error ?? "unknown error"}`, { agent_run_id: run.runId });
    }

    const output = run.result.output;
    if (typeof output.rows_upserted === "number" && output.rows_upserted > 0) {
      const { bumpCacheVersion } = await import("../lib/cache-version");
      await bumpCacheVersion(env, "appstore");
    }

    return Response.json({
      success: true,
      data: { agent_run_id: run.runId, status: run.status, ...output, rejected },
    });
  } catch (err) {
    logger.error("app_store_ingest_error", { error: err instanceof Error ? err.message : String(err) });
    return fail(500, "An internal error occurred");
  }
}
