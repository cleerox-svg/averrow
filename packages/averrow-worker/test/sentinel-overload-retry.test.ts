/**
 * Sentinel's D1 overload resilience (2026-12-02): three runs in a row threw
 * within ~1 s on "D1 DB is overloaded" at the unclassified-threats read (the
 * old 50/100/200 ms backoff retried inside D1's 10 s window) and tripped the
 * auto-pause. The head reads and the per-threat UPDATE now ride the overload
 * backoff (3 s / 6 s / 12 s) bounded by SENTINEL_READ/WRITE_DEADLINE_MS, and
 * the two diagnostic counts degrade to 0 instead of failing the run.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  sentinelAgent, SENTINEL_READ_DEADLINE_MS, SENTINEL_WRITE_DEADLINE_MS, SENTINEL_TICK_GRACE_MS, SENTINEL_BATCH_SIZE,
} from "../src/agents/sentinel";
import type { AgentContext, AgentResult } from "../src/lib/agentRunner";
import type { Env } from "../src/types";

const OVERLOAD = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";

type Row = Record<string, unknown>;
interface Fake {
  env: Env;
  calls: { threatsRead: number; brandsRead: number; updates: number; updateIds: string[] };
}
interface Behaviour {
  /** Called per attempt of the unclassified-threats read (1-based); throw to fail. */
  threatsRead?: (attempt: number) => Row[];
  /** Called per attempt of a classification UPDATE for a threat id (1-based). */
  update?: (id: string, attempt: number) => void;
  /** Called per attempt of the monitored-brands read; throw to fail. */
  brandsRead?: () => Row[];
  /** Called for every COUNT(*) statement. */
  count?: () => number;
}

function makeFake(b: Behaviour): Fake {
  const calls = { threatsRead: 0, brandsRead: 0, updates: 0, updateIds: [] as string[] };
  const updateAttempts = new Map<string, number>();
  const kv = new Map<string, string>();

  const prepare = (sql: string) => {
    let bound: unknown[] = [];
    const stmt = {
      bind: (...args: unknown[]) => { bound = args; return stmt; },
      all: async () => {
        if (sql.includes("FROM brands b") && sql.includes("monitored_brands")) {
          calls.brandsRead++;
          return { results: b.brandsRead ? b.brandsRead() : [] };
        }
        if (sql.includes("FROM social_profiles")) return { results: [] };
        if (sql.includes("confidence_score IS NULL") && sql.includes("SELECT id,")) {
          calls.threatsRead++;
          return { results: b.threatsRead ? b.threatsRead(calls.threatsRead) : [] };
        }
        // Any other SELECT ... all()
        if (sql.includes("SELECT id, malicious_url")) {
          calls.threatsRead++;
          return { results: b.threatsRead ? b.threatsRead(calls.threatsRead) : [] };
        }
        return { results: [] };
      },
      first: async () => {
        if (sql.includes("COUNT(*)")) return { n: b.count ? b.count() : 5 };
        return null;
      },
      run: async () => {
        if (sql.startsWith("UPDATE threats") && sql.includes("confidence_score")) {
          const id = String(bound[bound.length - 1]);
          const attempt = (updateAttempts.get(id) ?? 0) + 1;
          updateAttempts.set(id, attempt);
          calls.updates++;
          b.update?.(id, attempt);
          calls.updateIds.push(id);
        }
        return { success: true, meta: { changes: 1 } };
      },
    };
    return stmt;
  };

  const env = {
    DB: { prepare, batch: async () => [] },
    CACHE: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => { kv.set(k, v); },
    },
  } as unknown as Env;
  return { env, calls };
}

const ctx = (env: Env, input: Record<string, unknown> = {}): AgentContext => ({
  env, runId: "run-1", agentName: "sentinel", input, triggeredBy: "scheduled",
});

const threat = (id: string): Row => ({
  id, malicious_url: `https://${id}.example/x`, malicious_domain: `${id}.example`,
  ip_address: null, asn: null, country_code: null, source_feed: "urlhaus",
  ioc_value: null, threat_type: "phishing", target_brand_id: null,
});

/** Run execute() under fake timers; returns the settled outcome. */
async function runExecute(env: Env, advanceMs = 60_000, input: Record<string, unknown> = {}) {
  let outcome: { ok: true; value: AgentResult } | { ok: false; error: unknown } | undefined;
  const p = sentinelAgent.execute(ctx(env, input)).then(
    (value) => { outcome = { ok: true, value }; },
    (error) => { outcome = { ok: false, error }; },
  );
  await vi.advanceTimersByTimeAsync(advanceMs);
  await p;
  return outcome!;
}

