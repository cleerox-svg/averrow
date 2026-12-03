import type { FeedModule, FeedContext, FeedResult } from "./types";
import type { Env } from "../types";
import { store, type StoreDb } from "../lib/db-registry";
import { HONEYPOT_STATIC_LOCAL_PARTS, WORKER_ROUTED_MAIL_DOMAINS } from "../honeypot";
import { inboundMailRoute } from "../lib/inbound-mail-route";

/**
 * Cloudflare Email Routing — trap rejections (feed key `cf_email_routing`).
 *
 * Email Routing rejects mail that fails the sender's DMARC policy or comes
 * from an RBL-listed IP BEFORE the Worker's email() handler runs, so the
 * botnet / spoof traffic a spam trap exists for never reaches
 * spam_trap_captures (docs/SPAM_TRAP_ASSESSMENT_2026-09.md roadmap #1/#5).
 * This feed reads those events from the zone-scoped GraphQL Analytics
 * dataset `emailRoutingAdaptive` for every WORKER_ROUTED_MAIL_DOMAINS zone
 * and stores the ones that did not reach the Worker in
 * `email_routing_events` (migration 0346).
 *
 * Stored: every event whose status (lowercased) is NOT delivered / forwarded
 * / handled — documented values are rejected, dropped, deliveryFailed and
 * error; an unknown new status is stored too rather than lost. The dataset
 * has no sender IP; none is invented.
 *
 * Only spam-trap recipients are stored. The trap zones also receive real
 * mail the Worker routes elsewhere — the DMARC rua address and the Abuse
 * Mailbox (Averrow self-mailboxes, tenant `verify-` / `report-` / `abuse-`
 * aliases). A rejected event for one of those is customer / abuse-report
 * mail, so it is skipped (counted as `skipped_non_trap`), decided by the
 * same predicate the Worker's email() routes on (lib/inbound-mail-route.ts).
 *
 * Every stored attacker-controlled string is length-capped (addresses
 * ADDRESS_MAX, ids / verdicts FIELD_MAX, subject SUBJECT_MAX, error detail
 * ERROR_DETAIL_MAX).
 *
 * Cursor: per zone in KV (`cf_email_routing:cursor:<zoneId>`, the time the
 * zone has been read up to). Each run re-reads OVERLAP_MS before it (late
 * events), the first run backfills BACKFILL_DAYS, and a cursor older than
 * that is clamped. Queries are ≤ 24h windows, PAGE_LIMIT rows each,
 * datetime ASC; a full page continues from its last datetime. A saved
 * cursor only ever moves forward (max of the old cursor and the progress
 * reached). Dedupe is
 * the table's UNIQUE (zone_id, event_key, to_addr, status) with
 * ON CONFLICT DO NOTHING. A run reads at most MAX_ROWS_PER_ZONE events per
 * zone and MAX_ROWS_PER_RUN in total, and starts no zone lookup or query
 * after RUN_BUDGET_MS (80 s, so the last ≤ 20 s query plus its writes stays
 * inside the feed's default 120 s pull timeout); what is left continues on
 * the next run.
 *
 * Zone ids are resolved at runtime (GET /zones?name=…) and cached in KV
 * (`cf_email_routing:zone_id:<domain>`, 24h). The lookup requires a zone
 * whose name is exactly the domain; anything else fails that zone.
 *
 * Token: CF_EMAIL_ANALYTICS_API_TOKEN (dedicated, read-only) if set, else
 * CF_API_TOKEN. Needs Zone › Zone › Read (zone lookup) and Zone › Analytics ›
 * Read (the dataset) on the trap zones. Neither token set, or a 401/403 /
 * GraphQL authorization error on any zone → the pull FAILS with a message
 * naming the missing permission (rows read from other zones are still kept).
 * Any other per-zone failure counts as one itemsError with a warning; every
 * zone failing → the pull fails.
 *
 * Context only: never writes threats or alerts, and always returns
 * itemsNew = 0 so it never wakes Sentinel (same contract as cf_radar_bots).
 */

const CF_API = "https://api.cloudflare.com/client/v4";
export const CF_GRAPHQL_URL = `${CF_API}/graphql`;
const FETCH_TIMEOUT_MS = 20_000;

