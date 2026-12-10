/**
 * Clone beacon — the overflow reservoir and the two Navigator sweeps (the hit
 * route is handlers/cloneBeaconHit.ts, the capture-state alerts
 * lib/clone-beacon-alerts.ts, migrations 0351 – 0354).
 *
 * 1. OVERFLOW RESERVOIR (anti-blinding of NEW hosts). A beacon claims at most
 *    CLONE_HOST_DAILY_CAP (20) new clone hosts per UTC day; past it a new host
 *    raises no alert. An attacker who burns the cap with forged Referers would
 *    otherwise hide a real clone that appears later that day. So every further
 *    new host is offered to a reservoir sample of CLONE_OVERFLOW_RESERVOIR_SLOTS
 *    (10) slots per (beacon, UTC day) — Algorithm R with a crypto-random
 *    index, so the attacker can't choose which hosts are kept: each host
 *    offered that day has the same chance (≈ 10 / hosts offered).
 *    sampleCloneOverflowHost: one counter upsert per offered host (the hit
 *    route offers a host once per isolate), plus one slot upsert for the
 *    first 10 hosts and with probability 10 / n after that.
 *
 * 2. OVERFLOW SWEEP (Navigator, UTC hours 1 and 2, hour-only gate — every
 *    5-minute tick of those hours, 24 ticks a day). For each
 *    FINISHED day's reservoir (yesterday and the day before), picks up to
 *    CLONE_OVERFLOW_CAPTURES_PER_DAY (5) slots per beacon-day at random and
 *    queues a target-only page capture for each (a capture of the same target
 *    is reused only while it is queued / in flight, or when it is a feed
 *    capture of a threat on this brand, within 12 h — TARGET_ONLY_REUSABLE_SQL;
 *    a finished capture judged without the brand is replaced by a fresh one);
 *    the rest are marked `not_selected`. It also rewrites the beacon's
 *    daily-cap staff diagnostic (agent_outputs) to list up to 10 sampled
 *    hosts and the number offered. When such a capture is live_login /
 *    password_field (the brand is named on the page; a kit match alone does
 *    not count), lib/clone-beacon-alerts.ts claims the host (bypassing the
 *    cap) and raises the first-sighting alert. A rescue that fails (owner
 *    check, claim or alert write) is left `rescue_pending` and retried by the
 *    next sweep tick (≤ 5 per tick, ≥ 6 h between attempts of a slot —
 *    rescue_last_attempt_at, partial idx_clone_beacon_overflow_rescue_pending;
 *    CLONE_OVERFLOW_RESCUE_MAX_ATTEMPTS = 3 attempts, then settled
 *    `failed`). Rows older than 14 days are deleted
 *    (bounded).
 *
 * 3. RE-CHECK SWEEP (Navigator, UTC hours 4 / 10 / 16 / 22, hour-only gate —
 *    every 5-minute tick of those hours, 48 ticks a day).
 *    Replaces the old hit-triggered re-check: claimed hosts whose alert the
 *    customer CLOSED and that had clone hits in the last 72 h get a fresh
 *    target-only capture; whether one alerts again is decided by what that
 *    capture shows. Walked PER BEACON, round-robin: a KV cursor over
 *    clone_beacons (RECHECK_BEACON_CURSOR_KEY) visits ≤ 5 beacons per tick,
 *    so one busy beacon can't starve another org's. A beacon already at
 *    today's re-check cap (10 per UTC day) is skipped without reading its
 *    hosts. Within a beacon, a per-beacon KV keyset cursor walks
 *    ≤ 200 alerted hosts per visit in COALESCE(last_recapture_at, first_seen)
 *    order as a true keyset seek (index idx_clone_beacon_hosts_beacon_recheck_key,
 *    migration 0355),
 *    so a never-re-checked host does not permanently outrank one re-checked
 *    long ago, and the cost per tick does not grow with every host ever
 *    alerted; hosts whose last two captures were unreachable / parked go
 *    last within the window (their history is read lazily, for at most
 *    3 × the visit's remaining budget). Every visit makes at least one claim
 *    attempt, so a short deadline can't stall a beacon. Worst case per day:
 *    48 ticks × (≤ 5 beacons × (1 cap count + ≤ 200 window rows) + ≤ 10
 *    claims) — ~48K rows read, 480 re-checks; normally far less. Each is claimed by one atomic UPDATE (≤ 10 per
 *    beacon per UTC day, ≥ 72 h between re-checks of a host —
 *    CLONE_HOST_RECHECK_CLAIM_SQL). Hits never trigger a re-check directly,
 *    so a busy forged host can't jump the queue.
 *
 * Both sweeps are bounded per tick, retry D1 overload only, stop at the
 * caller's deadline and never throw.
 *
 * Residuals (honest): flood dilution — past the daily cap an attacker who
 * floods forged hosts lowers a real host's chance of being rescued to about
 * CLONE_OVERFLOW_CAPTURES_PER_DAY / n (≈ 5 / n hosts offered that day); they
 * cannot choose which hosts are kept. Rescue delay — the overflow capture
 * runs after the day ends (hour 1 / 2 of the next day or the one after), so
 * a rescued host alerts 1–2 days late. Crawler cloaking — every capture-based
 * path (first-sighting rescue, overflow rescue, re-check) sees only what the
 * page shows our crawler; a kit that cloaks crawlers defeats them (the
 * first-visit alert itself does not depend on a capture). The reservoir
 * counts a host once per isolate, so one forged host reaching several
 * isolates is offered several times; past CLONE_OVERFLOW_SEEN_WRITE_BOUND
 * (5000) hosts per beacon-day the count is an in-isolate estimate. A host
 * offered after its beacon-day's slots were captured is not sampled; past
 * OVERFLOW_SWEEP_MAX_GROUPS_PER_TICK × the hour-1/2 ticks a backlog of
 * beacon-days waits for the next day's window and is otherwise dropped.
 * Re-check cadence: with B live beacons, a beacon is visited about every
 * B / 5 ticks (48 ticks a day), bounded by its 10 re-checks per UTC day.
 */

