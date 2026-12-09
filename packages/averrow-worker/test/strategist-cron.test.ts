/**
 * Strategist's dedicated 6-hourly cron moved from minute 10 to minute 12
 * (owner decision 2026-12-09).
 *
 * At :10 strategist shared the minute with page_capture's 10-minute run and
 * Navigator's :10 warm phases A + C; on 2026-12-09 12:10 it lost all 20
 * count-sweep clusters to "D1 DB is overloaded". Pins:
 *   - STRATEGIST_CRON is the minute-12 6-hourly cron, dispatched by EXACT match through
 *     executeAgent, above the hourly-mesh guard; the old string dispatches
 *     nothing and is gone from source and wrangler;
 *   - wrangler declares it; minute 12 is used by no other trigger and is off
 *     the 5- and 10-minute grids;
 *   - strategist has no minute gate (cron-audit rule): its count-sweep gate
 *     is hour-only.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Env } from "../src/types";

const executeAgentMock = vi.fn(async () => ({ runId: "r", status: "success", result: null }));
vi.mock("../src/lib/agentRunner", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/agentRunner")>("../src/lib/agentRunner");
  return { ...actual, executeAgent: (...args: unknown[]) => executeAgentMock(...(args as [])) };
});

import { handleScheduled, STRATEGIST_CRON } from "../src/cron/orchestrator";
import { isFullCountRefreshHour } from "../src/agents/strategist";

const src = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const fire = (cron: string, minute: number): Promise<void> =>
  handleScheduled({ cron, scheduledTime: Date.UTC(2026, 11, 9, 12, minute), type: "scheduled" } as unknown as ScheduledEvent, {} as Env, ctx);

beforeEach(() => {
  executeAgentMock.mockClear();
});

describe("strategist dedicated cron", () => {
  it("dispatches strategist via executeAgent on the exact cron only", async () => {
    expect(STRATEGIST_CRON).toBe("12 */6 * * *");
    await fire(STRATEGIST_CRON, 12);
    expect(executeAgentMock).toHaveBeenCalledTimes(1);
    const [, mod, input, by, type] = executeAgentMock.mock.calls[0] as unknown as [unknown, { name: string }, unknown, string, string];
    expect(mod.name).toBe("strategist");
    expect(input).toEqual({});
    expect([by, type]).toEqual(["cron", "scheduled"]);

    executeAgentMock.mockClear();
    await fire("10 */6 * * *", 10);
    expect(executeAgentMock).not.toHaveBeenCalled();
  });

  it("wiring: above the mesh guard, declared in wrangler, unique minute off the */5 and */10 grids", () => {
    const orch = src("../src/cron/orchestrator.ts");
    const branch = orch.indexOf("if (event.cron === STRATEGIST_CRON) {");
    const meshGuard = orch.indexOf("if (event.cron !== '7 * * * *') {");
    expect(branch).toBeGreaterThan(0);
    expect(meshGuard).toBeGreaterThan(branch);
    expect(orch).not.toContain("'10 */6 * * *'");

    const crons = /^crons\s*=\s*\[(.*)\]$/m.exec(src("../wrangler.toml"))?.[1] ?? "";
    expect(crons).toContain('"12 */6 * * *"');
    expect(crons).not.toContain('"10 */6 * * *"');
    const minutes = [...crons.matchAll(/"(\d+) [^"]*"/g)].map((m) => Number(m[1]));
    expect(minutes.filter((m) => m === 12)).toHaveLength(1);
    expect(12 % 5).not.toBe(0);
    expect(12 % 10).not.toBe(0);

    // The architect manifest is regenerated from wrangler.toml.
    const manifest = src("../src/agents/architect/manifest.generated.ts");
    expect(manifest).toContain('"pattern": "12 */6 * * *"');
    expect(manifest).not.toContain('"pattern": "10 */6 * * *"');
  });

  it("strategist has no minute gate; the count-sweep gate is hour-only", () => {
    expect(src("../src/agents/strategist.ts")).not.toMatch(/getUTCMinutes|getMinutes|minute\s*===/);
    expect(isFullCountRefreshHour(6)).toBe(true);
    expect(isFullCountRefreshHour(18)).toBe(true);
    expect(isFullCountRefreshHour(0)).toBe(false);
    expect(isFullCountRefreshHour(12)).toBe(false);
  });
});