/** Rows per GraphQL query (the dataset allows up to 10,000). */
export const PAGE_LIMIT = 1000;
/** Events read per zone per run. */
export const MAX_ROWS_PER_ZONE = 5000;
/** Events read per run across all zones. */
export const MAX_ROWS_PER_RUN = 10_000;
/** First-run backfill, and the oldest a stale cursor may start from. */
export const BACKFILL_DAYS = 7;
/** Re-read before the cursor each run (events can land late in the dataset). */
export const OVERLAP_MS = 10 * 60_000;
/** Largest time range per query. */
export const WINDOW_MS = 24 * 3_600_000;
/** Wall-clock budget for starting a zone lookup or query (pull timeout is 120 s; one fetch ≤ 20 s). */
export const RUN_BUDGET_MS = 80_000;
/** Insert statements per D1 batch. */
const WRITE_BATCH = 50;
/** seed_addresses lookup chunk (D1 100-bind cap). */
const SEED_LOOKUP_CHUNK = 90;
const ZONE_ID_TTL_S = 24 * 3600;
export const SUBJECT_MAX = 300;
export const ERROR_DETAIL_MAX = 500;
/** from / to addresses (RFC 5321 path limit is 256; generous). */
export const ADDRESS_MAX = 320;
/** session / message id, action, spf / dkim / dmarc / arc verdicts. */
export const FIELD_MAX = 256;

/** Statuses that reached a destination or the Worker — not stored. */
export const PASSED_STATUSES: ReadonlySet<string> = new Set(["delivered", "forwarded", "handled"]);

export const cursorKey = (zoneId: string): string => `cf_email_routing:cursor:${zoneId}`;
export const zoneIdKey = (domain: string): string => `cf_email_routing:zone_id:${domain}`;

// ─── Parsed shapes ───────────────────────────────────────────────

export interface RoutingEvent {
  datetime: string; // ISO from the API
  eventKey: string;
  messageId: string | null;
  from: string | null;
  fromDomain: string | null;
  to: string;
  toLocal: string | null;
  subject: string | null;
  status: string; // lowercased
  action: string | null;
  spf: string | null;
  dkim: string | null;
  dmarc: string | null;
  arc: string | null;
  errorDetail: string | null;
  isSpam: number | null;
  spamScore: number | null;
}

export type RecipientKind = "planted_seed" | "static" | "guessed";

// ─── Pure helpers (exported for tests) ──────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** `John <john@x.com>` / `john@x.com` → `john@x.com` (lowercased); null when no address. */
export function parseAddress(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  const angle = /<([^<>]+)>/.exec(s);
  const addr = (angle ? angle[1]! : s).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+$/.test(addr) ? addr : null;
}

/** Trimmed, non-empty string capped at `max` chars; null otherwise. */
function capped(v: unknown, max: number): string | null {
  return str(v)?.slice(0, max) ?? null;
}

function domainOf(addr: string | null): string | null {
  if (!addr) return null;
  const d = addr.slice(addr.lastIndexOf("@") + 1).replace(/\.$/, "");
  return d || null;
}

/** Whether an event did not reach a destination / the Worker (lowercase compare). */
export function isStoredStatus(status: string): boolean {
  return status !== "" && !PASSED_STATUSES.has(status.toLowerCase());
}

/** One dataset row → RoutingEvent; null when it has no timestamp or status. */
export function parseRoutingRow(row: unknown): RoutingEvent | null {
  if (!isRecord(row)) return null;
  const datetime = str(row.datetime);
  const status = str(row.status)?.toLowerCase() ?? null;
  if (!datetime || !status || Number.isNaN(Date.parse(datetime))) return null;
  const messageId = capped(row.messageId, FIELD_MAX);
  const from = parseAddress(row.from)?.slice(0, ADDRESS_MAX) ?? null;
  const to = (parseAddress(row.to) ?? (str(row.to)?.toLowerCase() ?? "")).slice(0, ADDRESS_MAX);
  const at = to.lastIndexOf("@");
  const isSpam = num(row.isSpam);
  return {
    datetime: datetime.slice(0, 64),
    eventKey: (capped(row.sessionId, FIELD_MAX) ?? `${datetime.slice(0, 64)}|${messageId ?? ""}`).slice(0, FIELD_MAX * 2),
    messageId,
    from,
    fromDomain: domainOf(from),
    to,
    toLocal: at > 0 ? to.slice(0, at) : null,
    subject: capped(row.subject, SUBJECT_MAX),
    status: status.slice(0, FIELD_MAX),
    action: capped(row.action, FIELD_MAX),
    spf: capped(row.spf, FIELD_MAX),
    dkim: capped(row.dkim, FIELD_MAX),
    dmarc: capped(row.dmarc, FIELD_MAX),
    arc: capped(row.arc, FIELD_MAX),
    errorDetail: capped(row.errorDetail, ERROR_DETAIL_MAX),
    isSpam: isSpam === null ? null : isSpam ? 1 : 0,
    spamScore: num(row.spamScore),
  };
}

