/**
 * Brand logos from BIMI (owner decision 2026-11-30).
 *
 * The old logo source (Clearbit's logo API, lib/brand-enricher.ts) was shut
 * down, so every monitored / customer brand had `brands.logo_url` NULL. A
 * brand that publishes a BIMI record (`default._bimi.<domain>` TXT,
 * `v=BIMI1; l=<https svg>; a=<VMC>`) has a logo it explicitly publishes for
 * public display, so we use that one:
 *
 *   0. scope     — only TRUSTED brands (`BRAND_LOGO_ELIGIBLE_SQL`): tier
 *                  monitored/customer AND the trusted-canonical rule of
 *                  lib/safeDomains.ts (never ai_attributed / public_assess /
 *                  self_service, whose canonical_domain can be the phishing
 *                  domain), and never a shared-hosting domain
 *                  (`isUnderSharedHosting`). Applied by the backfill page,
 *                  the daily refresh and the enrichBrand path alike;
 *   1. resolve   — DoH TXT lookup of `default._bimi.<canonical_domain>`,
 *                  exactly one `v=BIMI1` record, an https `l=` URL;
 *   2. fetch     — through the page-fetch SSRF controls
 *                  (`assertResolvedHostSafe`: static host block-list + every
 *                  DoH-resolved IP checked; manual redirects, each hop
 *                  re-validated and https-only), 5 s per hop, 64 KB cap,
 *                  `image/svg+xml` only;
 *   3. validate  — `validateBimiSvg`: UTF-8 only (no other declared
 *                  encoding, no control characters), an `<svg>` root in the
 *                  SVG namespace,
 *                  an ALLOW-LIST of SVG Tiny PS element names, no other
 *                  default namespace, no DOCTYPE / CDATA / processing
 *                  instruction beyond the XML declaration, no character
 *                  references or backslash escapes, no event handlers, hrefs
 *                  (any prefix) only `#fragment`, no `xml:base`, no javascript: / data: URLs, CSS
 *                  `@import`, `image-set(` or external `url(...)`. The serve
 *                  route re-runs it, so tightening it retires stored logos;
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
 * (30 days; 1 day after a transient failure). Marked brands are skipped and
 * do NOT count toward a run's quota, so the daily refresh (64 processed per
 * day ≥ ~1.7K eligible brands / 30 days) re-checks each brand about once a
 * month, shortly after its marker expires; a transient failure is retried on
 * the first daily run whose cursor reaches the brand after its 1-day marker
 * expires (usually within a few days).
 */

import { assertResolvedHostSafe, defaultResolve, type FetchDeps } from "./page-fetch";
import { MONITORED_BRAND_PREDICATE_SQL } from "./monitored-brands";
import { TRUSTED_BRAND_CANONICAL_SQL, isUnderSharedHosting } from "./safeDomains";
import { store } from "./db-registry";
import type { Env } from "../types";

// ── Constants ──────────────────────────────────────────────────────
export const BRAND_LOGO_PATH_PREFIX = "/api/brand-logo/";
export const BIMI_SVG_MAX_BYTES = 64 * 1024;
export const BIMI_FETCH_TIMEOUT_MS = 5_000;
export const BIMI_MAX_REDIRECTS = 2;
export const BRAND_LOGO_CHECK_TTL_S = 30 * 86_400;
export const BRAND_LOGO_TRANSIENT_TTL_S = 86_400;
/** Backfill endpoint: brands PROCESSED per call (checked-recently skips don't count). */
export const BRAND_LOGO_BACKFILL_MAX_LIMIT = 50;
export const BRAND_LOGO_BACKFILL_DEFAULT_LIMIT = 20;
/** Brands processed concurrently (each is ≤ ~5 subrequests). */
export const BRAND_LOGO_CONCURRENCY = 4;
/** Wall-clock budget of one backfill call / one daily refresh run. */
export const BRAND_LOGO_BACKFILL_BUDGET_MS = 25_000;
export const BRAND_LOGO_DAILY_BUDGET_MS = 90_000;
/** Brands PROCESSED per daily refresh (skips don't count; see the cadence note above). */
export const BRAND_LOGO_DAILY_PAGE = 64;
/** Rows per candidate SELECT, and the cap on rows examined (KV marker reads) per run. */
export const BRAND_LOGO_SCAN_PAGE = 500;
export const BRAND_LOGO_MAX_EXAMINED = 2_500;