import type { Env } from "../types";
import { agentOutputsStore } from "../db/agent-outputs";
import {
  CLOSED_ALERT_STATUSES,
  errMsg,
  CLONE_OVERFLOW_RESCUE_MAX_ATTEMPTS,
  followDedupedCapture,
  isCloneLoginEvidence,
  onCloneBeaconCaptureFinalized,
  overloadOnly,
  queueCloneTargetCapture,
  type CloneCaptureLoginResult,
} from "./clone-beacon-alerts";
import { CLONE_HOST_DAILY_CAP, utcDayBounds } from "./clone-beacon";
import { sqliteUtc } from "./contact-rate";
import { captureTargetKey, captureTargetUrl } from "./page-capture";

// ─── Overflow reservoir ───────────────────────────────────────────────

/** Reservoir slots per (beacon, UTC day). */
export const CLONE_OVERFLOW_RESERVOIR_SLOTS = 10;
/** Overflow captures queued per (beacon, UTC day). */
export const CLONE_OVERFLOW_CAPTURES_PER_DAY = 5;
/** Overflow rows kept this many days. */
export const CLONE_OVERFLOW_RETENTION_DAYS = 14;

/** Uniform integer in [0, n) from the platform CSPRNG (rejection sampling,
 *  no modulo bias). */
export function cryptoRandomBelow(n: number): number {
  if (!Number.isInteger(n) || n <= 0) throw new Error(`bad bound: ${n}`);
  if (n === 1) return 0;
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    const v = buf[0]!;
    if (v < limit) return v % n;
  }
}

/** Past this many offered hosts per beacon-day the counter is no longer
 *  written: further hosts are sampled against an in-isolate estimate
 *  (bound + hosts this isolate offered past it), so a flood costs at most
 *  ~10 / n slot writes per host, not a write per host. */
export const CLONE_OVERFLOW_SEEN_WRITE_BOUND = 5000;

/** Count one offered host for (beacon, day) while below the bound; returns
 *  the new count (no row once the bound is reached). 3 binds. */
export const CLONE_OVERFLOW_SEEN_SQL =
  `INSERT INTO clone_beacon_overflow_seen (beacon_id, day, seen) VALUES (?, ?, 1)
   ON CONFLICT(beacon_id, day) DO UPDATE SET seen = seen + 1 WHERE seen < ?
   RETURNING seen`;

/** Put a host in a slot (insert, or replace the slot's occupant) unless the
 *  host is already in a slot of that beacon-day or already CLAIMED for the
 *  org + brand (a claimed host is not overflow), and never once the slot's
 *  capture was queued / settled. 14 binds. */
export const CLONE_OVERFLOW_SLOT_UPSERT_SQL =
  `INSERT INTO clone_beacon_overflow (beacon_id, day, slot, org_id, brand_id, host, display_host, sampled_at)
   SELECT ?, ?, ?, ?, ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM clone_beacon_overflow x WHERE x.beacon_id = ? AND x.day = ? AND x.host = ?)
      AND NOT EXISTS (SELECT 1 FROM clone_beacon_hosts h WHERE h.org_id = ? AND h.brand_id = ? AND h.host = ?)
   ON CONFLICT(beacon_id, day, slot) DO UPDATE SET
     org_id = excluded.org_id, brand_id = excluded.brand_id, host = excluded.host,
     display_host = excluded.display_host, sampled_at = excluded.sampled_at
    WHERE clone_beacon_overflow.capture_queued_at IS NULL AND clone_beacon_overflow.outcome IS NULL`;

/** (beacon|day) → hosts this isolate offered past the write bound. */
const pastBoundMemo = new Map<string, number>();
const PAST_BOUND_MEMO_MAX = 5000;

/** Test hook. */
export function resetCloneOverflowSampleState(): void {
  pastBoundMemo.clear();
}

export interface OverflowSampleInput {
  beaconId: string;
  orgId: number;
  brandId: string;
  /** Matching host (no leading www.). */
  host: string;
  /** As the browser sent it. */
  displayHost: string;
  day: string;
  now: number;
  deadline: number;
}

export interface OverflowSampleResult {
  /** Hosts offered for the beacon-day so far (this one included; an
   *  estimate past the write bound); 0 = failed. */
  seen: number;
  /** Slot the host was offered to (null = not selected). */
  slot: number | null;
  /** The slot write changed a row. */
  stored: boolean;
  /** The counter was not written (past CLONE_OVERFLOW_SEEN_WRITE_BOUND). */
  estimated?: boolean;
  error?: string;
}

/**
 * Offer one past-the-cap new host to its beacon-day's reservoir (Algorithm
 * R): the n-th host offered goes to slot n-1 while n ≤ K, else to slot r for
 * a crypto-random r in [0, n) when r < K. Past CLONE_OVERFLOW_SEEN_WRITE_BOUND
 * the counter is not written (n is estimated in the isolate). Never throws.
 */
export async function sampleCloneOverflowHost(
  writeDb: Pick<D1Database, "prepare">,
  s: OverflowSampleInput,
  randomBelow: (n: number) => number = cryptoRandomBelow,
): Promise<OverflowSampleResult> {
  const out: OverflowSampleResult = { seen: 0, slot: null, stored: false };
  const memoKey = `${s.beaconId}|${s.day}`;
  try {
    let n: number;
    const past = pastBoundMemo.get(memoKey);
    if (past !== undefined) {
      n = CLONE_OVERFLOW_SEEN_WRITE_BOUND + past + 1;
      pastBoundMemo.set(memoKey, past + 1);
      out.estimated = true;
    } else {
      const row = await overloadOnly(
        () => writeDb.prepare(CLONE_OVERFLOW_SEEN_SQL).bind(s.beaconId, s.day, CLONE_OVERFLOW_SEEN_WRITE_BOUND).first<{ seen: number }>(),
        s.deadline,
      );
      if (row === null) {
        // At the bound: stop writing the counter for this beacon-day.
        if (pastBoundMemo.size >= PAST_BOUND_MEMO_MAX) pastBoundMemo.clear();
        pastBoundMemo.set(memoKey, 1);
        n = CLONE_OVERFLOW_SEEN_WRITE_BOUND + 1;
        out.estimated = true;
      } else {
        n = Number(row.seen ?? 0);
      }
    }
    out.seen = n;
    if (n <= 0) return out;
    const k = CLONE_OVERFLOW_RESERVOIR_SLOTS;
    const slot = n <= k ? n - 1 : randomBelow(n);
    if (slot >= k) return out;
    out.slot = slot;
    const r = await overloadOnly(
      () => writeDb.prepare(CLONE_OVERFLOW_SLOT_UPSERT_SQL).bind(
        s.beaconId, s.day, slot, s.orgId, s.brandId, s.host, s.displayHost, sqliteUtc(s.now),
        s.beaconId, s.day, s.host,
        s.orgId, s.brandId, s.host,
      ).run(),
      s.deadline,
    );
    out.stored = Number(r.meta?.changes ?? 0) > 0;
  } catch (err) {
    out.error = errMsg(err);
  }
  return out;
}

