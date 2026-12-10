/**
 * Hosting-provider fill for FRESH threats that already have coordinates
 * (Cartographer Phase 1b, 2026-12-10).
 *
 * Why: Cartographer's other geo phases never revisit a row that has `lat`
 * but no `hosting_provider_id` — Phase 0 needs `enriched_at IS NULL`,
 * Phase 1 needs `lat IS NULL`, and Phase 0.5 (GeoLite2) writes lat / ASN
 * but never a provider. The enrichment pipeline's Stage 2 used to cover
 * that residual through an unindexed full scan of `threats`; it was removed
 * the same day, and this pass replaces it on an index.
 *
 * SCALE — read before raising anything. Prod (2026-12-10): ~380K rows have
 * an IP and no provider, ~372K of them with coordinates, ~6.4K new per day.
 * This pass does at most PROVIDER_FILL_LOOKUPS (10) ipinfo lookups per
 * hourly run — the monthly ipinfo budget (GEO_MONTHLY_LIMIT, shared with
 * Phase 1) cannot pay for more — so it keeps up with only a FRACTION of
 * fresh rows (~240 IPs/day against ~6.4K rows/day) and never touches the
 * backlog. Draining the backlog needs an offline ASN → provider database
 * (follow-up), not more ipinfo calls.
 *
 * So it spends those lookups on the NEWEST rows: a descending keyset walk
 * over the partial index `idx_threats_ip_no_provider` (migration 0322,
 * `IP_NO_PROVIDER_SQL`, entries (created_at, rowid)), bounded below at
 * PROVIDER_FILL_MAX_AGE_DAYS (7). Each run reads one page of at most
 * PROVIDER_FILL_PAGE index entries below the KV cursor; the SQL carries only
 * the index's own predicate plus the key range, so the page is a range SEEK
 * (has-coordinates / not-private are applied in code and can never turn the
 * LIMIT into an unbounded walk). Rows still missing `lat` are skipped (Phase
 * 0 / 1's work). The cursor resets to the TOP (newest row) when the page
 * comes back short (reached the 7-day floor) or the walk started more than
 * PROVIDER_FILL_SWEEP_RESET_HOURS ago — new rows arrive far faster than the
 * walk descends, so without the age reset it would drift into old data.
 * Rows older than 7 days are never read.
 *
 * Attempt guard: the cursor moves past every row whose IP was ANSWERED
 * (geo, or an empty answer) or ATTEMPTED and failed for any reason other
 * than HTTP 429 — so one dead IP can never pin the walk. It stops before
 * the first eligible row whose IP was not tried (lookup cap reached, 429,
 * monthly budget exhausted); that row is retried next run. A row ipinfo
 * could not fix is retried only when a later sweep reaches it again (at
 * most once per reset period while it is still near the top).
 *
 * Lookups: the same ipinfo `batchGeoLookup` + `normalizeProvider` +
 * `upsertHostingProvider` path Phase 1 uses; columns are only filled while
 * still NULL. An unusable `INDEXED BY` hint returns an empty page (never an
 * unhinted, possibly full-table walk). Never throws.
 */
import type { Env } from "../types";
import { batchGeoLookup, isPrivateIP, normalizeProvider, upsertHostingProvider } from "./geoip";
import { IP_NO_PROVIDER_SQL } from "./threat-rescan-predicates";
import { isIndexHintError } from "./indexed-by-fallback";

export const PROVIDER_FILL_CURSOR_KEY = "carto:provider_fill:cursor";
/** Index entries read per run. */
export const PROVIDER_FILL_PAGE = 200;
/** ipinfo lookups per run (5 without a token — batchGeoLookup's own cap). */
export const PROVIDER_FILL_LOOKUPS = 10;
/** Rows older than this are never read (the backlog needs an ASN database). */
export const PROVIDER_FILL_MAX_AGE_DAYS = 7;
/** A walk older than this restarts at the newest row. */
export const PROVIDER_FILL_SWEEP_RESET_HOURS = 6;
const CURSOR_TTL_S = 2 * 86_400;
/** Keyset start above every real row. */
const TOP: Cursor = { c: "9999-12-31 23:59:59", r: Number.MAX_SAFE_INTEGER, s: 0 };

/** ?1/?2 = cursor (created_at, rowid), exclusive; ?3 = the 7-day floor. */
export const PROVIDER_FILL_SELECT_SQL = `
  SELECT rowid AS rid, id, ip_address, created_at, lat, is_private_ip
    FROM threats INDEXED BY idx_threats_ip_no_provider
   WHERE ${IP_NO_PROVIDER_SQL}
     AND created_at <= ?1 AND (created_at < ?1 OR rowid < ?2)
     AND created_at >= ?3
   ORDER BY created_at DESC, rowid DESC
   LIMIT ${PROVIDER_FILL_PAGE}`;

interface FillRow {
  rid: number;
  id: string;
  ip_address: string | null;
  created_at: string | null;
  lat: number | null;
  is_private_ip: number | null;
}

/** c / r = keyset position; s = epoch ms the current walk started at the top. */
interface Cursor { c: string; r: number; s: number }

export interface ProviderFillResult {
  scanned: number;
  eligible: number;
  looked_up: number;
  filled: number;
  /** The walk reached the 7-day floor; the next run starts at the top. */
  wrapped: boolean;
  /** This run started at the top (no cursor, or the walk was too old). */
  from_top: boolean;
  error: string | null;
}