const summaryDetails = (r: AgentResult) =>
  r.agentOutputs!.find((o) => o.type === "classification")!.details as Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-02T07:00:00Z"));
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("deadline constants", () => {
  it("keep the documented budgets (reads 60 s, writes 150 s)", () => {
    expect(SENTINEL_READ_DEADLINE_MS).toBe(60_000);
    expect(SENTINEL_WRITE_DEADLINE_MS).toBe(150_000);
    expect(SENTINEL_TICK_GRACE_MS).toBe(30_000);
    expect(SENTINEL_BATCH_SIZE).toBe(1000);
  });
});

describe("unclassified-threats read under D1 overload", () => {
  it.each([1, 2])("recovers after %i overload error(s) and classifies the threats", async (failures) => {
    const fake = makeFake({
      threatsRead: (attempt) => {
        if (attempt <= failures) throw new Error(OVERLOAD);
        return [threat("t1"), threat("t2")];
      },
    });
    const out = await runExecute(fake.env);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(fake.calls.threatsRead).toBe(failures + 1);
    expect(fake.calls.updateIds.sort()).toEqual(["t1", "t2"]);
    expect(out.value.itemsProcessed).toBe(2);
    expect(out.value.itemsUpdated).toBe(2);
  });

  it("backs off past D1's 10 s window instead of retrying within ~1 s", async () => {
    const fake = makeFake({
      threatsRead: (attempt) => {
        if (attempt === 1) throw new Error(OVERLOAD);
        return [];
      },
    });
    let done = false;
    const p = sentinelAgent.execute(ctx(fake.env)).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(2_900);
    expect(fake.calls.threatsRead).toBe(1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200); // 3 s overload base elapsed
    await p;
    expect(fake.calls.threatsRead).toBe(2);
  });

  it("resolves degraded (no UPDATEs) when the read keeps failing through every retry", async () => {
    const fake = makeFake({ threatsRead: () => { throw new Error(OVERLOAD); } });
    const out = await runExecute(fake.env, 120_000);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.degraded?.reason).toMatch(/D1 overloaded/);
    expect(out.value.itemsProcessed).toBe(0);
    expect(out.value.itemsUpdated).toBe(0);
    expect(fake.calls.threatsRead).toBe(4); // first try + 3 retries
    expect(fake.calls.updates).toBe(0);
  });

  it("gives up at once when the next backoff would end past the read deadline", async () => {
    const fake = makeFake({
      threatsRead: () => {
        // The first attempt burns almost the whole 60 s budget (D1 was slow).
        vi.setSystemTime(Date.now() + SENTINEL_READ_DEADLINE_MS - 1_000);
        throw new Error(OVERLOAD);
      },
    });
    const out = await runExecute(fake.env, 120_000);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.degraded?.reason).toMatch(/D1 overloaded/);
    expect(fake.calls.updates).toBe(0);
    expect(fake.calls.threatsRead).toBe(1); // 3 s backoff would pass the deadline
  });

  it("does not retry a non-transient error", async () => {
    const fake = makeFake({ threatsRead: () => { throw new Error("D1_ERROR: no such column: nope"); } });
    const out = await runExecute(fake.env);
    expect(out.ok).toBe(false);
    expect(fake.calls.threatsRead).toBe(1);
  });
});

describe("monitored-brands read", () => {
  it("resolves degraded with no threats read or UPDATEs when it finally fails on overload", async () => {
    const fake = makeFake({
      brandsRead: () => { throw new Error(OVERLOAD); },
      threatsRead: () => [threat("t1")],
    });
    const out = await runExecute(fake.env, 120_000);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.degraded?.reason).toMatch(/D1 overloaded/);
    expect(out.value.itemsProcessed).toBe(0);
    expect(fake.calls.threatsRead).toBe(0);
    expect(fake.calls.updates).toBe(0);
  });

  it("falls back to the built-in brand keywords and classifies on a non-transient error", async () => {
    const fake = makeFake({
      brandsRead: () => { throw new Error("D1_ERROR: no such table: monitored_brands"); },
      threatsRead: () => [threat("t1")],
    });
    const out = await runExecute(fake.env);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(fake.calls.brandsRead).toBe(1);
    expect(out.value.degraded).toBeUndefined();
    expect(out.value.itemsUpdated).toBe(1);
    expect(fake.calls.updateIds).toEqual(["t1"]);
  });
});

