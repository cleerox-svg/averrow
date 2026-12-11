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
  it("ON PACE / BEHIND PACE / CAPPED / UNKNOWN", () => {
    expect(webRiskAllowanceVerdict(webRiskAllowancePace(21_439, 90_000, mid)).label).toBe("ON PACE");
    expect(webRiskAllowanceVerdict(webRiskAllowancePace(100, 90_000, mid))).toEqual({ label: "BEHIND PACE", tone: "failed" });
    expect(webRiskAllowanceVerdict(webRiskAllowancePace(90_000, 90_000, mid)).label).toBe("CAPPED");
    expect(webRiskAllowanceVerdict(null)).toEqual({ label: "UNKNOWN", tone: "pending" });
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
