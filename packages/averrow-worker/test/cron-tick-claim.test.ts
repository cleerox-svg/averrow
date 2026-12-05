/**
 * Duplicate-delivery guard (lib/cron-tick-claim.ts, migration 0339).
 *
 * Cloudflare delivered the hourly `7 * * * *` cron twice for one
 * scheduledTime (prod 2026-11-27/28) and the whole mesh ran twice. The guard
 * claims each (cron, scheduledTime) with one INSERT … ON CONFLICT DO NOTHING
 * against the real migration-derived table, and must fail OPEN.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { hasSqlite, openDerivedDb, d1FromSqlite } from "./sqlite-d1-harness";
import {
  claimCronTick,
  guardCronTick,
  purgeOldCronTickClaims,
  CRON_TICK_CLAIM_RETENTION_MS,
} from "../src/lib/cron-tick-claim";
import type { Env } from "../src/types";

const executeAgentCalls: string[] = [];
vi.mock("../src/lib/agentRunner", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/agentRunner")>("../src/lib/agentRunner");
  return {
    ...actual,
    executeAgent: vi.fn(async (_env: unknown, mod: { name: string }) => {
      executeAgentCalls.push(mod.name);
      return { success: true };
    }),
  };
});

const T = Date.UTC(2026, 10, 27, 16, 7, 0);

function sqliteEnv(): Env {
  const db = d1FromSqlite(openDerivedDb(["cron_tick_claims"]));
  return { DB: db } as unknown as Env;
}

describe.skipIf(!hasSqlite())("claimCronTick — real SQLite", () => {
  it("first delivery claims, a second delivery of the same (cron, scheduledTime) does not", async () => {
    const env = sqliteEnv();
    expect(await claimCronTick(env, "7 * * * *", T)).toEqual({ claimed: true, failOpen: false });
    expect(await claimCronTick(env, "7 * * * *", T)).toEqual({ claimed: false });
  });

  it("keys on the cron string AND the scheduledTime", async () => {
    const env = sqliteEnv();
    expect((await claimCronTick(env, "*/5 * * * *", T)).claimed).toBe(true);
    // */10 firing at the same instant is a different trigger.
    expect((await claimCronTick(env, "*/10 * * * *", T)).claimed).toBe(true);
    // Next hour's tick is a new claim.
    expect((await claimCronTick(env, "7 * * * *", T)).claimed).toBe(true);
    expect((await claimCronTick(env, "7 * * * *", T + 3600_000)).claimed).toBe(true);
  });

  it("two concurrent deliveries: exactly one wins", async () => {
    const env = sqliteEnv();
    const results = await Promise.all([
      claimCronTick(env, "7 * * * *", T),
      claimCronTick(env, "7 * * * *", T),
    ]);
    expect(results.filter((r) => r.claimed)).toHaveLength(1);
  });

  it("purge deletes only rows older than the retention window", async () => {
    const env = sqliteEnv();
    const now = T;
    await claimCronTick(env, "7 * * * *", now - CRON_TICK_CLAIM_RETENTION_MS - 3600_000);
    await claimCronTick(env, "7 * * * *", now - 3600_000);
    expect(await purgeOldCronTickClaims(env, now)).toBe(1);
    // The recent claim survives and still blocks its duplicate.
    expect((await claimCronTick(env, "7 * * * *", now - 3600_000)).claimed).toBe(false);
  });
});

describe("claimCronTick — fails open", () => {
  it("a D1 error (e.g. overloaded, table missing) lets the tick run", async () => {
    const env = {
      DB: {
        prepare: () => ({
          bind: () => ({ run: async () => { throw new Error("D1 DB is overloaded. Too many resources consumed"); } }),
        }),
      },
    } as unknown as Env;
    const r = await claimCronTick(env, "7 * * * *", T);
    expect(r.claimed).toBe(true);
    expect(r).toMatchObject({ failOpen: true });
  });

  it("a hung claim write lets the tick run after the timeout", async () => {
    const env = {
      DB: { prepare: () => ({ bind: () => ({ run: () => new Promise(() => {}) }) }) },
    } as unknown as Env;
    const r = await claimCronTick(env, "7 * * * *", T, 20);
    expect(r).toMatchObject({ claimed: true, failOpen: true });
  });

  it("an unbound core store lets the tick run", async () => {
    const r = await claimCronTick({} as Env, "7 * * * *", T);
    expect(r).toMatchObject({ claimed: true, failOpen: true });
  });

  it("a result without numeric meta.changes counts as claimed", async () => {
    const env = {
      DB: { prepare: () => ({ bind: () => ({ run: async () => ({ success: true }) }) }) },
    } as unknown as Env;
    expect(await claimCronTick(env, "7 * * * *", T)).toEqual({ claimed: true, failOpen: false });
  });
});

