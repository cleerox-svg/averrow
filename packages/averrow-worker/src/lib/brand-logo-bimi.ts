/**
 * Brand logos from BIMI (owner decision 2026-11-30).
 *
 * The old logo source (Clearbit's logo API, lib/brand-enricher.ts) was shut
 * down, so every monitored / customer brand had `brands.logo_url` NULL. A
 * brand that publishes a BIMI record (`default._bimi.<domain>` TXT,
 * `v=BIMI1; l=<https svg>; a=<VMC>`) has a logo it explicitly publishes for
 * public display, so we use that one:
 *
 *   1. resolve   — DoH TXT lookup of `default._bimi.<canonical_domain>`,
 *                  exactly one `v=BIMI1` record, an https `l=` URL;
 *   2. fetch     — through the page-fetch SSRF controls
 *                  (`assertResolvedHostSafe`: static host block-list + every
 *                  DoH-resolved IP checked; manual redirects, each hop
 *                  re-validated and https-only), 5 s per hop, 64 KB cap,
 *                  `image/svg+xml` only;
 *   3. validate  — `validateBimiSvg` rejects scripts, event handlers,
 *                  foreignObject / iframe / embed / object / image / a /
 *                  animation elements, DOCTYPE / ENTITY, any href that is not
 *                  a same-document `#fragment`, javascript: / data: URLs and
 *                  CSS `@import` / external `url(...)`;
 *   4. store     — the SVG text in KV (`env.CACHE`, `brand_logo:svg:<id>`,
 *                  no TTL), served by OUR route (handlers/brandLogo.ts,
 *                  `GET /api/brand-logo/<id>.svg?v=<hash8>`), so the site CSP
 *                  img-src never has to widen to the brand's CDN.
 *
 * `brands.logo_url` is only ever written when it is NULL or already one of
 * our `/api/brand-logo/` paths — a hand-set logo (PATCH /api/brands/:id) is
 * never overwritten or cleared. `brands.logo_hash` is NOT written: it is a
 * perceptual hash consumed by the trademark monitor (trademark_assets.phash),
 * and a SHA-256 there would seed bogus phash assets. The content hash lives in
 * the KV metadata and the `?v=` version of the URL.
 *
 * Re-check cadence: each processed brand gets `brand_logo:checked:<id>`
 * (30 days; 1 day after a transient failure), so the backfill endpoint and
 * the daily refresh skip brands checked recently.
 */

import { assertResolvedHostSafe, defaultResolve, type FetchDeps } from "./page-fetch";
import { MONITORED_BRAND_PREDICATE_SQL } from "./monitored-brands";
import { store } from "./db-registry";
import type { Env } from "../types";

// ── Constants ──────────────────────────────────────────────────────
export const BRAND_LOGO_PATH_PREFIX = "/api/brand-logo/";
export const BIMI_SVG_MAX_BYTES = 64 * 1024;
export const BIMI_FETCH_TIMEOUT_MS = 5_000;
export const BIMI_MAX_REDIRECTS = 2;
export const BRAND_LOGO_CHECK_TTL_S = 30 * 86_400;
export const BRAND_LOGO_TRANSIENT_TTL_S = 86_400;
/** Backfill endpoint page-size bounds. */
export const BRAND_LOGO_BACKFILL_MAX_LIMIT = 50;
export const BRAND_LOGO_BACKFILL_DEFAULT_LIMIT = 20;
/** Brands processed concurrently (each is ≤ ~5 subrequests). */
export const BRAND_LOGO_CONCURRENCY = 4;
/** Wall-clock budget of one backfill call / one daily refresh run. */
export const BRAND_LOGO_BACKFILL_BUDGET_MS = 25_000;
export const BRAND_LOGO_DAILY_BUDGET_MS = 90_000;
/** Brands examined per daily refresh — ~1,867 tier brands / 64 ≈ one pass a month. */
export const BRAND_LOGO_DAILY_PAGE = 64;

export const brandLogoSvgKey = (brandId: string): string => `brand_logo:svg:${brandId}`;
export const brandLogoCheckedKey = (brandId: string): string => `brand_logo:checked:${brandId}`;
export const BRAND_LOGO_REFRESH_CURSOR_KEY = "brand_logo:refresh_cursor";