// ─── Daily-cap staff diagnostic ───────────────────────────────────────

/** Sampled overflow hosts listed in the diagnostic. */
export const CLONE_CAP_DIAG_MAX_HOSTS = 10;

export interface CloneCapDiagInput {
  beaconId: string;
  orgId: number;
  brandId: string;
  label: string | null;
  day: string;
  /** Overflow hosts sampled that day (display form), once the day is over. */
  sampledHosts?: string[];
  /** New hosts offered past the cap that day. */
  overflowSeen?: number;
}

/** The deterministic agent_outputs row of a beacon's daily-cap diagnostic. */
export function cloneBeaconCapDiagRow(d: CloneCapDiagInput): { id: string; summary: string; details: string; brandIds: string } {
  const tokenPrefix = d.beaconId.slice(0, 8);
  const label = d.label ? `"${d.label}"` : "(no label)";
  const hosts = (d.sampledHosts ?? []).slice(0, CLONE_CAP_DIAG_MAX_HOSTS);
  let summary =
    `Clone beacon ${label} (org ${d.orgId}, brand ${d.brandId}, token ${tokenPrefix}…) reached its daily cap of ` +
    `${CLONE_HOST_DAILY_CAP} new clone hosts on ${d.day}. Further new hosts that day raise no alert of their own; ` +
    `a random sample of them (up to ${CLONE_OVERFLOW_RESERVOIR_SLOTS}) is kept and up to ${CLONE_OVERFLOW_CAPTURES_PER_DAY} ` +
    `are captured after the day ends, alerting if the page is a live login. A flood of forged Referers can cause this.`;
  if (d.sampledHosts !== undefined) {
    summary += ` ${d.overflowSeen ?? 0} new host(s) offered past the cap; sampled: ${hosts.length > 0 ? hosts.join(", ") : "none"}.`;
  }
  const details = JSON.stringify({
    org_id: d.orgId, brand_id: d.brandId, token_prefix: tokenPrefix, label: d.label, day: d.day,
    daily_cap: CLONE_HOST_DAILY_CAP,
    ...(d.sampledHosts !== undefined ? { overflow_seen: d.overflowSeen ?? 0, sampled_overflow_hosts: hosts } : {}),
  });
  return {
    id: `diag_clone_beacon_cap_${d.day}_${d.orgId}_${tokenPrefix}`,
    summary,
    details,
    brandIds: JSON.stringify([d.brandId]),
  };
}

/** Insert (first sighting of the cap) or rewrite (the overflow sweep) the
 *  daily-cap diagnostic. Throws on a D1 error. */
export async function writeCloneBeaconCapDiag(env: Env, d: CloneCapDiagInput, mode: "insert" | "upsert"): Promise<void> {
  const r = cloneBeaconCapDiagRow(d);
  const db = await agentOutputsStore(env);
  const conflict = mode === "insert"
    ? "ON CONFLICT(id) DO NOTHING"
    : "ON CONFLICT(id) DO UPDATE SET summary = excluded.summary, details = excluded.details";
  await db.prepare(
    `INSERT INTO agent_outputs (id, agent_id, type, summary, severity, details, related_brand_ids, created_at)
     VALUES (?, 'clone_beacon', 'diagnostic', ?, 'medium', ?, ?, datetime('now'))
     ${conflict}`,
  ).bind(r.id, r.summary, r.details, r.brandIds).run();
}

// ─── Overflow sweep (Navigator) ───────────────────────────────────────

/** UTC hours whose Navigator ticks run the overflow sweep (hour-only gate). */
export const OVERFLOW_SWEEP_HOURS: readonly number[] = [1, 2];
export function isCloneOverflowSweepHour(hour: number): boolean {
  return OVERFLOW_SWEEP_HOURS.includes(hour);
}
/** Beacon-days handled per tick (≤ 5 captures each). */
export const OVERFLOW_SWEEP_MAX_GROUPS_PER_TICK = 4;
/** Overflow captures reuse an existing capture of the page only this fresh. */
export const OVERFLOW_CAPTURE_DEDUP_HOURS = 12;
/** Failed rescues retried per sweep tick. */
export const RESCUE_RETRY_MAX_PER_TICK = 5;
/** Rows deleted per table per tick by the retention step. */
export const OVERFLOW_RETENTION_BATCH = 500;

interface OverflowSlotRow {
  beacon_id: string;
  day: string;
  slot: number;
  org_id: number;
  brand_id: string;
  host: string;
  display_host: string;
  capture_queued_at: string | null;
  outcome: string | null;
}

export interface CloneOverflowSweepResult {
  groups: number;
  queued: number;
  deduped: number;
  not_selected: number;
  already_claimed: number;
  revoked: number;
  diagnostics: number;
  login_checks: number;
  rescue_retries: number;
  purged: number;
  errors: string[];
}

