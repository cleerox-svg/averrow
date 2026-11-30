/**
 * GitHub Actions OIDC token verification (RS256, WebCrypto only).
 *
 * The app-store search runs on GitHub Actions runners (Apple rate-limits the
 * Cloudflare egress IPs the Worker shares with other tenants) and calls back
 * into the Worker with a GitHub-issued OIDC ID token instead of a shared
 * secret. Only a token minted for THIS repository's app-store-search workflow
 * on master, by a schedule or workflow_dispatch event, is accepted.
 *
 * Fail closed: every malformed token, unknown key, failed signature, clock
 * violation, claim mismatch or JWKS outage is a denial.
 */

import type { Env } from "../types";

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_OIDC_JWKS_URL = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;

/** Every claim the app-store search workflow's token must carry. */
export const APP_STORE_SEARCH_OIDC = {
  audience: "averrow-app-store-search",
  repository: "cleerox-svg/averrow",
  /** Numeric ids survive a rename / re-registration of the name. */
  repositoryId: "1172239340",
  repositoryOwner: "cleerox-svg",
  repositoryOwnerId: "257523767",
  ref: "refs/heads/master",
  workflowRef: "cleerox-svg/averrow/.github/workflows/app-store-search.yml@refs/heads/master",
  events: ["schedule", "workflow_dispatch"],
} as const;

export type GithubOidcExpectations = {
  audience: string;
  repository: string;
  repositoryId: string;
  repositoryOwner: string;
  repositoryOwnerId: string;
  ref: string;
  workflowRef: string;
  events: readonly string[];
};

/** Allowed clock skew for exp / nbf / iat, seconds. */
export const OIDC_CLOCK_SKEW_S = 60;
const MAX_TOKEN_CHARS = 8192;
/** GitHub mints short-lived tokens; anything claiming a longer life is refused. */
export const OIDC_MAX_LIFETIME_S = 15 * 60;
const JWKS_KV_KEY = "oidc:github:jwks";
const JWKS_KV_TTL_S = 3600;
/** An unknown kid forces a refetch at most this often (unauthenticated callers can send any kid). */
const JWKS_FORCED_REFETCH_MIN_AGE_MS = 60_000;
const JWKS_FETCH_TIMEOUT_MS = 5_000;
const JWKS_MAX_BYTES = 64 * 1024;
/** After a failed JWKS fetch, deny without refetching for this long. */
export const JWKS_FAILURE_COOLDOWN_MS = 30_000;
const JWKS_FAIL_KV_KEY = "oidc:github:jwks_fail";
/** KV's minimum TTL; the stored timestamp enforces the shorter cooldown. */
const JWKS_FAIL_KV_TTL_S = 60;
/** Per-isolate copy of the last failure (spares a KV read). */
let lastJwksFailureMs = 0;

/** Test hook: forget the per-isolate failure stamp. */
export function resetJwksFailureCacheForTests(): void {
  lastJwksFailureMs = 0;
}

export interface RsaJwk {
  kty: "RSA";
  kid: string;
  n: string;
  e: string;
}

interface CachedJwks {
  fetched_at: number;
  keys: RsaJwk[];
}

export type OidcClaims = Record<string, unknown>;

export type OidcVerifyResult =
  | { ok: true; claims: OidcClaims }
  | { ok: false; status: 401 | 403 | 503; reason: string };

export interface OidcVerifyDeps {
  /** KV for the JWKS cache; absent → fetch every time. */
  kv?: KVNamespace;
  /** Injected for tests. Defaults to a bounded fetch of GITHUB_OIDC_JWKS_URL. */
  fetchJwks?: () => Promise<unknown>;
  nowMs?: number;
  expected?: GithubOidcExpectations;
}

const B64URL_RE = /^[A-Za-z0-9_-]+$/;

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJsonSegment(seg: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(b64urlToBytes(seg)));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Keep only well-formed RSA keys; anything else in the set is ignored. */
export function parseJwks(raw: unknown): RsaJwk[] {
  if (raw === null || typeof raw !== "object") return [];
  const keys = (raw as { keys?: unknown }).keys;
  if (!Array.isArray(keys)) return [];
  const out: RsaJwk[] = [];
  for (const k of keys) {
    if (k === null || typeof k !== "object") continue;
    const o = k as Record<string, unknown>;
    if (o.kty !== "RSA") continue;
    if (typeof o.kid !== "string" || typeof o.n !== "string" || typeof o.e !== "string") continue;
    if (o.alg !== undefined && o.alg !== "RS256") continue;
    if (o.use !== undefined && o.use !== "sig") continue;
    if (!B64URL_RE.test(o.n) || !B64URL_RE.test(o.e)) continue;
    out.push({ kty: "RSA", kid: o.kid, n: o.n, e: o.e });
  }
  return out;
}

