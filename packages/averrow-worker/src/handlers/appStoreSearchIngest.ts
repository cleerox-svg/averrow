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
 *   GET  /api/internal/app-store/due?limit=N   — brands due (id + term only)
 *   POST /api/internal/app-store/ingest        — raw iTunes results per brand
 */

import type { Env } from "../types";
import { verifyAppStoreSearchRequest, type OidcVerifyDeps } from "../lib/github-oidc";
import { readCappedText } from "../lib/capped-body";
import {
  APPSTORE_DUE_DEFAULT_LIMIT,
  APPSTORE_DUE_MAX_LIMIT,
  APPSTORE_INGEST_MAX_BRANDS,
  loadIngestableAppStoreBrands,
  selectDueAppStoreBrands,
  type AppStoreIngestItem,
  type PrefetchedAppStoreSearch,
} from "../scanners/app-store-monitor";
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
    const brands = await selectDueAppStoreBrands(env, nowIso, limit);
    return Response.json({
      success: true,
      data: {
        generated_at: nowIso,
        brands: brands.map((b) => ({ brand_id: b.id, term: b.name })),
      },
    });
  } catch (err) {
    logger.error("app_store_due_error", { error: err instanceof Error ? err.message : String(err) });
    return fail(500, "An internal error occurred");
  }
}

// ─── POST /api/internal/app-store/ingest ──────────────────────────

export interface ParsedIngestResult {
  brand_id: string;
  term: string;
  search: PrefetchedAppStoreSearch;
}

export interface ParsedIngestBody {
  run_id: string;
  results: ParsedIngestResult[];
}

type ParseOutcome = { ok: true; value: ParsedIngestBody } | { ok: false; error: string };

function isBoundedString(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= max;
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
      results.push({
        brand_id: r.brand_id,
        term: r.term,
        search: {
          status: "failed",
          error: typeof r.error === "string" && r.error.length > 0 ? r.error : "search failed (no error text)",
          http_status: httpStatus,
        },
      });
      continue;
    }
    if (r.status !== "ok") return { ok: false, error: `${at}.status must be 'ok' or 'failed'` };
    if (!Array.isArray(r.apps)) return { ok: false, error: `${at}.apps must be an array` };
    if (r.apps.length > APPSTORE_INGEST_MAX_APPS_PER_BRAND) {
      return { ok: false, error: `${at}.apps: at most ${APPSTORE_INGEST_MAX_APPS_PER_BRAND} apps per brand` };
    }
    const apps: ITunesApp[] = [];
    for (const [j, rawApp] of r.apps.entries()) {
      const s = sanitizeITunesRawApp(rawApp);
      if (!s.ok) return { ok: false, error: `${at}.apps[${j}]: ${s.error}` };
      const app = normalizeITunesApp(s.app as ITunesRawApp);
      if (app) apps.push(app);
    }
    results.push({ brand_id: r.brand_id, term: r.term, search: { status: "ok", apps } });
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
    const brands = await loadIngestableAppStoreBrands(env, results.map((r) => r.brand_id), nowIso);
    const byId = new Map(brands.map((b) => [b.id, b]));

    const rejected: Array<{ brand_id: string; reason: string }> = [];
    const items: AppStoreIngestItem[] = [];
    for (const r of results) {
      const brand = byId.get(r.brand_id);
      if (!brand) {
        rejected.push({ brand_id: r.brand_id, reason: "unknown, not monitored, or not due" });
      } else if (brand.name !== r.term) {
        rejected.push({ brand_id: r.brand_id, reason: "term does not match the brand name" });
      } else {
        items.push({ brand, search: r.search });
      }
    }
    // All-or-nothing: the runner only posts brands `due` handed it, so any
    // mismatch is a bug (or a forged batch) — refuse the whole request.
    if (rejected.length > 0) {
      return fail(422, "results include brands that may not be ingested", { rejected: rejected.slice(0, 50) });
    }

    const { executeAgent } = await import("../lib/agentRunner");
    const { appStoreMonitorAgent } = await import("../agents/appStoreMonitor");
    const run = await executeAgent(
      env,
      appStoreMonitorAgent,
      { mode: "ingest", run_id, items },
      "github_actions",
      "api",
    );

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
      data: { agent_run_id: run.runId, status: run.status, ...output },
    });
  } catch (err) {
    logger.error("app_store_ingest_error", { error: err instanceof Error ? err.message : String(err) });
    return fail(500, "An internal error occurred");
  }
}
