// Web Risk coverage is an allowance, not a backlog (2026-12): the pipeline
// card verdict, the retired `gsb` backlog_history series, and Flight
// Control's pacing warning.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { webRiskAllowanceVerdict } from "../src/handlers/admin/pipeline";
import { RETIRED_BACKLOG_SERIES } from "../src/lib/backlog-series";
import { webRiskAllowancePace } from "../src/lib/web-risk-lookup";

const src = (rel: string): string => readFileSync(resolve(__dirname, "..", "src", rel), "utf8");
const mid = new Date("2026-12-11T13:00:00Z");

describe("webRiskAllowanceVerdict", () => {
  const on = (pace: ReturnType<typeof webRiskAllowancePace>) => ({ disabled_reason: null, pace });
  it("ON PACE / BEHIND PACE / CAPPED / UNKNOWN", () => {
    expect(webRiskAllowanceVerdict(on(webRiskAllowancePace(21_439, 90_000, 200, mid))).label).toBe("ON PACE");
    expect(webRiskAllowanceVerdict(on(webRiskAllowancePace(100, 90_000, 200, mid)))).toEqual({ label: "BEHIND PACE", tone: "failed" });
    expect(webRiskAllowanceVerdict(on(webRiskAllowancePace(90_000, 90_000, 200, mid))).label).toBe("CAPPED");
    expect(webRiskAllowanceVerdict(null)).toEqual({ label: "UNKNOWN", tone: "pending" });
    expect(webRiskAllowanceVerdict({ disabled_reason: null, pace: null })).toEqual({ label: "UNKNOWN", tone: "pending" });
  });

  it("a deliberately disabled feed is DISABLED with a neutral tone, never BEHIND PACE", () => {
    for (const reason of ["feed_manually_disabled", "no_service_account"] as const) {
      expect(webRiskAllowanceVerdict({ disabled_reason: reason, pace: null })).toEqual({ label: "DISABLED", tone: "inactive" });
    }
  });
});

describe("one gate for every surface", () => {
  it("FC, diagnostics and the pipeline card all read through readWebRiskAllowanceStatus*", () => {
    expect(src("agents/flightControl.ts")).toMatch(/readWebRiskAllowanceStatus\(env, \{\s*feedManuallyDisabled: retiredFeeds\.has\(WEB_RISK_FEED_NAME\)/);
    expect(src("handlers/diagnostics.ts")).toMatch(/soft<WebRiskAllowanceStatus \| null>\("web_risk_allowance", null,\s*\(\) => readWebRiskAllowanceStatusOrThrow\(env\)\)/);
    const pipeline = src("handlers/admin/pipeline.ts");
    expect(pipeline.match(/readWebRiskAllowanceStatus\(env\)/g)).toHaveLength(2);
    // No surface re-implements the counter read or the gate.
    for (const f of ["agents/flightControl.ts", "handlers/diagnostics.ts", "handlers/admin/pipeline.ts"]) {
      expect(src(f)).not.toMatch(/READ_USED_SQL|hasServiceAccount\(|readWebRiskAllowancePace\(/);
    }
  });

  it("the pipeline detail does not read backlog_history for the Web Risk card", () => {
    expect(src("handlers/admin/pipeline.ts")).toMatch(/isWebRisk\s*\?\s*Promise\.resolve\(\{ results: \[\]/);
  });
});

describe("retired gsb backlog series", () => {
  it("is listed as retired", () => {
    expect(RETIRED_BACKLOG_SERIES.has("gsb")).toBe(true);
  });

  it("Flight Control neither writes a gsb backlog sample nor warns on an unchecked count", () => {
    const fc = src("agents/flightControl.ts");
    expect(fc).not.toMatch(/name:\s*'gsb'/);
    expect(fc).not.toMatch(/gsbUnchecked/);
    expect(fc).not.toMatch(/GSB enrichment backlog/);
    expect(fc).toMatch(/web_risk_allowance_underspent/);
    expect(fc).toMatch(/if \(wr\?\.behind\)/);
  });

  it("diagnostics backlog_trends and the pipeline list skip retired series", () => {
    expect(src("handlers/diagnostics.ts")).toMatch(/RETIRED_BACKLOG_SERIES\.has\(row\.backlog_name\)\) continue/);
    expect(src("handlers/admin/pipeline.ts")).toMatch(/\.filter\(\(\[name\]\) => !RETIRED_BACKLOG_SERIES\.has\(name\)\)/);
  });
});
