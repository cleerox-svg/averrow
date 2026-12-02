/**
 * NEXUS D1 overload burst reduction (2026-12-02).
 *
 *   - Lane writes are batched (≤ LANE_WRITE_BATCH_STATEMENTS, a row never
 *     split, its upsert before its stamps) and retried with the overload
 *     backoff: an overloaded write lands instead of being silently counted
 *     lost; a non-overload error still counts as a write error and costs
 *     only its own row; batching leaves exactly the results of row-by-row
 *     writes.
 *   - writeErrors / writeRetries reach the batch_complete activity row.
 *   - The workflow defers a cron-dispatched run to HH:34, paces the heavy
 *     steps, and backs step retries off ≥ 15 s.
 *   - FC supervision is unaffected by the deferred start.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  WorkflowEntrypoint: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import { seedScenario, insertThreats, many } from "./nexus-fixtures";
import {
  LANE_WRITE_BATCH_STAMPS,
  LANE_WRITE_BATCH_STATEMENTS,
  runAsnLane,
  runCertSanLane,
  runCertSerialLane,
  runPerIpLane,
  runRegistrarLane,
  runSubnetLane,
  type LaneWriteOptions,
} from "../src/lib/nexus-threat-lanes";
import {
  NexusWorkflow,
  NEXUS_CRON_START_MINUTE,
  NEXUS_STEP_CONFIG,
  nexusDeferredStartAt,
  nexusOnDemandParams,
} from "../src/workflows/nexusRun";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { computeIsStalled } from "../src/agents/flightControl";
import { nexusAgent } from "../src/agents/nexus";
import type { Env } from "../src/types";

const OVERLOAD = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";
const FAST: LaneWriteOptions = { overloadBaseMs: 1 };

type Stmt = D1PreparedStatement & { __sql?: string; __bound?: unknown[] };

/**
 * Wrap a harness D1 with fault injection. `batchFault(stmts, call)` may
 * throw before a batch runs; `runFault(sql, bound)` may throw before a
 * single statement runs (also applied to statements inside a batch).
 */
function faultyDb(
  inner: D1Database,
  faults: {
    batchFault?: (stmts: Stmt[], call: number) => void;
    runFault?: (sql: string, bound: unknown[]) => void;
  },
): D1Database & { batches: Stmt[][] } {
  const batches: Stmt[][] = [];
  const wrap = (s: Stmt): Stmt => ({
    ...s,
    bind: (...args: unknown[]) => wrap(s.bind(...args) as Stmt),
    run: async () => {
      faults.runFault?.(s.__sql ?? "", s.__bound ?? []);
      return s.run();
    },
  }) as Stmt;
  let calls = 0;
  return {
    batches,
    prepare: (sql: string) => wrap(inner.prepare(sql) as Stmt),
    batch: async (stmts: Stmt[]) => {
      calls++;
      batches.push(stmts);
      faults.batchFault?.(stmts, calls);
      // The harness batch calls each (wrapped) statement's run → runFault.
      return inner.batch(stmts);
    },
  } as unknown as D1Database & { batches: Stmt[][] };
}

function seeded(): { raw: SqliteDb; db: D1Database } {
  const raw = openMigratedDb();
  seedScenario(raw);
  return { raw, db: d1FromSqlite(raw) };
}

