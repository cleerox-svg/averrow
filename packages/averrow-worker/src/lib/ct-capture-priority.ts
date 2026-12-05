/**
 * CertStream page-capture budget: which freshly written CT threats get a
 * browser capture (durableObjects/CertStreamMonitor.ts flushMatches). Pure;
 * unit-tested in test/ct-capture-priority.test.ts.
 *
 * CertStream writes ~5,000 threats/day (prod, 2026-12-03: ~250 IdP-family,
 * ~600-800 on shared-hosting tenant suffixes); the shared page_capture queue
 * renders CAPTURE_BATCH (8) pages per 10-min tick (~1,150/day, shared with
 * every other enqueuer and the re-capture chain). CT gets 400/day, split into
 * per-tier daily quotas (CT_TIER_QUOTAS):
 *
 *   `idp`    250 — IdP-family hosts (tagThreat → isIdpFamilyTag). NOT paced:
 *                  enqueued immediately until the quota is used.
 *   `tenant` 100 — a name on a shared-hosting / SaaS tenant suffix
 *                  (pages.dev, workers.dev, … — CtCandidate.sharedSuffix).
 *   `lure`    40 — a credential-lure word in the name (hasCredentialLure).
 *   `other`   10 — the rest (brand typosquats with no lure in the name).
 *
 * tenant / lure / other are PACED: by a given moment of the UTC day a tier may
 * have spent at most max(floor, ceil(quota × elapsed fraction of the day)),
 * with a floor of CT_PACED_FLOOR_FRACTION (10%) of the quota available from
 * 00:00 — so a burst in the first hour cannot spend the day, and the full
 * quota is reachable by 24:00. From 18:00 UTC (CT_IDP_ROLLOVER_HOUR) the
 * tenant tier may also borrow IdP quota the IdP tier is not on pace to need
 * (unused IdP quota minus what the rest of the day would earn at the IdP
 * daily rate), the borrow itself scaled linearly from 0 at 18:00 towards the
 * full surplus at 24:00. The total never exceeds
 * CT_CAPTURES_PER_DAY. Items are taken in tier order within a flush (stable
 * within a tier).
 */

export const CT_CAPTURE_TIERS = ["idp", "tenant", "lure", "other"] as const;
export type CtCaptureTier = (typeof CT_CAPTURE_TIERS)[number];
export type CtTierCounts = Record<CtCaptureTier, number>;

/** Per-tier daily quotas (sum = CT_CAPTURES_PER_DAY). */
export const CT_TIER_QUOTAS: Readonly<CtTierCounts> = { idp: 250, tenant: 100, lure: 40, other: 10 };
/** CertStream-sourced page-capture enqueues per UTC day. */
export const CT_CAPTURES_PER_DAY = CT_TIER_QUOTAS.idp + CT_TIER_QUOTAS.tenant + CT_TIER_QUOTAS.lure + CT_TIER_QUOTAS.other;
/** Share of a paced tier's quota available from 00:00 UTC. */
export const CT_PACED_FLOOR_FRACTION = 0.1;
/** From this UTC hour the tenant tier may borrow IdP quota IdP won't need. */
export const CT_IDP_ROLLOVER_HOUR = 18;
const PACED_TIERS: ReadonlySet<CtCaptureTier> = new Set(["tenant", "lure", "other"]);

export const zeroTierCounts = (): CtTierCounts => ({ idp: 0, tenant: 0, lure: 0, other: 0 });

/** Fraction of the UTC day elapsed at `now` (0 at 00:00, → 1 at 24:00). */
export function utcDayFraction(now: Date): number {
  const ms = now.getUTCHours() * 3_600_000 + now.getUTCMinutes() * 60_000 + now.getUTCSeconds() * 1000 + now.getUTCMilliseconds();
  return Math.min(1, Math.max(0, ms / 86_400_000));
}

/** How many captures a tier may have spent by `now` (before any rollover).
 *  Rounded UP so a paced tier reaches its full quota by the end of the day
 *  (the total stays ≤ CT_CAPTURES_PER_DAY — allocateCtCaptures enforces it). */
export function tierAllowance(tier: CtCaptureTier, now: Date): number {
  const quota = CT_TIER_QUOTAS[tier];
  if (!PACED_TIERS.has(tier)) return quota;
  const floor = Math.ceil(quota * CT_PACED_FLOOR_FRACTION);
  return Math.min(quota, Math.max(floor, Math.ceil(quota * utcDayFraction(now))));
}

