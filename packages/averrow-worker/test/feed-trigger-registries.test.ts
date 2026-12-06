// POST /api/feeds/:id/trigger across all three feed registries — 2026-12-01.
//
// Prod: handleTriggerFeed looked the module up in `feedModules` only, so every
// enrichment (google_safe_browsing …) and social feed answered 501 "Feed
// module not implemented" before its audit row. Pins: findFeedModule resolves
// ingest → enrichment → social; trigger pulls an enrichment and a social
// module (throwaway stubs, no network) with its feed_trigger audit row; the
// manual:-pause 409 + ?force=1 rule holds for every kind; 501 only for a name
// in no registry; a triggered pull is capped at the feed's own timeout like
// its scheduled run; and every feed state change drops the page caches.
// Also pins the agents-page mutations' audit rows (trigger / toggle /
// reset-circuit / threshold).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  FEEDS_CACHE_KEYS, FEED_ERROR_RESPONSE_MAX_CHARS, sanitizeFeedErrorForResponse, handlePauseFeed,
  handleGetFeed, handleFeedPullHistory, handleIngestionJobs, handleFeedsOverview, handleResetCircuit, handleTriggerFeed, handleUnpauseFeed, handleUpdateFeed,
} from "../src/handlers/feeds";
import { enrichmentModules, feedModules, findFeedModule, socialModules } from "../src/feeds";
import { FEED_RUN_TIMEOUT_OVERRIDES_MS } from "../src/lib/feedRunner";
import { resetTelemetryRouteCache } from "../src/lib/db-route";
import {
  handleResetAgentCircuit, handleToggleAgent, handleTriggerAgent, handleUpdateAgentThreshold,
} from "../src/handlers/agents";
import { agentModules } from "../src/agents";
import { hasSqlite, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import { splitStatements } from "./migration-schema";
import type { Env } from "../src/types";
import type { FeedModule } from "../src/feeds/types";
import type { AgentModule } from "../src/lib/agentRunner";

const TEL_DIR = resolve(__dirname, "..", "migrations-telemetry");
const MANUAL_REASON = "manual:licence_noncommercial — test";

function telemetryDb(): SqliteDb {
  const nodeRequire = createRequire(import.meta.url);
  const { DatabaseSync } = nodeRequire("node:sqlite") as { DatabaseSync: new (p: string) => SqliteDb };
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(TEL_DIR).filter((x) => x.endsWith(".sql")).sort()) {
    for (const stmt of splitStatements(readFileSync(resolve(TEL_DIR, f), "utf8"))) db.exec(stmt);
  }
  return db;
}

function seedFeed(db: SqliteDb, name: string, feedType: string, enabled: number, pausedReason: string | null): void {
  db.prepare(
    `INSERT INTO feed_configs (feed_name, display_name, schedule_cron, enabled, paused_reason, feed_type, updated_at)
     VALUES (?, ?, '0 * * * *', ?, ?, ?, '2026-11-20 00:00:00')`,
  ).run(name, name, enabled, pausedReason, feedType);
  db.prepare(
    `INSERT INTO feed_status (feed_name, health_status, consecutive_failures)
     VALUES (?, 'healthy', 0)`,
  ).run(name);
}

type AuditRow = { userId: unknown; action: string; resourceType: unknown; resourceId: unknown; details: Record<string, unknown>; outcome: string };

function auditStub(rows: AuditRow[]) {
  return {
    prepare: () => ({
      bind: (...a: unknown[]) => ({
        run: async () => {
          rows.push({
            userId: a[1], action: String(a[2]), resourceType: a[3], resourceId: a[4],
            details: JSON.parse(String(a[5])) as Record<string, unknown>, outcome: String(a[8]),
          });
          return {};
        },
      }),
    }),
  };
}

const post = (path: string, body?: unknown) =>
  new Request(`https://x${path}`, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });

const pullRows = (db: SqliteDb, name: string) =>
  db.prepare("SELECT status, error_message FROM feed_pull_history WHERE feed_name = ?").all(name) as Array<{ status: string; error_message: string | null }>;

