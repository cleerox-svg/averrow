/**
 * Both NEXUS paths (agents/nexus.ts manual fallback, workflows/nexusRun.ts
 * live Workflow) must hand the movements the infra-movement post-pass emitted
 * to createOperationMovementAlerts, run it AFTER detectClusterInfraMovement,
 * skip it when nothing moved, and never let it fail the run / step.
 *
 * Structural (source order) + behavioural (real runNexus / NexusWorkflow.run
 * over a seeded migrated DB, with detectClusterInfraMovement and
 * createOperationMovementAlerts stubbed so the hand-off is observable).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("cloudflare:workers", () => ({
  WorkflowEntrypoint: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) { this.ctx = ctx; this.env = env; }
  },
}));

const detect = vi.fn();
vi.mock("../src/lib/cluster-infra-movement", async (orig) => ({
  ...(await orig<typeof import("../src/lib/cluster-infra-movement")>()),
  detectClusterInfraMovement: (...a: unknown[]) => detect(...a),
}));
const createAlerts = vi.fn();
vi.mock("../src/lib/operation-movement-alerts", () => ({
  createOperationMovementAlerts: (...a: unknown[]) => createAlerts(...a),
}));

import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv } from "./sqlite-d1-harness";
import { seedScenario } from "./nexus-fixtures";
import { runNexus } from "../src/agents/nexus";
import { NexusWorkflow } from "../src/workflows/nexusRun";
import type { Env } from "../src/types";
import type { EmittedMovement } from "../src/lib/cluster-infra-movement";

const src = (p: string) => readFileSync(resolve(__dirname, "..", "src", p), "utf8");

const MOVEMENT: EmittedMovement = {
  cluster_id: "cluster_ip_203.0.113.9",
  brand_fanout: 2,
  new_ips: 2,
  new_asns: 1,
  new_serials: 0,
  new_asn_list: ["AS64502"],
  current_asns: ["AS64500", "AS64502"],
  prior_asns: ["AS64500"],
  movement_at: "2026-12-03T10:00:00.000Z",
};

function detectResult(emittedMovements: EmittedMovement[]) {
  return {
    clustersRead: 1, bridgeClustersConsidered: 1, hubExcluded: 0, candidates: emittedMovements.length,
    emitted: emittedMovements.length, suppressedNoBaseline: 0, suppressedCooldown: 0,
    suppressedLowConfidence: 0, suppressedInsufficient: 0, overCapSkipped: 0, cappedOut: 0,
    fingerprintsWritten: 0, emittedMovements,
  };
}

describe("operation-movement wiring — structural parity", () => {
  for (const file of ["agents/nexus.ts", "workflows/nexusRun.ts"]) {
    it(`${file} calls createOperationMovementAlerts after detectClusterInfraMovement, with the emitted movements`, () => {
      const text = src(file);
      const d = text.indexOf("detectClusterInfraMovement(");
      const a = text.indexOf("createOperationMovementAlerts(");
      expect(d).toBeGreaterThan(-1);
      expect(a).toBeGreaterThan(d);
      expect(text).toMatch(/createOperationMovementAlerts\(\s*(this\.)?env,\s*emittedMovements/);
    });

    it(`${file} only calls it when something moved`, () => {
      expect(src(file)).toMatch(/emittedMovements\.length > 0/);
    });

    it(`${file} wraps the call in a try/catch (non-fatal)`, () => {
      const text = src(file);
      const at = text.indexOf("createOperationMovementAlerts(");
      const before = text.slice(Math.max(0, at - 400), at);
      expect(before).toMatch(/try\s*\{/);
      expect(text.slice(at, at + 1200)).toMatch(/catch/);
    });
  }

  it("the workflow step is named operation-movement-alerts and its counts reach the run output", () => {
    const text = src("workflows/nexusRun.ts");
    expect(text).toContain("'operation-movement-alerts'");
    for (const k of ["operation_movement_alerts_created", "operation_movement_alerts_skipped", "operation_movement_alerts_errors"]) {
      expect(text).toContain(k);
    }
  });
});

function makeStep() {
  const names: string[] = [];
  return {
    names,
    step: {
      do: async (name: string, optsOrFn: unknown, maybeFn?: () => Promise<unknown>) => {
        names.push(name);
        return typeof optsOrFn === "function" ? (optsOrFn as () => Promise<unknown>)() : maybeFn!();
      },
      sleep: async () => {},
      sleepUntil: async () => {},
    },
  };
}

function seeded() {
  const raw = openMigratedDb();
  seedScenario(raw);
  const db = d1FromSqlite(raw);
  return { raw, db, env: { DB: db, CACHE: fakeKv() } as unknown as Env };
}

async function runWorkflow(env: Env) {
  const wf = new NexusWorkflow({} as never, env);
  const { step, names } = makeStep();
  const out = await wf.run({ payload: {}, timestamp: new Date("2026-12-02T04:07:05Z"), instanceId: "t" } as never, step as never) as Record<string, unknown>;
  return { out, names };
}

describe.skipIf(!hasSqlite())("operation-movement wiring — behavioural", () => {
  beforeEach(() => {
    detect.mockReset();
    createAlerts.mockReset();
  });

  describe("agents/nexus.ts (runNexus)", () => {
    it("passes exactly the emitted movements to createOperationMovementAlerts and reports counts", async () => {
      detect.mockResolvedValue(detectResult([MOVEMENT]));
      createAlerts.mockResolvedValue({ movements: 1, created: 1, skipped: { fanout: 2 }, errors: 0 });
      const { env, db } = seeded();
      const res = await runNexus(db, env);
      expect(createAlerts).toHaveBeenCalledTimes(1);
      expect(createAlerts.mock.calls[0]![0]).toBe(env);
      expect(createAlerts.mock.calls[0]![1]).toEqual([MOVEMENT]);
      const d = res.outputs.find((o) => o.summary.includes("operation-movement alerts"));
      expect(d).toBeDefined();
      expect(d!.details).toMatchObject({ movements: 1, created: 1, skipped: { fanout: 2 }, errors: 0 });
    });

    it("a detector result lacking emittedMovements does not throw", async () => {
      const legacy = detectResult([]) as Partial<ReturnType<typeof detectResult>>;
      delete legacy.emittedMovements;
      detect.mockResolvedValue(legacy);
      const { env, db } = seeded();
      await expect(runNexus(db, env)).resolves.toBeDefined();
      expect(createAlerts).not.toHaveBeenCalled();
    });

    it("does not call it when nothing moved", async () => {
      detect.mockResolvedValue(detectResult([]));
      const { env, db } = seeded();
      const res = await runNexus(db, env);
      expect(createAlerts).not.toHaveBeenCalled();
      expect(res.outputs.some((o) => o.summary.includes("operation-movement alerts"))).toBe(false);
    });

    it("a throw inside createOperationMovementAlerts does not fail the run", async () => {
      detect.mockResolvedValue(detectResult([MOVEMENT]));
      createAlerts.mockRejectedValue(new Error("boom"));
      const { env, db } = seeded();
      await expect(runNexus(db, env)).resolves.toBeDefined();
      expect(createAlerts).toHaveBeenCalledTimes(1);
    });
  });

  describe("workflows/nexusRun.ts (NexusWorkflow.run)", () => {
    it("runs the operation-movement-alerts step with the emitted movements and surfaces counts", async () => {
      detect.mockResolvedValue(detectResult([MOVEMENT]));
      createAlerts.mockResolvedValue({ movements: 1, created: 1, skipped: { serial_only: 3 }, errors: 0 });
      const { env } = seeded();
      const { out, names } = await runWorkflow(env);
      expect(names).toContain("operation-movement-alerts");
      expect(createAlerts).toHaveBeenCalledTimes(1);
      expect(createAlerts.mock.calls[0]![1]).toEqual([MOVEMENT]);
      expect(JSON.stringify(out)).toContain('"operation_movement_alerts_created":1');
      expect(JSON.stringify(out)).toContain('"serial_only":3');
    });

    it("no step, no call, zeroed counts when nothing moved", async () => {
      detect.mockResolvedValue(detectResult([]));
      const { env } = seeded();
      const { out, names } = await runWorkflow(env);
      expect(names).not.toContain("operation-movement-alerts");
      expect(createAlerts).not.toHaveBeenCalled();
      expect(JSON.stringify(out)).toContain('"operation_movement_alerts_created":0');
      expect(JSON.stringify(out)).toContain('"operation_movement_alerts_errors":0');
    });

    it("a cached infra-movement step result lacking emittedMovements does not throw and skips alerts", async () => {
      const legacy = detectResult([]) as Partial<ReturnType<typeof detectResult>>;
      delete legacy.emittedMovements;
      detect.mockResolvedValue(legacy);
      const { env } = seeded();
      const { out, names } = await runWorkflow(env);
      expect(names).not.toContain("operation-movement-alerts");
      expect(createAlerts).not.toHaveBeenCalled();
      expect(JSON.stringify(out)).toContain('"operation_movement_alerts_created":0');
    });

    it("a throw inside createOperationMovementAlerts does not fail the workflow; the error is counted", async () => {
      detect.mockResolvedValue(detectResult([MOVEMENT]));
      createAlerts.mockRejectedValue(new Error("boom"));
      const { env } = seeded();
      const { out, names } = await runWorkflow(env);
      expect(names).toContain("operation-movement-alerts");
      expect(JSON.stringify(out)).toContain('"operation_movement_alerts_errors":1');
      expect(JSON.stringify(out)).toContain('"operation_movement_alerts_created":0');
    });
  });
});
