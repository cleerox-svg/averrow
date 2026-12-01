/**
 * iTunes Search API result shapes + normalisation.
 *
 * The Worker no longer calls the iTunes Search API itself: Apple rate-limits
 * per source IP, and the Worker egresses from Cloudflare IPs shared with many
 * tenants, so the budget was gone before our first call (prod 2026-11-30:
 * 20/20 searches HTTP 429). The search runs on GitHub Actions runners
 * (`scripts/app-store-search.mjs`, `.github/workflows/app-store-search.yml`)
 * and posts Apple's raw `results` objects to
 * `POST /api/internal/app-store/ingest`. This module turns those UNTRUSTED
 * objects into `ITunesApp`s: `sanitizeITunesRawApp` type-checks and caps
 * every field, `normalizeITunesApp` keeps software apps only.
 *
 * Search parameters the runner uses (keep in sync with the script):
 *   term=<brand name>&media=software&entity=software,iPadSoftware&country=US&limit=50
 */

export interface ITunesApp {
  app_id: string;           // trackId
  bundle_id: string | null; // CFBundleIdentifier
  app_name: string;         // trackName
  developer_name: string | null;
  developer_id: string | null;
  seller_url: string | null;
  app_url: string | null;   // trackViewUrl
  icon_url: string | null;  // artworkUrl512 preferred
  price: number | null;
  currency: string | null;
  rating: number | null;
  rating_count: number | null;
  release_date: string | null;
  store_updated_at: string | null;
  version: string | null;
  categories: string[];
  description: string | null;
  country: string;
}

export interface ITunesRawApp {
  trackId?: number;
  bundleId?: string;
  trackName?: string;
  sellerName?: string;
  artistId?: number;
  sellerUrl?: string;
  trackViewUrl?: string;
  artworkUrl512?: string;
  artworkUrl100?: string;
  artworkUrl60?: string;
  price?: number;
  currency?: string;
  averageUserRating?: number;
  userRatingCount?: number;
  releaseDate?: string;
  currentVersionReleaseDate?: string;
  version?: string;
  genres?: string[];
  description?: string;
  wrapperType?: string;
  kind?: string;
}

/** Country every search runs against (the runner passes `country=US`). */
export const ITUNES_SEARCH_COUNTRY = "US";

/**
 * Per-field caps for runner-supplied raw app objects. The runner trims to
 * these before posting (`scripts/app-store-search.mjs` mirrors them); the
 * Worker rejects anything longer instead of silently truncating, so a
 * broken runner is visible.
 */
export const ITUNES_RAW_STRING_CAPS: Readonly<Record<string, number>> = {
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
export const ITUNES_RAW_MAX_GENRES = 30;
export const ITUNES_RAW_GENRE_MAX_CHARS = 100;

const NUMBER_FIELDS = ["price", "averageUserRating", "userRatingCount"] as const;

/** Store-page hosts a trackViewUrl may point at. */
const STORE_PAGE_HOSTS = new Set(["apps.apple.com", "itunes.apple.com"]);
/** Apple's artwork CDN: mzstatic.com and its subdomains (is1-ssl.mzstatic.com, …). */
const ARTWORK_HOST_SUFFIX = ".mzstatic.com";

type UrlRule = (u: URL) => boolean;
const isStorePage: UrlRule = (u) => STORE_PAGE_HOSTS.has(u.hostname);
const isArtwork: UrlRule = (u) => u.hostname === "mzstatic.com" || u.hostname.endsWith(ARTWORK_HOST_SUFFIX);
const anyHost: UrlRule = () => true;

/**
 * URL fields and the hosts each may point at. These values are rendered as
 * links / images in staff and tenant UIs, so a value that is not an https
 * URL on the expected host is DROPPED (null) — the app itself is kept.
 */
export const ITUNES_URL_RULES: Readonly<Record<string, UrlRule>> = {
  trackViewUrl: isStorePage,
  artworkUrl512: isArtwork,
  artworkUrl100: isArtwork,
  artworkUrl60: isArtwork,
  sellerUrl: anyHost,
};

/** https, no credentials, and the field's host rule; else null. */
export function safeITunesUrl(field: string, value: string): string | null {
  const rule = ITUNES_URL_RULES[field];
  if (!rule) return value;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "") return null;
  return rule(u) ? value : null;
}
const ID_FIELDS = ["trackId", "artistId"] as const;

export type SanitizeResult = { ok: true; app: ITunesRawApp } | { ok: false; error: string };

/**
 * Type-check and cap one untrusted raw iTunes object. Unknown keys are
 * dropped; a known key with the wrong type or over its cap is an error;
 * `null` counts as absent; a URL field failing its scheme / host rule
 * (`ITUNES_URL_RULES`) is dropped, keeping the app.
 */
export function sanitizeITunesRawApp(raw: unknown): SanitizeResult {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "app is not an object" };
  }
  const o = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [field, cap] of Object.entries(ITUNES_RAW_STRING_CAPS)) {
    const v = o[field];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") return { ok: false, error: `${field} must be a string` };
    if (v.length > cap) return { ok: false, error: `${field} exceeds ${cap} chars` };
    const safe = safeITunesUrl(field, v);
    if (safe !== null) out[field] = safe;
  }
  for (const field of ID_FIELDS) {
    const v = o[field];
    if (v === undefined || v === null) continue;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
      return { ok: false, error: `${field} must be a positive integer` };
    }
    out[field] = v;
  }
  for (const field of NUMBER_FIELDS) {
    const v = o[field];
    if (v === undefined || v === null) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      return { ok: false, error: `${field} must be a non-negative number` };
    }
    out[field] = v;
  }
  const genres = o.genres;
  if (genres !== undefined && genres !== null) {
    if (!Array.isArray(genres) || genres.length > ITUNES_RAW_MAX_GENRES) {
      return { ok: false, error: `genres must be an array of at most ${ITUNES_RAW_MAX_GENRES}` };
    }
    for (const g of genres) {
      if (typeof g !== "string" || g.length > ITUNES_RAW_GENRE_MAX_CHARS) {
        return { ok: false, error: `genres entries must be strings of at most ${ITUNES_RAW_GENRE_MAX_CHARS} chars` };
      }
    }
    out.genres = genres;
  }
  return { ok: true, app: out as ITunesRawApp };
}

/** Raw → ITunesApp; null for non-software results or rows without id/name. */
export function normalizeITunesApp(raw: ITunesRawApp, country: string = ITUNES_SEARCH_COUNTRY): ITunesApp | null {
  if (!raw.trackId || !raw.trackName) return null;
  // Only software (apps). iTunes returns music/movies/etc. when media isn't filtered.
  if (raw.wrapperType && raw.wrapperType !== "software") return null;

  return {
    app_id: String(raw.trackId),
    bundle_id: raw.bundleId ?? null,
    app_name: raw.trackName,
    developer_name: raw.sellerName ?? null,
    developer_id: raw.artistId != null ? String(raw.artistId) : null,
    seller_url: raw.sellerUrl ?? null,
    app_url: raw.trackViewUrl ?? null,
    icon_url: raw.artworkUrl512 ?? raw.artworkUrl100 ?? raw.artworkUrl60 ?? null,
    price: raw.price ?? null,
    currency: raw.currency ?? null,
    rating: raw.averageUserRating ?? null,
    rating_count: raw.userRatingCount ?? null,
    release_date: raw.releaseDate ?? null,
    store_updated_at: raw.currentVersionReleaseDate ?? null,
    version: raw.version ?? null,
    categories: raw.genres ?? [],
    description: raw.description ?? null,
    country,
  };
}
