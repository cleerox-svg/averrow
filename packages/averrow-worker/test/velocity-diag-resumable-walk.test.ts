/**
 * Velocity diagnostics — resumable walk (2026-12-09).
 *
 * Prod evidence: the all-or-nothing walk (200K-rowid chunks, 500 ms apart,
 * on the :00 Navigator tick of UTC 05/17, beside page_capture and warm A+A2)
 * never stored a block — an overloaded chunk threw away the whole walk, and
 * each new claim re-read from rowid 0 (6.78M rows in the 05:00 hour, 12-09).
 * Pins: the walk state is persisted after every chunk and continued on the
 * next allowed tick; the block is stored only when the walk finishes; an
 * overloaded chunk is retried in place after the overload wait, never past
 * the tick budget; ticks are 05:15/05:45/17:15/17:45 UTC (A2-only, off :x0).
 */

import { describe, it, expect } from "vitest";
import { fakeKv } from "./sqlite-d1-harness";
import {
  advanceVelocityWalk,
  newVelocityWalk,
  readVelocityDiag,
  readVelocityWalk,
  runVelocityDiagRecount,
  isVelocityDiagTick,
  VELOCITY_DIAG_CACHE_KEY,
  VELOCITY_DIAG_CLAIM_KEY,
  VELOCITY_DIAG_WALK_KEY,
  VELOCITY_DIAG_WALK_MAX_AGE_MS,
  VELOCITY_DIAG_TICK_BUDGET_MS,
  VELOCITY_DIAG_OVERLOAD_WAIT_MS,
  VELOCITY_DIAG_MINUTES_UTC,
  VELOCITY_DIAG_HOURS_UTC,
  VELOCITY_CHUNK_SQL,
  type VelocityWalkState,
} from "../src/lib/velocity-diag";
import { navigatorWarmPhases } from "../src/cron/navigator";
import { seedValue } from "../src/lib/cached-value";
import type { Env } from "../src/types";

type Row = { flag: string | null; has_reg: number; n: number };

/**
 * Fake D1 over `hi` synthetic rowids: rowid r has flag "fast" when r is
 * even, null otherwise, and a registration date when r % 3 !== 0. Each chunk
 * read costs `chunkCostMs` on the fake clock. `overloadOn` lists chunk lo
 * values whose NEXT read(s) throw D1's overload error (count = value).
 */
function fakeDb(opts: {
  hi: number;
  clock: { t: number };
  chunkCostMs?: number;
  overloadOn?: Map<number, number>;
  failOn?: Set<number>;
}) {
  const reads: Array<[number, number]> = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(lo: number, hi: number) {
          return {
            async all<T>() {
              expect(sql).toBe(VELOCITY_CHUNK_SQL);
              reads.push([lo, hi]);
              opts.clock.t += opts.chunkCostMs ?? 300;
              const left = opts.overloadOn?.get(lo) ?? 0;
              if (left > 0) {
                opts.overloadOn!.set(lo, left - 1);
                throw new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
              }
              if (opts.failOn?.has(lo)) throw new Error("D1_ERROR: no such column: weaponization_flag");
              const acc = new Map<string, Row>();
              for (let r = lo + 1; r <= Math.min(hi, opts.hi); r++) {
                const flag = r % 2 === 0 ? "fast" : null;
                const has_reg = r % 3 === 0 ? 0 : 1;
                const k = `${flag}|${has_reg}`;
                const cur = acc.get(k);
                if (cur) cur.n++;
                else acc.set(k, { flag, has_reg, n: 1 });
              }
              return { results: [...acc.values()] as unknown as T[] };
            },
          };
        },
        async first<T>() {
          expect(sql).toMatch(/MAX\(rowid\)/);
          return { hi: opts.hi } as unknown as T;
        },
      };
    },
  };
  return { db, reads };
}

function clockFns(clock: { t: number }) {
  return {
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.t += ms;
    },
  };
}

