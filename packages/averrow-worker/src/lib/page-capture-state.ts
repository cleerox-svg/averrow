// Averrow — page capture classification + re-capture schedule
// (docs/PHISH_PAGE_CAPTURE_SPEC_2026-10.md "Page state and re-captures",
// migration 0342).
//
// Pure functions only (no D1, no browser): lib/page-capture.ts calls them at
// finalize time and stores the result in page_captures.page_state /
// page_state_reason / next_recapture_at.
//
// The goal is to tell the INITIAL fake login screen (the primary evidence)
// apart from what a later or cloaked visit shows: a takedown notice, an
// anti-bot wall / decoy, a parking lander, or nothing at all. Phrase matching
// is plain `.includes` over bounded, lowercased text — never a regex over
// attacker-controlled input.

export const PAGE_STATES = ["live_login", "takedown", "blocked", "parked_or_empty", "other", "unreachable"] as const;
export type PageState = (typeof PAGE_STATES)[number];

/**
 * Takedown reasons that are DEFINITIVE proof the kit is gone: a provider's
 * phishing interstitial or a suspension notice. An HTTP 404 / 410 / 451
 * (`http_<status>`) is still classified `takedown` for display, but it is NOT
 * definitive — cloaking kits answer scanners with a 404 — so it never ends a
 * re-capture chain.
 */
export const DEFINITIVE_TAKEDOWN_REASONS: readonly string[] = ["cf_phishing_interstitial", "suspension_notice"];

/** True when a capture ends its threat's re-capture chain: `live_login` (we
 *  have the kit) or a definitive takedown. */
export function endsRecaptureChain(state: PageState | null, reason: string | null): boolean {
  if (state === "live_login") return true;
  return state === "takedown" && reason !== null && DEFINITIVE_TAKEDOWN_REASONS.includes(reason);
}

/** SQL twin of endsRecaptureChain over a page_captures alias (`o.`). */
export function chainTerminalSql(alias: string): string {
  const reasons = DEFINITIVE_TAKEDOWN_REASONS.map((r) => `'${r}'`).join(", ");
  return `(${alias}page_state = 'live_login' OR (${alias}page_state = 'takedown' AND ${alias}page_state_reason IN (${reasons})))`;
}

/** States whose screenshot is never linked as takedown evidence (they show
 *  no kit: a takedown notice, a lander, or nothing). */
export const NON_EVIDENCE_STATES: readonly PageState[] = ["takedown", "parked_or_empty", "unreachable"];

/** Hours after the FIRST capture of a threat at which automatic re-captures
 *  1, 2 and 3 are due. */
export const RECAPTURE_OFFSETS_HOURS: readonly number[] = [6, 24, 72];

/** Must equal page-capture.ts OFFSITE_REDIRECT_WALL (kept here so this module
 *  has no import cycle). */
const OFFSITE_WALL = "offsite_redirect";

const MAX_TITLE_CHARS = 1024;
const MAX_BODY_CHARS = 8192;
/** Visible text at or below this many non-space characters, with no form and
 *  no input, reads as an empty page. */
const EMPTY_TEXT_MAX = 40;

/**
 * Cloudflare's phishing interstitial (served with HTTP 403 in front of a
 * hostname Cloudflare flagged): title "Suspected Phishing | Cloudflare",
 * heading "Warning: Suspected Phishing Site Ahead!", and the line that the
 * link "has been flagged as phishing". Proof the provider acted — a takedown,
 * never an anti-bot wall.
 */
export const CF_PHISHING_TITLE_PHRASES: readonly string[] = ["suspected phishing"];
export const CF_PHISHING_BODY_PHRASES: readonly string[] = [
  "suspected phishing site ahead",
  "has been flagged as phishing",
  "this website has been reported for potential phishing",
];

/**
 * Registrar / host suspension and removal notices. Matched in the title OR the
 * visible text. Deliberately specific: a lure page saying "your account has
 * been suspended — sign in to restore it" carries a credential field and is
 * classified live_login before this list is consulted.
 */
