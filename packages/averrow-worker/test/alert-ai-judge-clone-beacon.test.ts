// The AI judge may annotate a clone-beacon alert but never auto-dismiss it
// (lib/alert-ai-judge.ts NEVER_AUTO_DISMISS_SOURCE_TYPES).
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types";

vi.mock("../src/lib/anthropic", () => {
  class AnthropicError extends Error {}
  return {
    AnthropicError,
    callAnthropicJSON: async () => ({
      parsed: { verdict: "likely_safe", confidence: 99, reasoning: "Host looks like a partner site." },
    }),
  };
});

import { judgeMayAutoDismiss, runAlertJudgeBackfill, AUTO_DISMISS_CONFIDENCE_FLOOR } from "../src/lib/alert-ai-judge";
import { d1FromSqlite, fakeKv, hasSqlite, openMigratedDb } from "./sqlite-d1-harness";

describe("judgeMayAutoDismiss", () => {
  const safe = { verdict: "likely_safe" as const, confidence: 99, reasoning: "x" };
  it("never for source_type clone_beacon, whatever the verdict", () => {
    expect(judgeMayAutoDismiss("clone_beacon", safe)).toBe(false);
    expect(judgeMayAutoDismiss("clone_beacon", { ...safe, confidence: 100 })).toBe(false);
  });
  it("other sources keep the floor rule", () => {
    expect(judgeMayAutoDismiss("threat", safe)).toBe(true);
    expect(judgeMayAutoDismiss(null, safe)).toBe(true);
    expect(judgeMayAutoDismiss("threat", { ...safe, confidence: AUTO_DISMISS_CONFIDENCE_FLOOR - 1 })).toBe(false);
    expect(judgeMayAutoDismiss("threat", { ...safe, verdict: "needs_human" })).toBe(false);
  });
});

describe.skipIf(!hasSqlite())("runAlertJudgeBackfill", () => {
  it("annotates a clone_beacon alert but leaves it open; another source with the same verdict is dismissed", async () => {
    const raw = openMigratedDb();
    raw.exec(`INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b1', 'Acme', 'acme.com', 'customer')`);
    raw.exec(`INSERT INTO users (id, email, name, role) VALUES ('u1', 'u@acme.example', 'U', 'client')`);
    raw.exec(`INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, source_type, source_id, status, created_at) VALUES
      ('a_clone', 'b1', 'u1', 'phishing_detected', 'high', 't', 's', 'clone_beacon', 'evil.example', 'new', '2026-12-10 10:00:00'),
      ('a_other', 'b1', 'u1', 'phishing_detected', 'high', 't', 's', 'threat', 'thr_1', 'new', '2026-12-10 10:00:01')`);
    const env = { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env;
    const res = await runAlertJudgeBackfill(env, { limit: 10 });
    expect(res).toMatchObject({ scanned: 2, judged: 2, dismissed: 1, kept: 1 });
    const rows = raw.prepare("SELECT id, status, ai_assessment FROM alerts ORDER BY id").all() as Array<{ id: string; status: string; ai_assessment: string | null }>;
    expect(rows[0]).toMatchObject({ id: "a_clone", status: "new" });
    expect(rows[0]!.ai_assessment).toMatch(/likely_safe @99%/);
    expect(rows[1]).toMatchObject({ id: "a_other", status: "false_positive" });
  });
});