describe.skipIf(!hasSqlite())("handleScheduled — duplicate delivery is skipped before any work", () => {
  beforeEach(() => { executeAgentCalls.length = 0; });

  it("a second delivery of the same Navigator tick dispatches nothing", async () => {
    const { handleScheduled } = await import("../src/cron/orchestrator");
    const env = sqliteEnv();
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const event = { cron: "*/5 * * * *", scheduledTime: T } as ScheduledEvent;
    await handleScheduled(event, env, ctx);
    expect(executeAgentCalls).toEqual(["navigator"]);
    await handleScheduled(event, env, ctx);
    expect(executeAgentCalls).toEqual(["navigator"]);
    // The next tick runs.
    await handleScheduled({ ...event, scheduledTime: T + 5 * 60_000 }, env, ctx);
    expect(executeAgentCalls).toEqual(["navigator", "navigator"]);
  });

  it("a duplicate delivery of the `7 * * * *` mesh dispatches no mesh work and schedules no purge", async () => {
    const { handleScheduled } = await import("../src/cron/orchestrator");
    const env = sqliteEnv();
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext;
    // The first delivery already claimed this tick.
    expect((await claimCronTick(env, "7 * * * *", T)).claimed).toBe(true);
    await handleScheduled({ cron: "7 * * * *", scheduledTime: T } as ScheduledEvent, env, ctx);
    // Flight Control is the mesh's first step — it never ran.
    expect(executeAgentCalls).toEqual([]);
    expect(waits).toHaveLength(0);
  });

  it("guardCronTick: a clean `7 * * * *` claim schedules the retention purge via ctx.waitUntil", async () => {
    const raw = openDerivedDb(["cron_tick_claims"]);
    const env = { DB: d1FromSqlite(raw) } as unknown as Env;
    // An expired claim row the purge should remove.
    await claimCronTick(env, "7 * * * *", Date.now() - CRON_TICK_CLAIM_RETENTION_MS - 3600_000);
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); } };
    // The purge cutoff is Date.now() - 7 days, so the new claim must be
    // relative to now, not the fixed T (which ages out of the window).
    const fresh = Date.now();
    expect(await guardCronTick(env, ctx, "7 * * * *", fresh)).toBe(true);
    expect(waits).toHaveLength(1);
    await Promise.all(waits);
    const rows = raw.prepare("SELECT scheduled_time FROM cron_tick_claims").all() as Array<{ scheduled_time: number }>;
    expect(rows.map((r) => Number(r.scheduled_time))).toEqual([fresh]);
    // Its duplicate is refused and schedules nothing more.
    expect(await guardCronTick(env, ctx, "7 * * * *", fresh)).toBe(false);
    expect(waits).toHaveLength(1);
  });

  it("guardCronTick: other crons and fail-open claims schedule no purge", async () => {
    const env = sqliteEnv();
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); } };
    expect(await guardCronTick(env, ctx, "*/5 * * * *", T)).toBe(true);
    expect(await guardCronTick({} as Env, ctx, "7 * * * *", T)).toBe(true); // unbound → fail open
    expect(waits).toHaveLength(0);
  });

  it("the cube_healer cron string dispatches cube_healer (47 */6, moved off :12)", async () => {
    const { handleScheduled, CUBE_HEALER_CRON } = await import("../src/cron/orchestrator");
    expect(CUBE_HEALER_CRON).toBe("47 */6 * * *");
    const env = sqliteEnv();
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    await handleScheduled({ cron: CUBE_HEALER_CRON, scheduledTime: Date.UTC(2026, 10, 29, 0, 47) } as ScheduledEvent, env, ctx);
    expect(executeAgentCalls).toEqual(["cube_healer"]);
  });
});