export const SUSPENSION_PHRASES: readonly string[] = [
  "this domain has been suspended",
  "this domain is suspended",
  "domain has been suspended",
  "this account has been suspended",
  "this site has been suspended",
  "this website has been suspended",
  "website is suspended",
  "site has been suspended",
  "this site has been disabled",
  "this website has been disabled",
  "has been disabled for violating",
  "this site has been taken down",
  "this website has been taken down",
  "has been removed for violating",
  "suspended due to phishing",
  "suspended for phishing",
  "domain has been blocked due to abuse",
  "this domain has been disabled",
];
/** Short generic notices — only trusted in the TITLE (in body text they are
 *  common lure wording). */
export const SUSPENSION_TITLE_PHRASES: readonly string[] = [
  "account suspended",
  "site suspended",
  "website suspended",
  "domain suspended",
  "suspended domain",
  "site disabled",
];

/** HTTP statuses that, with no credential field, mean the page is gone. */
export const TAKEDOWN_HTTP_STATUSES: readonly number[] = [404, 410, 451];

/** Parking / placeholder / default-server pages (title or visible text). */
export const PARKED_PHRASES: readonly string[] = [
  "this domain may be for sale",
  "this domain is for sale",
  "domain is for sale",
  "buy this domain",
  "the domain name is for sale",
  "domain parking",
  "parked free",
  "parked domain",
  "this domain is parked",
  "related searches",
  "future home of",
  "coming soon",
  "under construction",
  "welcome to nginx",
  "apache2 ubuntu default page",
  "apache2 debian default page",
  "it works!",
  "default web site page",
  "web server's default page",
  "domain not configured",
  "website coming soon",
];
/** Final-URL paths of the common parking landers (e.g. `/lander`). */
const PARKED_PATHS: readonly string[] = ["/lander", "/park", "/parked"];

export interface PageStateInput {
  httpStatus: number | null;
  title: string;
  bodyText: string;
  formActions: string[];
  finalUrl: string | null;
  /** detectAntiBotWall's verdict (offsite_redirect | cf_challenge | blank_page | null). */
  antiBotWall: string | null;
  /** Visible password inputs (null = the driver did not report). */
  passwordFields: number | null;
  /** Visible email / username-like inputs (null = not reported). */
  identityInputs: number | null;
  /** An identity input sits inside a <form> or beside a submit control. */
  identityNearForm: boolean;
  /** An IOK phishing-kit rule matched the capture. */
  kitMatched: boolean;
}

export interface PageStateVerdict {
  state: PageState;
  /** Short machine reason, e.g. `password_field`, `cf_phishing_interstitial`, `http_404`. */
  reason: string;
}

function includesAny(text: string, phrases: readonly string[]): boolean {
  for (const p of phrases) if (text.includes(p)) return true;
  return false;
}