function snapshot(raw: SqliteDb) {
  return {
    clusters: raw.prepare(
      `SELECT id, cluster_name, asns, countries, country_counts, attack_types, brand_ids,
              hosting_provider_ids, threat_count, confidence_score, status, agent_notes
         FROM infrastructure_clusters ORDER BY id`,
    ).all(),
    stamps: raw.prepare("SELECT id, cluster_id FROM threats ORDER BY id").all(),
    pivots: (raw.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE event_type = 'pivot_detected'").all()[0] as { n: number }).n,
  };
}

async function allLanes(db: D1Database, opts: LaneWriteOptions = FAST) {
  return [
    await runCertSerialLane(db, opts),
    await runCertSanLane(db, opts),
    await runPerIpLane(db, opts),
    await runSubnetLane(db, opts),
    await runRegistrarLane(db, opts),
    await runAsnLane(db, db, opts),
  ];
}

const isUpsert = (sql: string) => /INSERT INTO infrastructure_clusters/.test(sql);

describe.skipIf(!hasSqlite())("NEXUS lane writes — batching + overload retry", () => {
  it("batching leaves exactly the results of row-by-row writes (forced per-row fallback)", async () => {
    const a = seeded();
    const batched = await allLanes(a.db);

    // Every batch fails non-retryably → each row replays on its own (the
    // pre-batching write path).
    const b = seeded();
    const perRow = await allLanes(faultyDb(b.db, {
      batchFault: () => { throw new Error("D1_ERROR: SQLITE_TOOBIG: statement too long"); },
    }));

    expect(snapshot(a.raw).clusters.length).toBeGreaterThan(0);
    expect(snapshot(b.raw)).toEqual(snapshot(a.raw));
    expect(perRow.map((r) => r.clustersWritten)).toEqual(batched.map((r) => r.clustersWritten));
    expect(perRow.every((r) => r.writeErrors === 0)).toBe(true);
  });

  it("batches cap at LANE_WRITE_BATCH_STATEMENTS, never split a row, upsert before its stamps", async () => {
    const raw = openMigratedDb();
    // 40 cert-serial groups → 80 statements → several batches.
    insertThreats(raw, many(80, (i) => ({
      id: `s_${i}`, serial: `serial${Math.floor(i / 2)}`, brand: `b${i}`, domain: `d${i}.example`,
    })));
    const db = faultyDb(d1FromSqlite(raw), {});
    const r = await runCertSerialLane(db, FAST);
    expect(r.analyzed).toBeGreaterThan(0);
    expect(db.batches.length).toBeGreaterThan(1);
    for (const batch of db.batches) {
      expect(batch.length).toBeLessThanOrEqual(LANE_WRITE_BATCH_STATEMENTS);
      expect(batch.filter((st) => !isUpsert(st.__sql ?? "")).length).toBeLessThanOrEqual(LANE_WRITE_BATCH_STAMPS);
      // Pairs: [upsert, stamp] × n, each stamp binding its own upsert's id.
      expect(batch.length % 2).toBe(0);
      for (let i = 0; i < batch.length; i += 2) {
        expect(isUpsert(batch[i]!.__sql ?? "")).toBe(true);
        expect(batch[i + 1]!.__sql).toMatch(/UPDATE threats SET cluster_id/);
        expect(batch[i + 1]!.__bound?.[0]).toBe(batch[i]!.__bound?.[0]);
      }
    }
    expect(db.batches.flat().length).toBe(r.analyzed * 2);
    // 1 stamp per row → the stamp cap (not the statement cap) bounds each batch.
    expect(Math.max(...db.batches.map((b) => b.length))).toBe(LANE_WRITE_BATCH_STAMPS * 2);
  });

  it("batches cap heavy stamps: ≤ LANE_WRITE_BATCH_STAMPS per batch; a row over the cap gets its own batch", async () => {
    const raw = openMigratedDb();
    // One ASN group with 800 raw spellings → 9 stamp chunks (90 variants each).
    insertThreats(raw, many(800, (i) => ({
      id: `v_${i}`, threat_type: "malware_distribution", asn: `AS4242 Net ${i}`, brand: `w${i % 5}`,
    })));
    // Plus ordinary single-spelling ASN groups (1 stamp each).
    for (let g = 0; g < 12; g++) {
      insertThreats(raw, many(10, (i) => ({
        id: `g${g}_${i}`, threat_type: "phishing", asn: `AS${50000 + g}`, brand: `q${i % 3}`,
      })));
    }
    const db = faultyDb(d1FromSqlite(raw), {});
    const r = await runAsnLane(db, db, FAST);
    expect(r.writeErrors).toBe(0);
    expect(r.clustersWritten).toBe(13);
    const stampsOf = (b: Stmt[]) => b.filter((st) => !isUpsert(st.__sql ?? "")).length;
    const heavy = db.batches.filter((b) => b.some((st) => st.__bound?.[0] === "cluster_asn_as4242_malware_distribution"));
    expect(heavy.length).toBe(1);
    expect(heavy[0]!.length).toBe(10); // its upsert + 9 stamps, alone
    for (const b of db.batches) {
      if (b === heavy[0]) continue;
      expect(stampsOf(b)).toBeLessThanOrEqual(LANE_WRITE_BATCH_STAMPS);
      expect(b.length).toBeLessThanOrEqual(LANE_WRITE_BATCH_STATEMENTS);
    }
    // Every variant was stamped.
    const unstamped = raw.prepare("SELECT COUNT(*) AS n FROM threats WHERE id LIKE 'v_%' AND cluster_id IS NULL").all()[0] as { n: number };
    expect(unstamped.n).toBe(0);
  });

  it("an overloaded batch is retried and lands — counted as a retry, not a lost write", async () => {
    const clean = seeded();
    const expected = await runPerIpLane(clean.db, FAST);

    const s = seeded();
    const db = faultyDb(s.db, {
      batchFault: (_stmts, call) => { if (call <= 2) throw new Error(OVERLOAD); },
    });
    const r = await runPerIpLane(db, FAST);
    expect(r.writeErrors).toBe(0);
    expect(r.writeRetries).toBe(2);
    expect(r.clustersWritten).toBe(expected.clustersWritten);
    expect(snapshot(s.raw)).toEqual(snapshot(clean.raw));
  });

  it("an overloaded pivot event is retried with the same id and lands", async () => {
    const raw = openMigratedDb();
    // A dormant ASN group: 20 threats 8-13 days ago, none in the last 7 days.
    insertThreats(raw, many(20, (i) => ({
      id: `dz_${i}`, threat_type: "malware_distribution", asn: "AS4242", brand: `z${i % 2}`,
      campaign: `camp${i % 4}`, daysAgo: 8 + (i % 5),
    })));
    const inner = d1FromSqlite(raw);
    let failed = 0;
    const ids: unknown[] = [];
    const events = faultyDb(inner, {
      runFault: (sql, bound) => {
        if (!/INSERT INTO agent_events/.test(sql)) return;
        ids.push(bound[0]);
        if (failed++ === 0) throw new Error(OVERLOAD);
      },
    });
    const r = await runAsnLane(inner, events, FAST);
    expect(r.pivotsDetected).toBe(1);
    expect(r.writeErrors).toBe(0);
    expect(r.clusters[0]!.pivotEmitted).toBe(true);
    expect(new Set(ids).size).toBe(1);
    expect(snapshot(raw).pivots).toBe(1);
  });

  it("a non-overload error still counts as a write error and costs only its own row", async () => {
    const clean = seeded();
    const expected = await runPerIpLane(clean.db, FAST);
    expect(expected.clustersWritten).toBeGreaterThan(0);

    const s = seeded();
    const db = faultyDb(s.db, {
      runFault: (sql, bound) => {
        if (isUpsert(sql) && bound[0] === "cluster_ip_203.0.113.7") {
          throw new Error("D1_ERROR: CHECK constraint failed: status");
        }
      },
    });
    const r = await runPerIpLane(db, FAST);
    expect(r.writeErrors).toBe(1);
    expect(r.clustersWritten).toBe(expected.clustersWritten - 1);
    expect(r.writeRetries).toBe(0); // deterministic errors are never retried
  });

  it("retries stop at the deadline — a persistently overloaded write is counted lost", async () => {
    const s = seeded();
    const db = faultyDb(s.db, { runFault: (sql) => { if (isUpsert(sql)) throw new Error(OVERLOAD); } });
    const r = await runPerIpLane(db, { overloadBaseMs: 1, retryDeadline: Date.now() - 1 });
    expect(r.clustersWritten).toBe(0);
    expect(r.writeErrors).toBe(r.analyzed);
    expect(r.writeRetries).toBe(0);
  });
});

// ─── Workflow: deferred start, pacing, retry config, batch_complete ─────

type StepCall = { kind: "do" | "sleep" | "sleepUntil"; name: string; arg?: unknown };

function recordingStep(calls: StepCall[]) {
  return {
    do: async (name: string, optsOrFn: unknown, maybeFn?: () => Promise<unknown>) => {
      const fn = typeof optsOrFn === "function" ? (optsOrFn as () => Promise<unknown>) : maybeFn!;
      calls.push({ kind: "do", name, arg: typeof optsOrFn === "function" ? undefined : optsOrFn });
      return fn();
    },
    sleep: async (name: string, duration: unknown) => { calls.push({ kind: "sleep", name, arg: duration }); },
    sleepUntil: async (name: string, at: unknown) => { calls.push({ kind: "sleepUntil", name, arg: at }); },
  };
}

async function runWorkflow(timestamp: string, payload: Record<string, unknown> = {}) {
  const { raw, db } = seeded();
  const env = { DB: db, CACHE: fakeKv() } as unknown as Env;
  const wf = new NexusWorkflow({} as never, env);
  const calls: StepCall[] = [];
  await wf.run({ payload, timestamp: new Date(timestamp), instanceId: "t" } as never, recordingStep(calls) as never);
  return { raw, calls };
}

describe("on-demand NEXUS workflow route", () => {
  it("defaults to immediate; ?immediate=0 / false opts into the deferral", () => {
    const u = (q: string) => new URL(`https://x/api/internal/agents/nexus/workflow${q}`);
    expect(nexusOnDemandParams(u(""))).toEqual({ immediate: true });
    expect(nexusOnDemandParams(u("?immediate=1"))).toEqual({ immediate: true });
    expect(nexusOnDemandParams(u("?immediate=0"))).toEqual({ immediate: false });
    expect(nexusOnDemandParams(u("?immediate=false"))).toEqual({ immediate: false });
  });

  it("the route forwards those params to NEXUS_RUN.create", () => {
    const text = readFileSync(resolve(__dirname, "..", "src", "index.ts"), "utf8");
    const at = text.indexOf("url.pathname === '/api/internal/agents/nexus/workflow'");
    expect(at).toBeGreaterThan(-1);
    const body = text.slice(at, at + 500);
    expect(body).toMatch(/const params = nexusOnDemandParams\(url\)/);
    expect(body).toMatch(/NEXUS_RUN\.create\(\{ id, params \}\)/);
    expect(body).not.toMatch(/params: \{\}/);
  });

  it.skipIf(!hasSqlite())("an immediate on-demand run inside the cron window starts at once", async () => {
    const { calls } = await runWorkflow("2026-12-02T04:15:00Z", { ...nexusOnDemandParams(new URL("https://x/")) });
    expect(calls.some((c) => c.kind === "sleepUntil")).toBe(false);
  });
});

describe("nexusDeferredStartAt", () => {
  it("defers only an instance created in the orchestrator's NEXUS tick window", () => {
    expect(nexusDeferredStartAt(new Date("2026-12-02T04:07:03Z"))?.toISOString())
      .toBe(`2026-12-02T04:${NEXUS_CRON_START_MINUTE}:00.000Z`);
    expect(nexusDeferredStartAt(new Date("2026-12-02T00:07:59Z"))?.toISOString())
      .toBe(`2026-12-02T00:${NEXUS_CRON_START_MINUTE}:00.000Z`);
    expect(nexusDeferredStartAt(new Date("2026-12-02T05:07:00Z"))).toBeNull(); // not a NEXUS hour
    expect(nexusDeferredStartAt(new Date(`2026-12-02T08:${NEXUS_CRON_START_MINUTE}:00Z`))).toBeNull();
    expect(nexusDeferredStartAt(new Date("2026-12-02T20:50:00Z"))).toBeNull();
  });
});

describe.skipIf(!hasSqlite())("NexusWorkflow — pacing and supervision", () => {
  it("a cron-dispatched run sleeps until HH:34 before any D1 step, then paces every heavy step", async () => {
    const { calls } = await runWorkflow("2026-12-02T04:07:05Z");
    expect(calls[0]).toEqual({ kind: "sleepUntil", name: "defer-start", arg: new Date(`2026-12-02T04:${NEXUS_CRON_START_MINUTE}:00Z`) });

    const order = calls.map((c) => `${c.kind}:${c.name}`);
    const after = (stepName: string) => order[order.indexOf(`do:${stepName}`) + 1];
    for (const [stepName, pause] of [
      ["cert-serial-correlation", "cert-serial"],
      ["cert-san-correlation", "cert-san"],
      ["per-ip-correlation", "per-ip"],
      ["subnet24-correlation", "subnet24"],
      ["registrar-correlation", "registrar"],
      ["asn-correlation", "asn"],
      ["retire-non-operational", "retire"],
      ["component-grouping", "components"],
    ] as const) {
      expect(after(stepName)).toBe(`sleep:pace-after-${pause}`);
    }
    const sleeps = calls.filter((c) => c.kind === "sleep");
    expect(sleeps.length).toBe(8);
    expect(new Set(sleeps.map((c) => c.name)).size).toBe(sleeps.length); // step names must be unique
    for (const s of sleeps) expect(s.arg).toBe("12 seconds");
  });

  it("lane / tail steps retry no sooner than 15 s, exponentially", async () => {
    expect(NEXUS_STEP_CONFIG.retries.delay).toBe("15 seconds");
    expect(NEXUS_STEP_CONFIG.retries.backoff).toBe("exponential");
    const { calls } = await runWorkflow("2026-12-02T06:00:00Z");
    for (const name of [
      "cert-serial-correlation", "cert-san-correlation", "per-ip-correlation", "subnet24-correlation",
      "registrar-correlation", "asn-correlation", "retire-non-operational", "component-grouping", "infra-movement",
    ]) {
      expect(calls.find((c) => c.kind === "do" && c.name === name)?.arg).toBe(NEXUS_STEP_CONFIG);
    }
  });

  it("an on-demand / late / immediate run starts at once", async () => {
    for (const [ts, payload] of [
      ["2026-12-02T06:00:00Z", {}],
      ["2026-12-02T04:50:00Z", {}],
      ["2026-12-02T04:07:00Z", { immediate: true }],
    ] as const) {
      const { calls } = await runWorkflow(ts, payload);
      expect(calls.some((c) => c.kind === "sleepUntil")).toBe(false);
      expect(calls[0]).toMatchObject({ kind: "do", name: "count-before" });
    }
  });

  it("batch_complete carries per-lane write_errors / write_retries", async () => {
    const { raw } = await runWorkflow("2026-12-02T06:00:00Z");
    const row = raw.prepare(
      "SELECT metadata_json, severity FROM agent_activity_log WHERE agent_id = 'nexus' AND event_type = 'batch_complete'",
    ).all()[0] as { metadata_json: string; severity: string };
    const meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
    expect(meta.write_errors).toEqual({ cert_serial: 0, cert_san: 0, per_ip: 0, subnet24: 0, registrar: 0, asn: 0 });
    expect(meta.write_errors_total).toBe(0);
    expect(meta.write_retries_total).toBe(0);
    expect(meta).not.toHaveProperty("writeErrors");
    expect(row.severity).toBe("info");
  });

  it("a lost lane write is surfaced in batch_complete at warning severity", async () => {
    const { raw, db: inner } = seeded();
    const db = faultyDb(inner, {
      runFault: (sql, bound) => {
        if (isUpsert(sql) && bound[0] === "cluster_ip_203.0.113.7") throw new Error("D1_ERROR: CHECK constraint failed");
      },
    });
    const wf = new NexusWorkflow({} as never, { DB: db, CACHE: fakeKv() } as unknown as Env);
    await wf.run({ payload: {}, timestamp: new Date("2026-12-02T06:00:00Z"), instanceId: "t" } as never, recordingStep([]) as never);
    const row = raw.prepare(
      "SELECT metadata_json, severity FROM agent_activity_log WHERE event_type = 'batch_complete'",
    ).all()[0] as { metadata_json: string; severity: string };
    const meta = JSON.parse(row.metadata_json) as { write_errors: Record<string, number>; write_errors_total: number };
    expect(meta.write_errors.per_ip).toBe(1);
    expect(meta.write_errors_total).toBe(1);
    expect(row.severity).toBe("warning");
  });

  it("FC supervision is unaffected by the deferred start", () => {
    // Worst case seen by FC: dispatched at :07 (workflow_dispatched row,
    // KV stamp), batch_complete ~30-40 min later. FC's nexus stall clock is
    // the age of the newest workflow event against stallThresholdMinutes.
    const thresholdMs = (nexusAgent.stallThresholdMinutes ?? 60) * 60_000;
    const deferAndRunMs = (NEXUS_CRON_START_MINUTE - 7 + 15) * 60_000;
    expect(deferAndRunMs).toBeLessThan(thresholdMs / 4);
    expect(computeIsStalled({
      lastRunAgeMs: deferAndRunMs,
      thresholdMs,
      isWorkflowAgent: true,
      lastRunStatus: "partial", // dispatched, not yet complete
      lastRunCompletedAt: null,
    })).toBe(false);
  });
});