describe("findFeedModule", () => {
  it("resolves ingest, enrichment and social registries", () => {
    expect(findFeedModule("urlhaus")).toEqual({ kind: "ingest", mod: feedModules["urlhaus"] });
    expect(findFeedModule("google_safe_browsing")).toEqual({ kind: "enrichment", mod: enrichmentModules["google_safe_browsing"] });
    expect(findFeedModule("github")).toEqual({ kind: "social", mod: socialModules["github"] });
  });
  it("returns null for an unknown name and for Object.prototype members", () => {
    expect(findFeedModule("no_such_feed")).toBeNull();
    expect(findFeedModule("constructor")).toBeNull();
    expect(findFeedModule("__proto__")).toBeNull();
  });
  it("no feed name is registered in two registries", () => {
    const seen = new Map<string, number>();
    for (const r of [feedModules, enrichmentModules, socialModules]) {
      for (const k of Object.keys(r)) seen.set(k, (seen.get(k) ?? 0) + 1);
    }
    expect([...seen].filter(([, n]) => n > 1)).toEqual([]);
  });
});

describe.skipIf(!hasSqlite())("handleTriggerFeed — every registry", () => {
  let db: SqliteDb;
  let audits: AuditRow[];
  let env: Env;
  let cache: ReturnType<typeof fakeKv>;
  let pulls: string[];
  const added: Array<[Record<string, FeedModule>, string]> = [];
  const overrides = FEED_RUN_TIMEOUT_OVERRIDES_MS as Record<string, number>;

  function stub(registry: Record<string, FeedModule>, name: string, ingest?: FeedModule["ingest"]): void {
    registry[name] = {
      ingest: ingest ?? (async () => {
        pulls.push(name);
        return { itemsFetched: 1, itemsNew: 1, itemsDuplicate: 0, itemsError: 0 };
      }),
    };
    added.push([registry, name]);
  }

  beforeEach(() => {
    resetTelemetryRouteCache();
    db = telemetryDb();
    audits = [];
    pulls = [];
    cache = fakeKv(Object.fromEntries(FEEDS_CACHE_KEYS.map((k) => [k, "stale"])));
    env = { DB: d1FromSqlite(db), CACHE: cache, AUDIT_DB: auditStub(audits) } as unknown as Env;
  });
  afterEach(() => {
    for (const [r, n] of added.splice(0)) delete r[n];
    delete overrides["zz_hang"];
  });

  it("an enrichment feed is pulled (no more 501), audited before the pull, and the caches dropped", async () => {
    stub(enrichmentModules, "zz_enrich");
    seedFeed(db, "zz_enrich", "enrichment", 1, null);
    const res = await handleTriggerFeed(post("/api/feeds/zz_enrich/trigger"), env, "zz_enrich", "usr_admin");
    expect(res.status).toBe(200);
    expect(pulls).toEqual(["zz_enrich"]);
    expect(pullRows(db, "zz_enrich")).toEqual([{ status: "success", error_message: null }]);
    expect(audits).toEqual([{
      userId: "usr_admin", action: "feed_trigger", resourceType: "feed", resourceId: "zz_enrich", outcome: "success",
      details: { feed_name: "zz_enrich", feed_kind: "enrichment", prior_enabled: 1, prior_paused_reason: null, force: false },
    }]);
    for (const k of FEEDS_CACHE_KEYS) expect(cache.store.has(k)).toBe(false);
  });

  it("a social feed is pulled and audited", async () => {
    stub(socialModules, "zz_social");
    seedFeed(db, "zz_social", "social", 1, null);
    const res = await handleTriggerFeed(post("/api/feeds/zz_social/trigger"), env, "zz_social", "usr_admin");
    expect(res.status).toBe(200);
    expect(pulls).toEqual(["zz_social"]);
    expect(audits.map((a) => [a.action, a.details.feed_kind])).toEqual([["feed_trigger", "social"]]);
  });

  it("an auto-paused enrichment feed (just like a scheduled skip) is still pulled on an explicit trigger", async () => {
    stub(enrichmentModules, "zz_enrich");
    seedFeed(db, "zz_enrich", "enrichment", 0, "auto:consecutive_failures");
    expect((await handleTriggerFeed(post("/api/feeds/zz_enrich/trigger"), env, "zz_enrich", "usr_admin")).status).toBe(200);
    expect(pulls).toEqual(["zz_enrich"]);
  });

  it("a manual:-paused enrichment / social feed is refused 409 without force, no pull, refusal audited", async () => {
    stub(enrichmentModules, "zz_enrich");
    stub(socialModules, "zz_social");
    seedFeed(db, "zz_enrich", "enrichment", 0, MANUAL_REASON);
    seedFeed(db, "zz_social", "social", 0, MANUAL_REASON);
    for (const n of ["zz_enrich", "zz_social"]) {
      const res = await handleTriggerFeed(post(`/api/feeds/${n}/trigger`), env, n, "usr_admin");
      expect(res.status).toBe(409);
    }
    expect(pulls).toEqual([]);
    expect(pullRows(db, "zz_enrich")).toEqual([]);
    expect(audits.map((a) => [a.action, a.outcome, a.details.reason])).toEqual([
      ["feed_trigger_refused", "denied", "manual_pause_needs_force"],
      ["feed_trigger_refused", "denied", "manual_pause_needs_force"],
    ]);
  });

  it("a manual:-paused enrichment feed with ?force=1 is pulled and audited with force: true", async () => {
    stub(enrichmentModules, "zz_enrich");
    seedFeed(db, "zz_enrich", "enrichment", 0, MANUAL_REASON);
    expect((await handleTriggerFeed(post("/api/feeds/zz_enrich/trigger?force=1"), env, "zz_enrich", "usr_admin")).status).toBe(200);
    expect(pulls).toEqual(["zz_enrich"]);
    expect(audits[0]).toMatchObject({ action: "feed_trigger", details: { force: true, feed_kind: "enrichment" } });
  });

  it("501 only for a name in no registry, with no audit row", async () => {
    seedFeed(db, "zz_orphan", "enrichment", 1, null);
    const res = await handleTriggerFeed(post("/api/feeds/zz_orphan/trigger"), env, "zz_orphan", "usr_admin");
    expect(res.status).toBe(501);
    expect(audits).toEqual([]);
  });

  it("a registered module with no feed_configs row is 404 with no audit row", async () => {
    stub(enrichmentModules, "zz_enrich");
    const res = await handleTriggerFeed(post("/api/feeds/zz_enrich/trigger"), env, "zz_enrich", "usr_admin");
    expect(res.status).toBe(404);
    expect(pulls).toEqual([]);
    expect(audits).toEqual([]);
  });

  it("a pull that throws → 502 with the feed's message (URL query + key redacted), caches dropped, row failed once", async () => {
    stub(enrichmentModules, "zz_throw", async () => {
      throw new Error("upstream HTTP 500 from https://api.example.test/v1/check?key=SECRET123&x=1 api_key=SECRET456 Bearer abc.def");
    });
    seedFeed(db, "zz_throw", "enrichment", 1, null);
    const res = await handleTriggerFeed(post("/api/feeds/zz_throw/trigger"), env, "zz_throw", "usr_admin");
    expect(res.status).toBe(502);
    const body = await res.json() as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toContain("Feed zz_throw failed: upstream HTTP 500 from https://api.example.test/v1/check [query redacted]");
    expect(body.error).toContain("api_key=[redacted]");
    expect(body.error).toContain("Bearer [redacted]");
    expect(body.error).not.toContain("SECRET");
    expect(body.error).not.toContain("abc.def");
    const rows = pullRows(db, "zz_throw");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("failed");
    const st = db.prepare("SELECT consecutive_failures FROM feed_status WHERE feed_name = 'zz_throw'").all()[0] as { consecutive_failures: number };
    expect(st.consecutive_failures).toBe(1);
    for (const k of FEEDS_CACHE_KEYS) expect(cache.store.has(k)).toBe(false);
    expect(audits.map((a) => a.action)).toEqual(["feed_trigger"]);
  });

  it("a long feed error is truncated in the response", async () => {
    stub(enrichmentModules, "zz_long", async () => { throw new Error("x".repeat(5000)); });
    seedFeed(db, "zz_long", "enrichment", 1, null);
    const res = await handleTriggerFeed(post("/api/feeds/zz_long/trigger"), env, "zz_long", "usr_admin");
    expect(res.status).toBe(502);
    const body = await res.json() as { error: string };
    expect(body.error.length).toBeLessThanOrEqual(FEED_ERROR_RESPONSE_MAX_CHARS + 20);
    expect(body.error.endsWith("[truncated]")).toBe(true);
  });

  it("a triggered pull is capped at the feed's own timeout: 504, row failed, breaker penalized", async () => {
    overrides["zz_hang"] = 50;
    stub(enrichmentModules, "zz_hang", () => new Promise(() => { /* never settles */ }));
    seedFeed(db, "zz_hang", "enrichment", 1, null);
    const res = await handleTriggerFeed(post("/api/feeds/zz_hang/trigger"), env, "zz_hang", "usr_admin");
    expect(res.status).toBe(504);
    const rows = pullRows(db, "zz_hang");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("failed");
    expect(rows[0]!.error_message).toMatch(/^timed out after 0s/);
    const st = db.prepare("SELECT consecutive_failures, next_retry_at FROM feed_status WHERE feed_name = 'zz_hang'").all()[0] as { consecutive_failures: number; next_retry_at: string | null };
    expect(st.consecutive_failures).toBe(1);
    expect(st.next_retry_at).not.toBeNull();
    expect(audits.map((a) => a.action)).toEqual(["feed_trigger"]);
    for (const k of FEEDS_CACHE_KEYS) expect(cache.store.has(k)).toBe(false);
  });
});