function pathOf(url: string | null): string {
  if (!url) return "";
  try {
    return new URL(url).pathname.toLowerCase().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/** 2xx / 3xx final response, or no status at all (the page committed but the
 *  load event never fired — it still rendered). */
function renderedOk(status: number | null): boolean {
  return status === null || (status >= 200 && status < 400);
}

/**
 * Classify one stored capture. Precedence (first match wins):
 *   1. off-site decoy redirect                     → blocked
 *   2. Cloudflare phishing interstitial            → takedown
 *   3. rendered OK, no wall, credential field / kit → live_login
 *   4. suspension / removal notice                 → takedown
 *   5. HTTP 404/410/451 with no credential field   → takedown
 *   6. anti-bot wall (cf_challenge / blank_page)   → blocked
 *   7. parking phrase / lander path / empty page   → parked_or_empty
 *   8. anything else                               → other
 */
export function classifyCapturePage(input: PageStateInput): PageStateVerdict {
  const title = input.title.toLowerCase().slice(0, MAX_TITLE_CHARS);
  const body = input.bodyText.toLowerCase().slice(0, MAX_BODY_CHARS);
  const wall = input.antiBotWall;
  const pw = Math.max(0, input.passwordFields ?? 0);
  const ident = Math.max(0, input.identityInputs ?? 0);

  if (wall === OFFSITE_WALL) return { state: "blocked", reason: OFFSITE_WALL };

  if (includesAny(title, CF_PHISHING_TITLE_PHRASES) || includesAny(body, CF_PHISHING_BODY_PHRASES)) {
    return { state: "takedown", reason: "cf_phishing_interstitial" };
  }

  if (renderedOk(input.httpStatus) && wall === null) {
    if (pw > 0) return { state: "live_login", reason: "password_field" };
    if (ident > 0 && input.identityNearForm) return { state: "live_login", reason: "identity_field" };
    if (input.kitMatched) return { state: "live_login", reason: "kit_match" };
  }

  if (includesAny(title, SUSPENSION_PHRASES) || includesAny(body, SUSPENSION_PHRASES) || includesAny(title, SUSPENSION_TITLE_PHRASES)) {
    return { state: "takedown", reason: "suspension_notice" };
  }

  if (input.httpStatus !== null && TAKEDOWN_HTTP_STATUSES.includes(input.httpStatus) && pw === 0 && ident === 0) {
    return { state: "takedown", reason: `http_${input.httpStatus}` };
  }

  if (wall) return { state: "blocked", reason: wall };

  if (includesAny(title, PARKED_PHRASES) || includesAny(body, PARKED_PHRASES)) {
    return { state: "parked_or_empty", reason: "parking_page" };
  }
  const path = pathOf(input.finalUrl);
  if (PARKED_PATHS.some((p) => path === p || path.endsWith(p))) {
    return { state: "parked_or_empty", reason: "lander_path" };
  }
  const visible = body.replace(/\s+/g, "").length;
  if (visible <= EMPTY_TEXT_MAX && input.formActions.length === 0 && pw === 0 && ident === 0) {
    return { state: "parked_or_empty", reason: "empty_page" };
  }
  return { state: "other", reason: "rendered" };
}

/**
 * Error fragments of a dead target (the browser or our DNS pre-check could not
 * reach it at all). A timeout or a crash is NOT dead — the row's page_state
 * stays NULL.
 */
export const DEAD_TARGET_ERRORS: readonly string[] = [
  "err_name_not_resolved",
  "err_name_resolution_failed",
  "err_connection_reset",
  "err_connection_refused",
  "err_connection_closed",
  "err_connection_failed",
  "err_address_unreachable",
  "err_address_invalid",
  "err_empty_response",
  "target unresolvable",
  "navigation unresolvable",
];

/** page_state for a capture that ended `failed`: `unreachable` for a dead
 *  target, else null (timeouts, refusals, crashes stay unclassified). */
export function classifyCaptureFailure(error: string, refused: boolean): PageState | null {
  if (refused) return null;
  const e = error.toLowerCase().slice(0, 2000);
  return includesAny(e, DEAD_TARGET_ERRORS) ? "unreachable" : null;
}

export interface RecaptureInput {
  /** Manual captures never start or continue a chain. */
  requestedBy: string | null;
  /** 0 = the first capture, 1..3 = re-captures. */
  seq: number;
  /** The capture's state (null = failed but not a dead target, or unclassified). */
  state: PageState | null;
  /** page_state_reason — decides whether a `takedown` is definitive. */
  reason: string | null;
  /** When the threat's FIRST capture was created. */
  baseAt: Date;
  now: Date;
}

/**
 * When the next automatic re-capture is due, or null when the chain stops:
 * manual capture, live_login or a DEFINITIVE takedown (endsRecaptureChain —
 * an http_404/410/451 takedown keeps the schedule), or all three re-captures
 * spent. A due time already in the past is clamped to `now`.
 */
export function nextRecaptureAt(input: RecaptureInput): Date | null {
  if (input.requestedBy !== null) return null;
  if (endsRecaptureChain(input.state, input.reason)) return null;
  const seq = Math.max(0, Math.floor(input.seq));
  const hours = RECAPTURE_OFFSETS_HOURS[seq];
  if (hours === undefined) return null;
  const due = input.baseAt.getTime() + hours * 3_600_000;
  return new Date(Math.max(due, input.now.getTime()));
}
