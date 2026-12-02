#!/usr/bin/env node
/**
 * Off-platform iOS App Store search for the app_store_monitor agent.
 *
 * Runs on GitHub Actions (.github/workflows/app-store-search.yml). Apple
 * rate-limits the iTunes Search API per source IP and the Averrow Worker
 * egresses from Cloudflare IPs shared with many tenants, so the Worker can't
 * search (prod 2026-11-30: 20/20 searches HTTP 429). This script:
 *
 *   1. mints a GitHub Actions OIDC token (audience averrow-app-store-search),
 *   2. GET  /api/internal/app-store/due?limit=N   → [{ brand_id, terms }]
 *      (N counts SEARCHES: the Worker derives 1-2 terms per brand — the
 *      brand name, or sector / domain terms for a brand whose name is an
 *      ordinary word — and stops handing out brands at N searches),
 *   3. searches iTunes for each term, ~3.2 s apart (Apple allows ~20/min),
 *      never more than N searches per run and never part of a brand's terms;
 *      a 429 waits 60 s and retries that search once, then records it failed;
 *      3 rate-limited brands in a row = the runner is rate-limited: stop, and
 *      leave those brands and the rest unreported (still due, no backoff),
 *   4. POST /api/internal/app-store/ingest in chunks of ≤25 brands, each as
 *      { brand_id, searches: [{ term, status, apps | error }] }.
 *
 * The Worker keeps all classification / upsert / alert / schedule logic.
 * Plain Node 22, no dependencies. Exit code is non-zero only when the Worker
 * refuses us (auth / validation / due / ingest errors) — a bad day at Apple
 * is recorded per brand and does not fail the workflow.
 *
 * Env: AVERROW_BASE_URL (default https://averrow.com), APP_STORE_DUE_LIMIT
 * (default 250, max 300), ACTIONS_ID_TOKEN_REQUEST_URL / _TOKEN (set by
 * Actions when the job has `permissions: id-token: write`), GITHUB_RUN_ID /
 * GITHUB_RUN_ATTEMPT.
 */

import { pathToFileURL } from "node:url";

export const OIDC_AUDIENCE = "averrow-app-store-search";
export const ITUNES_SEARCH_URL = "https://itunes.apple.com/search";
export const SEARCH_PACING_MS = 3_200;
export const RATE_LIMIT_WAIT_MS = 60_000;
export const SEARCH_TIMEOUT_MS = 30_000;
export const MAX_WALL_MS = 25 * 60_000;
export const MAX_BRANDS_PER_POST = 25;
/** Well under the Worker's 2 MB body cap. */
export const MAX_POST_BYTES = 1_500_000;
export const TOKEN_MAX_AGE_MS = 4 * 60_000;
/** Searches per run: 250 × 4 runs/day = 1,000 searches/day; ~13.3 min of pacing. */
export const DEFAULT_DUE_LIMIT = 250;
/** The Worker's cap (APPSTORE_DUE_MAX_LIMIT). */
export const MAX_DUE_LIMIT = 300;
/** The Worker's cap on terms per brand (MAX_APPSTORE_SEARCH_TERMS). */
export const MAX_TERMS_PER_BRAND = 2;

// Mirrors packages/averrow-worker/src/feeds/itunes.ts ITUNES_RAW_STRING_CAPS
// and the ingest handler's caps — the Worker REJECTS anything longer, so we
// trim here.
export const STRING_CAPS = {
  bundleId: 300,
  trackName: 500,
  sellerName: 500,
  sellerUrl: 2048,
  trackViewUrl: 2048,
  artworkUrl512: 2048,
  artworkUrl100: 2048,
  artworkUrl60: 2048,
  currency: 16,
  releaseDate: 64,
  currentVersionReleaseDate: 64,
  version: 128,
  description: 1500,
  wrapperType: 64,
  kind: 64,
};
export const MAX_GENRES = 30;
export const GENRE_MAX_CHARS = 100;
export const MAX_APPS_PER_BRAND = 60;
export const MAX_ERROR_CHARS = 500;
const ERROR_BODY_SNIPPET_CHARS = 200;

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/** Same parameters the Worker's in-process search used. */
export function buildSearchUrl(term) {
  const url = new URL(ITUNES_SEARCH_URL);
  url.searchParams.set("term", term);
  url.searchParams.set("media", "software");
  url.searchParams.set("entity", "software,iPadSoftware");
  url.searchParams.set("country", "US");
  url.searchParams.set("limit", "50");
  return url.toString();
}