const T515 = Date.parse("2026-12-09T05:15:00Z");
const T545 = Date.parse("2026-12-09T05:45:00Z");
const T1715 = Date.parse("2026-12-09T17:15:00Z");

describe("velocity walk tick gate", () => {
  it("allows exactly 05:15, 05:45, 17:15, 17:45 UTC", () => {
    let allowed = 0;
    for (let h = 0; h < 24; h++) {
      for (let m = 0; m < 60; m += 5) {
        const t = Date.UTC(2026, 11, 9, h, m);
        if (isVelocityDiagTick(t)) allowed++;
      }
    }
    expect(allowed).toBe(4);
    expect([T515, T545, T1715, Date.parse("2026-12-09T17:45:00Z")].every(isVelocityDiagTick)).toBe(true);
  });

  it("every allowed minute is on the */5 grid, off page_capture's */10 grid, on an A2-only warm tick", () => {
    expect(VELOCITY_DIAG_HOURS_UTC).toEqual([5, 17]);
    for (const m of VELOCITY_DIAG_MINUTES_UTC) {
      expect(m % 5).toBe(0);
      expect(m % 10).not.toBe(0);
      expect(navigatorWarmPhases(m)).toEqual({ A: false, A2: true, B: false, C: false, D: false });
    }
  });
});

describe("velocity walk tick budget", () => {
  it("is 60 s, so a ~3.3M-rowid walk finishes in about 2 ticks", async () => {
    expect(VELOCITY_DIAG_TICK_BUDGET_MS).toBe(60_000);
    const clock = { t: 0 };
    const hi = 3_300_000;
    const { db } = fakeDb({ hi: 0, clock, chunkCostMs: 700 });
    let state = newVelocityWalk(hi, 0);
    let ticks = 0;
    while (state.cursor < hi && ticks < 10) {
      const r = await advanceVelocityWalk(db, state, { deadline: clock.t + VELOCITY_DIAG_TICK_BUDGET_MS, ...clockFns(clock) });
      state = r.state;
      ticks++;
      clock.t += 30 * 60_000;
    }
    expect(state.cursor).toBe(hi);
    expect(ticks).toBe(2);
  });
});

describe("advanceVelocityWalk", () => {
  it("stops on the tick budget and persists after every chunk", async () => {
    const clock = { t: 0 };
    const { db, reads } = fakeDb({ hi: 1_000, clock, chunkCostMs: 500 });
    const persisted: VelocityWalkState[] = [];
    const r = await advanceVelocityWalk(db, newVelocityWalk(1_000, 0), {
      chunkRows: 100,
      pauseMs: 2_000,
      deadline: 10_000,
      minChunkStartMs: 1_000,
      persist: async (s) => {
        persisted.push(s);
        return true;
      },
      ...clockFns(clock),
    });
    expect(r.stop).toBe("budget");
    expect(r.chunksThisTick).toBe(reads.length);
    expect(persisted.length).toBe(reads.length);
    expect(r.state.cursor).toBe(reads.length * 100);
    expect(clock.t).toBeLessThanOrEqual(10_000);
  });

  it("retries an overloaded chunk in place after the overload wait — nothing skipped or re-counted", async () => {
    const clock = { t: 0 };
    const { db, reads } = fakeDb({ hi: 300, clock, overloadOn: new Map([[100, 1]]) });
    const sleeps: number[] = [];
    const r = await advanceVelocityWalk(db, newVelocityWalk(300, 0), {
      chunkRows: 100,
      pauseMs: 0,
      deadline: 60_000,
      now: () => clock.t,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.t += ms;
      },
    });
    expect(r.stop).toBe("done");
    expect(reads).toEqual([[0, 100], [100, 200], [100, 200], [200, 300]]);
    expect(sleeps).toEqual([VELOCITY_DIAG_OVERLOAD_WAIT_MS]);
    expect(r.state.groups.reduce((a, g) => a + g.n, 0)).toBe(300);
  });

  it("never starts an overload wait that would end past the deadline", async () => {
    const clock = { t: 0 };
    const { db } = fakeDb({ hi: 300, clock, overloadOn: new Map([[0, 5]]) });
    const r = await advanceVelocityWalk(db, newVelocityWalk(300, 0), {
      chunkRows: 100,
      pauseMs: 0,
      deadline: 8_000,
      minChunkStartMs: 0,
      ...clockFns(clock),
    });
    expect(r.stop).toBe("budget");
    expect(r.state.cursor).toBe(0);
    expect(clock.t).toBeLessThan(8_000);
  });

  it("gives up after the retry limit on a persistent overload (stop: overload)", async () => {
    const clock = { t: 0 };
    const { db, reads } = fakeDb({ hi: 300, clock, overloadOn: new Map([[0, 99]]) });
    const r = await advanceVelocityWalk(db, newVelocityWalk(300, 0), {
      chunkRows: 100,
      pauseMs: 0,
      deadline: 1_000_000,
      overloadRetries: 2,
      ...clockFns(clock),
    });
    expect(r.stop).toBe("overload");
    expect(reads.length).toBe(3);
  });

  it("a non-overload D1 error is thrown; the persisted state keeps the finished chunks", async () => {
    const clock = { t: 0 };
    const { db } = fakeDb({ hi: 300, clock, failOn: new Set([200]) });
    let last: VelocityWalkState | null = null;
    await expect(advanceVelocityWalk(db, newVelocityWalk(300, 0), {
      chunkRows: 100,
      pauseMs: 0,
      deadline: 1_000_000,
      persist: async (s) => {
        last = s;
        return true;
      },
      ...clockFns(clock),
    })).rejects.toThrow(/no such column/);
    expect(last).toMatchObject({ cursor: 200, chunks: 2 });
  });
});