describe.skipIf(!hasSqlite())("feed state changes drop the page caches + reset is audited", () => {
  let db: SqliteDb;
  let audits: AuditRow[];
  let env: Env;
  let cache: ReturnType<typeof fakeKv>;

  beforeEach(() => {
    resetTelemetryRouteCache();
    db = telemetryDb();
    audits = [];
    cache = fakeKv(Object.fromEntries(FEEDS_CACHE_KEYS.map((k) => [k, "stale"])));
    env = { DB: d1FromSqlite(db), CACHE: cache, AUDIT_DB: auditStub(audits) } as unknown as Env;
    seedFeed(db, "zz_f", "ingest", 0, "auto:consecutive_failures");
    // Enabling needs a runnable module (migration 0349 guard): a throwaway stub.
    (feedModules as Record<string, FeedModule>)["zz_f"] = { ingest: async () => ({ itemsFetched: 0, itemsNew: 0, itemsDuplicate: 0, itemsError: 0 }) };
  });
  afterEach(() => { delete (feedModules as Record<string, FeedModule>)["zz_f"]; });

  const allDropped = () => FEEDS_CACHE_KEYS.every((k) => !cache.store.has(k));
  const reseed = () => { for (const k of FEEDS_CACHE_KEYS) cache.store.set(k, "stale"); };

  it("unpause, pause, PATCH enable/disable, PATCH edit and reset each drop every key", async () => {
    expect((await handleUnpauseFeed(post("/api/feeds/zz_f/unpause"), env, "zz_f", "u")).status).toBe(200);
    expect(allDropped()).toBe(true);
    reseed();
    expect((await handlePauseFeed(post("/api/feeds/zz_f/pause"), env, "zz_f", "u")).status).toBe(200);
    expect(allDropped()).toBe(true);
    reseed();
    const patch = (body: unknown) => new Request("https://x/api/feeds/zz_f", { method: "PATCH", body: JSON.stringify(body) });
    expect((await handleUpdateFeed(patch({ enabled: true }), env, "zz_f", "u")).status).toBe(200);
    expect(allDropped()).toBe(true);
    reseed();
    expect((await handleUpdateFeed(patch({ display_name: "New" }), env, "zz_f", "u")).status).toBe(200);
    expect(allDropped()).toBe(true);
    reseed();
    expect((await handleResetCircuit(post("/api/feeds/zz_f/reset"), env, "zz_f", "u")).status).toBe(200);
    expect(allDropped()).toBe(true);
  });

  it("reset writes one feed_reset_health audit row", async () => {
    await handleResetCircuit(post("/api/feeds/zz_f/reset"), env, "zz_f", "usr_admin");
    expect(audits).toEqual([{
      userId: "usr_admin", action: "feed_reset_health", resourceType: "feed", resourceId: "zz_f", outcome: "success",
      details: { feed_name: "zz_f", rows: 1 },
    }]);
  });
});