/** Keep only the fields the Worker reads, trimmed to its caps. */
export function projectApp(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const [field, cap] of Object.entries(STRING_CAPS)) {
    if (typeof raw[field] === "string") out[field] = raw[field].slice(0, cap);
  }
  for (const field of ["trackId", "artistId"]) {
    if (Number.isSafeInteger(raw[field]) && raw[field] > 0) out[field] = raw[field];
  }
  for (const field of ["price", "averageUserRating", "userRatingCount"]) {
    if (typeof raw[field] === "number" && Number.isFinite(raw[field]) && raw[field] >= 0) out[field] = raw[field];
  }
  if (Array.isArray(raw.genres)) {
    out.genres = raw.genres
      .filter((g) => typeof g === "string")
      .slice(0, MAX_GENRES)
      .map((g) => g.slice(0, GENRE_MAX_CHARS));
  }
  return out;
}

async function httpFailure(res) {
  let snippet = "";
  try {
    snippet = (await res.text()).replace(/\s+/g, " ").trim().slice(0, ERROR_BODY_SNIPPET_CHARS);
  } catch {
    // status line alone still identifies the failure
  }
  const msg = `iTunes search failed: ${res.status} ${res.statusText}`.trimEnd() + (snippet ? ` — ${snippet}` : "");
  return { status: "failed", http_status: res.status, error: msg.slice(0, MAX_ERROR_CHARS) };
}

