/**
 * Hosting-provider fill for threats that already have coordinates
 * (Cartographer Phase 1b, 2026-12-10).
 *
 * Why: Cartographer's other geo phases never revisit a row that has `lat`
 * but no `hosting_provider_id` — Phase 0 needs `enriched_at IS NULL`,
 * Phase 1 needs `lat IS NULL`, and Phase 0.5 (GeoLite2) writes lat / ASN
 * but never a provider. The enrichment pipeline's Stage 2 used to cover
 * that residual through an unindexed full scan of `threats`; it was removed
 * the same day, and this pass replaces it on an index.
 *
 * Read: one keyset page over the partial index `idx_threats_ip_no_provider`
 * (migration 0322, `IP_NO_PROVIDER_SQL`, keyed by created_at; every entry is
 * (created_at, rowid)). The SQL carries only the index's own predicate plus
 * the keyset range, so the page is a range SEEK reading at most
 * PROVIDER_FILL_PAGE index entries (+ their rows); the other conditions —
 * has coordinates, not a private IP — are applied in code, so they can
 * never turn the LIMIT into an unbounded walk. Rows still missing `lat` are
 * skipped: they are Phase 0 / Phase 1's work.
 *
 * Attempt guard: a KV keyset cursor (`PROVIDER_FILL_CURSOR_KEY`). Each run
 * continues after the last row it handled, so a row ipinfo cannot fix is
 * not picked again until the cursor wraps (a short page = the end of the
 * index; the cursor is then cleared and the next run starts over).
 *
 * Lookups: the same ipinfo `batchGeoLookup` + `normalizeProvider` +
 * `upsertHostingProvider` path Phase 1 uses, at most PROVIDER_FILL_LOOKUPS
 * per run (shares the monthly ipinfo budget guard in batchGeoLookup).
 * Never throws.
 */
import type { Env } from "../types";
import { batchGeoLookup, isPrivateIP, normalizeProvider, upsertHostingProvider } from "./geoip";
import { IP_NO_PROVIDER_SQL } from "./threat-rescan-predicates";
import { withIndexHintFallback } from "./indexed-by-fallback";

export const PROVIDER_FILL_CURSOR_KEY = "carto:provider_fill:cursor";
/** Index entries read per run. */
export const PROVIDER_FILL_PAGE = 200;
/** ipinfo lookups per run (5 without a token — batchGeoLookup's own cap). */
export const PROVIDER_FILL_LOOKUPS = 10;
const CURSOR_TTL_S = 7 * 86_400;

export const PROVIDER_FILL_SELECT_SQL = `
  SELECT rowid AS rid, id, ip_address, created_at, lat, is_private_ip
    FROM threats INDEXED BY idx_threats_ip_no_provider
   WHERE ${IP_NO_PROVIDER_SQL}
     AND created_at >= ?1 AND (created_at > ?1 OR rowid > ?2)
   ORDER BY created_at, rowid
   LIMIT ${PROVIDER_FILL_PAGE}`;

interface FillRow {
  rid: number;
  id: string;
  ip_address: string | null;
  created_at: string | null;
  lat: number | null;
  is_private_ip: number | null;
}

interface Cursor { c: string; r: number }

export interface ProviderFillResult {
  scanned: number;
  eligible: number;
  looked_up: number;
  filled: number;
  wrapped: boolean;
  error: string | null;
}

function parseCursor(raw: string | null): Cursor {
  if (!raw) return { c: "", r: 0 };
  try {
    const v = JSON.parse(raw) as Partial<Cursor>;
    if (typeof v.c === "string" && typeof v.r === "number") return { c: v.c, r: v.r };
  } catch { /* fall through */ }
  return { c: "", r: 0 };
}

const isEligible = (r: FillRow): boolean =>
  r.lat !== null && r.lat !== undefined && !r.is_private_ip &&
  !!r.ip_address && r.ip_address !== "" && !isPrivateIP(r.ip_address);

export async function fillMissingProviders(env: Env): Promise<ProviderFillResult> {
  const out: ProviderFillResult = { scanned: 0, eligible: 0, looked_up: 0, filled: 0, wrapped: false, error: null };
  try {
    let cursorRaw: string | null = null;
    try { cursorRaw = await env.CACHE.get(PROVIDER_FILL_CURSOR_KEY); } catch { /* start over */ }
    const cursor = parseCursor(cursorRaw);

    const page = await withIndexHintFallback(PROVIDER_FILL_SELECT_SQL, (q) =>
      env.DB.prepare(q).bind(cursor.c, cursor.r).all<FillRow>());
    const rows = page.results ?? [];
    out.scanned = rows.length;

    // Walk in index order; stop taking candidates once the lookup cap is
    // reached so the cursor never skips an un-attempted eligible row.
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

    const answered = new Set<string>();
    if (ips.size > 0) {
      const { results, attempted, answeredEmpty } = await batchGeoLookup([...ips], env.CACHE, env.IPINFO_TOKEN);
      out.looked_up = attempted.size;
      for (const ip of results.keys()) answered.add(ip);
      for (const ip of answeredEmpty) answered.add(ip);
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

    // Advance the cursor past every handled row, except: stop before the
    // first eligible row ipinfo did not answer when no LATER eligible row was
    // answered either — that is a 429 / monthly-budget / outage stop, and
    // those rows are retried next run. An isolated failure (later rows
    // answered) is moved past, so one bad IP can never pin the cursor.
    const answeredAfter: boolean[] = new Array(handled.length).fill(false);
    for (let i = handled.length - 1, seen = false; i >= 0; i--) {
      answeredAfter[i] = seen;
      const r = handled[i]!;
      if (isEligible(r) && answered.has(r.ip_address as string)) seen = true;
    }
    let last: FillRow | undefined;
    for (let i = 0; i < handled.length; i++) {
      const r = handled[i]!;
      if (isEligible(r) && !answered.has(r.ip_address as string) && !answeredAfter[i]) break;
      last = r;
    }
    const reachedEnd = rows.length < PROVIDER_FILL_PAGE && last === handled[handled.length - 1] && handled.length === rows.length;
    try {
      if (reachedEnd) {
        out.wrapped = true;
        await env.CACHE.delete(PROVIDER_FILL_CURSOR_KEY);
      } else if (last) {
        await env.CACHE.put(PROVIDER_FILL_CURSOR_KEY, JSON.stringify({ c: last.created_at ?? "", r: last.rid }), {
          expirationTtl: CURSOR_TTL_S,
        });
      }
    } catch { /* cursor is best-effort: worst case the page is re-read */ }
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err);
  }
  return out;
}