describe.skipIf(!hasSqlite())("agents page mutations are audited", () => {
  let db: SqliteDb;
  let audits: AuditRow[];
  let env: Env;
  let cache: ReturnType<typeof fakeKv>;
  const AGENT = "zz_test_agent";
  let ran: number;

  beforeEach(() => {
    resetTelemetryRouteCache();
    db = telemetryDb();
    audits = [];
    ran = 0;
    cache = fakeKv({ "agents_list:v5": "stale" });
    env = { DB: d1FromSqlite(db), CACHE: cache, AUDIT_DB: auditStub(audits) } as unknown as Env;
    (agentModules as Record<string, AgentModule>)[AGENT] = {
      name: AGENT,
      execute: async () => { ran++; return { itemsProcessed: 0, itemsCreated: 0, itemsUpdated: 0, output: {} }; },
    } as unknown as AgentModule;
    db.prepare("INSERT INTO agent_configs (agent_id, enabled, paused_reason) VALUES (?, 0, 'manual')").run(AGENT);
  });
  afterEach(() => {
    delete (agentModules as Record<string, AgentModule>)[AGENT];
  });

  it("trigger writes agent_trigger before the run (a paused agent comes back circuit_open, not run)", async () => {
    const res = await handleTriggerAgent(post(`/api/agents/${AGENT}/trigger`, {}), env, AGENT, "usr_admin");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { status: string } }).data.status).toBe("circuit_open");
    expect(ran).toBe(0);
    expect(audits).toEqual([{
      userId: "usr_admin", action: "agent_trigger", resourceType: "agent", resourceId: AGENT, outcome: "success",
      details: { agent_id: AGENT, input_keys: [] },
    }]);
  });

  it("trigger of an unknown agent is 404 with no audit row", async () => {
    const res = await handleTriggerAgent(post("/api/agents/nope/trigger", {}), env, "nope", "usr_admin");
    expect(res.status).toBe(404);
    expect(audits).toEqual([]);
  });

  it("toggle on → agent_enable with the prior state, cache dropped", async () => {
    const res = await handleToggleAgent(post(`/api/agents/${AGENT}/toggle`, { enabled: true }), env, AGENT, "usr_admin");
    expect(res.status).toBe(200);
    expect(audits).toEqual([{
      userId: "usr_admin", action: "agent_enable", resourceType: "agent", resourceId: AGENT, outcome: "success",
      details: { agent_id: AGENT, prior_enabled: 0, prior_paused_reason: "manual", rows: 1 },
    }]);
    expect(cache.store.has("agents_list:v5")).toBe(false);
  });

  it("toggle off → agent_disable", async () => {
    await handleToggleAgent(post(`/api/agents/${AGENT}/toggle`, { enabled: false }), env, AGENT, "usr_admin");
    expect(audits.map((a) => a.action)).toEqual(["agent_disable"]);
  });

  it("reset-circuit → agent_reset_circuit with the prior state", async () => {
    expect((await handleResetAgentCircuit(post(`/api/agents/${AGENT}/reset-circuit`), env, AGENT, "usr_admin")).status).toBe(200);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "agent_reset_circuit", userId: "usr_admin",
      details: { agent_id: AGENT, prior_enabled: 0, prior_paused_reason: "manual", rows: 1 },
    });
  });

  it("threshold → agent_threshold_update, cache dropped", async () => {
    const req = new Request(`https://x/api/agents/${AGENT}/threshold`, { method: "PUT", body: JSON.stringify({ threshold: 4 }) });
    expect((await handleUpdateAgentThreshold(req, env, AGENT, "usr_admin")).status).toBe(200);
    expect(audits).toEqual([{
      userId: "usr_admin", action: "agent_threshold_update", resourceType: "agent", resourceId: AGENT, outcome: "success",
      details: { agent_id: AGENT, consecutive_failure_threshold: 4, rows: 1 },
    }]);
    expect(cache.store.has("agents_list:v5")).toBe(false);
  });
});