function dayOffset(today: string, days: number): string {
  return new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Fisher–Yates with the CSPRNG. */
function shuffle<T>(xs: T[], randomBelow: (n: number) => number): T[] {
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomBelow(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/**
 * One tick of the overflow sweep: for finished beacon-days (yesterday and
 * the day before) with unsettled slots, pick up to 5 slots at random per
 * beacon-day and queue their captures, settle the rest, rewrite the cap
 * diagnostic; then bounded retention. Never throws.
 */
export async function runCloneOverflowSweep(
  env: Env,
  writeDb: D1Database,
  now: Date,
  opts: { deadline: number; maxGroups?: number; randomBelow?: (n: number) => number; clock?: () => number },
): Promise<CloneOverflowSweepResult> {
  const out: CloneOverflowSweepResult = {
    groups: 0, queued: 0, deduped: 0, not_selected: 0, already_claimed: 0, revoked: 0, diagnostics: 0, login_checks: 0, rescue_retries: 0, purged: 0, errors: [],
  };
  const clock = opts.clock ?? Date.now;
  const rand = opts.randomBelow ?? cryptoRandomBelow;
  const today = sqliteUtc(now.getTime()).slice(0, 10);
  try {
    const groups = await writeDb.prepare(
      `SELECT DISTINCT beacon_id, day FROM clone_beacon_overflow
        WHERE day >= ? AND day < ? AND outcome IS NULL
        ORDER BY day, beacon_id LIMIT ?`,
    ).bind(dayOffset(today, -2), today, opts.maxGroups ?? OVERFLOW_SWEEP_MAX_GROUPS_PER_TICK)
      .all<{ beacon_id: string; day: string }>();
    for (const g of groups.results ?? []) {
      if (clock() >= opts.deadline) break;
      out.groups++;
      await sweepOverflowGroup(env, writeDb, g.beacon_id, g.day, now, opts.deadline, rand, out);
    }
  } catch (err) {
    out.errors.push(`groups: ${errMsg(err)}`);
  }
  if (clock() < opts.deadline) {
    const rr = await retryPendingRescues(env, writeDb, now, opts.deadline, clock);
    out.rescue_retries += rr.retried;
    out.errors.push(...rr.errors);
  }
  if (clock() < opts.deadline) {
    const cutoff = dayOffset(today, -CLONE_OVERFLOW_RETENTION_DAYS);
    for (const table of ["clone_beacon_overflow", "clone_beacon_overflow_seen"] as const) {
      try {
        const r = await overloadOnly(() => writeDb.prepare(
          `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE day < ? LIMIT ?)`,
        ).bind(cutoff, OVERFLOW_RETENTION_BATCH).run(), opts.deadline);
        out.purged += Number(r.meta?.changes ?? 0);
      } catch (err) {
        out.errors.push(`purge ${table}: ${errMsg(err)}`);
      }
    }
  }
  return out;
}

async function sweepOverflowGroup(
  env: Env,
  writeDb: D1Database,
  beaconId: string,
  day: string,
  now: Date,
  deadline: number,
  rand: (n: number) => number,
  out: CloneOverflowSweepResult,
): Promise<void> {
  const settle = (slot: number, outcome: string): D1PreparedStatement =>
    writeDb.prepare(
      `UPDATE clone_beacon_overflow SET outcome = ? WHERE beacon_id = ? AND day = ? AND slot = ? AND outcome IS NULL`,
    ).bind(outcome, beaconId, day, slot);
  try {
    const slots = (await writeDb.prepare(
      `SELECT beacon_id, day, slot, org_id, brand_id, host, display_host, capture_queued_at, outcome
         FROM clone_beacon_overflow WHERE beacon_id = ? AND day = ? ORDER BY slot`,
    ).bind(beaconId, day).all<OverflowSlotRow>()).results ?? [];
    const beacon = await writeDb.prepare(
      `SELECT label, revoked_at FROM clone_beacons WHERE id = ?`,
    ).bind(beaconId).first<{ label: string | null; revoked_at: string | null }>();
    const pending = slots.filter((s) => s.outcome === null);
    if (!beacon || beacon.revoked_at !== null) {
      if (pending.length > 0) await overloadOnly(() => writeDb.batch(pending.map((s) => settle(s.slot, "beacon_revoked"))), deadline);
      out.revoked += pending.length;
      return;
    }

    // Staff diagnostic: the sampled hosts and how many were offered.
    const first = slots[0];
    if (first) {
      try {
        const seen = await writeDb.prepare(
          `SELECT seen FROM clone_beacon_overflow_seen WHERE beacon_id = ? AND day = ?`,
        ).bind(beaconId, day).first<{ seen: number }>();
        await writeCloneBeaconCapDiag(env, {
          beaconId, orgId: Number(first.org_id), brandId: first.brand_id, label: beacon.label, day,
          sampledHosts: slots.map((s) => s.display_host), overflowSeen: Number(seen?.seen ?? slots.length),
        }, "upsert");
        out.diagnostics++;
      } catch (err) {
        out.errors.push(`diagnostic: ${errMsg(err)}`);
      }
    }

    let budget = CLONE_OVERFLOW_CAPTURES_PER_DAY - slots.filter((s) => s.capture_queued_at !== null).length;
    for (const s of shuffle(pending, rand)) {
      if (budget <= 0) {
        await overloadOnly(() => settle(s.slot, "not_selected").run(), deadline);
        out.not_selected++;
        continue;
      }
      // A host claimed since (e.g. the next day, under the cap) is handled by
      // its own row.
      const claimed = await writeDb.prepare(
        `SELECT 1 AS ok FROM clone_beacon_hosts WHERE org_id = ? AND brand_id = ? AND host = ?`,
      ).bind(s.org_id, s.brand_id, s.host).first<{ ok: number }>();
      if (claimed) {
        await overloadOnly(() => settle(s.slot, "already_claimed").run(), deadline);
        out.already_claimed++;
        continue;
      }
      const q: { captureId: string | null; existingCaptureId?: string | null; errors: string[] } = { captureId: null, errors: [] };
      await queueCloneTargetCapture(writeDb, s.display_host, s.brand_id, now, deadline, q, OVERFLOW_CAPTURE_DEDUP_HOURS);
      const ref = q.captureId ?? q.existingCaptureId ?? null;
      if (!ref) {
        if (q.errors.length === 0) {
          // No capturable URL for the host: settle it (never retried).
          await overloadOnly(() => settle(s.slot, "invalid_host").run(), deadline);
          continue;
        }
        // Not queued (an error): left unsettled, so a later tick retries.
        out.errors.push(...q.errors.map((e) => `${s.host}: ${e}`));
        continue;
      }
      await overloadOnly(() => writeDb.prepare(
        `UPDATE clone_beacon_overflow SET capture_id = ?, capture_queued_at = ?, outcome = 'queued'
          WHERE beacon_id = ? AND day = ? AND slot = ?`,
      ).bind(ref, sqliteUtc(now.getTime()), beaconId, day, s.slot).run(), deadline);
      budget--;
      if (q.captureId) {
        out.queued++;
      } else {
        // Deduped to an existing capture of the page that has this brand in
        // context: it may have finished (evaluate) or finished without the
        // brand (replace).
        out.deduped++;
        const slot = s.slot;
        const f = await followDedupedCapture(env, writeDb, ref, {
          displayHost: s.display_host, brandId: s.brand_id, now: now.getTime(), deadline,
          restamp: (id) => writeDb.prepare(
            `UPDATE clone_beacon_overflow SET capture_id = ? WHERE beacon_id = ? AND day = ? AND slot = ?`,
          ).bind(id, beaconId, day, slot),
        });
        out.login_checks += f.checks?.length ?? 0;
        if (f.errors) out.errors.push(...f.errors.map((e) => `${s.host}: ${e}`));
      }
    }
  } catch (err) {
    out.errors.push(`${beaconId.slice(0, 8)}/${day}: ${errMsg(err)}`);
  }
}

// ─── Failed-rescue retries (both sweeps) ──────────────────────────────

/** Minimum gap between two rescue attempts of one slot, so a persistent
 *  cause (no active member, D1 trouble) gets time to clear. */
export const CLONE_OVERFLOW_RESCUE_RETRY_GAP_HOURS = 6;

/** Pending rescues due for a retry, on the partial
 *  idx_clone_beacon_overflow_rescue_pending (pinned: an empty seek when idle).
 *  3 binds: retention day cutoff, last-attempt cutoff, limit. */
export const RESCUE_PENDING_SQL =
  `SELECT o.beacon_id, o.day, o.slot, o.capture_id, o.rescue_attempts,
          p.status, p.page_state, p.page_state_reason, p.threat_id
     FROM clone_beacon_overflow o INDEXED BY idx_clone_beacon_overflow_rescue_pending
     LEFT JOIN page_captures p ON p.id = o.capture_id
    WHERE o.outcome = 'rescue_pending' AND o.day >= ?
      AND (o.rescue_last_attempt_at IS NULL OR o.rescue_last_attempt_at <= ?)
    LIMIT ?`;

/**
 * Re-run the finalize hook for overflow slots whose rescue failed
 * (outcome `rescue_pending`, within retention). The hook's own guard and
 * CLONE_OVERFLOW_RESCUE_FAILED_SQL bound it to
 * CLONE_OVERFLOW_RESCUE_MAX_ATTEMPTS; a slot whose capture no longer reads
 * as a login capture is settled `failed`. Bounded per tick; never throws.
 */
export async function retryPendingRescues(
  env: Env,
  writeDb: D1Database,
  now: Date,
  deadline: number,
  clock: () => number = Date.now,
): Promise<{ retried: number; errors: string[] }> {
  const out = { retried: 0, errors: [] as string[] };
  try {
    const since = dayOffset(sqliteUtc(now.getTime()).slice(0, 10), -CLONE_OVERFLOW_RETENTION_DAYS);
    const lastBefore = sqliteUtc(now.getTime() - CLONE_OVERFLOW_RESCUE_RETRY_GAP_HOURS * 3_600_000);
    const res = await writeDb.prepare(RESCUE_PENDING_SQL).bind(since, lastBefore, RESCUE_RETRY_MAX_PER_TICK).all<{
      beacon_id: string; day: string; slot: number; capture_id: string | null; rescue_attempts: number;
      status: string | null; page_state: string | null; page_state_reason: string | null; threat_id: string | null;
    }>();
    for (const r of res.results ?? []) {
      if (clock() >= deadline) break;
      const done = r.status === "captured" || r.status === "blocked";
      if (!r.capture_id || !done || !isCloneLoginEvidence(r.page_state, r.page_state_reason)
        || Number(r.rescue_attempts) >= CLONE_OVERFLOW_RESCUE_MAX_ATTEMPTS) {
        await overloadOnly(() => writeDb.prepare(
          `UPDATE clone_beacon_overflow SET outcome = 'failed' WHERE beacon_id = ? AND day = ? AND slot = ? AND outcome = 'rescue_pending'`,
        ).bind(r.beacon_id, r.day, r.slot).run(), deadline);
        continue;
      }
      out.retried++;
      await onCloneBeaconCaptureFinalized(env, writeDb, r.capture_id, r.page_state, r.page_state_reason, {
        now: now.getTime(), deadline, threatId: r.threat_id,
      });
    }
  } catch (err) {
    out.errors.push(`rescue retry: ${errMsg(err)}`);
  }
  return out;
}

// ─── Re-check sweep (Navigator) ───────────────────────────────────────

/** UTC hours whose Navigator ticks run the re-check sweep (hour-only gate). */
export const RECHECK_SWEEP_HOURS: readonly number[] = [4, 10, 16, 22];
export function isCloneRecheckSweepHour(hour: number): boolean {
  return RECHECK_SWEEP_HOURS.includes(hour);
}
/** A host is re-checked (re-captured) at most once per this many hours. */
export const RECHECK_HOST_INTERVAL_HOURS = 72;
/** Re-check captures per beacon per UTC day. */
export const RECHECK_DAILY_CAP_PER_BEACON = 10;
/** The re-check's capture reuses an existing capture of the page only this fresh. */
export const RECHECK_CAPTURE_DEDUP_HOURS = 12;
/** Only hosts with clone hits in this window are re-checked. */
export const RECHECK_RECENT_HITS_HOURS = 72;
/** Beacons visited per tick (round-robin, KV cursor). */
export const RECHECK_SWEEP_BEACONS_PER_TICK = 5;
/** Host rows read per beacon visit (keyset window). */
export const RECHECK_SWEEP_ROWS_PER_BEACON = 200;
/** Dead-history reads per visit, per re-check slot left in the visit's
 *  budget (≈ 3 × budget). */
export const RECHECK_HISTORY_READS_PER_SLOT = 3;
/** Re-checks queued per tick (all beacons). */
export const RECHECK_SWEEP_MAX_PER_TICK = 10;
/** KV: the last beacon id visited; the per-beacon host keyset cursor. */
export const RECHECK_BEACON_CURSOR_KEY = "clone_beacon:recheck:beacon_cursor:v1";
export function recheckHostCursorKey(beaconId: string): string {
  return `clone_beacon:recheck:host_cursor:v1:${beaconId}`;
}
const CURSOR_TTL_S = 14 * 86_400;

/**
 * Claim a re-check for one claimed host, atomically: the host's alert is
 * CLOSED by the customer, its last re-check (if any) is ≥ 72 h old, and the
 * host's beacon has queued fewer than RECHECK_DAILY_CAP_PER_BEACON re-checks
 * this UTC day (bounded range seek on idx_clone_beacon_hosts_beacon_recapture,
 * correlated on the row's own beacon_id). One statement, so concurrent
 * ticks can't overshoot either bound. 11 binds: stamp, org, brand, host,
 * the two closed statuses, the 72 h cutoff, day start, day end, cap, cap.
 */
export const CLONE_HOST_RECHECK_CLAIM_SQL =
  `UPDATE clone_beacon_hosts SET last_recapture_at = ?
    WHERE org_id = ? AND brand_id = ? AND host = ?
      AND alert_id IS NOT NULL
      AND (SELECT a.status FROM alerts a WHERE a.id = clone_beacon_hosts.alert_id) IN (?, ?)
      AND (last_recapture_at IS NULL OR last_recapture_at <= ?)
      AND (SELECT COUNT(*) FROM (
             SELECT 1 FROM clone_beacon_hosts x
              WHERE x.beacon_id = clone_beacon_hosts.beacon_id
                AND x.last_recapture_at >= ? AND x.last_recapture_at < ?
              LIMIT ?)) < ?`;

export function cloneHostRecheckClaimStmt(
  db: Pick<D1Database, "prepare">,
  c: { orgId: number; brandId: string; host: string; now: number; dailyCap?: number; intervalHours?: number },
): D1PreparedStatement {
  const cap = c.dailyCap ?? RECHECK_DAILY_CAP_PER_BEACON;
  const stamp = sqliteUtc(c.now);
  const cutoff = sqliteUtc(c.now - (c.intervalHours ?? RECHECK_HOST_INTERVAL_HOURS) * 3_600_000);
  const { start, end } = utcDayBounds(stamp.slice(0, 10));
  const [closedA, closedB] = CLOSED_ALERT_STATUSES;
  return db.prepare(CLONE_HOST_RECHECK_CLAIM_SQL).bind(
    stamp, c.orgId, c.brandId, c.host, closedA, closedB, cutoff, start, end, cap, cap,
  );
}

/** The next live beacons after the cursor (PK order). 2 binds: cursor, limit. */
export const RECHECK_BEACONS_SQL =
  `SELECT id FROM clone_beacons WHERE id > ? AND revoked_at IS NULL ORDER BY id LIMIT ?`;

/** Re-checks a beacon queued today (bounded range seek on
 *  idx_clone_beacon_hosts_beacon_recapture). 4 binds: beacon, day start,
 *  day end, cap. */
export const RECHECK_BEACON_TODAY_SQL =
  `SELECT COUNT(*) AS n FROM (
     SELECT 1 FROM clone_beacon_hosts
      WHERE beacon_id = ? AND last_recapture_at >= ? AND last_recapture_at < ? LIMIT ?)`;

/**
 * One beacon's window of alerted hosts, oldest first by
 * COALESCE(last_recapture_at, first_seen) — a never-re-checked host ranks by
 * when it was first seen, a re-checked one by its last re-check — as a keyset
 * after the beacon's KV cursor (key, host), on the partial
 * idx_clone_beacon_hosts_beacon_recheck_key (pinned; at most
 * RECHECK_SWEEP_ROWS_PER_BEACON rows read per visit, whatever the beacon's
 * history). Each row says whether it is a candidate: alert CLOSED, not
 * re-checked in 72 h, a clone hit since the hits-day cutoff (PK seek on
 * clone_beacon_hits). The keyset is a leading range conjunct
 * (`key >= cursor`, a SEARCH on (beacon_id, key)) plus the tie-break on host,
 * so a visit never walks the rows before its cursor. 9 binds: the two closed
 * statuses, 72 h cutoff, hits-day cutoff, beacon, cursor key ×2, cursor host,
 * limit.
 */
export const RECHECK_BEACON_WINDOW_SQL =
  `SELECT h.org_id, h.brand_id, h.host, h.beacon_id, COALESCE(h.display_host, h.host) AS display_host,
          h.last_recapture_at, COALESCE(h.last_recapture_at, h.first_seen) AS k,
          ((SELECT a.status FROM alerts a WHERE a.id = h.alert_id) IN (?, ?)
           AND (h.last_recapture_at IS NULL OR h.last_recapture_at <= ?)
           AND EXISTS (SELECT 1 FROM clone_beacon_hits x
                        WHERE x.beacon_id = h.beacon_id AND x.host = h.host AND x.day >= ? AND x.kind = 'clone')) AS candidate
     FROM clone_beacon_hosts h INDEXED BY idx_clone_beacon_hosts_beacon_recheck_key
    WHERE h.beacon_id = ? AND h.alert_id IS NOT NULL
      AND COALESCE(h.last_recapture_at, h.first_seen) >= ?
      AND (COALESCE(h.last_recapture_at, h.first_seen) > ? OR h.host > ?)
    ORDER BY COALESCE(h.last_recapture_at, h.first_seen), h.host
    LIMIT ?`;

/** The host's last two captures (idx_page_captures_target_created). */
export const RECHECK_LAST_CAPTURES_SQL =
  `SELECT page_state FROM page_captures WHERE target_key = ? ORDER BY created_at DESC LIMIT 2`;

/** Page states that mean "nothing there": a host whose last two captures were
 *  one of these is re-checked after every other candidate of its beacon. */
const DEAD_PAGE_STATES: readonly string[] = ["unreachable", "parked_or_empty"];

interface WindowRow {
  org_id: number;
  brand_id: string;
  host: string;
  beacon_id: string;
  display_host: string;
  last_recapture_at: string | null;
  k: string;
  candidate: number;
}

interface HostCursor {
  k: string;
  host: string;
}

export interface RecheckResult {
  host: string;
  beaconId?: string;
  outcome: "queued" | "failed";
  captureId?: string | null;
  existingCaptureId?: string | null;
  deprioritized?: boolean;
  loginChecks?: CloneCaptureLoginResult[];
  errors?: string[];
}

export interface CloneRecheckSweepResult {
  beacons: number;
  beacons_at_cap: number;
  rows_read: number;
  candidates: number;
  deprioritized: number;
  not_due: number;
  rescue_retries: number;
  results: RecheckResult[];
  errors: string[];
}

async function kvGetJson<T>(env: Env, key: string): Promise<T | null> {
  try {
    const v = await env.CACHE.get(key);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
}

async function kvPut(env: Env, key: string, value: string | null): Promise<void> {
  try {
    if (value === null) await env.CACHE.delete(key);
    else await env.CACHE.put(key, value, { expirationTtl: CURSOR_TTL_S });
  } catch { /* a lost cursor write only repeats a window */ }
}

/**
 * One tick of the re-check sweep: visit up to RECHECK_SWEEP_BEACONS_PER_TICK
 * live beacons after the KV beacon cursor (wrapping), so every org's beacons
 * get a turn whatever any one beacon holds. Per beacon: skip it at once if it
 * already queued its RECHECK_DAILY_CAP_PER_BEACON re-checks today; else read
 * one ≤ 200-row keyset window of its alerted hosts from its KV host cursor
 * (oldest COALESCE(last_recapture_at, first_seen) first), re-check the
 * candidates in it (dead hosts last) up to the day's remaining budget, and
 * move the cursor past what was handled (wrapping at the end). Then retries
 * failed overflow rescues. Bounded; never throws.
 */
export async function runCloneRecheckSweep(
  env: Env,
  writeDb: D1Database,
  now: Date,
  opts: { deadline: number; maxPerTick?: number; beaconsPerTick?: number; rowsPerBeacon?: number; clock?: () => number },
): Promise<CloneRecheckSweepResult> {
  const out: CloneRecheckSweepResult = {
    beacons: 0, beacons_at_cap: 0, rows_read: 0, candidates: 0, deprioritized: 0, not_due: 0, rescue_retries: 0, results: [], errors: [],
  };
  const clock = opts.clock ?? Date.now;
  const nowMs = now.getTime();
  const maxTick = opts.maxPerTick ?? RECHECK_SWEEP_MAX_PER_TICK;
  const perTick = opts.beaconsPerTick ?? RECHECK_SWEEP_BEACONS_PER_TICK;

  let beacons: string[] = [];
  let lastBeacon = "";
  try {
    const cursor = (await kvGetJson<{ id: string }>(env, RECHECK_BEACON_CURSOR_KEY))?.id ?? "";
    const first = (await writeDb.prepare(RECHECK_BEACONS_SQL).bind(cursor, perTick).all<{ id: string }>()).results ?? [];
    beacons = first.map((b) => b.id);
    if (beacons.length < perTick && cursor !== "") {
      // Wrap: continue from the start, up to the cursor.
      const more = (await writeDb.prepare(RECHECK_BEACONS_SQL).bind("", perTick - beacons.length).all<{ id: string }>()).results ?? [];
      for (const b of more) if (b.id <= cursor && !beacons.includes(b.id)) beacons.push(b.id);
    }
  } catch (err) {
    out.errors.push(`beacons: ${errMsg(err)}`);
    return out;
  }

  let queued = 0;
  for (const beaconId of beacons) {
    if (queued >= maxTick || clock() >= opts.deadline) break;
    out.beacons++;
    lastBeacon = beaconId;
    try {
      queued += await recheckBeacon(env, writeDb, beaconId, nowMs, opts.deadline, maxTick - queued, opts.rowsPerBeacon ?? RECHECK_SWEEP_ROWS_PER_BEACON, clock, out);
    } catch (err) {
      out.errors.push(`${beaconId.slice(0, 8)}: ${errMsg(err)}`);
    }
  }
  if (lastBeacon) await kvPut(env, RECHECK_BEACON_CURSOR_KEY, JSON.stringify({ id: lastBeacon }));

  if (clock() < opts.deadline) {
    const rr = await retryPendingRescues(env, writeDb, now, opts.deadline, clock);
    out.rescue_retries = rr.retried;
    out.errors.push(...rr.errors);
  }
  return out;
}

/** One beacon's visit. Returns the re-checks queued. Throws on a read error. */
async function recheckBeacon(
  env: Env,
  writeDb: D1Database,
  beaconId: string,
  nowMs: number,
  deadline: number,
  tickBudget: number,
  rowsPerBeacon: number,
  clock: () => number,
  out: CloneRecheckSweepResult,
): Promise<number> {
  const stamp = sqliteUtc(nowMs);
  const { start, end } = utcDayBounds(stamp.slice(0, 10));
  const today = await writeDb.prepare(RECHECK_BEACON_TODAY_SQL)
    .bind(beaconId, start, end, RECHECK_DAILY_CAP_PER_BEACON).first<{ n: number }>();
  const dayBudget = RECHECK_DAILY_CAP_PER_BEACON - Number(today?.n ?? 0);
  if (dayBudget <= 0) {
    out.beacons_at_cap++;
    return 0; // at today's cap: its candidates are not even read
  }

  const cursorKey = recheckHostCursorKey(beaconId);
  const cursor = await kvGetJson<HostCursor>(env, cursorKey);
  const [closedA, closedB] = CLOSED_ALERT_STATUSES;
  const ck = cursor?.k ?? "";
  const rows = (await writeDb.prepare(RECHECK_BEACON_WINDOW_SQL).bind(
    closedA, closedB, sqliteUtc(nowMs - RECHECK_HOST_INTERVAL_HOURS * 3_600_000),
    sqliteUtc(nowMs - RECHECK_RECENT_HITS_HOURS * 3_600_000).slice(0, 10),
    beaconId, ck, ck, cursor?.host ?? "", rowsPerBeacon,
  ).all<WindowRow>()).results ?? [];
  out.rows_read += rows.length;

  const cands = rows.filter((r) => Number(r.candidate) === 1);
  out.candidates += cands.length;

  // Hosts whose last two captures found nothing go after the others. Their
  // capture history is read lazily, and only for the first
  // RECHECK_HISTORY_READS_PER_SLOT × budget candidates (the rest keep normal
  // priority), so a visit never reads the history of a whole window before
  // queueing anything.
  const budget = Math.min(dayBudget, tickBudget);
  let historyReads = 0;
  const isDead = async (c: WindowRow): Promise<boolean> => {
    if (historyReads >= RECHECK_HISTORY_READS_PER_SLOT * budget) return false;
    historyReads++;
    try {
      const url = captureTargetUrl(null, c.display_host);
      const key = url ? captureTargetKey(url) : null;
      if (!key) return false;
      const caps = (await writeDb.prepare(RECHECK_LAST_CAPTURES_SQL).bind(key).all<{ page_state: string | null }>()).results ?? [];
      return caps.length === 2 && caps.every((r) => r.page_state !== null && DEAD_PAGE_STATES.includes(r.page_state));
    } catch {
      return false; // unknown history: normal priority
    }
  };

  const handled = new Set<WindowRow>();
  const deferred: WindowRow[] = [];
  let queued = 0;
  let attempts = 0;
  let stoppedEarly = false;
  // One claim attempt per visit is always made, deadline or not, so a short
  // tick can't stall a beacon forever (the attempt's own retries stop at the
  // deadline).
  const mayContinue = (): boolean => queued < budget && (attempts === 0 || clock() < deadline);
  const attempt = async (c: WindowRow, deprioritized: boolean): Promise<boolean> => {
    attempts++;
    const r = await recheckCloneHost(env, writeDb, c, nowMs, deadline, deprioritized);
    handled.add(c);
    if (r === null) {
      // Not claimed: the beacon's daily cap filled concurrently, or the host
      // changed under us. Stop this beacon for this tick.
      out.not_due++;
      return false;
    }
    out.results.push({ ...r, beaconId });
    if (r.outcome === "queued") queued++;
    return true;
  };
  for (const c of cands) {
    if (!mayContinue()) { stoppedEarly = true; break; }
    if (await isDead(c)) {
      out.deprioritized++;
      deferred.push(c);
      continue;
    }
    if (!(await attempt(c, false))) { stoppedEarly = true; break; }
  }
  if (!stoppedEarly) {
    for (const c of deferred) {
      if (!mayContinue()) { stoppedEarly = true; break; }
      if (!(await attempt(c, true))) { stoppedEarly = true; break; }
    }
  }

  // Cursor: past the whole window when every candidate in it was handled;
  // else just before the first (in key order) candidate left unhandled, so
  // it comes first next visit. A short window wraps to the start.
  let next: HostCursor | null;
  const firstUnhandled = stoppedEarly ? rows.findIndex((r) => Number(r.candidate) === 1 && !handled.has(r)) : -1;
  if (firstUnhandled >= 0) {
    const prev = firstUnhandled > 0 ? rows[firstUnhandled - 1]! : null;
    next = prev ? { k: prev.k, host: prev.host } : cursor;
  } else if (rows.length < rowsPerBeacon) {
    next = null;
  } else {
    const last = rows[rows.length - 1]!;
    next = { k: last.k, host: last.host };
  }
  const changed = JSON.stringify(next) !== JSON.stringify(cursor);
  if (changed) await kvPut(env, cursorKey, next ? JSON.stringify(next) : null);
  return queued;
}

/** Claim, queue the capture, point the host row at it (or restore the stamp
 *  so a later visit retries). null = not claimed. Never throws. */
async function recheckCloneHost(
  env: Env,
  writeDb: D1Database,
  c: WindowRow,
  now: number,
  deadline: number,
  deprioritized: boolean,
): Promise<RecheckResult | null> {
  const stampedAt = sqliteUtc(now);
  try {
    const r = await overloadOnly(
      () => cloneHostRecheckClaimStmt(writeDb, { orgId: Number(c.org_id), brandId: c.brand_id, host: c.host, now }).run(),
      deadline,
    );
    if (Number(r.meta?.changes ?? 0) !== 1) return null;
  } catch (err) {
    return { host: c.host, outcome: "failed", errors: [`claim: ${errMsg(err)}`] };
  }
  const out: RecheckResult & { captureId: string | null; errors: string[] } = {
    host: c.host, outcome: "failed", captureId: null, errors: [], ...(deprioritized ? { deprioritized } : {}),
  };
  await queueCloneTargetCapture(writeDb, c.display_host, c.brand_id, new Date(now), deadline, out, RECHECK_CAPTURE_DEDUP_HOURS);
  const ref = out.captureId ?? out.existingCaptureId ?? null;
  if (!ref) {
    try {
      await overloadOnly(() => writeDb.prepare(
        `UPDATE clone_beacon_hosts SET last_recapture_at = ?
          WHERE org_id = ? AND brand_id = ? AND host = ? AND last_recapture_at = ?`,
      ).bind(c.last_recapture_at, c.org_id, c.brand_id, c.host, stampedAt).run(), deadline);
    } catch (err) {
      out.errors.push(`release: ${errMsg(err)}`);
    }
    return out;
  }
  const restamp = (id: string): D1PreparedStatement => writeDb.prepare(
    `UPDATE clone_beacon_hosts SET capture_id = ? WHERE org_id = ? AND brand_id = ? AND host = ?`,
  ).bind(id, c.org_id, c.brand_id, c.host);
  try {
    await overloadOnly(() => restamp(ref).run(), deadline);
    out.outcome = "queued";
  } catch (err) {
    out.errors.push(`stamp: ${errMsg(err)}`);
    return out;
  }
  if (!out.captureId && out.existingCaptureId) {
    const f = await followDedupedCapture(env, writeDb, out.existingCaptureId, {
      displayHost: c.display_host, brandId: c.brand_id, now, deadline, restamp,
    });
    if (f.checks && f.checks.length > 0) out.loginChecks = f.checks;
    if (f.freshCaptureId) out.captureId = f.freshCaptureId;
    if (f.errors) out.errors.push(...f.errors);
  }
  const { errors, ...rest } = out;
  return errors.length > 0 ? out : rest;
}
