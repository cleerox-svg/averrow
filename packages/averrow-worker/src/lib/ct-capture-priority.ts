/**
 * CertStream page-capture budget: which freshly written CT threats get a
 * browser capture (durableObjects/CertStreamMonitor.ts flushMatches). Pure;
 * unit-tested in test/ct-capture-priority.test.ts.
 *
 * CertStream writes ~5,300 threats/day; the shared page_capture queue
 * renders CAPTURE_BATCH (8) pages per 10-min tick (~1,150/day, shared with
 * every other enqueuer and the re-capture chain). So CT gets a daily budget
 * (CT_CAPTURES_PER_DAY) and spends it best-first:
 *
 *   tier 1 `idp`    — IdP-family hosts (tagThreat → isIdpFamilyTag);
 *   tier 2 `tenant` — a name on a shared-hosting / SaaS tenant suffix
 *                     (pages.dev, workers.dev, … — CtCandidate.sharedSuffix):
 *                     throwaway attacker hosting, usually live on day one;
 *   tier 3 `lure`   — a credential-lure word in the name (CT_LURE_WORDS);
 *   tier 4 `other`  — the rest (brand typosquats with no lure in the name).
 *
 * Within a flush items are taken in tier order (stable within a tier). The
 * last CT_CAPTURE_PRIORITY_RESERVE captures of the day are reserved for tiers
 * 1-2, so bulk lower-tier names cannot spend the whole budget before the
 * day's best candidates arrive.
 */

/** CertStream-sourced page-capture enqueues per UTC day. */
export const CT_CAPTURES_PER_DAY = 400;
/** The last N of the daily budget: tiers 1-2 (idp, tenant) only. */
export const CT_CAPTURE_PRIORITY_RESERVE = 100;

export const CT_CAPTURE_TIERS = ["idp", "tenant", "lure", "other"] as const;
export type CtCaptureTier = (typeof CT_CAPTURE_TIERS)[number];
/** Tiers that may spend the reserve. */
const RESERVE_TIERS: ReadonlySet<CtCaptureTier> = new Set(["idp", "tenant"]);

/**
 * Credential-lure words. A long word matches anywhere inside a label token
 * (`gcash-login-web`, `securelogin`); the short ones (`sso`, `auth`) only as
 * a whole token or a token prefix (`ssoportal`, `authverify`) — as plain
 * substrings they fire on ordinary words (association, lesson). `author…`
 * is not `auth` unless it is `authoriz…` / `authoris…`.
 */
export const CT_LURE_WORDS: readonly string[] = ["login", "signin", "verify", "secure", "account", "password", "wallet"];
const CT_SHORT_LURE_WORDS: readonly string[] = ["sso", "auth"];

function tokenIsShortLure(token: string): boolean {
  for (const w of CT_SHORT_LURE_WORDS) {
    if (!token.startsWith(w)) continue;
    if (w === "auth" && token.startsWith("author") && !token.startsWith("authoriz") && !token.startsWith("authoris")) continue;
    return true;
  }
  return false;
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

/** True when the attacker-chosen part of the name carries a credential lure. */
export function hasCredentialLure(host: string, key: string, sharedSuffix: string | null): boolean {
  const tokens = ctChosenLabels(host, key, sharedSuffix).split(/[.\-_]+/).filter((t) => t.length > 0);
  for (const t of tokens) {
    if (CT_LURE_WORDS.some((w) => t.includes(w))) return true;
    if (tokenIsShortLure(t)) return true;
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
}

export function ctCaptureTier(c: CtCaptureCandidate): CtCaptureTier {
  if (c.idpFamily) return "idp";
  if (c.sharedSuffix) return "tenant";
  return hasCredentialLure(c.host, c.key, c.sharedSuffix) ? "lure" : "other";
}

export type CtTierCounts = Record<CtCaptureTier, number>;
const zeroCounts = (): CtTierCounts => ({ idp: 0, tenant: 0, lure: 0, other: 0 });

export interface CtCaptureAllocation {
  /** Indexes into the input, in enqueue (priority) order. */
  allowed: number[];
  /** Captures used today after this allocation. */
  usedAfter: number;
  queuedByTier: CtTierCounts;
  cappedByTier: CtTierCounts;
}

/**
 * Spend today's budget on `tiers` (one tier per candidate): priority order,
 * stable within a tier; tiers 3-4 stop once `used` reaches
 * `perDay - reserve`, tiers 1-2 may go up to `perDay`.
 */
export function allocateCtCaptures(
  tiers: readonly CtCaptureTier[],
  used: number,
  perDay: number = CT_CAPTURES_PER_DAY,
  reserve: number = CT_CAPTURE_PRIORITY_RESERVE,
): CtCaptureAllocation {
  const order = tiers.map((t, i) => ({ t, i, rank: CT_CAPTURE_TIERS.indexOf(t) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i);
  const openLimit = Math.max(0, perDay - reserve);
  let n = Math.max(0, used);
  const allowed: number[] = [];
  const queuedByTier = zeroCounts();
  const cappedByTier = zeroCounts();
  for (const { t, i } of order) {
    const limit = RESERVE_TIERS.has(t) ? perDay : openLimit;
    if (n < limit) {
      allowed.push(i);
      queuedByTier[t]++;
      n++;
    } else {
      cappedByTier[t]++;
    }
  }
  return { allowed, usedAfter: n, queuedByTier, cappedByTier };
}