/** Our own serving path for a brand's stored logo, versioned by content hash. */
export function brandLogoPath(brandId: string, hash: string): string {
  return `${BRAND_LOGO_PATH_PREFIX}${encodeURIComponent(brandId)}.svg?v=${hash.slice(0, 8)}`;
}

/** True when a logo_url was written by this module (safe to replace / clear). */
export function isOwnBrandLogoUrl(url: string | null | undefined): boolean {
  return typeof url === "string" && url.startsWith(BRAND_LOGO_PATH_PREFIX);
}

export interface BrandLogoMeta {
  hash: string;
  source_url: string;
  fetched_at: string;
}

// ── BIMI TXT parsing ───────────────────────────────────────────────

/**
 * Join a DoH TXT `data` value. DoH returns each character-string quoted
 * (`"v=BIMI1; l=htt" "ps://…"`); a long record is split into several. An
 * unquoted value is taken as-is.
 */
export function joinTxtData(data: string): string {
  const parts = [...data.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1"));
  return parts.length > 0 ? parts.join("") : data;
}

export interface BimiRecord {
  /** `l=` value, trimmed; '' when the tag is present but empty, null when absent. */
  logo: string | null;
  /** `a=` (VMC / authority evidence) value, or null. */
  authority: string | null;
}

/**
 * Parse one TXT string as a BIMI assertion record. Returns null unless the
 * record STARTS with `v=BIMI1` (case-insensitive tag, per the BIMI draft —
 * this also drops wildcard TXT answers such as an SPF record served for
 * every name).
 */
export function parseBimiRecord(txt: string): BimiRecord | null {
  const tags = txt.split(";").map((t) => t.trim()).filter((t) => t.length > 0);
  const first = tags[0];
  if (!first) return null;
  const eq = first.indexOf("=");
  if (eq < 0) return null;
  if (first.slice(0, eq).trim().toLowerCase() !== "v" || first.slice(eq + 1).trim() !== "BIMI1") return null;
  const out: BimiRecord = { logo: null, authority: null };
  for (const tag of tags.slice(1)) {
    const i = tag.indexOf("=");
    if (i < 0) continue;
    const k = tag.slice(0, i).trim().toLowerCase();
    const v = tag.slice(i + 1).trim();
    if (k === "l" && out.logo === null) out.logo = v;
    else if (k === "a" && out.authority === null) out.authority = v;
  }
  return out;
}

/** The `l=` URL when it is a usable https URL with no credentials, else null. */
export function bimiLogoUrl(record: BimiRecord): URL | null {
  if (!record.logo) return null;
  // The draft allows a comma-separated list; only the first is used.
  const first = record.logo.split(",")[0]!.trim();
  let u: URL;
  try {
    u = new URL(first);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  return u;
}

// ── SVG validation ─────────────────────────────────────────────────

export type SvgValidation = { ok: true } | { ok: false; reason: string };

const FORBIDDEN_ELEMENTS =
  /<\s*(script|foreignobject|iframe|embed|object|image|a|animate|animatemotion|animatetransform|animatecolor|set|handler|listener|feimage)\b/i;

/**
 * Validate a BIMI SVG (SVG Tiny PS) for storage and same-origin serving.
 * Rejection-only (no rewriting): anything that could script, navigate or
 * load an external resource is refused and the brand simply gets no logo.
 */
export function validateBimiSvg(svg: string, byteLength: number): SvgValidation {
  if (byteLength > BIMI_SVG_MAX_BYTES) return { ok: false, reason: "oversize" };
  // Drop the XML declaration and comments before looking for the root.
  const body = svg.replace(/^﻿/, "").replace(/<\?xml[\s\S]*?\?>/i, "").replace(/<!--[\s\S]*?-->/g, "").trim();
  if (!/^<svg[\s>]/i.test(body)) return { ok: false, reason: "root_not_svg" };
  if (!/<\/svg\s*>\s*$/i.test(body)) return { ok: false, reason: "unterminated_svg" };
  if (/<!\s*(doctype|entity)/i.test(svg)) return { ok: false, reason: "doctype_or_entity" };
  // A namespace-prefixed element (`<svg:script>`, `<x:foreignObject>`) would
  // slip past the element names below; BIMI SVGs never need one.
  if (/<\s*[a-z_][\w.-]*:/i.test(svg)) return { ok: false, reason: "prefixed_element" };
  const el = FORBIDDEN_ELEMENTS.exec(svg);
  if (el) return { ok: false, reason: `forbidden_element:${el[1]!.toLowerCase()}` };
  if (/[\s"'/]on[a-z]+\s*=/i.test(svg)) return { ok: false, reason: "event_handler_attribute" };
  for (const m of svg.matchAll(/[\s"'](?:[a-z]+:)?href\s*=\s*(["'])([\s\S]*?)\1/gi)) {
    if (!m[2]!.trim().startsWith("#")) return { ok: false, reason: "external_href" };
  }
  if (/[\s"'](?:[a-z]+:)?href\s*=\s*[^"'\s]/i.test(svg)) return { ok: false, reason: "unquoted_href" };
  if (/javascript\s*:/i.test(svg)) return { ok: false, reason: "javascript_url" };
  if (/\bdata\s*:/i.test(svg)) return { ok: false, reason: "data_url" };
  if (/@import/i.test(svg)) return { ok: false, reason: "css_import" };
  for (const m of svg.matchAll(/url\(\s*(["']?)\s*([^)"'\s]*)/gi)) {
    if (!m[2]!.startsWith("#")) return { ok: false, reason: "external_css_url" };
  }
  return { ok: true };
}

// ── Resolution (DNS → fetch → validate) ────────────────────────────

export type BimiLogoOutcome =
  | { kind: "logo"; svg: string; hash: string; sourceUrl: string }
  /** No usable logo: clear a logo we stored earlier. */
  | { kind: "none"; reason: string }
  /** Could not tell (network / DNS / 5xx): keep whatever is stored, retry tomorrow. */
  | { kind: "transient"; reason: string };

const DOMAIN_RE = /^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

interface DohTxtJson {
  Status: number;
  Answer?: Array<{ type: number; data: string }>;
}

async function lookupBimiTxt(
  domain: string,
  deps: FetchDeps,
): Promise<{ ok: true; records: string[] } | { ok: false; reason: string }> {
  let res: Response;
  try {
    res = await deps.fetchImpl(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(`default._bimi.${domain}`)}&type=TXT`,
      { headers: { Accept: "application/dns-json" }, signal: AbortSignal.timeout(BIMI_FETCH_TIMEOUT_MS) } as RequestInit,
    );
  } catch {
    return { ok: false, reason: "dns_error" };
  }
  if (!res.ok) return { ok: false, reason: `dns_http_${res.status}` };
  let data: DohTxtJson;
  try {
    data = (await res.json()) as DohTxtJson;
  } catch {
    return { ok: false, reason: "dns_bad_json" };
  }
  // 0 = NOERROR, 3 = NXDOMAIN (a definite "no record"); anything else
  // (SERVFAIL, REFUSED…) is not an answer.
  if (data.Status === 3) return { ok: true, records: [] };
  if (data.Status !== 0) return { ok: false, reason: `dns_rcode_${data.Status}` };
  return { ok: true, records: (data.Answer ?? []).filter((a) => a.type === 16).map((a) => joinTxtData(a.data)) };
}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const body = res.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (total + value.length > maxBytes) {
      try { await reader.cancel(); } catch { /* closed */ }
      return null;
    }
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Fetch + validate a BIMI SVG through the SSRF controls. */
export async function fetchBimiSvg(start: URL, deps: FetchDeps): Promise<BimiLogoOutcome> {
  const dnsCache = new Map<string, string[]>();
  let url = start;
  for (let hop = 0; hop <= BIMI_MAX_REDIRECTS; hop++) {
    if (url.protocol !== "https:" || url.username || url.password) return { kind: "none", reason: "non_https_url" };
    const safe = await assertResolvedHostSafe(url.hostname, deps, dnsCache);
    if (!safe.ok) {
      return safe.blocked ? { kind: "none", reason: "blocked_host" } : { kind: "transient", reason: "unresolvable_host" };
    }
    let res: Response;
    try {
      res = await deps.fetchImpl(url.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(BIMI_FETCH_TIMEOUT_MS),
        headers: { Accept: "image/svg+xml" },
      } as RequestInit);
    } catch {
      return { kind: "transient", reason: "fetch_error" };
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc || hop === BIMI_MAX_REDIRECTS) return { kind: "none", reason: "bad_redirect" };
      try {
        url = new URL(loc, url);
      } catch {
        return { kind: "none", reason: "bad_redirect" };
      }
      continue;
    }
    if (res.status >= 500) return { kind: "transient", reason: `http_${res.status}` };
    if (res.status !== 200) return { kind: "none", reason: `http_${res.status}` };
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!ct.startsWith("image/svg+xml")) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      return { kind: "none", reason: "not_svg_content_type" };
    }
    let bytes: Uint8Array<ArrayBuffer> | null;
    try {
      bytes = await readCapped(res, BIMI_SVG_MAX_BYTES);
    } catch {
      return { kind: "transient", reason: "read_error" };
    }
    if (!bytes) return { kind: "none", reason: "oversize" };
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { kind: "none", reason: "not_utf8" };
    }
    const v = validateBimiSvg(text, bytes.length);
    if (!v.ok) return { kind: "none", reason: `invalid_svg:${v.reason}` };
    return { kind: "logo", svg: text, hash: await sha256Hex(bytes), sourceUrl: start.toString() };
  }
  return { kind: "none", reason: "bad_redirect" };
}

const realDeps: FetchDeps = {
  resolve: defaultResolve,
  fetchImpl: (url, init) => globalThis.fetch(url, init),
};

/** DNS → fetch → validate for one domain. Never throws. */
export async function resolveBimiLogo(domain: string, deps: FetchDeps = realDeps): Promise<BimiLogoOutcome> {
  const d = domain.trim().toLowerCase().replace(/\.$/, "");
  if (!DOMAIN_RE.test(d)) return { kind: "none", reason: "bad_domain" };
  try {
    const txt = await lookupBimiTxt(d, deps);
    if (!txt.ok) return { kind: "transient", reason: txt.reason };
    const records = txt.records.map(parseBimiRecord).filter((r): r is BimiRecord => r !== null);
    if (records.length === 0) return { kind: "none", reason: "no_record" };
    if (records.length > 1) return { kind: "none", reason: "multiple_records" };
    const rec = records[0]!;
    if (!rec.logo) return { kind: "none", reason: "empty_l" };
    const url = bimiLogoUrl(rec);
    if (!url) return { kind: "none", reason: "bad_l_url" };
    return await fetchBimiSvg(url, deps);
  } catch {
    return { kind: "transient", reason: "unexpected_error" };
  }
}

// ── Storage ────────────────────────────────────────────────────────

/** Write the SVG to KV and return our serving path for it. */
export async function storeBrandLogoSvg(
  cache: KVNamespace,
  brandId: string,
  logo: Extract<BimiLogoOutcome, { kind: "logo" }>,
): Promise<string> {
  const meta: BrandLogoMeta = { hash: logo.hash, source_url: logo.sourceUrl, fetched_at: new Date().toISOString() };
  await cache.put(brandLogoSvgKey(brandId), logo.svg, { metadata: meta });
  return brandLogoPath(brandId, logo.hash);
}

async function markChecked(cache: KVNamespace, brandId: string, outcome: BimiLogoOutcome): Promise<void> {
  try {
    await cache.put(brandLogoCheckedKey(brandId), `${outcome.kind}:${"reason" in outcome ? outcome.reason : "ok"}`, {
      expirationTtl: outcome.kind === "transient" ? BRAND_LOGO_TRANSIENT_TTL_S : BRAND_LOGO_CHECK_TTL_S,
    });
  } catch { /* best effort: the brand is just re-checked sooner */ }
}

/**
 * enrichBrand's logo path (lib/brand-enricher.ts). Stores a validated BIMI
 * logo and returns our path, or null. The caller writes it with
 * `COALESCE(logo_url, ?)`, so a hand-set logo is never replaced.
 */
export async function resolveAndStoreBrandLogo(
  cache: KVNamespace,
  brandId: string,
  domain: string,
  deps: FetchDeps = realDeps,
): Promise<string | null> {
  const outcome = await resolveBimiLogo(domain, deps);
  await markChecked(cache, brandId, outcome);
  if (outcome.kind !== "logo") return null;
  return storeBrandLogoSvg(cache, brandId, outcome);
}

// ── Per-brand refresh (backfill + daily) ───────────────────────────

export interface BrandLogoRow {
  id: string;
  canonical_domain: string;
  logo_url: string | null;
}

export type BrandLogoAction =
  | "set"            // logo stored, logo_url written
  | "unchanged"      // same content already published
  | "cleared"        // our earlier logo removed (no usable BIMI logo any more)
  | "none"           // no usable BIMI logo, nothing to clear
  | "kept_manual"    // a hand-set logo_url exists; not touched
  | "transient"      // could not tell; nothing changed
  | "would_set"      // dry run
  | "would_clear";   // dry run

export interface BrandLogoResult {
  brand_id: string;
  domain: string;
  action: BrandLogoAction;
  reason?: string;
  logo_url?: string;
}

export async function refreshBrandLogo(
  env: Env,
  brand: BrandLogoRow,
  opts: { dryRun: boolean; deps?: FetchDeps },
): Promise<BrandLogoResult> {
  const outcome = await resolveBimiLogo(brand.canonical_domain, opts.deps ?? realDeps);
  const base = { brand_id: brand.id, domain: brand.canonical_domain };
  const manual = brand.logo_url !== null && !isOwnBrandLogoUrl(brand.logo_url);

  let result: BrandLogoResult;
  if (outcome.kind === "transient") {
    result = { ...base, action: "transient", reason: outcome.reason };
  } else if (outcome.kind === "logo") {
    const path = brandLogoPath(brand.id, outcome.hash);
    if (manual) result = { ...base, action: "kept_manual", logo_url: path };
    else if (brand.logo_url === path) result = { ...base, action: "unchanged", logo_url: path };
    else if (opts.dryRun) result = { ...base, action: "would_set", logo_url: path };
    else {
      // KV first, then D1, so logo_url never points at a missing object.
      await storeBrandLogoSvg(env.CACHE, brand.id, outcome);
      await store(env, "core")
        .prepare(
          `UPDATE brands SET logo_url = ?
            WHERE id = ? AND (logo_url IS NULL OR logo_url LIKE ?)`,
        )
        .bind(path, brand.id, `${BRAND_LOGO_PATH_PREFIX}%`)
        .run();
      result = { ...base, action: "set", logo_url: path };
    }
  } else if (isOwnBrandLogoUrl(brand.logo_url)) {
    if (opts.dryRun) result = { ...base, action: "would_clear", reason: outcome.reason };
    else {
      // D1 first, then KV, for the same reason.
      await store(env, "core")
        .prepare(`UPDATE brands SET logo_url = NULL WHERE id = ? AND logo_url LIKE ?`)
        .bind(brand.id, `${BRAND_LOGO_PATH_PREFIX}%`)
        .run();
      await env.CACHE.delete(brandLogoSvgKey(brand.id));
      result = { ...base, action: "cleared", reason: outcome.reason };
    }
  } else {
    result = { ...base, action: manual ? "kept_manual" : "none", reason: outcome.reason };
  }

  if (!opts.dryRun) await markChecked(env.CACHE, brand.id, outcome);
  return result;
}

// ── Batch runner (backfill endpoint + daily refresh) ───────────────

export interface BrandLogoBatchParams {
  limit: number;
  cursor: string;
  dryRun: boolean;
  /** Ignore the 30-day checked marker. */
  force: boolean;
  budgetMs: number;
}

export interface BrandLogoBatchResult {
  dry_run: boolean;
  cursor: string;
  next_cursor: string | null;
  done: boolean;
  scanned: number;
  skipped_recent: number;
  processed: number;
  counts: Partial<Record<BrandLogoAction, number>>;
  results: BrandLogoResult[];
  budget_exhausted: boolean;
}

export function parseBrandLogoBackfillParams(
  sp: URLSearchParams,
): { ok: true; params: BrandLogoBatchParams } | { ok: false; error: string } {
  const rawLimit = sp.get("limit");
  let limit = BRAND_LOGO_BACKFILL_DEFAULT_LIMIT;
  if (rawLimit !== null) {
    const n = Number(rawLimit);
    if (!Number.isInteger(n) || n < 1 || n > BRAND_LOGO_BACKFILL_MAX_LIMIT) {
      return { ok: false, error: `limit must be an integer 1..${BRAND_LOGO_BACKFILL_MAX_LIMIT}` };
    }
    limit = n;
  }
  const cursor = sp.get("cursor") ?? "";
  if (cursor.length > 200) return { ok: false, error: "cursor too long" };
  return {
    ok: true,
    params: {
      limit,
      cursor,
      dryRun: sp.get("dry_run") !== "0",
      force: sp.get("force") === "1",
      budgetMs: BRAND_LOGO_BACKFILL_BUDGET_MS,
    },
  };
}

/**
 * One bounded page over tier monitored/customer brands in id order, starting
 * after `cursor`. Brands checked within 30 days are skipped unless `force`.
 * Stops early when the budget is spent; `next_cursor` is then the last brand
 * actually examined, so a re-run resumes without a gap.
 */
export async function runBrandLogoBatch(
  env: Env,
  params: BrandLogoBatchParams,
  deps?: FetchDeps,
): Promise<BrandLogoBatchResult> {
  const startedAt = Date.now();
  // Tier brands only (`MONITORED_BRAND_PREDICATE_SQL`, ~1.9K rows via
  // idx_brands_tier). Not a replica read: the write below must see a
  // current logo_url for its own / manual decision, and this runs at most a
  // few times a day.
  const page = await store(env, "core")
    .prepare(
      `SELECT b.id, b.canonical_domain, b.logo_url FROM brands b
        WHERE ${MONITORED_BRAND_PREDICATE_SQL}
          AND b.id > ?
          AND b.canonical_domain IS NOT NULL AND b.canonical_domain <> ''
        ORDER BY b.id LIMIT ?`,
    )
    .bind(params.cursor, params.limit)
    .all<BrandLogoRow>();
  const rows = page.results ?? [];

  const out: BrandLogoBatchResult = {
    dry_run: params.dryRun,
    cursor: params.cursor,
    next_cursor: null,
    done: false,
    scanned: 0,
    skipped_recent: 0,
    processed: 0,
    counts: {},
    results: [],
    budget_exhausted: false,
  };

  let lastExamined: string | null = null;
  for (let i = 0; i < rows.length; i += BRAND_LOGO_CONCURRENCY) {
    if (Date.now() - startedAt > params.budgetMs) {
      out.budget_exhausted = true;
      break;
    }
    const chunk = rows.slice(i, i + BRAND_LOGO_CONCURRENCY);
    const settled = await Promise.all(
      chunk.map(async (b): Promise<BrandLogoResult | "skip"> => {
        if (!params.force) {
          let marker: string | null = null;
          try { marker = await env.CACHE.get(brandLogoCheckedKey(b.id)); } catch { /* treat as unchecked */ }
          if (marker !== null) return "skip";
        }
        try {
          return await refreshBrandLogo(env, b, { dryRun: params.dryRun, deps });
        } catch (err) {
          return { brand_id: b.id, domain: b.canonical_domain, action: "transient", reason: `error:${err instanceof Error ? err.message.slice(0, 120) : "unknown"}` };
        }
      }),
    );
    for (const r of settled) {
      out.scanned++;
      if (r === "skip") { out.skipped_recent++; continue; }
      out.processed++;
      out.counts[r.action] = (out.counts[r.action] ?? 0) + 1;
      out.results.push(r);
    }
    lastExamined = chunk[chunk.length - 1]!.id;
  }

  const finishedPage = !out.budget_exhausted && rows.length < params.limit;
  out.done = finishedPage;
  out.next_cursor = finishedPage ? null : (lastExamined ?? (params.cursor || null));
  return out;
}

/**
 * Daily refresh step (rides the `16 0 * * *` brand-maintenance cron, after
 * the brand-score batch; no new trigger). One page of BRAND_LOGO_DAILY_PAGE
 * brands from a KV cursor that wraps at the end of the list — about one
 * full pass a month, and brands checked in the last 30 days (by the backfill
 * endpoint or enrichBrand) are skipped without a lookup.
 */
export async function runBrandLogoDailyRefresh(env: Env, deps?: FetchDeps): Promise<BrandLogoBatchResult> {
  let cursor = "";
  try { cursor = (await env.CACHE.get(BRAND_LOGO_REFRESH_CURSOR_KEY)) ?? ""; } catch { /* start over */ }
  const result = await runBrandLogoBatch(
    env,
    { limit: BRAND_LOGO_DAILY_PAGE, cursor, dryRun: false, force: false, budgetMs: BRAND_LOGO_DAILY_BUDGET_MS },
    deps,
  );
  try {
    await env.CACHE.put(BRAND_LOGO_REFRESH_CURSOR_KEY, result.next_cursor ?? "");
  } catch { /* the same page is retried tomorrow */ }
  return result;
}
