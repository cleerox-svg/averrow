/**
 * Apple App Site Association (AASA) lookup — domain-controlled proof that an
 * iOS app belongs to a brand (official-app auto-fill, appsec M-A, 2026-12-02).
 *
 * A listing's seller URL is publisher-declared and never verified by Apple,
 * so it is only defence in depth. The AASA file is served BY the domain: an
 * app whose bundle id appears in it ("<TEAMID>.<bundle id>") is one the
 * domain owner vouches for (universal links / shared web credentials /
 * Handoff). Auto-fill requires it.
 *
 * Fetch rules:
 *   - https only, to the brand's trusted canonical host or www.<canonical>,
 *     at /.well-known/apple-app-site-association, then /apple-app-site-association
 *     on the canonical host (first success wins);
 *   - every host passes the page-fetch SSRF guard (static block list +
 *     every DoH-resolved IP validated, lib/page-fetch.ts) before connecting;
 *   - no redirects are followed (Apple does not follow them for AASA either),
 *     5 s per request, 256 KB body cap, JSON only;
 *   - the parsed result (appIDs, or a failure) is cached in KV for 24 h, a
 *     failure for 6 h, so a brand costs at most one fetch per day.
 */

import { assertResolvedHostSafe, defaultResolve, type FetchDeps } from "./page-fetch";
import { normalizeHost } from "./safeDomains";

export const AASA_TIMEOUT_MS = 5_000;
export const AASA_MAX_BYTES = 256 * 1024;
export const AASA_TTL_OK_S = 24 * 3600;
export const AASA_TTL_FAIL_S = 6 * 3600;
const CACHE_PREFIX = "aasa:v1:";
/** Cap on appIDs kept from one file (a large file is still one brand). */
const MAX_APP_IDS = 2_000;

export type AasaResult = { ok: true; appIds: string[]; url: string } | { ok: false; reason: string };

interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

export interface AasaDeps extends FetchDeps {
  cache?: KvLike | null;
}

/** Every app identifier string the AASA document lists. Pure; ignores unknown shapes. */
export function aasaAppIds(doc: unknown): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === "string" && v.trim() && out.length < MAX_APP_IDS) out.push(v.trim());
  };
  const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  if (!doc || typeof doc !== "object") return out;
  const d = doc as Record<string, unknown>;
  const applinks = d.applinks as Record<string, unknown> | undefined;
  if (applinks && typeof applinks === "object") {
    for (const det of arr(applinks.details)) {
      if (!det || typeof det !== "object") continue;
      const o = det as Record<string, unknown>;
      push(o.appID);
      for (const id of arr(o.appIDs)) push(id);
    }
  }
  for (const section of ["webcredentials", "activitycontinuation"]) {
    const s = d[section] as Record<string, unknown> | undefined;
    if (s && typeof s === "object") for (const id of arr(s.apps)) push(id);
  }
  return out;
}

/**
 * The appID ("<TEAMID>.<bundle id>") that names `bundleId` (case-insensitive
 * bundle compare), or null. The team id is everything before the first dot.
 */
export function matchAasaAppId(appIds: readonly string[], bundleId: string | null | undefined): string | null {
  const want = (bundleId ?? "").trim().toLowerCase();
  if (!want) return null;
  for (const id of appIds) {
    const dot = id.indexOf(".");
    if (dot <= 0) continue;
    if (id.slice(dot + 1).toLowerCase() === want) return id;
  }
  return null;
}

/** Read a body under a hard byte cap (rejects past it). */
async function readCapped(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) return null;
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > max) {
      try { await reader.cancel(); } catch { /* closed */ }
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { bytes.set(c, off); off += c.length; }
  return new TextDecoder().decode(bytes);
}

async function fetchOne(url: string, deps: FetchDeps, dns: Map<string, string[]>): Promise<AasaResult> {
  const u = new URL(url);
  const safe = await assertResolvedHostSafe(u.hostname, deps, dns);
  if (!safe.ok) return { ok: false, reason: `blocked: ${safe.reason}` };
  let res: Response;
  try {
    res = await deps.fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(AASA_TIMEOUT_MS),
      headers: { Accept: "application/json" },
    } as RequestInit);
  } catch {
    return { ok: false, reason: "fetch_error" };
  }
  if (res.status !== 200) return { ok: false, reason: `http_${res.status}` };
  let text: string | null;
  try {
    text = await readCapped(res, AASA_MAX_BYTES);
  } catch {
    return { ok: false, reason: "read_error" };
  }
  if (text === null) return { ok: false, reason: "oversize" };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not_json" };
  }
  return { ok: true, appIds: aasaAppIds(doc), url };
}

/** The AASA URLs tried for a canonical domain, in order (https only). */
export function aasaUrls(canonical: string): string[] {
  const host = normalizeHost(canonical).replace(/^www\./u, "");
  if (!host || !host.includes(".") || !/^[a-z0-9.-]+$/u.test(host)) return [];
  return [
    `https://${host}/.well-known/apple-app-site-association`,
    `https://www.${host}/.well-known/apple-app-site-association`,
    `https://${host}/apple-app-site-association`,
  ];
}

/**
 * The brand canonical domain's AASA appIDs, KV-cached (24 h ok / 6 h
 * failure). Never throws.
 */
export async function lookupAasa(canonical: string, deps: AasaDeps): Promise<AasaResult> {
  const urls = aasaUrls(canonical);
  if (urls.length === 0) return { ok: false, reason: "bad_canonical" };
  const key = `${CACHE_PREFIX}${new URL(urls[0]!).hostname}`;
  if (deps.cache) {
    try {
      const hit = await deps.cache.get(key);
      if (hit) return JSON.parse(hit) as AasaResult;
    } catch { /* cache miss */ }
  }
  const dns = new Map<string, string[]>();
  let result: AasaResult = { ok: false, reason: "not_found" };
  const reasons: string[] = [];
  for (const url of urls) {
    const r = await fetchOne(url, deps, dns);
    if (r.ok) { result = r; break; }
    reasons.push(r.reason);
  }
  if (!result.ok) result = { ok: false, reason: reasons.join(",") || "not_found" };
  if (deps.cache) {
    try {
      await deps.cache.put(key, JSON.stringify(result), { expirationTtl: result.ok ? AASA_TTL_OK_S : AASA_TTL_FAIL_S });
    } catch { /* best effort */ }
  }
  return result;
}

/** Real dependencies: global fetch, DoH resolver, the worker's KV cache. */
export function defaultAasaDeps(cache: KvLike | null | undefined): AasaDeps {
  return {
    fetchImpl: (url, init) => fetch(url, init),
    resolve: defaultResolve,
    cache: cache ?? null,
  };
}