async function defaultFetchJwks(): Promise<unknown> {
  const res = await fetch(GITHUB_OIDC_JWKS_URL, {
    signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`jwks fetch failed: ${res.status}`);
  const { readCappedText } = await import("./capped-body");
  const text = await readCappedText(res, JWKS_MAX_BYTES);
  if (text === null) throw new Error("jwks response too large");
  return JSON.parse(text) as unknown;
}

async function readCachedJwks(kv: KVNamespace | undefined): Promise<CachedJwks | null> {
  if (!kv) return null;
  try {
    const raw = await kv.get(JWKS_KV_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { fetched_at?: unknown; keys?: unknown };
    if (typeof parsed.fetched_at !== "number") return null;
    const keys = parseJwks({ keys: parsed.keys });
    return keys.length > 0 ? { fetched_at: parsed.fetched_at, keys } : null;
  } catch {
    return null;
  }
}

async function recentJwksFailure(kv: KVNamespace | undefined, nowMs: number): Promise<boolean> {
  if (nowMs - lastJwksFailureMs < JWKS_FAILURE_COOLDOWN_MS) return true;
  if (!kv) return false;
  try {
    const at = Number((await kv.get(JWKS_FAIL_KV_KEY)) ?? "");
    return Number.isFinite(at) && at > 0 && nowMs - at < JWKS_FAILURE_COOLDOWN_MS;
  } catch {
    return false;
  }
}

async function noteJwksFailure(kv: KVNamespace | undefined, nowMs: number): Promise<void> {
  lastJwksFailureMs = nowMs;
  if (!kv) return;
  try {
    await kv.put(JWKS_FAIL_KV_KEY, String(nowMs), { expirationTtl: JWKS_FAIL_KV_TTL_S });
  } catch {
    // Best-effort.
  }
}

/**
 * Fetch + cache the JWKS. A failure is negative-cached for
 * JWKS_FAILURE_COOLDOWN_MS so unauthenticated junk tokens can't drive one
 * outbound fetch per request while GitHub is unreachable.
 */
async function fetchAndCacheJwks(deps: OidcVerifyDeps, nowMs: number): Promise<CachedJwks> {
  if (await recentJwksFailure(deps.kv, nowMs)) throw new Error("jwks fetch recently failed");
  let keys: RsaJwk[];
  try {
    keys = parseJwks(await (deps.fetchJwks ?? defaultFetchJwks)());
    if (keys.length === 0) throw new Error("jwks has no usable RSA keys");
  } catch (err) {
    await noteJwksFailure(deps.kv, nowMs);
    throw err;
  }
  const cached: CachedJwks = { fetched_at: nowMs, keys };
  if (deps.kv) {
    try {
      await deps.kv.put(JWKS_KV_KEY, JSON.stringify(cached), { expirationTtl: JWKS_KV_TTL_S });
    } catch {
      // Best-effort cache.
    }
  }
  return cached;
}

/** The key for `kid`: cache first, then one refetch (rate-limited) on a miss. */
async function resolveKey(kid: string, deps: OidcVerifyDeps, nowMs: number): Promise<RsaJwk | null> {
  const cached = await readCachedJwks(deps.kv);
  const hit = cached?.keys.find((k) => k.kid === kid);
  if (hit) return hit;
  if (cached && nowMs - cached.fetched_at < JWKS_FORCED_REFETCH_MIN_AGE_MS) return null;
  const fresh = await fetchAndCacheJwks(deps, nowMs);
  return fresh.keys.find((k) => k.kid === kid) ?? null;
}

function deny(status: 401 | 403 | 503, reason: string): OidcVerifyResult {
  return { ok: false, status, reason };
}

/** Pull the bearer token out of an Authorization header; null if absent/malformed. */
export function bearerToken(header: string | null): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? m[1]! : null;
}

/**
 * Verify a GitHub Actions OIDC token against `deps.expected`
 * (default: the app-store search workflow). 401 = not a valid GitHub token,
 * 403 = a valid token for the wrong repo / ref / workflow / event,
 * 503 = the JWKS could not be loaded (still a denial).
 */
export async function verifyGithubOidcToken(token: string, deps: OidcVerifyDeps = {}): Promise<OidcVerifyResult> {
  const expected: GithubOidcExpectations = deps.expected ?? APP_STORE_SEARCH_OIDC;
  const nowMs = deps.nowMs ?? Date.now();
  const nowS = Math.floor(nowMs / 1000);

  if (token.length === 0 || token.length > MAX_TOKEN_CHARS) return deny(401, "malformed token");
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => p.length > 0 && B64URL_RE.test(p))) {
    return deny(401, "malformed token");
  }
  const [headerSeg, payloadSeg, sigSeg] = parts as [string, string, string];

  const header = decodeJsonSegment(headerSeg);
  if (!header) return deny(401, "malformed header");
  if (header.alg !== "RS256") return deny(401, "unsupported alg");
  if (typeof header.kid !== "string" || header.kid.length === 0 || header.kid.length > 256) {
    return deny(401, "missing kid");
  }
  const claims = decodeJsonSegment(payloadSeg);
  if (!claims) return deny(401, "malformed payload");

  let jwk: RsaJwk | null;
  try {
    jwk = await resolveKey(header.kid, deps, nowMs);
  } catch {
    return deny(503, "jwks unavailable");
  }
  if (!jwk) return deny(401, "unknown kid");

  let valid = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      b64urlToBytes(sigSeg),
      new TextEncoder().encode(`${headerSeg}.${payloadSeg}`),
    );
  } catch {
    valid = false;
  }
  if (!valid) return deny(401, "bad signature");

  if (claims.iss !== GITHUB_OIDC_ISSUER) return deny(401, "wrong issuer");
  const aud = claims.aud;
  const audOk = aud === expected.audience || (Array.isArray(aud) && aud.includes(expected.audience));
  if (!audOk) return deny(401, "wrong audience");

  const { exp, nbf, iat } = claims;
  if (typeof exp !== "number" || exp + OIDC_CLOCK_SKEW_S <= nowS) return deny(401, "expired");
  if (nbf !== undefined && (typeof nbf !== "number" || nbf - OIDC_CLOCK_SKEW_S > nowS)) return deny(401, "not yet valid");
  if (typeof iat !== "number" || iat - OIDC_CLOCK_SKEW_S > nowS) return deny(401, "issued in the future");
  if (exp - iat > OIDC_MAX_LIFETIME_S) return deny(401, "lifetime too long");

  if (claims.repository !== expected.repository) return deny(403, "wrong repository");
  if (claims.repository_id !== expected.repositoryId) return deny(403, "wrong repository id");
  if (claims.repository_owner !== expected.repositoryOwner) return deny(403, "wrong repository owner");
  if (claims.repository_owner_id !== expected.repositoryOwnerId) return deny(403, "wrong repository owner id");
  if (claims.ref !== expected.ref) return deny(403, "wrong ref");
  // Exact match (not a prefix): the ref suffix is part of the value, so a
  // prefix check would also admit e.g. `…@refs/heads/master-x`.
  const wfRefs = [claims.job_workflow_ref, claims.workflow_ref].filter((v) => v !== undefined);
  if (wfRefs.length === 0 || !wfRefs.every((v) => v === expected.workflowRef)) return deny(403, "wrong workflow");
  if (typeof claims.event_name !== "string" || !expected.events.includes(claims.event_name)) {
    return deny(403, "event not allowed");
  }

  return { ok: true, claims };
}

/** Verify the request's bearer token as the app-store search workflow. */
export async function verifyAppStoreSearchRequest(
  request: Request,
  env: Env,
  deps: Omit<OidcVerifyDeps, "kv" | "expected"> = {},
): Promise<OidcVerifyResult> {
  const token = bearerToken(request.headers.get("Authorization"));
  if (!token) return deny(401, "missing bearer token");
  return verifyGithubOidcToken(token, { ...deps, kv: env.CACHE, expected: APP_STORE_SEARCH_OIDC });
}