export const brandLogoSvgKey = (brandId: string): string => `brand_logo:svg:${brandId}`;
export const brandLogoCheckedKey = (brandId: string): string => `brand_logo:checked:${brandId}`;
export const BRAND_LOGO_REFRESH_CURSOR_KEY = "brand_logo:refresh_cursor";

/**
 * SQL (alias `b`): brands whose BIMI logo we may fetch — tier
 * monitored/customer AND a trusted canonical domain. Shared-hosting domains
 * are excluded in code (`isLogoEligibleDomain`).
 */
export const BRAND_LOGO_ELIGIBLE_SQL =
  `${MONITORED_BRAND_PREDICATE_SQL} AND (${TRUSTED_BRAND_CANONICAL_SQL}) = 1`;

export function isLogoEligibleDomain(domain: string): boolean {
  return !isUnderSharedHosting(domain.trim().toLowerCase().replace(/\.$/, ""));
}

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

export const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/**
 * Element names a stored logo may use (compared lower-cased): the SVG Tiny
 * PS drawing set plus `style` / `clipPath` / `use` / `metadata`, which
 * real BIMI exports (Illustrator) emit and which cannot script, navigate or
 * load anything once hrefs are `#`-only and CSS has no external `url()`.
 * Anything else — script, foreignObject, image, a, animation, iframe,
 * filters, fonts, patterns, prefixed elements — is refused.
 */
export const ALLOWED_SVG_ELEMENTS: ReadonlySet<string> = new Set([
  "svg", "g", "defs", "title", "desc", "metadata", "style",
  "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "lineargradient", "radialgradient", "stop", "solidcolor",
  "text", "tspan", "textarea", "tbreak",
  "clippath", "use",
]);

/**
 * Validate a BIMI SVG (SVG Tiny PS) for storage and same-origin serving.
 * Rejection-only (no rewriting): anything that could script, navigate or
 * load an external resource is refused and the brand simply gets no logo.
 * Runs at store time AND on every serve (handlers/brandLogo.ts).
 */