/**
 * True when the recipient is a spam-trap address, i.e. the Worker's email()
 * would route it to the trap — not the DMARC rua receiver or the Abuse
 * Mailbox (lib/inbound-mail-route.ts, the same predicate email() uses).
 */
export function isTrapRecipient(to: string): boolean {
  return inboundMailRoute(to) === "spam_trap";
}

/** Recipient classification: a seed_addresses row wins, then the honeypot pages' fixed addresses. */
export function classifyRecipient(to: string, plantedAddresses: ReadonlySet<string>): RecipientKind {
  const addr = to.toLowerCase();
  if (plantedAddresses.has(addr)) return "planted_seed";
  const at = addr.lastIndexOf("@");
  if (at > 0 && WORKER_ROUTED_MAIL_DOMAINS.has(addr.slice(at + 1))) {
    const local = addr.slice(0, at);
    if (HONEYPOT_STATIC_LOCAL_PARTS.has(local) || local.startsWith("spider-")) return "static";
  }
  return "guessed";
}

/** ISO → 'YYYY-MM-DD HH:MM:SS' (SQLite datetime() format). */
export function toSqliteTime(iso: string): string {
  return new Date(iso).toISOString().slice(0, 19).replace("T", " ");
}

/** GraphQL Time literal (second precision, Z). */
function gqlTime(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Where a zone's read starts: cursor − overlap, never earlier than the backfill floor. */
export function readStartMs(cursorIso: string | null, nowMs: number): number {
  const floor = nowMs - BACKFILL_DAYS * 86_400_000;
  const cursor = cursorIso ? Date.parse(cursorIso) : NaN;
  if (!Number.isFinite(cursor)) return floor;
  return Math.max(floor, Math.min(cursor, nowMs) - OVERLAP_MS);
}

/**
 * The cursor to save: the later of the stored cursor and the progress
 * reached, so a run that re-read the overlap (or stopped early) never moves
 * it backwards. null = nothing to save.
 */
export function advanceCursor(oldIso: string | null, progressIso: string | null): string | null {
  const progress = progressIso ? Date.parse(progressIso) : NaN;
  if (!Number.isFinite(progress)) return null;
  const old = oldIso ? Date.parse(oldIso) : NaN;
  if (Number.isFinite(old) && old >= progress) return null;
  return progressIso;
}

// ─── HTTP ────────────────────────────────────────────────────────

export type EmailAnalyticsTokenName = "CF_EMAIL_ANALYTICS_API_TOKEN" | "CF_API_TOKEN";

/** Prefer the dedicated read-only token; fall back to the shared CF_API_TOKEN. */
export function resolveEmailAnalyticsToken(
  env: Pick<Env, "CF_EMAIL_ANALYTICS_API_TOKEN" | "CF_API_TOKEN">,
): { token: string | undefined; tokenName: EmailAnalyticsTokenName } {
  const dedicated = env.CF_EMAIL_ANALYTICS_API_TOKEN?.trim();
  if (dedicated) return { token: dedicated, tokenName: "CF_EMAIL_ANALYTICS_API_TOKEN" };
  return { token: env.CF_API_TOKEN?.trim() || undefined, tokenName: "CF_API_TOKEN" };
}

/** A token permission problem — always fails the pull. */
export class EmailRoutingAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailRoutingAuthError";
  }
}

const AUTHZ_PATTERN = /not authori[sz]ed|unauthori[sz]ed|authz|forbidden|permission|access denied/i;

/** True when a GraphQL `errors` array is an authorization failure. */
export function isGraphqlAuthError(errors: unknown): boolean {
  if (!Array.isArray(errors)) return false;
  return errors.some((e) => {
    if (!isRecord(e)) return false;
    const code = isRecord(e.extensions) ? e.extensions.code : undefined;
    if (typeof code === "string" && /authz|unauthori[sz]ed|forbidden/i.test(code)) return true;
    return typeof e.message === "string" && AUTHZ_PATTERN.test(e.message);
  });
}