describe("tickDeadlineMs cap", () => {
  it("a tick deadline already in the past makes the read give up at once: degraded, no UPDATEs", async () => {
    const fake = makeFake({
      threatsRead: () => { throw new Error(OVERLOAD); },
    });
    const out = await runExecute(fake.env, 120_000, { tickDeadlineMs: Date.now() - 1_000 });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.degraded?.reason).toMatch(/D1 overloaded/);
    expect(fake.calls.threatsRead).toBe(1);
    expect(fake.calls.updates).toBe(0);
  });

  it("without tickDeadlineMs the same failure retries (control)", async () => {
    const fake = makeFake({ threatsRead: () => { throw new Error(OVERLOAD); } });
    await runExecute(fake.env, 120_000);
    expect(fake.calls.threatsRead).toBe(4);
  });
});

describe("diagnostic counts", () => {
  it("a throwing cachedCount compute does not fail the run and reads as null / unknown", async () => {
    const fake = makeFake({
      threatsRead: () => [],
      count: () => { throw new Error(OVERLOAD); },
    });
    const out = await runExecute(fake.env);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const d = summaryDetails(out.value);
    expect(d.totalThreats).toBeNull();
    expect(d.nullConfidenceThreats).toBeNull();
    const summary = out.value.agentOutputs!.find((o) => o.type === "classification")!.summary;
    expect(summary).toContain("unknown total in DB, unknown with NULL confidence");
  });

  it("still reports real counts when the computes succeed", async () => {
    const fake = makeFake({ threatsRead: () => [], count: () => 42 });
    const out = await runExecute(fake.env);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const d = summaryDetails(out.value);
    expect(d.totalThreats).toBe(42);
    expect(d.nullConfidenceThreats).toBe(42);
  });
});

describe("per-threat classification UPDATE", () => {
  it("retries one overload error and still counts the threat in itemsUpdated", async () => {
    const fake = makeFake({
      threatsRead: () => [threat("t1"), threat("t2")],
      update: (id, attempt) => {
        if (id === "t1" && attempt === 1) throw new Error(OVERLOAD);
      },
    });
    const out = await runExecute(fake.env);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(fake.calls.updates).toBe(3); // t1 twice, t2 once
    expect(out.value.itemsProcessed).toBe(2);
    expect(out.value.itemsUpdated).toBe(2);
  });

  it("a persistently failing UPDATE is not counted but does not fail the run", async () => {
    const fake = makeFake({
      threatsRead: () => [threat("t1"), threat("t2")],
      update: (id) => {
        if (id === "t1") throw new Error(OVERLOAD);
      },
    });
    const out = await runExecute(fake.env, 120_000);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.itemsProcessed).toBe(2);
    expect(out.value.itemsUpdated).toBe(1);
  });

  it("is degraded exactly when itemsUpdated < fetched threats, not when all succeed", async () => {
    const ok = makeFake({ threatsRead: () => [threat("t1"), threat("t2")] });
    const a = await runExecute(ok.env);
    expect(a.ok && a.value.degraded).toBeUndefined();

    const bad = makeFake({
      threatsRead: () => [threat("t1"), threat("t2")],
      update: (id) => { if (id === "t1") throw new Error(OVERLOAD); },
    });
    const b = await runExecute(bad.env, 120_000);
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    expect(b.value.itemsUpdated).toBe(1);
    expect(b.value.degraded?.reason).toMatch(/classified 1 of 2/);
  });

  it("stops starting waves once an UPDATE gave up on the deadline: bounded attempts, degraded", async () => {
    const N = 40; // 8 waves of 5 if nothing stopped them
    const fake = makeFake({
      threatsRead: () => Array.from({ length: N }, (_, i) => threat(`t${i}`)),
      update: () => { throw new Error(OVERLOAD); },
    });
    const out = await runExecute(fake.env, 400_000, { tickDeadlineMs: Date.now() + 10_000 });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.itemsUpdated).toBe(0);
    expect(out.value.degraded).toBeDefined();
    expect(fake.calls.updates).toBeGreaterThan(0);
    // Without the stop every threat would burn 1 try + 3 retries (160 attempts).
    expect(fake.calls.updates).toBeLessThan(N * 4);
    expect(new Set(fake.calls.updateIds).size).toBeLessThan(N);
  });
});