/**
 * IdP quota the tenant tier may borrow at `now` given IdP's spend so far:
 * the unused IdP quota minus what IdP would still earn at its daily rate for
 * the rest of the day, itself scaled linearly from 0 at 18:00 UTC towards
 * the full surplus at 24:00 (rounded down — just before midnight it is the
 * surplus minus at most one) — so one flush just after 18:00 cannot enqueue
 * the whole surplus.
 */
export function idpRollover(idpUsed: number, now: Date): number {
  if (now.getUTCHours() < CT_IDP_ROLLOVER_HOUR) return 0;
  const f = utcDayFraction(now);
  const stillNeeded = Math.ceil(CT_TIER_QUOTAS.idp * (1 - f));
  const surplus = Math.max(0, CT_TIER_QUOTAS.idp - Math.max(0, idpUsed) - stillNeeded);
  const start = CT_IDP_ROLLOVER_HOUR / 24;
  const pace = Math.min(1, Math.max(0, (f - start) / (1 - start)));
  return Math.floor(surplus * pace);
}

/**
 * Credential-lure words, matched as whole tokens of the attacker-chosen part
 * of the name (split on `.`, `-`, `_`), with trailing digits ignored
 * (`login2`), or a token made only of lure words (`securelogin`,
 * `loginverify`), or two adjacent tokens that join into one (`sign-in`), or
 * the matched BRAND keyword glued to lure words (`paypallogin`,
 * `metamaskwallet`, `loginpaypal`). Never a substring: accountant, insecure,
 * association, author do not match.
 */
export const CT_LURE_WORDS: readonly string[] = [
  "login", "signin", "verify", "secure", "account", "password", "wallet", "sso", "auth",
];

/** True when `token` is a concatenation of one or more lure words. */
function isLureCompound(token: string): boolean {
  const t = token.replace(/\d+$/, "");
  if (!t || t.length > 64) return false;
  const ok: boolean[] = new Array<boolean>(t.length + 1).fill(false);
  ok[0] = true;
  for (let i = 0; i < t.length; i++) {
    if (!ok[i]) continue;
    for (const w of CT_LURE_WORDS) if (t.startsWith(w, i)) ok[i + w.length] = true;
  }
  return ok[t.length] === true;
}

/**
 * The part of a certificate name an attacker chose: the host with the
 * candidate key's suffix removed (`gcash-login-web.workers.dev` →
 * `gcash-login-web`; `login.acme-x.com` with key `acme-x.com` →
 * `login.acme-x`).
 */
export function ctChosenLabels(host: string, key: string, sharedSuffix: string | null): string {
  const h = host.toLowerCase();
  const suffix = sharedSuffix ? `.${sharedSuffix}` : key.includes(".") ? key.slice(key.indexOf(".")) : "";
  return suffix && h.endsWith(suffix) ? h.slice(0, h.length - suffix.length) : h;
}

/** Shortest brand keyword that may be glued to a lure word (a short keyword
 *  such as "ing" would make accounting / verifying lure names). */
export const CT_MIN_GLUED_BRAND_LENGTH = 5;

/** `token` = brand + lure words, or lure words + brand (digits stripped). */
function isBrandGluedLure(token: string, brand: string): boolean {
  const t = token.replace(/\d+$/, "");
  if (brand.length < CT_MIN_GLUED_BRAND_LENGTH || t.length <= brand.length) return false;
  if (t.startsWith(brand) && isLureCompound(t.slice(brand.length))) return true;
  return t.endsWith(brand) && isLureCompound(t.slice(0, t.length - brand.length));
}

/** True when the attacker-chosen part of the name carries a credential lure.
 *  `brandKeyword` = the matcher's brand keyword for this name, if any. */