export function validateBimiSvg(svg: string, byteLength: number): SvgValidation {
  if (byteLength > BIMI_SVG_MAX_BYTES) return { ok: false, reason: "oversize" };
  // Control characters (other than tab / LF / CR) never belong in a logo,
  // and an ESC lets an ISO-2022-JP decoder turn `o\x1b(Bnload` into
  // `onload` in the browser while every check below sees no match.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(svg)) return { ok: false, reason: "control_character" };
  let rest = svg.replace(/^﻿/, "").replace(/^\s+/, "");
  // Only ONE processing instruction is allowed: a leading XML declaration,
  // and it may only declare UTF-8 (or no encoding). Every check below reads
  // the text as UTF-8; another declared encoding could decode differently.
  const decl = /^<\?xml\s[^?]*\?>/.exec(rest);
  if (decl) {
    if (/\sencoding\s*=/i.test(decl[0])) {
      const enc = /\sencoding\s*=\s*(["'])([^"']*)\1/i.exec(decl[0]);
      if (!enc || enc[2]!.trim().toLowerCase() !== "utf-8") return { ok: false, reason: "non_utf8_encoding" };
    }
    rest = rest.slice(decl[0].length);
  }
  if (rest.includes("<?")) return { ok: false, reason: "processing_instruction" };
  // Comments are inert; drop them for the structural checks. Any other
  // markup declaration (DOCTYPE, ENTITY, CDATA, an unterminated comment)
  // is refused.
  const body = rest.replace(/<!--[\s\S]*?-->/g, "").trim();
  if (body.includes("<!")) return { ok: false, reason: "markup_declaration" };

  // Root: an <svg> start tag declaring the SVG namespace as default.
  const rootTag = /^<svg(\s[^>]*)?>/.exec(body);
  if (!rootTag) return { ok: false, reason: "root_not_svg" };
  if (!/\sxmlns\s*=\s*(["'])http:\/\/www\.w3\.org\/2000\/svg\1/.test(rootTag[1] ?? "")) {
    return { ok: false, reason: "root_not_svg_namespace" };
  }
  if (!/<\/svg\s*>$/.test(body)) return { ok: false, reason: "unterminated_svg" };
  // No other default namespace anywhere (an XHTML / XSLT root or child).
  for (const m of body.matchAll(/\sxmlns\s*=\s*(["'])([\s\S]*?)\1/g)) {
    if (m[2] !== SVG_NAMESPACE) return { ok: false, reason: "foreign_default_namespace" };
  }
  if (/\sxmlns\s*=\s*[^"'\s]/.test(body)) return { ok: false, reason: "unquoted_xmlns" };

  // Element allow-list (start tags; a prefixed name never matches).
  for (const m of body.matchAll(/<\s*([^\s/>!?]+)/g)) {
    const name = m[1]!.toLowerCase();
    if (!ALLOWED_SVG_ELEMENTS.has(name)) return { ok: false, reason: `element_not_allowed:${name}` };
  }

  // Escapes that could hide any of the substring checks below.
  if (svg.includes("&#")) return { ok: false, reason: "character_reference" };
  if (svg.includes("\\")) return { ok: false, reason: "backslash_escape" };
  if (/[\s"'/]on[a-z]+\s*=/i.test(svg)) return { ok: false, reason: "event_handler_attribute" };
  // Any attribute whose LOCAL name is href, whatever its prefix (`xlink:`,
  // `x1:`, `_x:`, `a.b-c:` …), must be a same-document #fragment.
  for (const m of svg.matchAll(/[\s"'](?:[^\s=:"'<>/]+:)?href\s*=\s*(["'])([\s\S]*?)\1/gi)) {
    if (!m[2]!.trim().startsWith("#")) return { ok: false, reason: "external_href" };
  }
  if (/[\s"'](?:[^\s=:"'<>/]+:)?href\s*=\s*[^"'\s]/i.test(svg)) return { ok: false, reason: "unquoted_href" };
  // xml:base re-bases relative references; nothing in a logo needs it.
  if (/[\s"']xml:base\s*=/i.test(svg)) return { ok: false, reason: "xml_base" };
  if (/javascript\s*:/i.test(svg)) return { ok: false, reason: "javascript_url" };
  if (/\bdata\s*:/i.test(svg)) return { ok: false, reason: "data_url" };
  if (/@import/i.test(svg)) return { ok: false, reason: "css_import" };
  if (/image-set\s*\(/i.test(svg)) return { ok: false, reason: "css_image_set" };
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
  /** Could not tell (network / DNS / 5xx / timeout): keep whatever is stored. */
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

/** DNS → fetch → validate for one domain. Never throws; never writes. */
export async function resolveBimiLogo(domain: string, deps: FetchDeps = realDeps): Promise<BimiLogoOutcome> {
  const d = domain.trim().toLowerCase().replace(/\.$/, "");
  if (!DOMAIN_RE.test(d)) return { kind: "none", reason: "bad_domain" };
  if (!isLogoEligibleDomain(d)) return { kind: "none", reason: "shared_hosting_domain" };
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

// ── Apply one outcome to one brand ─────────────────────────────────

export interface BrandLogoRow {
  id: string;
  canonical_domain: string;
  logo_url: string | null;
}

export type BrandLogoAction =
  | "set"            // logo stored, logo_url written
  | "unchanged"      // same content already published (KV object present)
  | "repaired"       // same content, KV object was missing → rewritten
  | "cleared"        // our earlier logo removed (no usable BIMI logo any more)
  | "none"           // no usable BIMI logo, nothing to clear
  | "kept_manual"    // a hand-set logo_url exists; not touched
  | "transient"      // could not tell; nothing changed
  | "would_set"      // dry run
  | "would_repair"   // dry run
  | "would_clear";   // dry run

export interface BrandLogoResult {
  brand_id: string;
  domain: string;
  action: BrandLogoAction;
  reason?: string;
  logo_url?: string;
}

/**
 * Apply a resolved outcome to one brand. Writes nothing on a dry run. The
 * caller resolves first (network) and applies only a result it still wants
 * — the enrich path drops a resolve that lost its time race, so a late
 * result never stores an SVG or a marker.
 */
export async function applyBrandLogoOutcome(
  env: Env,
  brand: BrandLogoRow,
  outcome: BimiLogoOutcome,
  opts: { dryRun: boolean },
): Promise<BrandLogoResult> {
  const base = { brand_id: brand.id, domain: brand.canonical_domain };
  const manual = brand.logo_url !== null && !isOwnBrandLogoUrl(brand.logo_url);
  const likeOwn = `${BRAND_LOGO_PATH_PREFIX}%`;

  let result: BrandLogoResult;
  if (outcome.kind === "transient") {
    result = { ...base, action: "transient", reason: outcome.reason };
  } else if (outcome.kind === "logo") {
    const path = brandLogoPath(brand.id, outcome.hash);
    if (manual) {
      result = { ...base, action: "kept_manual", logo_url: path };
    } else if (brand.logo_url === path) {
      // Same content already published: make sure the object really is in
      // KV (and is this content) before calling it unchanged.
      let storedHash: string | null = null;
      let present = false;
      try {
        const got = await env.CACHE.getWithMetadata<BrandLogoMeta>(brandLogoSvgKey(brand.id));
        present = got.value !== null;
        storedHash = got.metadata?.hash ?? null;
      } catch { /* treat as missing */ }
      if (present && storedHash === outcome.hash) {
        result = { ...base, action: "unchanged", logo_url: path };
      } else if (opts.dryRun) {
        result = { ...base, action: "would_repair", logo_url: path };
      } else {
        await storeBrandLogoSvg(env.CACHE, brand.id, outcome);
        result = { ...base, action: "repaired", logo_url: path };
      }
    } else if (opts.dryRun) {
      result = { ...base, action: "would_set", logo_url: path };
    } else {
      // KV first, then D1, so logo_url never points at a missing object.
      // Also covers new content under an existing ?v=OLD path.
      await storeBrandLogoSvg(env.CACHE, brand.id, outcome);
      await store(env, "core")
        .prepare(`UPDATE brands SET logo_url = ? WHERE id = ? AND (logo_url IS NULL OR logo_url LIKE ?)`)
        .bind(path, brand.id, likeOwn)
        .run();
      result = { ...base, action: "set", logo_url: path };
    }
  } else if (isOwnBrandLogoUrl(brand.logo_url)) {
    if (opts.dryRun) {
      result = { ...base, action: "would_clear", reason: outcome.reason };
    } else {
      // D1 first, then KV, for the same reason.
      await store(env, "core")
        .prepare(`UPDATE brands SET logo_url = NULL WHERE id = ? AND logo_url LIKE ?`)
        .bind(brand.id, likeOwn)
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

/** Resolve + apply for one brand (backfill / daily refresh). */
export async function refreshBrandLogo(
  env: Env,
  brand: BrandLogoRow,
  opts: { dryRun: boolean; deps?: FetchDeps },
): Promise<BrandLogoResult> {
  const outcome = await resolveBimiLogo(brand.canonical_domain, opts.deps ?? realDeps);
  return applyBrandLogoOutcome(env, brand, outcome, { dryRun: opts.dryRun });
}

// ── enrichBrand path ───────────────────────────────────────────────

/**
 * enrichBrand's logo path (lib/brand-enricher.ts). Loads the brand and
 * proceeds only when it is eligible (`BRAND_LOGO_ELIGIBLE_SQL`, not shared
 * hosting) and has no hand-set logo. The network resolve races `budgetMs`;
 * on timeout nothing is stored and the brand is marked transient (retried
 * by a later daily run). Otherwise the outcome is applied exactly as the
 * backfill does (KV + guarded logo_url write, marker). Returns our current
 * path for the brand, or null.
 */
export async function resolveLogoForEnrichment(
  env: Env,
  brandId: string,
  budgetMs: number,
  deps: FetchDeps = realDeps,
): Promise<string | null> {
  const brand = await store(env, "core")
    .prepare(
      `SELECT b.id, b.canonical_domain, b.logo_url FROM brands b
        WHERE b.id = ? AND ${BRAND_LOGO_ELIGIBLE_SQL}
          AND b.canonical_domain IS NOT NULL AND b.canonical_domain <> ''`,
    )
    .bind(brandId)
    .first<BrandLogoRow>();
  if (!brand || !isLogoEligibleDomain(brand.canonical_domain)) return null;
  if (brand.logo_url !== null && !isOwnBrandLogoUrl(brand.logo_url)) return null;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut: BimiLogoOutcome = { kind: "transient", reason: "timeout" };
  let outcome: BimiLogoOutcome;
  try {
    outcome = await Promise.race([
      resolveBimiLogo(brand.canonical_domain, deps),
      new Promise<BimiLogoOutcome>((resolve) => { timer = setTimeout(() => resolve(timedOut), budgetMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const r = await applyBrandLogoOutcome(env, brand, outcome, { dryRun: false });
  if (r.action === "set" || r.action === "unchanged" || r.action === "repaired") return r.logo_url ?? null;
  if (r.action === "transient") return isOwnBrandLogoUrl(brand.logo_url) ? brand.logo_url : null;
  return null;
}

// ── Batch runner (backfill endpoint + daily refresh) ───────────────

export interface BrandLogoBatchParams {
  /** Max brands PROCESSED (looked up). Recently-checked skips don't count. */
  limit: number;
  cursor: string;
  dryRun: boolean;
  /** Ignore the checked marker. */
  force: boolean;
  budgetMs: number;
  /** Cap on rows examined (marker reads) in this run. */
  maxExamined?: number;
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

/** One candidate page. `INDEXED BY idx_brands_tier`: without the hint the
 *  planner walks the brands PRIMARY KEY (`id > ?`, ~114K rows); with it,
 *  ~1.9K tier rows + a temp sort (~3.7K rows read, checked on prod
 *  2026-11-30). */
async function readCandidatePage(env: Env, after: string, size: number): Promise<BrandLogoRow[]> {
  const page = await store(env, "core")
    .prepare(
      `SELECT b.id, b.canonical_domain, b.logo_url FROM brands b INDEXED BY idx_brands_tier
        WHERE ${BRAND_LOGO_ELIGIBLE_SQL}
          AND b.id > ?
          AND b.canonical_domain IS NOT NULL AND b.canonical_domain <> ''
        ORDER BY b.id LIMIT ?`,
    )
    .bind(after, size)
    .all<BrandLogoRow>();
  return page.results ?? [];
}

/**
 * Walk eligible brands in id order after `cursor`, processing up to `limit`
 * brands that are not recently checked (skips are free and don't count).
 * Stops at the limit, the budget, the examined cap or the end of the list;
 * `next_cursor` is the last brand actually examined, so a re-run resumes
 * without a gap. Shared-hosting domains are skipped without a lookup.
 */
export async function runBrandLogoBatch(
  env: Env,
  params: BrandLogoBatchParams,
  deps?: FetchDeps,
): Promise<BrandLogoBatchResult> {
  const startedAt = Date.now();
  const maxExamined = params.maxExamined ?? BRAND_LOGO_MAX_EXAMINED;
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

  let after = params.cursor;
  let lastExamined: string | null = null;
  let reachedEnd = false;

  outer: for (;;) {
    const rows = await readCandidatePage(env, after, BRAND_LOGO_SCAN_PAGE);
    let i = 0;
    while (i < rows.length) {
      if (out.processed >= params.limit || out.scanned >= maxExamined) break outer;
      if (Date.now() - startedAt > params.budgetMs) { out.budget_exhausted = true; break outer; }
      const chunk = rows.slice(i, i + BRAND_LOGO_CONCURRENCY);
      const skip = await Promise.all(chunk.map(async (b) => {
        if (!isLogoEligibleDomain(b.canonical_domain)) return true;
        if (params.force) return false;
        try { return (await env.CACHE.get(brandLogoCheckedKey(b.id))) !== null; } catch { return false; }
      }));
      const remaining = params.limit - out.processed;
      const take: BrandLogoRow[] = [];
      let used = 0;
      for (let j = 0; j < chunk.length; j++) {
        if (!skip[j] && take.length === remaining) break;
        used = j + 1;
        if (skip[j]) out.skipped_recent++;
        else take.push(chunk[j]!);
      }
      const results = await Promise.all(take.map(async (b): Promise<BrandLogoResult> => {
        try {
          return await refreshBrandLogo(env, b, { dryRun: params.dryRun, deps });
        } catch (err) {
          return { brand_id: b.id, domain: b.canonical_domain, action: "transient", reason: `error:${err instanceof Error ? err.message.slice(0, 120) : "unknown"}` };
        }
      }));
      for (const r of results) {
        out.processed++;
        out.counts[r.action] = (out.counts[r.action] ?? 0) + 1;
        out.results.push(r);
      }
      out.scanned += used;
      lastExamined = chunk[used - 1]!.id;
      i += used;
    }
    if (rows.length < BRAND_LOGO_SCAN_PAGE) { reachedEnd = true; break; }
    after = rows[rows.length - 1]!.id;
  }

  out.done = reachedEnd;
  out.next_cursor = reachedEnd ? null : (lastExamined ?? (params.cursor || null));
  return out;
}

/**
 * Daily refresh step (rides the `16 0 * * *` brand-maintenance cron, after
 * the brand-score batch; no new trigger). Processes up to
 * BRAND_LOGO_DAILY_PAGE brands whose marker has expired, from a KV cursor
 * that wraps at the end of the list — see the cadence note at the top.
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