describe("sanitizeFeedErrorForResponse", () => {
  const cases: Array<[string, string]> = [
    [`{"api_key":"S1"}`, `{"api_key":[redacted]}`],
    [`{'apiKey': 'S2'}`, `{'apiKey': [redacted]}`],
    [`"Authorization":"Basic S3"`, `"Authorization":[redacted]`],
    [`auth_token=S4`, `auth_token=[redacted]`],
    [`client_secret=S5&x=1`, `client_secret=[redacted]&x=1`],
    [`refresh_token=S6`, `refresh_token=[redacted]`],
    [`clientSecret=S7`, `clientSecret=[redacted]`],
    [`ftp://u:S8@h.test/x`, `ftp://h.test/x`],
    [`https://u:S9@h.test/p?key=S10#f`, `https://h.test/p [query redacted]`],
    [`https://api.telegram.org/bot123456:AAS11xyz/getUpdates`, `https://api.telegram.org/[redacted]/getUpdates`],
    [`https://h.test/v1/${"A".repeat(40)}/x`, `https://h.test/v1/[redacted]/x`],
    [`GET https://h.test/p?token=t1 failed; password: "p w"; token=t2&z`, `GET https://h.test/p [query redacted] failed; password: [redacted]; token=[redacted]&z`],
  ];
  for (const [input, want] of cases) {
    it(`masks ${input}`, () => {
      expect(sanitizeFeedErrorForResponse(input)).toBe(want);
    });
  }
  it("masks the credential after any auth scheme", () => {
    for (const scheme of ["Bearer", "Basic", "Token", "ApiKey", "Digest"]) {
      const out = sanitizeFeedErrorForResponse(`upstream said ${scheme} SECRETVALUE rejected`);
      expect(out).toBe(`upstream said ${scheme} [redacted] rejected`);
    }
    const hdr = sanitizeFeedErrorForResponse("Authorization: Basic dXNlcjpwYXNz");
    expect(hdr).not.toContain("dXNlcjpwYXNz");
  });
  it("keeps ordinary error text intact", () => {
    for (const t of [
      "auth probe failed (HTTP 401)",
      "CF URL Scanner: auth probe failed (HTTP 401): denied",
      "google_safe_browsing: Web Risk answered 401/403 — check the service account's Web Risk access",
      "https://h.test/v1/check returned 500",
    ]) expect(sanitizeFeedErrorForResponse(t)).toBe(t);
  });
  it("adversarial 50,000-char inputs sanitize in < 50 ms and leak nothing", () => {
    const inputs = [
      "_".repeat(50_000),
      "-key".repeat(12_500),
      `token=${"S".repeat(50_000)}`,
      `https://h.test/${"a".repeat(50_000)}?key=SECRETQ`,
      `${"x ".repeat(999)}https://h.test/p?api_key=SECRETQ`,
    ];
    for (const input of inputs) {
      const t0 = performance.now();
      const out = sanitizeFeedErrorForResponse(input);
      const ms = performance.now() - t0;
      expect(ms).toBeLessThan(50);
      expect(out.length).toBeLessThanOrEqual(FEED_ERROR_RESPONSE_MAX_CHARS + 20);
      expect(out).not.toContain("SECRETQ");
      expect(out).not.toMatch(/S{20}/);
      expect(out).not.toMatch(/a{20}/);
    }
  });

  it("a word split at the input bound is dropped, never returned half-redacted", () => {
    // A long redacted query pulls later text into the 300-char output; the
    // second URL's 40-char token segment crosses the 2,000-char bound, so a
    // plain cut would leave ~15 chars of it (< 32 → no longer redacted).
    const msg = `https://h.test/p?${"q".repeat(1950)} https://h.test/v/${"Z".repeat(40)}/x`;
    expect(msg.indexOf("Z")).toBeLessThan(2_000);
    expect(msg.lastIndexOf("Z")).toBeGreaterThan(2_000);
    const out = sanitizeFeedErrorForResponse(msg);
    expect(out.startsWith("https://h.test/p [query redacted]")).toBe(true);
    expect(out).not.toContain("Z");
    expect(out.endsWith("[truncated]")).toBe(true);
  });

  it("a quoted multi-word secret whose closing quote is cut off is still masked", () => {
    // A long redacted query pulls the tail into the 300-char output; the
    // quoted password straddles the 2,000-char bound, so the cut drops the
    // closing quote and leaves `"correct horse` unterminated.
    const pad = `https://h.test/p?${"q".repeat(1960)} `;
    const msg = `${pad}{"password":"correct horse battery staple"}`;
    expect(msg.indexOf("correct")).toBeLessThan(2_000);
    expect(msg.indexOf("staple")).toBeGreaterThan(2_000);
    const out = sanitizeFeedErrorForResponse(msg);
    expect(out).toContain('"password":[redacted]');
    expect(out).not.toMatch(/correct|horse|battery|staple/);
    // A self-truncated error (no input bound involved) is masked the same way.
    expect(sanitizeFeedErrorForResponse(`upstream said {"api_key":"ab cd ef`)).not.toMatch(/ab cd|cd ef/);
  });

  it("caps after redaction", () => {
    const out = sanitizeFeedErrorForResponse(`token=${"x".repeat(50)} ` + "y".repeat(1000));
    expect(out.startsWith("token=[redacted] ")).toBe(true);
    expect(out.endsWith("[truncated]")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(FEED_ERROR_RESPONSE_MAX_CHARS + 20);
  });
});

describe.skipIf(!hasSqlite())("feed read routes return sanitized error text (stored text unchanged)", () => {
  const RAW = "HTTP 500 from https://h.test/v1?key=SECRET1 client_secret=SECRET2";
  let db: SqliteDb;
  let env: Env;

  beforeEach(() => {
    resetTelemetryRouteCache();
    db = telemetryDb();
    env = { DB: d1FromSqlite(db), CACHE: fakeKv(), AUDIT_DB: auditStub([]) } as unknown as Env;
    seedFeed(db, "zz_r", "ingest", 1, null);
    db.prepare("UPDATE feed_status SET last_error = ? WHERE feed_name = 'zz_r'").run(RAW);
    db.prepare(
      `INSERT INTO feed_pull_history (id, feed_name, started_at, completed_at, status, error_message)
       VALUES ('p1', 'zz_r', datetime('now'), datetime('now'), 'failed', ?)`,
    ).run(RAW);
  });

  const get = (path: string) => new Request(`https://x${path}`);
  const noSecret = (body: unknown) => {
    const text = JSON.stringify(body);
    expect(text).not.toContain("SECRET");
    expect(text).toContain("[query redacted]");
    expect(text).toContain("client_secret=[redacted]");
  };

  it("GET /api/feeds/:id", async () => {
    const res = await handleGetFeed(get("/api/feeds/zz_r"), env, "zz_r");
    expect(res.status).toBe(200);
    const body = await res.json() as { data: { pulls: Array<{ error_message: string }> } };
    expect(body.data.pulls).toHaveLength(1);
    noSecret(body);
  });

  it("GET /api/feeds/:id/history", async () => {
    const res = await handleFeedPullHistory(get("/api/feeds/zz_r/history"), env, "zz_r");
    const body = await res.json() as { data: Array<{ error_message: string }> };
    expect(body.data).toHaveLength(1);
    noSecret(body);
  });

  it("GET /api/feeds/jobs", async () => {
    const body = await (await handleIngestionJobs(get("/api/feeds/jobs"), env)).json() as { data: unknown[] };
    expect(body.data).toHaveLength(1);
    noSecret(body);
  });

  it("GET /api/feeds/overview (last_error), and the cached copy is sanitized too", async () => {
    const body = await (await handleFeedsOverview(get("/api/feeds/overview"), env)).json() as { data: Array<{ feed_name: string; last_error: string }> };
    expect(body.data.find((r) => r.feed_name === "zz_r")?.last_error).toBeDefined();
    noSecret(body);
    noSecret(JSON.parse(String(await env.CACHE.get("feeds_overview:v2"))));
  });

  it("the stored rows keep the full text", () => {
    expect((db.prepare("SELECT error_message FROM feed_pull_history WHERE id = 'p1'").all()[0] as { error_message: string }).error_message).toBe(RAW);
  });
});