describe("runVelocityDiagRecount — resumable across ticks", () => {
  function setup(hi: number, extra: Partial<Parameters<typeof fakeDb>[0]> = {}) {
    const clock = { t: 1_000_000 };
    const kv = fakeKv();
    const { db, reads } = fakeDb({ hi, clock, chunkCostMs: 600, ...extra });
    const env = { DB: db, CACHE: kv } as unknown as Env;
    return { clock, kv, reads, env };
  }

  it("continues from the KV cursor on later ticks and stores the block only when done", async () => {
    const { clock, kv, reads, env } = setup(5_000);
    const tick = (nowMs: number) => {
      kv.store.delete(VELOCITY_DIAG_CLAIM_KEY); // each tick is a new claim window
      return runVelocityDiagRecount({ env, nowMs, chunkRows: 100, ...clockFns(clock) });
    };

    const r1 = await tick(T515);
    expect(r1).toMatchObject({ ran: true, completed: false, stop: "budget", hi: 5_000 });
    expect(await readVelocityDiag(env)).toBeNull();
    const s1 = await readVelocityWalk(env, T515);
    expect(s1?.cursor).toBe(r1.ran && !r1.completed ? r1.cursor : -1);
    expect(s1?.ticks).toBe(1);
    // ≤ 60 s budget per tick: 600 ms chunk + 2 s pause, start needs 5 s left.
    expect(reads.length).toBeLessThanOrEqual(Math.ceil(VELOCITY_DIAG_TICK_BUDGET_MS / 2_600));

    const readsAfter1 = reads.length;
    const r2 = await tick(T545);
    expect(r2.ran).toBe(true);
    // The second tick starts where the first stopped — no re-read from 0.
    expect(reads[readsAfter1][0]).toBe(s1!.cursor);

    const ticks = [T1715, T545, T1715, T545, T1715, T545, T1715, T545, T1715, T545];
    let last = r2;
    for (const t of ticks) {
      if (last.ran && last.completed) break;
      last = await tick(t);
    }
    expect(last).toMatchObject({ ran: true, completed: true, total: 5_000 });
    const lo = reads.map(([a]) => a);
    expect(new Set(lo).size).toBe(lo.length); // every chunk read once
    expect(lo.length).toBe(50);
    const stored = await readVelocityDiag(env);
    expect(stored?.value.total).toBe(5_000);
    // rowids 1..5000: even → "fast"; r % 3 === 0 → no registration date
    expect(stored?.value.by_flag).toEqual([{ flag: "fast", n: 2_500 }, { flag: "not_computable", n: 2_500 }]);
    expect(stored?.value.coverage.candidates_total).toBe(5_000 - 1_666);
    expect(kv.store.has(VELOCITY_DIAG_WALK_KEY)).toBe(false);

    // A fresh block: no new walk.
    kv.store.delete(VELOCITY_DIAG_CLAIM_KEY);
    expect(await runVelocityDiagRecount({ env, nowMs: T1715, ...clockFns(clock) })).toEqual({ ran: false, reason: "fresh" });
  });

  it("an in-progress walk continues even while an older block is fresh", async () => {
    const { clock, kv, env } = setup(1_000);
    await seedValue(env, VELOCITY_DIAG_CACHE_KEY, { by_flag: [], total: 1, coverage: {} }, 3_600);
    const walk: VelocityWalkState = { ...newVelocityWalk(1_000, T515), cursor: 500, chunks: 5, ticks: 1, groups: [{ flag: null, has_reg: 1, n: 500 }] };
    await kv.put(VELOCITY_DIAG_WALK_KEY, JSON.stringify(walk));
    const r = await runVelocityDiagRecount({ env, nowMs: T545, chunkRows: 100, pauseMs: 0, ...clockFns(clock) });
    expect(r).toMatchObject({ ran: true, completed: true, total: 1_000, ticks: 2 });
  });

  it("restarts a walk older than the max age", async () => {
    const { clock, kv, reads, env } = setup(300);
    const stale: VelocityWalkState = { ...newVelocityWalk(300, T515 - VELOCITY_DIAG_WALK_MAX_AGE_MS - 1), cursor: 200, chunks: 2, ticks: 3, groups: [{ flag: null, has_reg: 1, n: 999 }] };
    await kv.put(VELOCITY_DIAG_WALK_KEY, JSON.stringify(stale));
    const r = await runVelocityDiagRecount({ env, nowMs: T515, chunkRows: 100, pauseMs: 0, ...clockFns(clock) });
    expect(r).toMatchObject({ ran: true, completed: true, total: 300, ticks: 1 });
    expect(reads[0][0]).toBe(0);
  });

  it("ignores a malformed walk state", async () => {
    const { clock, kv, env } = setup(200);
    await kv.put(VELOCITY_DIAG_WALK_KEY, JSON.stringify({ v: 1, cursor: "x" }));
    const r = await runVelocityDiagRecount({ env, nowMs: T515, chunkRows: 100, pauseMs: 0, ...clockFns(clock) });
    expect(r).toMatchObject({ ran: true, completed: true, total: 200 });
  });

  it("an overloaded chunk mid-walk is retried, the walk still finishes and stores", async () => {
    const { clock, env } = setup(400, { overloadOn: new Map([[200, 1]]) });
    const r = await runVelocityDiagRecount({
      env, nowMs: T515, chunkRows: 100, pauseMs: 0, tickBudgetMs: 60_000, ...clockFns(clock),
    });
    expect(r).toMatchObject({ ran: true, completed: true, total: 400 });
  });

  it("a non-overload chunk error keeps the progress for the next tick", async () => {
    const failOn = new Set([200]);
    const { clock, kv, env } = setup(400, { failOn });
    const r = await runVelocityDiagRecount({ env, nowMs: T515, chunkRows: 100, pauseMs: 0, ...clockFns(clock) });
    expect(r).toMatchObject({ ran: false, reason: "error" });
    expect((await readVelocityWalk(env, T515))?.cursor).toBe(200);
    failOn.clear();
    kv.store.delete(VELOCITY_DIAG_CLAIM_KEY);
    const r2 = await runVelocityDiagRecount({ env, nowMs: T545, chunkRows: 100, pauseMs: 0, ...clockFns(clock) });
    expect(r2).toMatchObject({ ran: true, completed: true, total: 400 });
  });
});
