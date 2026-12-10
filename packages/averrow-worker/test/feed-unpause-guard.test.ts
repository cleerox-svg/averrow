// POST /api/feeds/:id/unpause (handleUnpauseFeed) — 2026-12-01.
//
// Pins: every unpause / refusal writes one audit_log row; a `manual:<reason>`
// pause (a recorded decision, e.g. migration 0326's licence pause) is refused
// 409 with nothing changed unless ?force=1; the bare `manual` reason from the
// Pause button and the auto-pause reason unpause normally. Also pins the
// migrations that repair the live (telemetry) store: migrations-telemetry/0003
// re-applies 0326's spamhaus_dbl pause, 0341 / telemetry 0004 retire
// urlscanio, and runAllFeeds tolerates a config row whose module is gone.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { handlePauseFeed, handleTriggerAll, handleTriggerFeed, handleUnpauseFeed, handleUpdateFeed } from "../src/handlers/feeds";
import { feedModules, isRunnableFeed } from "../src/feeds";
import { runAllFeeds } from "../src/lib/feedRunner";
import { resetTelemetryRouteCache } from "../src/lib/db-route";
import { hasSqlite, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import { splitStatements } from "./migration-schema";
import type { Env } from "../src/types";
import type { FeedModule } from "../src/feeds/types";

const TEL_DIR = resolve(__dirname, "..", "migrations-telemetry");
const CORE_DIR = resolve(__dirname, "..", "migrations");

const SPAMHAUS_REASON =
  "manual:licence_noncommercial — Spamhaus DBL free tiers are non-commercial and public resolvers are refused (127.255.255.254); re-enable only with a Spamhaus Technology subscription / DQS key";
const URLSCAN_REASON =
  "manual:removed — feed deleted 2026-12-01 (urlscan.io plan refuses verdict-field search); config kept for pull history";

function newDb(): SqliteDb {
  const nodeRequire = createRequire(import.meta.url);
  const { DatabaseSync } = nodeRequire("node:sqlite") as { DatabaseSync: new (p: string) => SqliteDb };
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

/** A TELEMETRY_DB schema: migrations-telemetry/ files up to (excluding) `before`. */
function telemetryDb(opts: { before?: string } = {}): SqliteDb {
  const db = newDb();
  for (const f of readdirSync(TEL_DIR).filter((x) => x.endsWith(".sql")).sort()) {
    if (opts.before && f >= opts.before) break;
    for (const stmt of splitStatements(readFileSync(resolve(TEL_DIR, f), "utf8"))) db.exec(stmt);
  }
  return db;
}

function applyFile(db: SqliteDb, path: string): void {
  for (const stmt of splitStatements(readFileSync(path, "utf8"))) db.exec(stmt);
}

function seedFeed(db: SqliteDb, name: string, enabled: number, pausedReason: string | null): void {
  db.prepare(
    `INSERT INTO feed_configs (feed_name, display_name, schedule_cron, enabled, paused_reason, updated_at)
     VALUES (?, ?, '0 * * * *', ?, ?, '2026-11-20 00:00:00')`,
  ).run(name, name, enabled, pausedReason);
  db.prepare(
    `INSERT INTO feed_status (feed_name, health_status, consecutive_failures, last_error, next_retry_at)
     VALUES (?, 'degraded', 7, 'boom', '2026-12-01 05:00:00')`,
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

const rowOf = (db: SqliteDb, table: string, name: string) =>
  db.prepare(`SELECT * FROM ${table} WHERE feed_name = ?`).all(name)[0] as Record<string, unknown>;
const countOf = (db: SqliteDb, sql: string): number => Number((db.prepare(sql).all()[0] as { n: number }).n);

describe.skipIf(!hasSqlite())("handleUnpauseFeed — audit + manual-pause guard", () => {
  let db: SqliteDb;
  let audits: AuditRow[];
  let env: Env;

  beforeEach(() => {
    resetTelemetryRouteCache();
    db = telemetryDb();
    audits = [];
    env = { DB: d1FromSqlite(db), CACHE: fakeKv(), AUDIT_DB: auditStub(audits) } as unknown as Env;
  });

  const call = (name: string, query = "") =>
    handleUnpauseFeed(new Request(`https://x/api/feeds/${name}/unpause${query}`, { method: "POST" }), env, name, "usr_admin");

  it("an auto-paused feed unpauses, resets feed_status and writes one feed_unpause audit row", async () => {
    seedFeed(db, "urlhaus", 0, "auto:consecutive_failures");
    const res = await call("urlhaus");
    expect(res.status).toBe(200);
    expect(rowOf(db, "feed_configs", "urlhaus")).toMatchObject({ enabled: 1, paused_reason: null });
    expect(rowOf(db, "feed_status", "urlhaus")).toMatchObject({ health_status: "healthy", consecutive_failures: 0, last_error: null });
    expect(audits).toEqual([{
      userId: "usr_admin", action: "feed_unpause", resourceType: "feed", resourceId: "urlhaus", outcome: "success",
      details: { feed_name: "urlhaus", prior_enabled: 0, prior_paused_reason: "auto:consecutive_failures", force: false },
    }]);
  });

  it("the bare 'manual' reason (Pause button) unpauses without force", async () => {
    seedFeed(db, "openphish", 0, "manual");
    expect((await call("openphish")).status).toBe(200);
    expect(rowOf(db, "feed_configs", "openphish")).toMatchObject({ enabled: 1, paused_reason: null });
    expect(audits.map((a) => a.action)).toEqual(["feed_unpause"]);
  });

  it("a manual:<reason> pause without force → 409, nothing changed, refusal audited", async () => {
    seedFeed(db, "spamhaus_dbl", 0, SPAMHAUS_REASON);
    const before = { cfg: rowOf(db, "feed_configs", "spamhaus_dbl"), st: rowOf(db, "feed_status", "spamhaus_dbl") };
    const res = await call("spamhaus_dbl");
    expect(res.status).toBe(409);
    const body = await res.json() as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toContain("force=1");
    expect(rowOf(db, "feed_configs", "spamhaus_dbl")).toEqual(before.cfg);
    expect(rowOf(db, "feed_status", "spamhaus_dbl")).toEqual(before.st);
    expect(audits).toEqual([{
      userId: "usr_admin", action: "feed_unpause_refused", resourceType: "feed", resourceId: "spamhaus_dbl", outcome: "denied",
      details: { feed_name: "spamhaus_dbl", prior_enabled: 0, prior_paused_reason: SPAMHAUS_REASON, force: false, reason: "manual_pause_needs_force" },
    }]);
  });

  it("a manual:<reason> pause with ?force=1 → unpaused and audited with force: true", async () => {
    seedFeed(db, "spamhaus_dbl", 0, SPAMHAUS_REASON);
    expect((await call("spamhaus_dbl", "?force=1")).status).toBe(200);
    expect(rowOf(db, "feed_configs", "spamhaus_dbl")).toMatchObject({ enabled: 1, paused_reason: null });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: "feed_unpause", outcome: "success", details: { prior_paused_reason: SPAMHAUS_REASON, force: true } });
  });

  it("force=true (not '1') does not count as force", async () => {
    seedFeed(db, "phishdestroy", 0, "manual:keep_off");
    expect((await call("phishdestroy", "?force=true")).status).toBe(409);
    expect(rowOf(db, "feed_configs", "phishdestroy")).toMatchObject({ enabled: 0, paused_reason: "manual:keep_off" });
  });

  it("a feed with no ingestion module → 409 even with ?force=1, nothing changed, refusal audited", async () => {
    seedFeed(db, "phishtank", 0, "auto:consecutive_failures");
    const before = rowOf(db, "feed_configs", "phishtank");
    const res = await call("phishtank", "?force=1");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("no ingestion module");
    expect(rowOf(db, "feed_configs", "phishtank")).toEqual(before);
    expect(audits.map((a) => [a.action, a.outcome, a.details.reason])).toEqual([["feed_unpause_refused", "denied", "no_feed_module"]]);
  });

  it("certstream (no FeedModule, run by its Durable Object) still unpauses", async () => {
    seedFeed(db, "certstream", 0, "auto:consecutive_failures");
    expect((await call("certstream")).status).toBe(200);
    expect(rowOf(db, "feed_configs", "certstream")).toMatchObject({ enabled: 1, paused_reason: null });
  });

  it("an unknown feed is 404 with no audit row", async () => {
    expect((await call("ghost")).status).toBe(404);
    expect(audits).toEqual([]);
  });

  it("a concurrent change between read and write → 409, feed_status untouched, audited as failure", async () => {
    seedFeed(db, "threatfox", 0, "auto:consecutive_failures");
    // Simulate a concurrent manual pause landing after the handler's read:
    // intercept the batch and flip the row first.
    const realDb = d1FromSqlite(db);
    env = {
      ...env,
      DB: {
        prepare: realDb.prepare.bind(realDb),
        batch: async (stmts: D1PreparedStatement[]) => {
          db.prepare("UPDATE feed_configs SET paused_reason = 'manual:licence' WHERE feed_name = 'threatfox'").run();
          return realDb.batch(stmts);
        },
      } as unknown as D1Database,
    } as Env;
    const res = await call("threatfox");
    expect(res.status).toBe(409);
    expect(rowOf(db, "feed_configs", "threatfox")).toMatchObject({ enabled: 0, paused_reason: "manual:licence" });
    expect(rowOf(db, "feed_status", "threatfox")).toMatchObject({ health_status: "degraded", consecutive_failures: 7 });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: "feed_unpause", outcome: "failure", details: { reason: "concurrent_change" } });
  });
});