async function readJson(res: Response, what: string): Promise<unknown> {
  const raw = await res.text();
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${what}: invalid JSON (HTTP ${res.status}) — ${raw.slice(0, 200)}`);
  }
}

/** Zone id for a domain, KV-cached. */
export async function resolveZoneId(
  env: Pick<Env, "CACHE">,
  token: string,
  tokenName: EmailAnalyticsTokenName,
  domain: string,
): Promise<string> {
  try {
    const cached = await env.CACHE.get(zoneIdKey(domain));
    if (cached) return cached;
  } catch {
    // KV miss path below
  }
  const res = await fetch(`${CF_API}/zones?name=${encodeURIComponent(domain)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (res.status === 401 || res.status === 403) {
    throw new EmailRoutingAuthError(
      `CF Email Routing: ${tokenName} lacks Zone › Zone › Read on ${domain} (HTTP ${res.status})`,
    );
  }
  const body = await readJson(res, `CF zones lookup ${domain}`);
  if (!res.ok || (isRecord(body) && body.success === false)) {
    const errs = isRecord(body) ? JSON.stringify(body.errors ?? null).slice(0, 200) : "";
    throw new Error(`CF zones lookup ${domain}: HTTP ${res.status} ${errs}`);
  }
  const results = isRecord(body) && Array.isArray(body.result) ? body.result : [];
  // Exact name match only — never fall back to another zone the token can see.
  const zone = results.find((z): z is Record<string, unknown> => isRecord(z) && z.name === domain);
  const id = isRecord(zone) && typeof zone.id === "string" ? zone.id : null;
  if (!id) {
    if (results.length > 0) {
      // Zones came back but none is named exactly `domain`: fail this zone only.
      throw new Error(`CF zones lookup ${domain}: no zone named exactly ${domain} in ${results.length} result(s)`);
    }
    throw new EmailRoutingAuthError(
      `CF Email Routing: zone ${domain} is not visible to ${tokenName} (needs Zone › Zone › Read on it)`,
    );
  }
  try {
    await env.CACHE.put(zoneIdKey(domain), id, { expirationTtl: ZONE_ID_TTL_S });
  } catch {
    // best-effort cache
  }
  return id;
}

/** The limit is an integer literal (validated), so no GraphQL scalar name has to be guessed for it. */
const routingQuery = (limit: number): string => `query EmailRoutingEvents($zoneTag: string!, $start: Time!, $end: Time!) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      emailRoutingAdaptive(filter: { datetime_geq: $start, datetime_leq: $end }, limit: ${Math.max(1, Math.min(10_000, Math.floor(limit)))}, orderBy: [datetime_ASC]) {
        datetime sessionId messageId from to subject status action
        spf dkim dmarc arc errorDetail isSpam spamScore
      }
    }
  }
}`;

/** One page of raw dataset rows (datetime ASC). */
export async function fetchRoutingPage(
  token: string,
  tokenName: EmailAnalyticsTokenName,
  zoneId: string,
  domain: string,
  startMs: number,
  endMs: number,
  limit: number,
): Promise<unknown[]> {
  const res = await fetch(CF_GRAPHQL_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ query: routingQuery(limit), variables: { zoneTag: zoneId, start: gqlTime(startMs), end: gqlTime(endMs) } }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const missing = `CF Email Routing: ${tokenName} lacks Zone › Analytics › Read on ${domain}`;
  if (res.status === 401 || res.status === 403) throw new EmailRoutingAuthError(`${missing} (HTTP ${res.status})`);
  const body = await readJson(res, `CF GraphQL ${domain}`);
  const errors = isRecord(body) ? body.errors : undefined;
  if (Array.isArray(errors) && errors.length > 0) {
    const detail = JSON.stringify(errors).slice(0, 200);
    if (isGraphqlAuthError(errors)) throw new EmailRoutingAuthError(`${missing} (GraphQL: ${detail})`);
    throw new Error(`CF GraphQL ${domain}: ${detail}`);
  }
  if (!res.ok) throw new Error(`CF GraphQL ${domain}: HTTP ${res.status}`);
  const data = isRecord(body) ? body.data : undefined;
  const viewer = isRecord(data) ? data.viewer : undefined;
  const zones = isRecord(viewer) && Array.isArray(viewer.zones) ? viewer.zones : null;
  if (!zones) throw new Error(`CF GraphQL ${domain}: response has no data.viewer.zones`);
  const zone: unknown = zones[0];
  if (!isRecord(zone)) return [];
  return Array.isArray(zone.emailRoutingAdaptive) ? zone.emailRoutingAdaptive : [];
}

// ─── Writes ──────────────────────────────────────────────────────

const INSERT_SQL = `INSERT INTO email_routing_events
  (zone_id, domain, event_key, event_at, message_id, from_addr, from_domain, to_addr, to_local, subject,
   status, action, spf, dkim, dmarc, arc, error_detail, is_spam, spam_score, recipient_kind)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(zone_id, event_key, to_addr, status) DO NOTHING`;

/** Which of `addresses` are planted seed_addresses rows (any status). */
export async function loadPlantedAddresses(db: StoreDb, addresses: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const unique = [...new Set(addresses.filter((a) => a.includes("@")))];
  for (let i = 0; i < unique.length; i += SEED_LOOKUP_CHUNK) {
    const chunk = unique.slice(i, i + SEED_LOOKUP_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    const r = await db
      .prepare(`SELECT address FROM seed_addresses WHERE address IN (${placeholders})`)
      .bind(...chunk)
      .all<{ address: string }>();
    for (const row of r.results ?? []) out.add(String(row.address).toLowerCase());
  }
  return out;
}

/** Insert stored events; returns how many were new rows. */
export async function writeRoutingEvents(
  db: StoreDb,
  zoneId: string,
  domain: string,
  events: RoutingEvent[],
): Promise<number> {
  if (events.length === 0) return 0;
  const planted = await loadPlantedAddresses(db, events.map((e) => e.to));
  const stmt = db.prepare(INSERT_SQL);
  let inserted = 0;
  for (let i = 0; i < events.length; i += WRITE_BATCH) {
    const batch = events.slice(i, i + WRITE_BATCH).map((e) =>
      stmt.bind(
        zoneId, domain, e.eventKey, toSqliteTime(e.datetime), e.messageId, e.from, e.fromDomain, e.to, e.toLocal,
        e.subject, e.status, e.action, e.spf, e.dkim, e.dmarc, e.arc, e.errorDetail, e.isSpam, e.spamScore,
        classifyRecipient(e.to, planted),
      ),
    );
    const results = await db.batch(batch);
    for (const r of results) inserted += Number(r.meta?.changes ?? 0);
  }
  return inserted;
}

// ─── Per-zone read ───────────────────────────────────────────────

export interface ZoneReadResult {
  read: number;
  stored: number;
  /** Rejected events for non-trap recipients (DMARC rua, Abuse Mailbox) — not stored. */
  skippedNonTrap: number;
  inserted: number;
  /** Where the next run continues from (ISO). */
  cursor: string;
  capped: boolean;
  /** Full pages that shared one second and had to be stepped past. */
  skippedSeconds: number;
}

/**
 * Read one zone from its cursor towards `nowMs`, writing as it goes.
 * Throws on an API failure; progress already written is kept, and the
 * cursor is only saved by the caller from a returned result.
 */
export async function readZone(opts: {
  db: StoreDb;
  token: string;
  tokenName: EmailAnalyticsTokenName;
  zoneId: string;
  domain: string;
  cursorIso: string | null;
  nowMs: number;
  maxRows: number;
  deadlineMs: number;
  onProgress?: (cursorIso: string) => void;
}): Promise<ZoneReadResult> {
  let start = readStartMs(opts.cursorIso, opts.nowMs);
  const out: ZoneReadResult = { read: 0, stored: 0, skippedNonTrap: 0, inserted: 0, cursor: new Date(start).toISOString(), capped: false, skippedSeconds: 0 };
  while (start < opts.nowMs) {
    if (out.read >= opts.maxRows || Date.now() >= opts.deadlineMs) {
      out.capped = true;
      break;
    }
    const end = Math.min(start + WINDOW_MS, opts.nowMs);
    const limit = Math.min(PAGE_LIMIT, Math.max(1, opts.maxRows - out.read));
    const rows = await fetchRoutingPage(opts.token, opts.tokenName, opts.zoneId, opts.domain, start, end, limit);
    out.read += rows.length;
    const events = rows.map(parseRoutingRow).filter((e): e is RoutingEvent => e !== null);
    const rejected = events.filter((e) => isStoredStatus(e.status));
    const stored = rejected.filter((e) => isTrapRecipient(e.to));
    out.skippedNonTrap += rejected.length - stored.length;
    out.stored += stored.length;
    out.inserted += await writeRoutingEvents(opts.db, opts.zoneId, opts.domain, stored);

    if (rows.length < limit) {
      start = end;
    } else {
      // Full page: continue from its last timestamp (inclusive; dupes are no-ops).
      const last = events.length > 0 ? Date.parse(events[events.length - 1]!.datetime) : NaN;
      if (Number.isFinite(last) && last > start) {
        start = last;
      } else if (limit >= PAGE_LIMIT) {
        // A genuinely full PAGE_LIMIT page inside one second: step past it
        // (rows beyond the page are lost).
        start += 1000;
        out.skippedSeconds++;
      }
      // else: the row cap shrank `limit` — the zone is capped now; keep
      // `start` so the next run re-reads this second instead of skipping it.
    }
    out.cursor = new Date(start).toISOString();
    opts.onProgress?.(out.cursor);
  }
  return out;
}

// ─── Feed module ────────────────────────────────────────────────

export async function runCfEmailRouting(ctx: FeedContext, nowMs = Date.now()): Promise<FeedResult> {
  const env = ctx.env;
  const { token, tokenName } = resolveEmailAnalyticsToken(env);
  if (!token) {
    throw new Error(
      "CF Email Routing: neither CF_EMAIL_ANALYTICS_API_TOKEN nor CF_API_TOKEN is configured (needs Zone › Analytics › Read + Zone › Zone › Read on the trap zones)",
    );
  }
  const db = store(env, "core");
  const runStart = Date.now();
  const deadlineMs = runStart + RUN_BUDGET_MS;

  let read = 0;
  let stored = 0;
  let skippedNonTrap = 0;
  let inserted = 0;
  let capped = false;
  const failures: string[] = [];
  const authFailures: string[] = [];
  const domains = [...WORKER_ROUTED_MAIL_DOMAINS].sort();

  for (const domain of domains) {
    if (Date.now() >= deadlineMs) {
      // Out of budget: don't start a zone lookup that could outrun the pull timeout.
      capped = true;
      break;
    }
    let zoneId: string | null = null;
    let progress: string | null = null;
    let cursorIso: string | null = null;
    try {
      zoneId = await resolveZoneId(env, token, tokenName, domain);
      try {
        cursorIso = await env.CACHE.get(cursorKey(zoneId));
      } catch {
        // An unreadable cursor is not "no cursor": skip the zone this run
        // rather than re-reading from the backfill floor and then saving an
        // older position over the (unseen) stored one.
        failures.push(`${domain}: cursor read failed; zone skipped this run`);
        continue;
      }
      const r = await readZone({
        db, token, tokenName, zoneId, domain, cursorIso, nowMs,
        maxRows: Math.max(0, Math.min(MAX_ROWS_PER_ZONE, MAX_ROWS_PER_RUN - read)),
        deadlineMs,
        onProgress: (c) => { progress = c; },
      });
      read += r.read;
      stored += r.stored;
      skippedNonTrap += r.skippedNonTrap;
      inserted += r.inserted;
      if (r.capped) capped = true;
      if (r.skippedSeconds > 0) failures.push(`${domain}: ${r.skippedSeconds} saturated second(s) skipped`);
      // `progress` is set only after a query ran (onProgress): a zone the run
      // cap skipped keeps its cursor instead of sliding back by the overlap.
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof EmailRoutingAuthError) authFailures.push(msg);
      else failures.push(`${domain}: ${msg}`);
    }
    // Save progress, including a partial read before a failure — never
    // behind the stored cursor.
    const reached = advanceCursor(cursorIso, progress);
    if (zoneId && reached) {
      try {
        await env.CACHE.put(cursorKey(zoneId), reached);
      } catch {
        // next run re-reads from the old cursor; dedupe absorbs it
      }
    }
  }

  if (authFailures.length > 0) {
    throw new Error(authFailures.join(" | ").slice(0, 1000));
  }
  const zoneErrors = failures.filter((f) => !/saturated second/.test(f)).length;
  if (zoneErrors >= domains.length) {
    throw new Error(`CF Email Routing: every zone failed — ${failures.join(" | ")}`.slice(0, 1000));
  }

  const notes = [...failures];
  if (skippedNonTrap > 0) notes.push(`skipped_non_trap ${skippedNonTrap} (DMARC rua / abuse mailbox recipients)`);
  if (capped) notes.push(`row/time cap reached (read ${read}); continues next run`);
  return {
    itemsFetched: read,
    itemsNew: 0, // never trigger Sentinel — no threats are created
    itemsDuplicate: stored - inserted,
    itemsError: zoneErrors,
    ...(notes.length > 0 ? { warning: `stored ${inserted} new: ${notes.join(" | ")}`.slice(0, 1000) } : {}),
  };
}

export const cf_email_routing: FeedModule = {
  ingest: (ctx: FeedContext) => runCfEmailRouting(ctx),
};