/** One iTunes request → ok / failed (never throws). */
export async function searchOnce(term, { fetchImpl = fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(buildSearchUrl(term), {
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    return { status: "failed", error: String(err instanceof Error ? err.message : err).slice(0, MAX_ERROR_CHARS) };
  }
  if (!res.ok) return httpFailure(res);
  try {
    const data = await res.json();
    const results = Array.isArray(data?.results) ? data.results : [];
    const apps = results.map(projectApp).filter((a) => a !== null).slice(0, MAX_APPS_PER_BRAND);
    return { status: "ok", apps };
  } catch (err) {
    return { status: "failed", error: `iTunes search: bad JSON (${String(err instanceof Error ? err.message : err)})`.slice(0, MAX_ERROR_CHARS) };
  }
}

/**
 * searchOnce, plus one retry after RATE_LIMIT_WAIT_MS on a 429. `onRequest`
 * fires at each request start (incl. the retry) so pacing is measured from
 * the LAST request, i.e. from the end of the 60 s wait.
 */
export async function searchBrand(term, { fetchImpl = fetch, sleep = sleepReal, onRequest = () => {} } = {}) {
  onRequest();
  const first = await searchOnce(term, { fetchImpl });
  if (first.status === "failed" && first.http_status === 429) {
    await sleep(RATE_LIMIT_WAIT_MS);
    onRequest();
    return searchOnce(term, { fetchImpl });
  }
  return first;
}

/**
 * Consecutive rate-limited brands that mean the RUNNER is rate-limited. A
 * brand counts only when EVERY term ended in a post-retry 429: a brand where
 * one term answered is reported (the Worker writes what it found and retries
 * the brand at the next run).
 */
export const RATE_LIMIT_STREAK_STOP = 3;

const isRateLimited = (r) => r.searches.length > 0 && r.searches.every((s) => s.status === "failed" && s.http_status === 429);

/** A due entry's terms: `terms` (Worker since 2026-12-02) or the single `term`; deduplicated, ≤ MAX_TERMS_PER_BRAND. */
export function termsOf(entry) {
  const raw = Array.isArray(entry?.terms) ? entry.terms : [entry?.term];
  return [...new Set(raw.filter((t) => typeof t === "string" && t.length > 0))].slice(0, MAX_TERMS_PER_BRAND);
}

/**
 * Search each due brand's terms in order, ~SEARCH_PACING_MS between request
 * starts, stopping (leaving the rest unsearched, still due) once the wall
 * budget or `maxSearches` is spent — a brand is searched whole or not at all.
 * After RATE_LIMIT_STREAK_STOP consecutive rate-limited brands the runner
 * itself is rate-limited: stop, and do NOT report the streak's brands — they
 * stay due with no backoff count (a single rate-limited brand between
 * successes is still reported). `onResult` is awaited per reported brand
 * with { brand_id, searches: [{ term, status, apps | error, http_status }] }.
 */
export async function runSearches(due, {
  fetchImpl = fetch,
  sleep = sleepReal,
  now = Date.now,
  startedAt = now(),
  maxWallMs = MAX_WALL_MS,
  maxSearches = Number.POSITIVE_INFINITY,
  pacingMs = SEARCH_PACING_MS,
  onResult = async () => {},
} = {}) {
  let searched = 0;
  let brandsSearched = 0;
  let lastStart = null;
  let streak = [];
  let rateLimited = false;
  let budgetStop = false;
  outer: for (const entry of due) {
    const terms = termsOf(entry);
    if (terms.length === 0) continue;
    if (searched + terms.length > maxSearches) {
      budgetStop = true;
      break;
    }
    const searches = [];
    for (const term of terms) {
      if (lastStart !== null) {
        const wait = pacingMs - (now() - lastStart);
        if (wait > 0) await sleep(wait);
      }
      // Never START a brand past the budget (checked after the pacing wait);
      // a brand already started finishes its terms.
      if (searches.length === 0 && now() - startedAt >= maxWallMs) break outer;
      const r = await searchBrand(term, { fetchImpl, sleep, onRequest: () => { lastStart = now(); } });
      searched++;
      searches.push({ term, ...r });
    }
    brandsSearched++;
    const result = { brand_id: entry.brand_id, searches };
    if (isRateLimited(result)) {
      streak.push(result);
      if (streak.length >= RATE_LIMIT_STREAK_STOP) {
        rateLimited = true;
        break;
      }
      continue;
    }
    for (const held of streak) await onResult(held);
    streak = [];
    await onResult(result);
  }
  // A short streak at the end (budget / list exhausted) is reported normally.
  if (!rateLimited) for (const held of streak) await onResult(held);
  return {
    searched,
    brands_searched: brandsSearched,
    stopped_early: brandsSearched < due.length,
    search_budget_hit: budgetStop,
    rate_limited: rateLimited,
    unreported: rateLimited ? streak.length : 0,
  };
}

/** Split results into POST bodies of ≤maxBrands brands and ≤maxBytes JSON. */
export function chunkResults(results, { maxBrands = MAX_BRANDS_PER_POST, maxBytes = MAX_POST_BYTES } = {}) {
  const chunks = [];
  let cur = [];
  let bytes = 0;
  for (const r of results) {
    const size = Buffer.byteLength(JSON.stringify(r)) + 1;
    if (cur.length > 0 && (cur.length >= maxBrands || bytes + size > maxBytes)) {
      chunks.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(r);
    bytes += size;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/** OIDC token provider that re-mints once the token is TOKEN_MAX_AGE_MS old. */
export function makeTokenProvider({ env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  let token = null;
  let mintedAt = 0;
  return async function getToken() {
    if (token && now() - mintedAt < TOKEN_MAX_AGE_MS) return token;
    const reqUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const reqToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    if (!reqUrl || !reqToken) {
      throw new Error("ACTIONS_ID_TOKEN_REQUEST_URL / _TOKEN missing — the job needs `permissions: id-token: write`");
    }
    const url = new URL(reqUrl);
    url.searchParams.set("audience", OIDC_AUDIENCE);
    const res = await fetchImpl(url.toString(), { headers: { Authorization: `bearer ${reqToken}` } });
    if (!res.ok) throw new Error(`OIDC token request failed: ${res.status}`);
    const body = await res.json();
    if (typeof body?.value !== "string" || body.value.length === 0) throw new Error("OIDC token response has no value");
    token = body.value;
    mintedAt = now();
    return token;
  };
}

/**
 * Read a Worker response once: the parsed JSON (null when the body isn't
 * JSON) plus the raw text, so a refusal that never reached the Worker
 * (a Cloudflare edge block answers with an HTML page) can be described.
 */
async function workerJson(res) {
  let raw = "";
  try {
    raw = await res.text();
  } catch {
    return { body: null, raw: "" };
  }
  try {
    return { body: JSON.parse(raw), raw };
  } catch {
    return { body: null, raw };
  }
}

/** Response headers that say who refused a request (Cloudflare edge vs the Worker). */
const DIAG_HEADERS = ["cf-mitigated", "cf-ray", "server", "content-type", "cf-cache-status"];

/**
 * One-line description of a refused Worker response: the Worker's own error
 * when it answered in JSON, otherwise the identifying headers and the start
 * of the body. Never includes request headers, so the OIDC token is never logged.
 */
export function describeRefusal(res, { body, raw }) {
  if (body && typeof body.error === "string") return body.error;
  const headers = DIAG_HEADERS
    .map((h) => {
      const v = res.headers?.get?.(h);
      return v ? `${h}=${v}` : null;
    })
    .filter(Boolean)
    .join(" ");
  const snippet = raw.replace(/\s+/g, " ").trim().slice(0, 300);
  return `not a Worker reply [${headers || "no diagnostic headers"}] body: ${snippet || "(empty)"}`;
}

export async function main({ env = process.env, fetchImpl = fetch, sleep = sleepReal, now = Date.now, log = console.log } = {}) {
  const startedAt = now();
  const base = (env.AVERROW_BASE_URL || "https://averrow.com").replace(/\/+$/, "");
  const limit = Math.max(1, Math.min(MAX_DUE_LIMIT, Number.parseInt(env.APP_STORE_DUE_LIMIT || String(DEFAULT_DUE_LIMIT), 10) || DEFAULT_DUE_LIMIT));
  const runId = `${env.GITHUB_RUN_ID || "local"}.${env.GITHUB_RUN_ATTEMPT || "1"}`;
  const getToken = makeTokenProvider({ env, fetchImpl, now });
  const rejections = [];

  const dueRes = await fetchImpl(`${base}/api/internal/app-store/due?limit=${limit}`, {
    headers: { Authorization: `Bearer ${await getToken()}`, Accept: "application/json" },
  });
  const dueRead = await workerJson(dueRes);
  const dueBody = dueRead.body;
  if (!dueRes.ok || !dueBody?.success || !Array.isArray(dueBody?.data?.brands)) {
    log(`due request refused: HTTP ${dueRes.status} ${describeRefusal(dueRes, dueRead)}`);
    return 1;
  }
  const due = dueBody.data.brands;
  const plannedSearches = due.reduce((n, d) => n + termsOf(d).length, 0);
  log(`${due.length} brands due, ${plannedSearches} searches (limit ${limit} searches)`);

  let posted = 0;
  const post = async (results) => {
    for (const chunk of chunkResults(results)) {
      let res;
      try {
        res = await fetchImpl(`${base}/api/internal/app-store/ingest`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${await getToken()}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ run_id: runId, results: chunk }),
        });
      } catch (err) {
        rejections.push(`ingest network error: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      const read = await workerJson(res);
      const body = read.body;
      if (!res.ok || !body?.success) {
        rejections.push(`ingest HTTP ${res.status}: ${describeRefusal(res, read)}`);
        continue;
      }
      const d = body.data ?? {};
      const rej = Array.isArray(d.rejected) ? d.rejected : [];
      posted += chunk.length - rej.length;
      for (const x of rej) log(`skipped by the Worker: ${x.brand_id} (${x.reason})`);
      log(`ingested ${chunk.length} brands: run ${d.agent_run_id} ${d.status}, scanned ${d.brands_processed ?? "?"}, failed ${d.searches_failed ?? "?"}, listings ${d.rows_upserted ?? "?"}, alerts ${d.alerts_created ?? "?"}`);
    }
  };

  if (due.length === 0) {
    // Heartbeat: an empty ingest tells the Worker's health check the runner
    // is alive even when nothing is due.
    let res;
    try {
      res = await fetchImpl(`${base}/api/internal/app-store/ingest`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await getToken()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ run_id: runId, results: [] }),
      });
      if (!res.ok) rejections.push(`heartbeat HTTP ${res.status}`);
    } catch (err) {
      rejections.push(`heartbeat network error: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    let buffer = [];
    let failed = 0;
    const { searched, brands_searched, stopped_early, rate_limited, unreported } = await runSearches(due, {
      fetchImpl, sleep, now, startedAt, maxSearches: limit,
      onResult: async (r) => {
        if (r.searches.every((s) => s.status === "failed")) failed++;
        buffer.push(r);
        if (buffer.length >= MAX_BRANDS_PER_POST) {
          const out = buffer;
          buffer = [];
          await post(out);
        }
      },
    });
    if (buffer.length > 0) await post(buffer);
    const stopNote = rate_limited
      ? `, stopped: runner rate-limited (${unreported} rate-limited brands not reported)`
      : stopped_early ? ", stopped at the wall-time budget" : "";
    log(`searched ${brands_searched}/${due.length} brands, ${searched} searches (${failed} failed brands reported${stopNote}); posted ${posted}`);
  }

  for (const r of rejections) log(`REJECTED ${r}`);
  return rejections.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => { process.exitCode = code; },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