function parseCursor(raw: string | null): Cursor | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Cursor>;
    if (typeof v.c === "string" && typeof v.r === "number" && typeof v.s === "number") return { c: v.c, r: v.r, s: v.s };
  } catch { /* fall through */ }
  return null;
}

/** `YYYY-MM-DD HH:MM:SS` (threats.created_at's datetime('now') format). */
const sqlTs = (ms: number): string => new Date(ms).toISOString().replace("T", " ").slice(0, 19);

const isEligible = (r: FillRow): boolean =>
  r.lat !== null && r.lat !== undefined && !r.is_private_ip &&
  !!r.ip_address && r.ip_address !== "" && !isPrivateIP(r.ip_address);

export async function fillMissingProviders(env: Env): Promise<ProviderFillResult> {
  const out: ProviderFillResult = {
    scanned: 0, eligible: 0, looked_up: 0, filled: 0, wrapped: false, from_top: false, error: null,
  };
  try {
    const now = Date.now();
    let cursorRaw: string | null = null;
    try { cursorRaw = await env.CACHE.get(PROVIDER_FILL_CURSOR_KEY); } catch { /* start at the top */ }
    let cursor = parseCursor(cursorRaw);
    if (!cursor || now - cursor.s > PROVIDER_FILL_SWEEP_RESET_HOURS * 3_600_000) {
      cursor = { ...TOP, s: now };
      out.from_top = true;
    }
    const floor = sqlTs(now - PROVIDER_FILL_MAX_AGE_DAYS * 86_400_000);

    let rows: FillRow[];
    try {
      const page = await env.DB.prepare(PROVIDER_FILL_SELECT_SQL).bind(cursor.c, cursor.r, floor).all<FillRow>();
      rows = page.results ?? [];
    } catch (err) {
      // Never fall back to an unhinted query: it may walk the whole table.
      if (isIndexHintError(err)) {
        out.error = "idx_threats_ip_no_provider unusable — page skipped";
        return out;
      }
      throw err;
    }
    out.scanned = rows.length;

    // Walk newest-first; stop taking candidates once the lookup cap is
    // reached so the cursor never skips an un-tried eligible row.
    const cap = env.IPINFO_TOKEN ? PROVIDER_FILL_LOOKUPS : Math.min(5, PROVIDER_FILL_LOOKUPS);
    const handled: FillRow[] = [];
    const candidates: FillRow[] = [];
    const ips = new Set<string>();
    for (const r of rows) {
      if (isEligible(r)) {
        const ip = r.ip_address as string;
        if (!ips.has(ip) && ips.size >= cap) break;
        ips.add(ip);
        candidates.push(r);
      }
      handled.push(r);
    }
    out.eligible = candidates.length;

    // IPs whose rows the cursor may move past: answered, or attempted and
    // failed for a reason other than 429.
    const tried = new Set<string>();
    if (ips.size > 0) {
      const { results, attempted, answeredEmpty, rateLimitedIp } =
        await batchGeoLookup([...ips], env.CACHE, env.IPINFO_TOKEN);
      out.looked_up = attempted.size - (rateLimitedIp ? 1 : 0);
      for (const ip of results.keys()) tried.add(ip);
      for (const ip of answeredEmpty) tried.add(ip);
      for (const ip of attempted) if (ip !== rateLimitedIp) tried.add(ip);
      for (const r of candidates) {
        const geo = results.get(r.ip_address as string);
        if (!geo) continue;
        const name = normalizeProvider(geo.isp, geo.org);
        if (!name) continue;
        try {
          const providerId = await upsertHostingProvider(env.DB, name, geo.as, geo.countryCode);
          const res = await env.DB.prepare(
            `UPDATE threats SET
               hosting_provider_id = COALESCE(hosting_provider_id, ?),
               asn = COALESCE(asn, ?),
               country_code = COALESCE(country_code, ?)
             WHERE id = ?`,
          ).bind(providerId, geo.as, geo.countryCode, r.id).run();
          out.filled += res.meta?.changes ?? 0;
        } catch (err) {
          if (!out.error) out.error = err instanceof Error ? err.message : String(err);
        }
      }
    }

    // Advance past handled rows up to the first eligible row whose IP was
    // not tried (cap / 429 / budget) — that one is retried next run.
    let last: FillRow | undefined;
    let stopped = false;
    for (const r of handled) {
      if (isEligible(r) && !tried.has(r.ip_address as string)) { stopped = true; break; }
      last = r;
    }
    const reachedFloor = !stopped && handled.length === rows.length && rows.length < PROVIDER_FILL_PAGE;
    try {
      if (reachedFloor) {
        out.wrapped = true;
        await env.CACHE.delete(PROVIDER_FILL_CURSOR_KEY);
      } else {
        const next: Cursor = last ? { c: last.created_at ?? "", r: last.rid, s: cursor.s } : cursor;
        await env.CACHE.put(PROVIDER_FILL_CURSOR_KEY, JSON.stringify(next), { expirationTtl: CURSOR_TTL_S });
      }
    } catch { /* cursor is best-effort: worst case the page is re-read */ }
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err);
  }
  return out;
}