describe.skipIf(!hasSqlite())("handleUpdateFeed (PATCH) — enabled changes guarded + audited", () => {
  let db: SqliteDb;
  let audits: AuditRow[];
  let env: Env;

  beforeEach(() => {
    resetTelemetryRouteCache();
    db = telemetryDb();
    audits = [];
    env = { DB: d1FromSqlite(db), CACHE: fakeKv(), AUDIT_DB: auditStub(audits) } as unknown as Env;
  });

  const patch = (name: string, body: Record<string, unknown>, query = "") =>
    handleUpdateFeed(
      new Request(`https://x/api/feeds/${name}${query}`, { method: "PATCH", body: JSON.stringify(body) }),
      env, name, "usr_admin",
    );

  it("re-enabling an auto-paused feed works and writes one feed_update_enable row", async () => {
    seedFeed(db, "urlhaus", 0, "auto:consecutive_failures");
    const res = await patch("urlhaus", { enabled: true });
    expect(res.status).toBe(200);
    expect(rowOf(db, "feed_configs", "urlhaus")).toMatchObject({ enabled: 1, paused_reason: null });
    expect(audits).toEqual([{
      userId: "usr_admin", action: "feed_update_enable", resourceType: "feed", resourceId: "urlhaus", outcome: "success",
      details: { feed_name: "urlhaus", prior_enabled: 0, prior_paused_reason: "auto:consecutive_failures", enabled: true, force: false, fields: [], changed: {} },
    }]);
  });

  it("re-enabling a manual:<reason> pause without force → 409, nothing changed, refusal audited", async () => {
    seedFeed(db, "spamhaus_dbl", 0, SPAMHAUS_REASON);
    const before = rowOf(db, "feed_configs", "spamhaus_dbl");
    const res = await patch("spamhaus_dbl", { enabled: 1, rate_limit: 5 });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("force=1");
    expect(rowOf(db, "feed_configs", "spamhaus_dbl")).toEqual(before);
    expect(audits).toEqual([{
      userId: "usr_admin", action: "feed_update_refused", resourceType: "feed", resourceId: "spamhaus_dbl", outcome: "denied",
      details: {
        feed_name: "spamhaus_dbl", prior_enabled: 0, prior_paused_reason: SPAMHAUS_REASON, enabled: true, force: false,
        fields: ["rate_limit"], changed: { rate_limit: 5 }, reason: "manual_pause_needs_force",
      },
    }]);
  });

  it("re-enabling a manual:<reason> pause with ?force=1 → enabled and audited with force: true", async () => {
    seedFeed(db, "spamhaus_dbl", 0, SPAMHAUS_REASON);
    expect((await patch("spamhaus_dbl", { enabled: true }, "?force=1")).status).toBe(200);
    expect(rowOf(db, "feed_configs", "spamhaus_dbl")).toMatchObject({ enabled: 1, paused_reason: null });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: "feed_update_enable", outcome: "success", details: { force: true, prior_paused_reason: SPAMHAUS_REASON } });
  });

  it("disabling writes 'manual' and a feed_update_disable row", async () => {
    seedFeed(db, "sslbl", 1, null);
    expect((await patch("sslbl", { enabled: false })).status).toBe(200);
    expect(rowOf(db, "feed_configs", "sslbl")).toMatchObject({ enabled: 0, paused_reason: "manual" });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: "feed_update_disable", outcome: "success", details: { prior_enabled: 1, prior_paused_reason: null, enabled: false } });
  });

  it("disabling (PATCH or POST /pause) keeps a manual:<reason>, so a later unpause still needs force", async () => {
    seedFeed(db, "spamhaus_dbl", 0, SPAMHAUS_REASON);
    expect((await patch("spamhaus_dbl", { enabled: false })).status).toBe(200);
    expect(rowOf(db, "feed_configs", "spamhaus_dbl")).toMatchObject({ enabled: 0, paused_reason: SPAMHAUS_REASON });
    const pause = await handlePauseFeed(new Request("https://x/api/feeds/spamhaus_dbl/pause", { method: "POST" }), env, "spamhaus_dbl", "usr_admin");
    expect(pause.status).toBe(200);
    expect(rowOf(db, "feed_configs", "spamhaus_dbl")).toMatchObject({ enabled: 0, paused_reason: SPAMHAUS_REASON });
    const unpause = await handleUnpauseFeed(new Request("https://x/api/feeds/spamhaus_dbl/unpause", { method: "POST" }), env, "spamhaus_dbl", "usr_admin");
    expect(unpause.status).toBe(409);
  });

  it("edits without `enabled` work on a manual:<reason> feed without force (audited as feed_update)", async () => {
    seedFeed(db, "spamhaus_dbl", 0, SPAMHAUS_REASON);
    const res = await patch("spamhaus_dbl", { rate_limit: 9, display_name: "DBL" });
    expect(res.status).toBe(200);
    expect(rowOf(db, "feed_configs", "spamhaus_dbl")).toMatchObject({ enabled: 0, paused_reason: SPAMHAUS_REASON, rate_limit: 9, display_name: "DBL" });
    expect(audits.map((a) => a.action)).toEqual(["feed_update"]);
    expect(audits[0]!.details).toEqual({ feed_name: "spamhaus_dbl", fields: ["display_name", "rate_limit"], changed: { display_name: "DBL", rate_limit: 9 } });
  });

  it("enabling a feed with no ingestion module → 409 even with ?force=1; disabling it still works", async () => {
    seedFeed(db, "c2_tracker", 0, "manual:retired");
    const before = rowOf(db, "feed_configs", "c2_tracker");
    const res = await patch("c2_tracker", { enabled: true }, "?force=1");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("no ingestion module");
    expect(rowOf(db, "feed_configs", "c2_tracker")).toEqual(before);
    expect(audits.map((a) => [a.action, a.details.reason])).toEqual([["feed_update_refused", "no_feed_module"]]);
    expect((await patch("c2_tracker", { enabled: false })).status).toBe(200);
  });

  it("an enabled change on an unknown feed is 404 with no audit row", async () => {
    expect((await patch("ghost", { enabled: true })).status).toBe(404);
    expect(audits).toEqual([]);
  });

  it("a concurrent change between read and write → 409, nothing changed, audited as failure", async () => {
    seedFeed(db, "threatfox", 0, "auto:consecutive_failures");
    const realDb = d1FromSqlite(db);
    let reads = 0;
    env = {
      ...env,
      DB: {
        prepare: (sql: string) => {
          // Flip the row right after the handler's state read.
          if (/^SELECT enabled, paused_reason FROM feed_configs/.test(sql.trim())) {
            const stmt = realDb.prepare(sql);
            return {
              bind: (...a: unknown[]) => ({
                first: async () => {
                  const r = await stmt.bind(...a).first();
                  if (reads++ === 0) db.prepare("UPDATE feed_configs SET paused_reason = 'manual:licence' WHERE feed_name = 'threatfox'").run();
                  return r;
                },
              }),
            };
          }
          return realDb.prepare(sql);
        },
        batch: realDb.batch.bind(realDb),
      } as unknown as D1Database,
    } as Env;
    const res = await patch("threatfox", { enabled: true });
    expect(res.status).toBe(409);
    expect(rowOf(db, "feed_configs", "threatfox")).toMatchObject({ enabled: 0, paused_reason: "manual:licence" });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: "feed_update_enable", outcome: "failure", details: { reason: "concurrent_change" } });
  });
});