export function hasCredentialLure(host: string, key: string, sharedSuffix: string | null, brandKeyword?: string | null): boolean {
  const tokens = ctChosenLabels(host, key, sharedSuffix).split(/[.\-_]+/).filter((t) => t.length > 0);
  const brand = (brandKeyword ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  for (let i = 0; i < tokens.length; i++) {
    if (isLureCompound(tokens[i]!)) return true;
    if (i + 1 < tokens.length && isLureCompound(tokens[i]! + tokens[i + 1]!)) return true;
    if (brand && isBrandGluedLure(tokens[i]!, brand)) return true;
  }
  return false;
}

/**
 * Shared-hosting suffixes whose bare ACCOUNT apex is never served. Cloudflare
 * Workers: a CT certificate names `*.<account>.workers.dev` (the matcher
 * strips `*.`), but `<account>.workers.dev` is a delegated zone with no A
 * record — only `<worker>.<account>.workers.dev` resolves, and the worker's
 * name is not in the certificate (prod 2026-12-05: every CertStream
 * workers.dev capture failed `target unresolvable`). pages.dev is NOT here:
 * a `<project>.pages.dev` apex serves the project.
 */
export const CT_UNSERVED_ACCOUNT_APEX_SUFFIXES: readonly string[] = ["workers.dev"];

/** True when `host` is exactly one label under an unserved-apex suffix
 *  (`acct.workers.dev`) — no page can be rendered there, so CertStream
 *  writes the threat but never enqueues a capture for it. */
export function isUncapturableCtHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^(\*\.)+/, "").replace(/\.+$/, "");
  for (const suf of CT_UNSERVED_ACCOUNT_APEX_SUFFIXES) {
    if (!h.endsWith(`.${suf}`)) continue;
    const label = h.slice(0, h.length - suf.length - 1);
    if (label.length > 0 && !label.includes(".")) return true;
  }
  return false;
}

export interface CtCaptureCandidate {
  /** The certificate name that matched. */
  host: string;
  /** Candidate key (registrable domain or `<tenant>.<shared suffix>`). */
  key: string;
  sharedSuffix: string | null;
  /** tagThreat said IdP-family. */
  idpFamily: boolean;
  /** The brand keyword the matcher credited (PendingMatch.brandMatch), if any. */
  brandKeyword?: string | null;
}

export function ctCaptureTier(c: CtCaptureCandidate): CtCaptureTier {
  if (c.idpFamily) return "idp";
  if (c.sharedSuffix) return "tenant";
  return hasCredentialLure(c.host, c.key, c.sharedSuffix, c.brandKeyword) ? "lure" : "other";
}

export interface CtCaptureAllocation {
  /** Indexes into the input, in enqueue (priority) order. */
  allowed: number[];
  /** Per-tier spend today after this allocation (persist this). */
  usedAfter: CtTierCounts;
  queuedByTier: CtTierCounts;
  cappedByTier: CtTierCounts;
}

const total = (c: CtTierCounts): number => c.idp + c.tenant + c.lure + c.other;

/**
 * Spend today's per-tier budget on `tiers` (one tier per candidate), given
 * what each tier has spent today (`used`) and the time (`now`, for pacing).
 */
export function allocateCtCaptures(
  tiers: readonly CtCaptureTier[],
  used: Readonly<CtTierCounts>,
  now: Date,
): CtCaptureAllocation {
  const order = tiers.map((t, i) => ({ t, i, rank: CT_CAPTURE_TIERS.indexOf(t) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i);
  const n: CtTierCounts = { idp: Math.max(0, used.idp), tenant: Math.max(0, used.tenant), lure: Math.max(0, used.lure), other: Math.max(0, used.other) };
  // The tenant borrow reads IdP's spend AFTER this flush's IdP items (tier
  // order puts them first), so IdP enqueued in the same flush is not lent out.
  const allowance = (t: CtCaptureTier): number =>
    tierAllowance(t, now) + (t === "tenant" ? idpRollover(n.idp, now) : 0);
  const allowed: number[] = [];
  const queuedByTier = zeroTierCounts();
  const cappedByTier = zeroTierCounts();
  for (const { t, i } of order) {
    if (n[t] < allowance(t) && total(n) < CT_CAPTURES_PER_DAY) {
      allowed.push(i);
      queuedByTier[t]++;
      n[t]++;
    } else {
      cappedByTier[t]++;
    }
  }
  return { allowed, usedAfter: n, queuedByTier, cappedByTier };
}

/**
 * Today's per-tier spend from the DO-storage record. A record from another
 * UTC day is zero. A record written before per-tier counters existed
 * ({day, count}) counts its whole total as IdP spend (every CT capture was
 * IdP-family then) — conservative for the IdP tier only.
 */
export function usedFromRecord(rec: unknown, day: string): CtTierCounts {
  if (!rec || typeof rec !== "object") return zeroTierCounts();
  const r = rec as { day?: unknown; count?: unknown; tiers?: unknown };
  if (r.day !== day) return zeroTierCounts();
  const out = zeroTierCounts();
  if (r.tiers && typeof r.tiers === "object") {
    const t = r.tiers as Record<string, unknown>;
    for (const k of CT_CAPTURE_TIERS) {
      const v = t[k];
      out[k] = typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0;
    }
    return out;
  }
  if (typeof r.count === "number" && Number.isFinite(r.count)) out.idp = Math.max(0, r.count);
  return out;
}