describe.skipIf(!hasSqlite())("trigger / trigger-all / pause / PATCH audit + masking (AppSec follow-ups)", () => {
  let db: SqliteDb;
  let audits: AuditRow[];
  let env: Env;
  let pulls: string[];
  const added: string[] = [];

  /** Registers a stub module (no network) under `name` for this test only. */
  function stubModule(name: string): void {
    const mod: FeedModule = {
      async ingest() {
        pulls.push(name);
        return { itemsFetched: 0, itemsNew: 0, itemsDuplicate: 0, itemsError: 0 };
      },
    };
    (feedModules as Record<string, FeedModule>)[name] = mod;
    added.push(name);
  }

  beforeEach(() => {
    resetTelemetryRouteCache();
    db = telemetryDb();
    audits = [];
    pulls = [];
    env = { DB: d1FromSqlite(db), CACHE: fakeKv(), AUDIT_DB: auditStub(audits) } as unknown as Env;
  });
  afterEach(() => {
    for (const n of added.splice(0)) delete (feedModules as Record<string, FeedModule>)[n];
  });

  const post = (path: string) => new Request(`https://x${path}`, { method: "POST" });

  it("trigger of a manual:<reason> feed without force → 409, no pull, refusal audited", async () => {
    stubModule("zz_manual");
    seedFeed(db, "zz_manual", 0, SPAMHAUS_REASON);
    const res = await handleTriggerFeed(post("/api/feeds/zz_manual/trigger"), env, "zz_manual", "usr_admin");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("force=1");
    expect(pulls).toEqual([]);
    expect(countOf(db, "SELECT COUNT(*) AS n FROM feed_pull_history")).toBe(0);
    expect(audits).toEqual([{
      userId: "usr_admin", action: "feed_trigger_refused", resourceType: "feed", resourceId: "zz_manual", outcome: "denied",
      details: { feed_name: "zz_manual", feed_kind: "ingest", prior_enabled: 0, prior_paused_reason: SPAMHAUS_REASON, force: false, reason: "manual_pause_needs_force" },
    }]);
  });

  it("trigger with ?force=1 pulls and is audited with force: true", async () => {
    stubModule("zz_manual");
    seedFeed(db, "zz_manual", 0, SPAMHAUS_REASON);
    const res = await handleTriggerFeed(post("/api/feeds/zz_manual/trigger?force=1"), env, "zz_manual", "usr_admin");
    expect(res.status).toBe(200);
    expect(pulls).toEqual(["zz_manual"]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: "feed_trigger", outcome: "success", details: { feed_name: "zz_manual", force: true } });
  });

  it("trigger of a normal or auto-paused feed pulls without force and is audited", async () => {
    stubModule("zz_on");
    stubModule("zz_auto");
    seedFeed(db, "zz_on", 1, null);
    seedFeed(db, "zz_auto", 0, "auto:consecutive_failures");
    expect((await handleTriggerFeed(post("/api/feeds/zz_on/trigger"), env, "zz_on", "usr_admin")).status).toBe(200);
    expect((await handleTriggerFeed(post("/api/feeds/zz_auto/trigger"), env, "zz_auto", "usr_admin")).status).toBe(200);
    expect(pulls).toEqual(["zz_on", "zz_auto"]);
    expect(audits.map((a) => [a.action, a.resourceId])).toEqual([["feed_trigger", "zz_on"], ["feed_trigger", "zz_auto"]]);
  });

  it("trigger-all skips a manual:-paused feed, pulls enabled ones, and writes one feed_trigger_all row", async () => {
    stubModule("zz_on");
    stubModule("zz_manual");
    seedFeed(db, "zz_on", 1, null);
    seedFeed(db, "zz_manual", 0, SPAMHAUS_REASON);
    db.prepare("UPDATE feed_status SET next_retry_at = NULL").run(); // seedFeed leaves a breaker window
    const res = await handleTriggerAll(post("/api/feeds/trigger-all"), env, "usr_admin");
    expect(res.status).toBe(200);
    expect(pulls).toContain("zz_on");
    expect(pulls).not.toContain("zz_manual");
    expect(audits).toEqual([{ userId: "usr_admin", action: "feed_trigger_all", resourceType: "feed", resourceId: "*", outcome: "success", details: {} }]);
  });

  it("pause writes a feed_pause row with the prior state", async () => {
    seedFeed(db, "sslbl", 1, null);
    expect((await handlePauseFeed(post("/api/feeds/sslbl/pause"), env, "sslbl", "usr_admin")).status).toBe(200);
    expect(rowOf(db, "feed_configs", "sslbl")).toMatchObject({ enabled: 0, paused_reason: "manual" });
    expect(audits).toEqual([{
      userId: "usr_admin", action: "feed_pause", resourceType: "feed", resourceId: "sslbl", outcome: "success",
      details: { feed_name: "sslbl", prior_enabled: 1, prior_paused_reason: null },
    }]);
  });

  it("pause is pinned to the read state: a concurrent change → 409, row untouched, audited as failure", async () => {
    seedFeed(db, "threatfox", 1, null);
    const realDb = d1FromSqlite(db);
    env = {
      ...env,
      DB: {
        prepare: (sql: string) => {
          if (/^UPDATE feed_configs/.test(sql.trim())) {
            db.prepare("UPDATE feed_configs SET enabled = 0, paused_reason = 'auto:consecutive_failures' WHERE feed_name = 'threatfox'").run();
          }
          return realDb.prepare(sql);
        },
        batch: realDb.batch.bind(realDb),
      } as unknown as D1Database,
    } as Env;
    const res = await handlePauseFeed(post("/api/feeds/threatfox/pause"), env, "threatfox", "usr_admin");
    expect(res.status).toBe(409);
    expect(rowOf(db, "feed_configs", "threatfox")).toMatchObject({ enabled: 0, paused_reason: "auto:consecutive_failures" });
    expect(audits[0]).toMatchObject({ action: "feed_pause", outcome: "failure", details: { reason: "concurrent_change" } });
  });

  it("PATCH without `enabled` writes a feed_update row; source_url's query is redacted", async () => {
    seedFeed(db, "blocklist_de", 1, null);
    const res = await handleUpdateFeed(
      new Request("https://x/api/feeds/blocklist_de", { method: "PATCH", body: JSON.stringify({ source_url: "https://feed.example/list.json?apikey=SECRET123", rate_limit: 3 }) }),
      env, "blocklist_de", "usr_admin",
    );
    expect(res.status).toBe(200);
    expect(audits).toEqual([{
      userId: "usr_admin", action: "feed_update", resourceType: "feed", resourceId: "blocklist_de", outcome: "success",
      details: { feed_name: "blocklist_de", fields: ["source_url", "rate_limit"], changed: { source_url: "https://feed.example/list.json [query redacted]", rate_limit: 3 } },
    }]);
    expect(JSON.stringify(audits)).not.toContain("SECRET123");
  });

  it("PATCH responses mask api_key_encrypted and taxii_username", async () => {
    seedFeed(db, "feodo", 0, "auto:consecutive_failures");
    db.prepare("UPDATE feed_configs SET api_key_encrypted = 'enc-key-abcd1234', taxii_username = 'svc-user-9876' WHERE feed_name = 'feodo'").run();
    for (const body of [{ rate_limit: 2 }, { enabled: true }]) {
      const res = await handleUpdateFeed(
        new Request("https://x/api/feeds/feodo", { method: "PATCH", body: JSON.stringify(body) }), env, "feodo", "usr_admin",
      );
      expect(res.status).toBe(200);
      const data = ((await res.json()) as { data: Record<string, unknown> }).data;
      expect(data.api_key_encrypted).toBe("****1234");
      expect(data.taxii_username).toBe("****9876");
      expect(JSON.stringify(data)).not.toContain("enc-key");
    }
  });

  it("PATCH without `enabled` on an unknown feed → 404, no audit", async () => {
    const res = await handleUpdateFeed(
      new Request("https://x/api/feeds/ghost", { method: "PATCH", body: JSON.stringify({ rate_limit: 1 }) }), env, "ghost", "usr_admin",
    );
    expect(res.status).toBe(404);
    expect(audits).toEqual([]);
  });

  it("unpause clears feed_status.next_retry_at", async () => {
    seedFeed(db, "urlhaus", 0, "auto:consecutive_failures");
    expect(rowOf(db, "feed_status", "urlhaus").next_retry_at).not.toBeNull();
    expect((await handleUnpauseFeed(post("/api/feeds/urlhaus/unpause"), env, "urlhaus", "usr_admin")).status).toBe(200);
    expect(rowOf(db, "feed_status", "urlhaus").next_retry_at).toBeNull();
  });

  it("autoRecoverStalePausedFeeds (via runAllFeeds) clears next_retry_at and leaves manual: pauses alone", async () => {
    seedFeed(db, "f_stale", 0, "auto:consecutive_failures");
    seedFeed(db, "cins_army", 0, SPAMHAUS_REASON);
    db.prepare("UPDATE feed_status SET last_failure = datetime('now', '-5 hours')").run();
    await runAllFeeds(env, {});
    expect(rowOf(db, "feed_configs", "f_stale")).toMatchObject({ enabled: 1, paused_reason: null });
    expect(rowOf(db, "feed_status", "f_stale")).toMatchObject({ next_retry_at: null, consecutive_failures: 0 });
    expect(rowOf(db, "feed_configs", "cins_army")).toMatchObject({ enabled: 0, paused_reason: SPAMHAUS_REASON });
    expect(rowOf(db, "feed_status", "cins_army").next_retry_at).not.toBeNull();
  });
});

describe.skipIf(!hasSqlite())("feed repair migrations on a telemetry-schema DB", () => {
  it("migrations-telemetry/0003 re-applies 0326's spamhaus_dbl manual pause over the auto loop state", () => {
    const db = telemetryDb({ before: "0003_" });
    seedFeed(db, "spamhaus_dbl", 0, "auto:consecutive_failures");
    applyFile(db, resolve(TEL_DIR, "0003_repause_spamhaus_dbl.sql"));
    expect(rowOf(db, "feed_configs", "spamhaus_dbl")).toMatchObject({ enabled: 0, paused_reason: SPAMHAUS_REASON });
    expect(rowOf(db, "feed_status", "spamhaus_dbl")).toMatchObject({
      health_status: "disabled", consecutive_failures: 0, next_retry_at: null, last_error: null,
    });
    // Idempotent: a second application changes nothing material.
    applyFile(db, resolve(TEL_DIR, "0003_repause_spamhaus_dbl.sql"));
    expect(rowOf(db, "feed_configs", "spamhaus_dbl")).toMatchObject({ enabled: 0, paused_reason: SPAMHAUS_REASON });
  });

  it("the spamhaus reason text is byte-identical to core migration 0326", () => {
    const core = readFileSync(resolve(CORE_DIR, "0326_disable_noncommercial_feeds.sql"), "utf8");
    expect(core).toContain(`'${SPAMHAUS_REASON}'`);
  });

  it("migrations-telemetry/0003 and 0004 are no-ops on an empty telemetry DB", () => {
    const db = telemetryDb();
    expect(countOf(db, "SELECT COUNT(*) AS n FROM feed_configs WHERE feed_name IN ('spamhaus_dbl','urlscanio')")).toBe(0);
  });

  it("0341 (core) and its telemetry mirror 0004 retire urlscanio with the manual:removed reason and keep the row", () => {
    for (const [dir, file] of [[CORE_DIR, "0341_remove_urlscanio_feed.sql"], [TEL_DIR, "0004_remove_urlscanio_feed.sql"]] as const) {
      const db = telemetryDb({ before: "0003_" });
      seedFeed(db, "urlscanio", 0, "auto:auth_failure");
      db.prepare("INSERT INTO feed_pull_history (id, feed_name, started_at, status) VALUES ('p1', 'urlscanio', '2026-11-30 00:00:00', 'failed')").run();
      applyFile(db, resolve(dir, file));
      expect(rowOf(db, "feed_configs", "urlscanio")).toMatchObject({ enabled: 0, paused_reason: URLSCAN_REASON });
      expect(rowOf(db, "feed_status", "urlscanio")).toMatchObject({ health_status: "disabled", consecutive_failures: 0, next_retry_at: null });
      expect(countOf(db, "SELECT COUNT(*) AS n FROM feed_pull_history WHERE feed_name = 'urlscanio'")).toBe(1);
    }
    expect(readFileSync(resolve(TEL_DIR, "0004_remove_urlscanio_feed.sql"), "utf8")).toContain("mirrors migrations/0341_remove_urlscanio_feed.sql");
  });

  it("0350 (core) and its telemetry mirror 0007 re-enable urlscanio over 0341's manual:removed park, idempotently", () => {
    const pairs = [
      [CORE_DIR, "0341_remove_urlscanio_feed.sql", "0350_restore_urlscanio_feed.sql"],
      [TEL_DIR, "0004_remove_urlscanio_feed.sql", "0007_restore_urlscanio_feed.sql"],
    ] as const;
    for (const [dir, park, file] of pairs) {
      const db = telemetryDb({ before: "0003_" });
      seedFeed(db, "urlscanio", 0, "auto:auth_failure");
      applyFile(db, resolve(dir, park));
      expect(rowOf(db, "feed_configs", "urlscanio")).toMatchObject({ enabled: 0, paused_reason: URLSCAN_REASON });
      db.prepare("UPDATE feed_status SET consecutive_failures = 4, next_retry_at = '2026-12-10 01:00:00', last_error = 'x' WHERE feed_name = 'urlscanio'").run();
      for (let i = 0; i < 2; i++) {
        applyFile(db, resolve(dir, file));
        expect(rowOf(db, "feed_configs", "urlscanio")).toMatchObject({ enabled: 1, paused_reason: null, source_url: "https://urlscan.io/api/v1/search/" });
        expect(rowOf(db, "feed_status", "urlscanio")).toMatchObject({
          health_status: "healthy", consecutive_failures: 0, next_retry_at: null, last_error: null,
        });
      }
    }
    expect(isRunnableFeed("urlscanio")).toBe(true);
    expect(feedModules["urlscanio"]).toBeDefined();
    expect(readFileSync(resolve(TEL_DIR, "0007_restore_urlscanio_feed.sql"), "utf8")).toContain("mirrors migrations/0350_restore_urlscanio_feed.sql");
  });

  it("0349 (core) and its telemetry mirror 0006 switch the six retired feeds back off with a manual: reason", () => {
    const retired = ["phishtank", "phishstats", "cryptoscamdb", "talos_ips", "c2_tracker", "hibp_stealer_logs"];
    for (const [dir, file] of [[CORE_DIR, "0349_redisable_retired_feeds.sql"], [TEL_DIR, "0006_redisable_retired_feeds.sql"]] as const) {
      const db = telemetryDb({ before: "0003_" });
      // The 2026-11-09 state: enabled, reason cleared.
      for (const name of retired) seedFeed(db, name, 1, null);
      seedFeed(db, "urlhaus", 1, null);
      applyFile(db, resolve(dir, file));
      for (const name of retired) {
        expect(isRunnableFeed(name)).toBe(false);
        const cfg = rowOf(db, "feed_configs", name) as { enabled: number; paused_reason: string };
        expect(cfg.enabled).toBe(0);
        expect(cfg.paused_reason.startsWith("manual:retired-2026-10-30")).toBe(true);
        expect(rowOf(db, "feed_status", name)).toMatchObject({ health_status: "disabled", consecutive_failures: 0, next_retry_at: null });
      }
      expect(rowOf(db, "feed_configs", "urlhaus")).toMatchObject({ enabled: 1, paused_reason: null });
    }
    expect(readFileSync(resolve(TEL_DIR, "0006_redisable_retired_feeds.sql"), "utf8")).toContain("mirrors migrations/0349_redisable_retired_feeds.sql");
  });
});

describe.skipIf(!hasSqlite())("runAllFeeds — config row with no registered module", () => {
  it("a retired feed (phishtank) has no module, and an ENABLED row for it is skipped without a pull or an error", async () => {
    resetTelemetryRouteCache();
    expect(feedModules["phishtank"]).toBeUndefined();
    const db = telemetryDb();
    // Only the row under test: real feeds the migrations seed (e.g.
    // cf_email_routing) would make real pulls here.
    db.exec("DELETE FROM feed_status");
    db.exec("DELETE FROM feed_configs");
    seedFeed(db, "phishtank", 1, null);
    const env = { DB: d1FromSqlite(db), CACHE: fakeKv() } as unknown as Env;
    const result = await runAllFeeds(env, feedModules);
    expect(result.feedsFailed).toBe(0);
    expect(result.feedsSkipped).toBeGreaterThanOrEqual(1);
    expect(countOf(db, "SELECT COUNT(*) AS n FROM feed_pull_history WHERE feed_name = 'phishtank'")).toBe(0);
  });
});
