// Phishing page capture (docs/PHISH_PAGE_CAPTURE_SPEC_2026-10.md):
// queue / claim / reaper / capture / store / sweep / evidence-link logic in
// lib/page-capture.ts, the staff routes in handlers/pageCaptures.ts, and the
// sandbox-CSP preservation in middleware/security.ts.
//
// Runs the real SQL against an in-memory SQLite whose schema is derived from
// migrations/ (and whose page_captures indexes — incl. the partial unique
// "one open row per threat" index — are replayed from migration 0290), so a
// wrong column, a bind-arity mismatch or a broken guard fails here. No
// browser is ever launched: the capture driver is an injected fake.

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Router } from "itty-router";
import { hasSqlite, openDerivedDb, d1FromSqlite, fakeKv, type SqliteDb, type StatementLogEntry } from "./sqlite-d1-harness";
import { splitStatements } from "./migration-schema";
import {
  CAPTURE_HTML_MAX_BYTES,
  CAPTURE_MAX_ATTEMPTS,
  CAPTURE_RUN_BUDGET_MS,
  CaptureRefusedError,
  SWEEP_STAMP_PREFIX,
  captureTargetUrl,
  claimCaptures,
  d1Ts,
  detectAntiBotWall,
  enqueueAutoCaptures,
  enqueueAutoCaptureStmt,
  recentCaptureIdForTarget,
  enqueueManualCapture,
  failCapture,
  formActionHosts,
  linkCaptureEvidence,
  maybeDailySweep,
  reapStuckCaptures,
  runPageCapture,
  sweepExpiredCaptures,
  type CaptureDriver,
  type CaptureRequest,
  type CaptureRow,
  type RawCapture,
} from "../src/lib/page-capture";
import { registerThreatRoutes } from "../src/routes/threats";
import { toTenantTakedownView } from "../src/handlers/tenantTakedowns";
import { isSandboxPolicy } from "../src/middleware/security";
import {
  CAPTURE_MAX_HOSTS_PER_PAGE, CAPTURE_TARGET_DEDUP_DAYS, HOST_CAP_NOTE,
  CATCHUP_CURSOR_KEY, CATCHUP_SCAN, CATCHUP_SQL, catchUpCaptureEvidence,
  captureTargetKey, makeNavigationGuard, makePageHostBudget, storeCapture,
  DECOY_REDIRECT_HOSTS, CONTENT_DECOY_HOSTS, OFFSITE_REDIRECT_WALL, isDecoyRedirect,
} from "../src/lib/page-capture";
import { applySecurityHeaders } from "../src/middleware/security";
import { signJWT } from "../src/lib/jwt";
import { pageCaptureAgent } from "../src/agents/pageCapture";
import { NetworkCollector, type NetworkEvidence } from "../src/lib/page-capture-network";
import { bulkInsertThreats, insertThreat as feedInsertThreat } from "../src/lib/feedRunner";
import type { ThreatRow } from "../src/feeds/types";
import type { Env, JWTPayload, UserRole } from "../src/types";

// The agent's default (no injected driver) path imports the puppeteer driver;
// replace it so no browser is ever launched. Tests set `mockDriver`.
let mockDriver: CaptureDriver | null = null;
vi.mock("../src/lib/page-capture-browser", () => ({
  puppeteerCaptureDriver: () => {
    if (!mockDriver) throw new Error("no mock driver set");
    return mockDriver;
  },
}));

// Kit matching is context only: it must never raise an alert. Spy on the one
// alert writer (partial mock — everything else in lib/alerts stays real).
const createAlertSpy = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/alerts", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/lib/alerts")>();
  return { ...mod, createAlert: (...args: Parameters<typeof mod.createAlert>) => { createAlertSpy(...args); return mod.createAlert(...args); } };
});

const TABLES = ["page_captures", "page_capture_targets", "page_capture_kit_matches", "threats", "takedown_requests", "takedown_evidence", "brands", "brand_safe_domains",
  // The clone-beacon login-form hook reads these after a login-form capture (lib/clone-beacon-alerts.ts).
  "clone_beacon_hosts", "clone_beacons", "clone_beacon_overflow", "alerts"];
const MIGRATION = resolve(__dirname, "..", "migrations", "0290_page_captures.sql");
const NOW = new Date("2026-10-12T00:05:00Z");
const PNG_D = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const PNG_M = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
const PUBLIC_IP = "93.184.216.34";

const STATE_MIGRATION = resolve(__dirname, "..", "migrations", "0342_page_capture_state.sql");

function replayCaptureIndexes(db: SqliteDb): void {
  for (const file of [MIGRATION, STATE_MIGRATION]) {
    for (const stmt of splitStatements(readFileSync(file, "utf8"))) {
      if (/^CREATE\s+(UNIQUE\s+)?INDEX/i.test(stmt)) db.exec(stmt);
    }
  }
}

async function sha(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface FakeR2 {
  store: Map<string, { bytes: Uint8Array; contentType?: string; custom?: Record<string, string> }>;
  deleted: string[];
  bucket: R2Bucket;
}

function fakeR2(): FakeR2 {
  const store: FakeR2["store"] = new Map();
  const deleted: string[] = [];
  const toBytes = (v: unknown): Uint8Array =>
    typeof v === "string" ? new TextEncoder().encode(v) : (v as Uint8Array);
  const bucket = {
    put: async (key: string, value: unknown, opts?: R2PutOptions) => {
      const ct = opts?.httpMetadata && "contentType" in opts.httpMetadata ? opts.httpMetadata.contentType : undefined;
      store.set(key, { bytes: toBytes(value), contentType: ct, custom: opts?.customMetadata });
      return {};
    },
    get: async (key: string) => {
      const o = store.get(key);
      return o ? { body: new Response(o.bytes).body } : null;
    },
    delete: async (keys: string | string[]) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        deleted.push(k);
        store.delete(k);
      }
    },
  } as unknown as R2Bucket;
  return { store, deleted, bucket };
}

function raw(over: Partial<RawCapture> = {}): RawCapture {
  return {
    finalUrl: "https://acme-sso-login.com/signin",
    httpStatus: 200,
    redirectChain: ["https://acme-sso-login.com/", "https://acme-sso-login.com/signin"],
    title: "Sign in to Acme",
    formActions: ["https://collector.evil-kit.net/post.php", ""],
    bodyText: "Sign in with your Acme account",
    html: "<html><title>Sign in to Acme</title><form action=\"https://collector.evil-kit.net/post.php\"></form></html>",
    desktopPng: PNG_D,
    mobilePng: PNG_M,
    blockedNavigation: null,
    ...over,
  };
}

type Outcome = RawCapture | Error | ((req: CaptureRequest) => Promise<RawCapture>);

function fakeDriver(outcomes: Record<string, Outcome>, opts: { openFails?: boolean } = {}) {
  const calls: string[] = [];
  const pagesClosedOnAbort: string[] = [];
  let opened = 0;
  let closed = 0;
  const driver: CaptureDriver = {
    async open() {
      opened++;
      if (opts.openFails) throw new Error("429 too many browsers");
      return {
        async capture(req) {
          calls.push(req.targetUrl);
          const o = outcomes[req.targetUrl] ?? raw();
          if (o instanceof Error) throw o;
          if (typeof o === "function") {
            // Mirror the real driver: an abort closes the page, killing the work.
            return Promise.race([
              o(req),
              new Promise<never>((_, reject) => req.signal.addEventListener("abort", () => {
                pagesClosedOnAbort.push(req.targetUrl);
                reject(new Error("page closed"));
              }, { once: true })),
            ]);
          }
          return o;
        },
        async close() {
          closed++;
        },
      };
    },
  };
  return { driver, calls, pagesClosedOnAbort, counts: () => ({ opened, closed }) };
}

function withEventsSwallowed(inner: D1Database): D1Database {
  return Object.assign(Object.create(inner) as D1Database, {
    prepare: (sql: string) => (sql.includes("INSERT INTO agent_events")
      ? { bind: () => ({ run: async () => ({ meta: {} }) }) } as unknown as D1PreparedStatement
      : inner.prepare(sql)),
  });
}

const resolveHost = async (host: string): Promise<string[]> => (host.startsWith("private-") ? ["10.0.0.7"] : [PUBLIC_IP]);

describe.skipIf(!hasSqlite())("page capture pipeline (real SQLite)", () => {
  let rawDb: SqliteDb;
  let log: StatementLogEntry[];
  let db: D1Database;
  let r2: FakeR2;
  let env: Env;

  const insertThreat = (id: string, opts: { technique?: string | null; url?: string | null; domain?: string; created?: string } = {}): void => {
    rawDb.prepare(
      `INSERT INTO threats (id, source_feed, threat_type, malicious_domain, malicious_url, technique, status, created_at)
       VALUES (?, 'openphish', 'phishing', ?, ?, ?, 'active', ?)`,
    ).run(id, opts.domain ?? `${id}.example-phish.com`, opts.url === undefined ? `https://${id}.example-phish.com/login` : opts.url,
      opts.technique === undefined ? "idp_lookalike" : opts.technique, opts.created ?? d1Ts(NOW));
  };
  const rows = (sql: string, ...p: unknown[]): Array<Record<string, unknown>> =>
    rawDb.prepare(sql).all(...p) as Array<Record<string, unknown>>;
  const capRow = (id: string): Record<string, unknown> => rows(`SELECT * FROM page_captures WHERE id = ?`, id)[0]!;

  beforeEach(() => {
    rawDb = openDerivedDb(TABLES);
    replayCaptureIndexes(rawDb);
    log = [];
    db = d1FromSqlite(rawDb, { log });
    r2 = fakeR2();
    env = {
      DB: Object.assign(db, { withSession: () => db }),
      CACHE: fakeKv(),
      BROWSER: { fetch: async () => new Response("") } as unknown as Fetcher,
      PHISH_CAPTURES: r2.bucket,
    } as unknown as Env;
  });

  // ─── Enqueue ──────────────────────────────────────────────────────
  describe("enqueue", () => {
    it("auto-enqueue is idempotent: one row per threat, ever", async () => {
      const items = [{ threatId: "t1", maliciousUrl: "https://acme-okta.com/x" }];
      expect(await enqueueAutoCaptures(db, items, NOW)).toBe(1);
      expect(await enqueueAutoCaptures(db, items, NOW)).toBe(0);
      rawDb.exec(`UPDATE page_captures SET status = 'captured'`);
      // A re-pulled, already-captured threat is NOT re-queued automatically.
      expect(await enqueueAutoCaptures(db, items, NOW)).toBe(0);
      expect(rows(`SELECT COUNT(*) AS n FROM page_captures`)[0]!["n"]).toBe(1);
    });

    it("dedups within one call and skips items with no capturable URL", async () => {
      const n = await enqueueAutoCaptures(db, [
        { threatId: "t1", maliciousDomain: "acme-okta.com" },
        { threatId: "t1", maliciousDomain: "acme-okta.com" },
        { threatId: "t2", maliciousUrl: "javascript:alert(1)", maliciousDomain: null },
        { threatId: "t3", maliciousUrl: null, maliciousDomain: null },
      ], NOW);
      expect(n).toBe(1);
      expect(rows(`SELECT threat_id, target_url, status, attempts FROM page_captures`)).toEqual([
        { threat_id: "t1", target_url: "https://acme-okta.com/", status: "queued", attempts: 0 },
      ]);
    });

    it("manual enqueue: one OPEN row per threat; allowed again once settled", async () => {
      const first = await enqueueManualCapture(db, "t1", "https://acme-okta.com/", "u1", NOW);
      expect(first).toMatch(/^pc_/);
      expect(await enqueueManualCapture(db, "t1", "https://acme-okta.com/", "u2", NOW)).toBeNull();
      rawDb.exec(`UPDATE page_captures SET status = 'capturing'`);
      expect(await enqueueManualCapture(db, "t1", "https://acme-okta.com/", "u2", NOW)).toBeNull();
      rawDb.exec(`UPDATE page_captures SET status = 'captured'`);
      const again = await enqueueManualCapture(db, "t1", "https://acme-okta.com/", "u2", NOW);
      expect(again).toMatch(/^pc_/);
      expect(capRow(again!)["requested_by"]).toBe("u2");
    });

    it("the partial unique index forbids a second open row even on a raw insert", () => {
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, status) VALUES ('a', 't1', 'https://x.com/', 'queued')`);
      expect(() => rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, status) VALUES ('b', 't1', 'https://x.com/', 'capturing')`)).toThrow();
      // Settled rows don't count.
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, status) VALUES ('c', 't1', 'https://x.com/', 'captured')`);
    });

    it("feed writers enqueue NEW IdP-family threats only — never non-family rows or re-pulled duplicates", async () => {
      const idpRow: ThreatRow = { id: "f_idp", source_feed: "openphish", threat_type: "phishing",
        malicious_url: "https://acme.okta-verify-login.com/signin", malicious_domain: "acme.okta-verify-login.com" };
      const plain: ThreatRow = { id: "f_plain", source_feed: "openphish", threat_type: "phishing",
        malicious_url: "https://example-shop-deals.com/", malicious_domain: "example-shop-deals.com" };
      await bulkInsertThreats(db, [idpRow, plain]);
      expect(rows(`SELECT technique FROM threats WHERE id = 'f_idp'`)[0]!["technique"]).toBeTruthy();
      expect(rows(`SELECT threat_id, target_url FROM page_captures`)).toEqual([
        { threat_id: "f_idp", target_url: "https://acme.okta-verify-login.com/signin" },
      ]);
      // Re-pull: INSERT OR IGNORE no-op → no enqueue statement at all.
      const before = log.filter((l) => l.sql.includes("INTO page_captures")).length;
      await bulkInsertThreats(db, [idpRow, plain]);
      await feedInsertThreat(db, idpRow);
      expect(log.filter((l) => l.sql.includes("INTO page_captures")).length).toBe(before);
      // Single-row path enqueues a new IdP row too.
      await feedInsertThreat(db, { ...idpRow, id: "f_idp2", malicious_url: "https://globex.okta-verify-login.com/signin", malicious_domain: "globex.okta-verify-login.com" });
      expect(rows(`SELECT COUNT(*) AS n FROM page_captures`)[0]!["n"]).toBe(2);
    });

    it("a target-only (threat_id NULL) capture never suppresses a threat's enqueue; beacon-vs-beacon dedup stays", async () => {
      // A clone-beacon lead captured the page first.
      expect((await enqueueAutoCaptureStmt(db, null, "https://evil-clone.example/", NOW, "pc_beacon").run()).meta.changes).toBe(1);
      // A feed threat for the same target still gets its own capture.
      expect(await enqueueAutoCaptures(db, [{ threatId: "t_feed", maliciousUrl: "https://evil-clone.example/" }], NOW)).toBe(1);
      // A second target-only enqueue dedups against the IN-FLIGHT target-only capture.
      expect((await enqueueAutoCaptureStmt(db, null, "https://www.evil-clone.example/", NOW).run()).meta.changes).toBe(0);
      expect(await recentCaptureIdForTarget(db, "https://www.evil-clone.example/", NOW)).toMatch(/^pc_/);
      // The reverse still holds: a threat capture dedups a later threat on the target.
      expect(await enqueueAutoCaptures(db, [{ threatId: "t_feed2", maliciousUrl: "https://evil-clone.example/" }], NOW)).toBe(0);
      // A shorter window (the beacon re-alert's) lets a fresh target-only capture in.
      const later = new Date(NOW.getTime() + 13 * 3_600_000);
      expect((await enqueueAutoCaptureStmt(db, null, "https://evil-clone.example/", later, "pc_fresh", 12).run()).meta.changes).toBe(1);
      expect(await recentCaptureIdForTarget(db, "https://evil-clone.example/", NOW, 1)).not.toBeNull();
      expect(rows(`SELECT threat_id FROM page_captures ORDER BY id`).map((r) => r["threat_id"]).sort()).toEqual([null, null, "t_feed"].sort());
    });

    it("a target-only enqueue reuses only a capture judged with its brand: in-flight target-only, or a feed capture of a threat on that brand", async () => {
      const ts = d1Ts(NOW);
      rawDb.exec(`INSERT INTO threats (id, malicious_domain, threat_type, source_feed, target_brand_id, status) VALUES
        ('t_b1', 'clone.example', 'phishing', 'test', 'b1', 'active'), ('t_b2', 'clone.example', 'phishing', 'test', 'b2', 'active')`);
      // A finished target-only capture (judged without b1): never reused.
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, target_key, status, attempts, queued_at, created_at)
        VALUES ('pc_done', NULL, 'https://clone.example/', 'clone.example/', 'captured', 1, '${ts}', '${ts}')`);
      // A feed capture of ANOTHER brand's threat: never reused.
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, target_key, status, attempts, queued_at, created_at)
        VALUES ('pc_b2', 't_b2', 'https://clone.example/', 'clone.example/', 'captured', 1, '${ts}', '${ts}')`);
      expect(await recentCaptureIdForTarget(db, "https://clone.example/", NOW, 12, "b1")).toBeNull();
      expect(await recentCaptureIdForTarget(db, "https://clone.example/", NOW, 12, null)).toBeNull();
      // A feed capture of b1's threat: reused for b1 (any non-failed status), not for b2's other threat context.
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, target_key, status, attempts, queued_at, created_at)
        VALUES ('pc_b1', 't_b1', 'https://clone.example/', 'clone.example/', 'captured', 1, '${ts}', '${ts}')`);
      expect(await recentCaptureIdForTarget(db, "https://clone.example/", NOW, 12, "b1")).toBe("pc_b1");
      expect((await enqueueAutoCaptureStmt(db, null, "https://clone.example/", NOW, "pc_x1", 12, "b1").run()).meta.changes).toBe(0);
      expect((await enqueueAutoCaptureStmt(db, null, "https://clone.example/", NOW, "pc_x3", 12, "b3").run()).meta.changes).toBe(1);
      // pc_x3 is in flight: it now dedups any brand's target-only enqueue (its verdict reads every beacon row at finalize).
      expect((await enqueueAutoCaptureStmt(db, null, "https://clone.example/", NOW, "pc_x4", 12, "b4").run()).meta.changes).toBe(0);
      expect(await recentCaptureIdForTarget(db, "https://clone.example/", NOW, 12, "b4")).toBe("pc_x3");
    });

    it("a FAILED capture of the page never dedups a target-only enqueue, and the dedup lookup skips it", async () => {
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, target_key, status, attempts, queued_at, created_at)
        VALUES ('pc_failed', NULL, 'https://evil-clone.example/', 'evil-clone.example/', 'failed', 3, '${d1Ts(NOW)}', '${d1Ts(NOW)}')`);
      expect(await recentCaptureIdForTarget(db, "https://evil-clone.example/", NOW)).toBeNull();
      expect((await enqueueAutoCaptureStmt(db, null, "https://evil-clone.example/", NOW, "pc_new").run()).meta.changes).toBe(1);
      expect(await recentCaptureIdForTarget(db, "https://evil-clone.example/", NOW)).toBe("pc_new");
      // A non-failed capture still dedups.
      expect((await enqueueAutoCaptureStmt(db, null, "https://evil-clone.example/", NOW).run()).meta.changes).toBe(0);
    });

    it("a target-only capture is never takedown evidence (no direct or alias linking, no catch-up)", async () => {
      // An alias threat on the same target with a takedown drafted.
      rawDb.exec(`INSERT INTO page_capture_targets (target_key, threat_id, created_at) VALUES ('evil-clone.example/', 't_alias', '${d1Ts(NOW)}')`);
      rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
        VALUES ('td_alias', 'b1', 'domain', 'x', 'x', 'threat', 't_alias', 'draft', '${d1Ts(NOW)}')`);
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, target_key, status, attempts, queued_at, created_at, desktop_key)
        VALUES ('pc_beacon', NULL, 'https://evil-clone.example/', 'evil-clone.example/', 'captured', 1, '${d1Ts(NOW)}', '${d1Ts(NOW)}', 'k/desktop.png')`);
      const stored = { status: "captured" as const, desktopKey: "k/desktop.png", mobileKey: null, desktopSha: "d", mobileSha: null, htmlSha: null, finalUrl: null, antiBotWall: null };
      expect(await linkCaptureEvidence(db, "pc_beacon", null, stored, NOW, "evil-clone.example/")).toBe(0);
      const r = await catchUpCaptureEvidence(env, NOW);
      expect(r.linked).toBe(0);
      expect(rows(`SELECT screenshot_url FROM takedown_requests`)).toEqual([{ screenshot_url: null }]);
      expect(rows(`SELECT COUNT(*) AS n FROM takedown_evidence`)).toEqual([{ n: 0 }]);
      // Control: the same row with a threat id IS linked through the alias.
      rawDb.exec(`UPDATE page_captures SET threat_id = 't_owner' WHERE id = 'pc_beacon'`);
      await env.CACHE.delete(CATCHUP_CURSOR_KEY);
      expect((await catchUpCaptureEvidence(env, NOW)).linked).toBe(1);
    });

    it("the capture detail never lists or picks a target-only capture through the alias branches", async () => {
      const { CAPTURE_DETAIL_SQL, captureDetailBinds, orderCaptureDetail, selectPrimaryCapture } = await import("../src/lib/page-capture");
      rawDb.exec(`INSERT INTO page_capture_targets (target_key, threat_id, created_at) VALUES ('evil-clone.example/', 't_alias', '${d1Ts(NOW)}')`);
      // A target-only beacon capture with a strong live login + screenshot, and an older threat capture of the same page.
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, target_key, status, attempts, queued_at, created_at, desktop_key, page_state, page_state_reason)
        VALUES ('pc_beacon', NULL, 'https://evil-clone.example/', 'evil-clone.example/', 'captured', 1, '2026-10-12 10:00:00', '2026-10-12 10:00:00', 'k/b.png', 'live_login', 'password_field'),
               ('pc_feed', 't_feed', 'https://evil-clone.example/', 'evil-clone.example/', 'captured', 1, '2026-10-11 10:00:00', '2026-10-11 10:00:00', 'k/f.png', 'other', 'rendered')`);
      const res = await db.prepare(CAPTURE_DETAIL_SQL).bind(...captureDetailBinds("t_alias")).all<CaptureRow>();
      const ids = (res.results ?? []).map((r) => r.id);
      expect(ids).toEqual(["pc_feed"]);
      expect(orderCaptureDetail(res.results ?? []).primaryId).toBe("pc_feed");
      // Even a caller that hands it a target-only row never picks it.
      const fake = { id: "x", status: "captured", desktop_key: "k", mobile_key: null, threat_id: null, page_state: "live_login", page_state_reason: "password_field", created_at: "2026-10-12 10:00:00" } as unknown as CaptureRow;
      expect(selectPrimaryCapture([fake])).toBeNull();
      expect(orderCaptureDetail([fake]).rows).toEqual([]);
    });

    it("CATCHUP_SQL's alias residual keeps threat_id off any index (unary +)", () => {
      expect(CATCHUP_SQL).toMatch(/AND \+pc\.threat_id IS NOT NULL/);
    });

    it("captureTargetUrl prefers an http(s) URL, else the domain", () => {
      expect(captureTargetUrl("https://a.com/login?x=1", "b.com")).toBe("https://a.com/login?x=1");
      expect(captureTargetUrl("ftp://a.com/", "b.com")).toBe("https://b.com/");
      expect(captureTargetUrl(null, "B.com.")).toBe("https://b.com/");
      expect(captureTargetUrl(null, "bad host/x")).toBeNull();
      expect(captureTargetUrl("not a url", null)).toBeNull();
    });
  });

  // ─── Claim / reaper / attempt cap ─────────────────────────────────
  describe("claim + reaper", () => {
    const seed = (id: string, threat: string, queuedAt: string, requestedBy: string | null = null, status = "queued", attempts = 0, claimedAt: string | null = null): void => {
      rawDb.prepare(
        `INSERT INTO page_captures (id, threat_id, target_url, status, attempts, requested_by, queued_at, claimed_at, created_at)
         VALUES (?, ?, 'https://x.example-phish.com/', ?, ?, ?, ?, ?, ?)`,
      ).run(id, threat, status, attempts, requestedBy, queuedAt, claimedAt, queuedAt);
    };

    it("claims manual requests first, then newest first, and stamps attempts + claimed_at", async () => {
      seed("old", "t1", "2026-10-11 10:00:00");
      seed("new", "t2", "2026-10-11 23:00:00");
      seed("mid", "t3", "2026-10-11 12:00:00");
      seed("manual", "t4", "2026-10-10 01:00:00", "u1");
      seed("done", "t5", "2026-10-11 23:30:00", null, "captured");
      const claimed = await claimCaptures(db, 3, NOW);
      expect(claimed.map((c) => c.id).sort()).toEqual(["manual", "mid", "new"].sort());
      for (const id of ["manual", "mid", "new"]) {
        expect(capRow(id)).toMatchObject({ status: "capturing", attempts: 1, claimed_at: d1Ts(NOW) });
      }
      expect(capRow("old")["status"]).toBe("queued");
      expect(await claimCaptures(db, 5, NOW)).toHaveLength(1); // only "old" left
      expect(await claimCaptures(db, 5, NOW)).toHaveLength(0);
    });

    it("reaper re-queues stuck rows, fails them at the attempt cap, and parks stale queue rows", async () => {
      const stuck = d1Ts(new Date(NOW.getTime() - 20 * 60_000));
      const fresh = d1Ts(new Date(NOW.getTime() - 2 * 60_000));
      seed("stuck1", "t1", stuck, null, "capturing", 1, stuck);
      seed("stuck3", "t2", stuck, null, "capturing", CAPTURE_MAX_ATTEMPTS, stuck);
      seed("running", "t3", fresh, null, "capturing", 1, fresh);
      seed("stale", "t4", "2026-10-01 00:00:00");
      seed("recent", "t5", fresh);
      const r = await reapStuckCaptures(db, NOW);
      // stuck3 (worker killed, base 20 min ago) gets its +6h re-capture; the
      // week-stale row's offsets are all past, so none is scheduled for it.
      expect(r).toEqual({ requeued: 1, failed: 1, stale: 1, recaptures_scheduled: 1 });
      expect(capRow("stuck3")["next_recapture_at"]).toBe(d1Ts(new Date(NOW.getTime() - 20 * 60_000 + 6 * 3_600_000)));
      expect(capRow("stale")["next_recapture_at"]).toBeNull();
      expect(capRow("stuck1")).toMatchObject({ status: "queued", claimed_at: null });
      expect(capRow("stuck3")).toMatchObject({ status: "failed" });
      expect(String(capRow("stuck3")["error"])).toMatch(/attempt cap/);
      expect(capRow("running")["status"]).toBe("capturing");
      expect(capRow("stale")["status"]).toBe("failed");
      expect(capRow("recent")["status"]).toBe("queued");
    });

    it("failCapture: retryable below the cap → queued; at the cap or a refusal → failed", async () => {
      seed("a", "t1", d1Ts(NOW), null, "capturing", 1, d1Ts(NOW));
      seed("b", "t2", d1Ts(NOW), null, "capturing", CAPTURE_MAX_ATTEMPTS, d1Ts(NOW));
      seed("c", "t3", d1Ts(NOW), null, "capturing", 1, d1Ts(NOW));
      expect(await failCapture(db, { id: "a", attempts: 1 }, "net::ERR", true)).toMatchObject({ status: "queued", changed: true, pageState: null });
      expect(await failCapture(db, { id: "b", attempts: CAPTURE_MAX_ATTEMPTS }, "net::ERR_CONNECTION_RESET", true))
        .toEqual({ status: "failed", changed: true, pageState: "unreachable", pageStateReason: "dead_target" });
      expect(await failCapture(db, { id: "c", attempts: 1 }, "refused", false)).toMatchObject({ status: "failed", pageState: null });
      // A row no longer `capturing` (reaped meanwhile) is not touched.
      expect(await failCapture(db, { id: "c", attempts: 1 }, "refused", false)).toMatchObject({ changed: false });
      expect(capRow("a")).toMatchObject({ status: "queued", error: "net::ERR" });
    });
  });

  // ─── Full run with a fake driver ──────────────────────────────────
  describe("runPageCapture", () => {
    it("is a clean no-op when the BROWSER / PHISH_CAPTURES bindings are absent", async () => {
      insertThreat("t1");
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousDomain: "acme-okta.com" }], NOW);
      const before = log.length;
      const fd = fakeDriver({});
      const stats = await runPageCapture({ ...env, BROWSER: undefined, PHISH_CAPTURES: undefined } as Env, { driver: fd.driver, now: () => NOW });
      expect(stats.skipped).toBe("bindings_absent:BROWSER,PHISH_CAPTURES");
      expect(fd.counts().opened).toBe(0);
      expect(log.length).toBe(before); // not a single statement
      const onlyBucket = await runPageCapture({ ...env, BROWSER: undefined } as Env, { driver: fd.driver, now: () => NOW });
      expect(onlyBucket.skipped).toBe("bindings_absent:BROWSER");
      expect(capRow(rows(`SELECT id FROM page_captures`)[0]!["id"] as string)["status"]).toBe("queued");
    });

    it("captures, stores hashed objects + meta.json, finalizes the row and links takedown evidence", async () => {
      insertThreat("t1");
      rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
        VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', '2026-10-11 00:00:00'),
               ('td_alert', 'b1', 'domain', 'x', 'x', 'alert', 't1', 'draft', '2026-10-11 00:00:00')`);
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({ "https://acme-sso-login.com/": raw() });

      const stats = await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      expect(stats).toMatchObject({ claimed: 1, captured: 1, blocked: 0, failed: 0, evidence_linked: 1, skipped: null });
      expect(fd.counts()).toEqual({ opened: 1, closed: 1 });

      const row = rows(`SELECT * FROM page_captures`)[0]!;
      const id = String(row["id"]);
      const prefix = `captures/2026/10/${id}`;
      expect(row).toMatchObject({
        status: "captured",
        attempts: 1,
        final_url: "https://acme-sso-login.com/signin",
        http_status: 200,
        page_title: "Sign in to Acme",
        desktop_key: `${prefix}/desktop.png`,
        mobile_key: `${prefix}/mobile.png`,
        html_key: `${prefix}/page.html`,
        desktop_sha256: await sha(PNG_D),
        mobile_sha256: await sha(PNG_M),
        anti_bot_wall: null,
        error: null,
        captured_at: d1Ts(NOW),
        expires_at: "2027-04-10 00:05:00",
      });
      expect(JSON.parse(String(row["form_action_hosts_json"]))).toEqual(["collector.evil-kit.net", "acme-sso-login.com"]);
      expect(JSON.parse(String(row["redirect_chain_json"]))).toHaveLength(2);

      // Objects: bytes hash to what D1 recorded; customMetadata carries threat_id.
      expect([...r2.store.keys()].sort()).toEqual([`${prefix}/desktop.png`, `${prefix}/meta.json`, `${prefix}/mobile.png`, `${prefix}/page.html`]);
      const html = r2.store.get(`${prefix}/page.html`)!;
      expect(await sha(html.bytes)).toBe(row["html_sha256"]);
      expect(html.contentType).toBe("application/octet-stream");
      expect(r2.store.get(`${prefix}/desktop.png`)!.custom).toMatchObject({ threat_id: "t1", capture_id: id, sha256: await sha(PNG_D) });
      const meta = JSON.parse(new TextDecoder().decode(r2.store.get(`${prefix}/meta.json`)!.bytes)) as Record<string, unknown>;
      expect(meta).toMatchObject({ capture_id: id, threat_id: "t1", target_url: "https://acme-sso-login.com/", status: "captured" });
      expect((meta["objects"] as Record<string, { sha256: string }>)["desktop"]!.sha256).toBe(await sha(PNG_D));

      // Evidence: only the threat-sourced takedown, API path not a public URL.
      expect(rows(`SELECT takedown_id, evidence_type, storage_key, storage_url FROM takedown_evidence`)).toEqual([
        { takedown_id: "td1", evidence_type: "screenshot", storage_key: `${prefix}/desktop.png`, storage_url: `/api/intel/captures/${id}/screenshot?variant=desktop` },
      ]);
      expect(rows(`SELECT id, screenshot_url FROM takedown_requests ORDER BY id`)).toEqual([
        { id: "td1", screenshot_url: `/api/intel/captures/${id}/screenshot?variant=desktop` },
        { id: "td_alert", screenshot_url: null },
      ]);
    });

    it("evidence linking is idempotent and never overwrites an existing screenshot_url", async () => {
      rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, screenshot_url)
        VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', NULL),
               ('td2', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', '/existing.png')`);
      const stored = { status: "captured" as const, desktopKey: null, mobileKey: "k/mobile.png", desktopSha: null, mobileSha: "m", htmlSha: "h", finalUrl: null, antiBotWall: null };
      expect(await linkCaptureEvidence(db, "pc_x", "t1", stored, NOW)).toBe(2);
      expect(await linkCaptureEvidence(db, "pc_x", "t1", stored, NOW)).toBe(0);
      expect(rows(`SELECT id, screenshot_url FROM takedown_requests ORDER BY id`)).toEqual([
        { id: "td1", screenshot_url: "/api/intel/captures/pc_x/screenshot?variant=mobile" },
        { id: "td2", screenshot_url: "/existing.png" },
      ]);
      expect(await linkCaptureEvidence(db, "pc_y", null, stored, NOW)).toBe(0);
    });

    it("records an anti-bot wall as blocked but still stores the screenshot", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({ "https://acme-sso-login.com/": raw({ title: "Just a moment...", formActions: [] }) });
      const stats = await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      expect(stats.blocked).toBe(1);
      const row = rows(`SELECT status, anti_bot_wall, desktop_key FROM page_captures`)[0]!;
      expect(row).toMatchObject({ status: "blocked", anti_bot_wall: "cf_challenge" });
      expect(row["desktop_key"]).toBeTruthy();
    });

    it("refuses private / loopback targets before the browser sees them (no retry)", async () => {
      await enqueueAutoCaptures(db, [
        { threatId: "t1", maliciousUrl: "https://private-kit.example-phish.com/" },
        { threatId: "t2", maliciousUrl: "http://127.0.0.1/admin" },
      ], NOW);
      const fd = fakeDriver({});
      const stats = await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      expect(fd.calls).toEqual([]);
      expect(stats.failed).toBe(2);
      for (const r of rows(`SELECT status, error, attempts FROM page_captures`)) {
        expect(r["status"]).toBe("failed");
        expect(String(r["error"])).toMatch(/^refused target/);
        expect(r["attempts"]).toBe(1);
      }
      expect(r2.store.size).toBe(0);
    });

    it("a redirect hop the guard refused with nothing rendered fails without retry", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({
        "https://acme-sso-login.com/": async (req) => {
          const v = await req.guard("http://private-hop.example-phish.com/");
          expect(v.ok).toBe(false);
          return raw({ desktopPng: null, mobilePng: null, blockedNavigation: "private-hop" });
        },
      });
      await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      expect(rows(`SELECT status, error FROM page_captures`)[0]).toMatchObject({ status: "failed" });
      expect(String(rows(`SELECT error FROM page_captures`)[0]!["error"])).toMatch(/refused navigation/);
    });

    it("transient errors re-queue until the attempt cap, then fail", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({ "https://acme-sso-login.com/": new Error("net::ERR_CONNECTION_RESET") });
      for (let i = 1; i <= CAPTURE_MAX_ATTEMPTS; i++) {
        await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
        const r = rows(`SELECT status, attempts FROM page_captures`)[0]!;
        expect(r["attempts"]).toBe(i);
        expect(r["status"]).toBe(i < CAPTURE_MAX_ATTEMPTS ? "queued" : "failed");
      }
      // Nothing left to claim — the driver is not even opened.
      await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      expect(fd.counts().opened).toBe(CAPTURE_MAX_ATTEMPTS);
    });

    it("a capture that never returns is cut off by the hard per-page timeout", async () => {
      vi.useFakeTimers();
      try {
        await enqueueAutoCaptures(db, [
          { threatId: "t1", maliciousUrl: "https://hang.example-phish.com/" },
          { threatId: "t2", maliciousUrl: "https://next.example-phish.com/" },
        ], new Date(NOW.getTime() - 60_000));
        rawDb.exec(`UPDATE page_captures SET queued_at = '2026-10-12 00:03:00' WHERE threat_id = 't2'`);
        const order: string[] = [];
        const fd = fakeDriver({
          "https://hang.example-phish.com/": () => new Promise<RawCapture>(() => undefined),
          "https://next.example-phish.com/": async () => { order.push(`capture:next closed=${fd.pagesClosedOnAbort.length}`); return raw(); },
        });
        const p = runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
        await vi.advanceTimersByTimeAsync(25_000);
        const stats = await p;
        expect(stats.requeued).toBe(1);
        expect(stats.captured).toBe(1);
        // The hung page was closed (abort) BEFORE the next capture started.
        expect(fd.pagesClosedOnAbort).toEqual(["https://hang.example-phish.com/"]);
        expect(order).toEqual(["capture:next closed=1"]);
        expect(String(rows(`SELECT error FROM page_captures WHERE threat_id = 't1'`)[0]!["error"])).toMatch(/timed out after 20000ms/);
      } finally {
        vi.useRealTimers();
      }
    });

    it("releases claimed rows without spending an attempt when the browser session can't open", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousDomain: "acme-okta.com" }], NOW);
      const fd = fakeDriver({}, { openFails: true });
      await expect(runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost })).rejects.toThrow(/browser session unavailable/);
      expect(rows(`SELECT status, attempts, claimed_at FROM page_captures`)[0]).toEqual({ status: "queued", attempts: 0, claimed_at: null });
    });

    it("releases the rest of the batch when the run budget is spent", async () => {
      await enqueueAutoCaptures(db, [1, 2, 3].map((i) => ({ threatId: `t${i}`, maliciousUrl: `https://kit${i}.example-phish.com/` })), NOW);
      let t = NOW.getTime();
      const fd = fakeDriver({});
      const stats = await runPageCapture(env, {
        driver: fd.driver,
        resolve: resolveHost,
        // Each clock read after the first jumps past the budget.
        now: () => { const d = new Date(t); t += CAPTURE_RUN_BUDGET_MS; return d; },
      });
      expect(fd.calls).toHaveLength(0);
      expect(stats.released).toBe(3);
      expect(rows(`SELECT DISTINCT status, attempts FROM page_captures`)).toEqual([{ status: "queued", attempts: 0 }]);
    });

    it("caps stored HTML at 2 MB", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({ "https://acme-sso-login.com/": raw({ html: "a".repeat(CAPTURE_HTML_MAX_BYTES + 10) }) });
      await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      expect(rows(`SELECT html_bytes FROM page_captures`)[0]!["html_bytes"]).toBe(CAPTURE_HTML_MAX_BYTES);
    });

    it("the agent emits a telemetry agent_events row (target_agent NULL) and no-ops cleanly without bindings", async () => {
      const events: unknown[][] = [];
      const fakeDb = {
        prepare: (sql: string) => ({
          bind: (...args: unknown[]) => ({
            run: async () => { if (sql.includes("INSERT INTO agent_events")) events.push([sql, ...args]); return { meta: { changes: 1 } }; },
          }),
        }),
      };
      const res = await pageCaptureAgent.execute({
        env: { DB: fakeDb, CACHE: fakeKv() } as unknown as Env,
        runId: "run-1", agentName: "page_capture", input: {}, triggeredBy: "cron",
      });
      expect(res.itemsProcessed).toBe(0);
      expect(res.output["skipped"]).toBe("bindings_absent:BROWSER,PHISH_CAPTURES");
      expect(events).toHaveLength(1);
      const [sql, , payload] = events[0] as [string, string, string];
      expect(sql).toMatch(/'pages_captured', 'page_capture', NULL/);
      expect(JSON.parse(payload)).toMatchObject({ run_id: "run-1", skipped: "bindings_absent:BROWSER,PHISH_CAPTURES" });
    });
  });


  // ─── Review fixes (M1–M3, A1–A5, lows) ────────────────────────────
  describe("review fixes", () => {
    it("M1: an unresolvable target is transient (re-queued, attempt spent); a private one is refused", async () => {
      await enqueueAutoCaptures(db, [
        { threatId: "t1", maliciousUrl: "https://nxdomain.example-phish.com/" },
        { threatId: "t2", maliciousUrl: "https://private-kit.example-phish.com/" },
      ], NOW);
      const resolveNx = async (h: string): Promise<string[]> => (h.startsWith("nxdomain") ? [] : resolveHost(h));
      const fd = fakeDriver({});
      const stats = await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveNx });
      expect(stats).toMatchObject({ requeued: 1, failed: 1 });
      expect(rows(`SELECT threat_id, status, attempts FROM page_captures ORDER BY threat_id`)).toEqual([
        { threat_id: "t1", status: "queued", attempts: 1 },
        { threat_id: "t2", status: "failed", attempts: 1 },
      ]);
      expect(String(rows(`SELECT error FROM page_captures WHERE threat_id = 't1'`)[0]!["error"])).toMatch(/unresolvable/);
    });

    it("guard memoizes per host within a run — negative (unresolvable) too; a new run re-resolves", async () => {
      let calls = 0;
      const flaky = async (): Promise<string[]> => (++calls === 1 ? [] : [PUBLIC_IP]);
      const guard = makeNavigationGuard(flaky);
      expect(await guard("https://flaky.example-phish.com/")).toMatchObject({ ok: false, retryable: true });
      // Same run: the miss is cached — no DoH lookup per request.
      expect(await guard("https://flaky.example-phish.com/a")).toMatchObject({ ok: false, retryable: true });
      expect(calls).toBe(1);
      // Next run (fresh guard): still retryable, re-resolved.
      const next = makeNavigationGuard(flaky);
      expect(await next("https://flaky.example-phish.com/b")).toEqual({ ok: true });
      expect(await next("https://flaky.example-phish.com/c")).toEqual({ ok: true });
      expect(calls).toBe(2);
      expect(await guard("http://127.0.0.1/")).toMatchObject({ ok: false, retryable: false });
      expect(await guard("file:///etc/passwd")).toMatchObject({ ok: false, retryable: false });
    });

    it("M1: a main-frame hop refused for a DNS miss is retryable, not a refusal", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({ "https://acme-sso-login.com/": raw({ desktopPng: null, mobilePng: null, blockedNavigation: "hop", blockedRetryable: true }) });
      await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      expect(rows(`SELECT status, attempts FROM page_captures`)[0]).toEqual({ status: "queued", attempts: 1 });
    });

    it("M2: non-cron dispatch (internal /run, FC recovery) captures ONE page; the cron runs a batch; session always closed", async () => {
      await enqueueAutoCaptures(db, [1, 2, 3].map((i) => ({ threatId: `t${i}`, maliciousUrl: `https://kit${i}.example-phish.com/` })), NOW);
      const fd = fakeDriver({});
      mockDriver = fd.driver;
      // The agent uses the real DoH resolver — answer it with a public A record.
      vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(
        String(url).includes("type=A&") || String(url).endsWith("type=A")
          ? { Status: 0, Answer: [{ type: 1, data: PUBLIC_IP }] }
          : { Status: 0, Answer: [] },
      )));
      try {
        // The agent reads the wall clock; pin it to NOW so the enqueued rows
        // (stamped NOW) are not expired out of the claim window as real time passes.
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(NOW);
        const ctxBase = { env, runId: "r", agentName: "page_capture", triggeredBy: "api" };
        // agent_events isn't in the derived schema — swallow just that insert.
        const res1 = await pageCaptureAgent.execute({ ...ctxBase, env: { ...env, DB: withEventsSwallowed(env.DB) } as Env, input: { trigger: "manual" } });
        expect(res1.output["claimed"]).toBe(1);
        expect(fd.calls).toHaveLength(1);
        const res2 = await pageCaptureAgent.execute({ ...ctxBase, env: { ...env, DB: withEventsSwallowed(env.DB) } as Env, input: { scheduledTime: "2026-10-12T01:10:00.000Z" } });
        expect(res2.output["claimed"]).toBe(2);
        expect(fd.counts()).toEqual({ opened: 2, closed: 2 });
      } finally {
        mockDriver = null;
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it("M2: the browser session is closed even when a capture path throws unexpectedly", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({});
      const brokenDb = Object.assign(Object.create(db) as D1Database, {
        prepare: (sql: string) => {
          if (sql.includes("SET status = ?, error = ?")) throw new Error("D1 down");
          return db.prepare(sql);
        },
      });
      const fd2 = fakeDriver({ "https://acme-sso-login.com/": new Error("boom") });
      await expect(runPageCapture({ ...env, DB: brokenDb } as Env, { driver: fd2.driver, now: () => NOW, resolve: resolveHost })).rejects.toThrow(/D1 down/);
      expect(fd2.counts()).toEqual({ opened: 1, closed: 1 });
      expect(fd.counts().opened).toBe(0);
    });

    it("M3: auto-enqueue dedups by normalized target — CertStream duplicates collapse, 7-day window", async () => {
      expect(captureTargetKey("https://WWW.Acme-Okta.com:443/Login/?email=v@x.com#f")).toBe("acme-okta.com/Login");
      expect(captureTargetKey("https://acme-okta.com/")).toBe("acme-okta.com/");
      // Same page under three threat ids in one call (CT logs) → one row.
      expect(await enqueueAutoCaptures(db, [
        { threatId: "cs_a", maliciousUrl: "https://acme-okta.com" },
        { threatId: "cs_b", maliciousUrl: "https://acme-okta.com/" },
        { threatId: "cs_c", maliciousDomain: "ACME-OKTA.com" },
      ], NOW)).toBe(1);
      // Separate call (next flush), query-string variant → still deduped.
      expect(await enqueueAutoCaptures(db, [{ threatId: "cs_d", maliciousUrl: "https://acme-okta.com/?u=victim" }], NOW)).toBe(0);
      // Outside the window it is captured again.
      const later = new Date(NOW.getTime() + (CAPTURE_TARGET_DEDUP_DAYS + 1) * 86_400_000);
      expect(await enqueueAutoCaptures(db, [{ threatId: "cs_e", maliciousUrl: "https://acme-okta.com/" }], later)).toBe(1);
      // Manual capture ignores the target window (explicit request).
      expect(await enqueueManualCapture(db, "cs_f", "https://acme-okta.com/", "u1", later)).toMatch(/^pc_/);
      // The ingest-path statement is index-served on both probes.
      const sql = log.filter((l) => l.sql.includes("INSERT OR IGNORE INTO page_captures") && l.sql.includes("target_key = ?"))[0]!.sql;
      const plan = rawDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("id", "t", "u", "k", "a", "b", "t", "k", "c")
        .map((x) => String((x as { detail: string }).detail)).join(" | ");
      expect(plan).toMatch(/idx_page_captures_target_created/);
      expect(plan).toMatch(/idx_page_captures_threat_created|idx_page_captures_one_open/);
      expect(plan).not.toMatch(/SCAN page_captures/);
    });

    it("re-review 1: a capture's evidence reaches takedowns of threats the target dedup skipped", async () => {
      // Two threats, same page: only cs_a is enqueued, cs_b is recorded as an alias.
      expect(await enqueueAutoCaptures(db, [
        { threatId: "cs_a", maliciousUrl: "https://acme-sso-login.com/" },
      ], NOW)).toBe(1);
      expect(await enqueueAutoCaptures(db, [
        { threatId: "cs_b", maliciousUrl: "https://acme-sso-login.com/?u=victim" },
      ], NOW)).toBe(0);
      expect(rows(`SELECT threat_id FROM page_capture_targets ORDER BY threat_id`)).toEqual([{ threat_id: "cs_a" }, { threat_id: "cs_b" }]);
      rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status)
        VALUES ('td_a', 'b1', 'domain', 'x', 'x', 'threat', 'cs_a', 'draft'),
               ('td_b', 'b1', 'domain', 'x', 'x', 'threat', 'cs_b', 'draft'),
               ('td_z', 'b1', 'domain', 'x', 'x', 'threat', 'unrelated', 'draft')`);
      const stats = await runPageCapture(env, { driver: fakeDriver({}).driver, now: () => NOW, resolve: resolveHost });
      expect(stats.evidence_linked).toBe(2);
      expect(rows(`SELECT takedown_id FROM takedown_evidence ORDER BY takedown_id`)).toEqual([{ takedown_id: "td_a" }, { takedown_id: "td_b" }]);
      const urls = rows(`SELECT id, screenshot_url FROM takedown_requests ORDER BY id`);
      expect(urls[0]!["screenshot_url"]).toMatch(/^\/api\/intel\/captures\//);
      expect(urls[1]!["screenshot_url"]).toBe(urls[0]!["screenshot_url"]);
      expect(urls[2]!["screenshot_url"]).toBeNull();
      // The alias lookup is a PK range, not a scan.
      const plan = rawDb.prepare(`EXPLAIN QUERY PLAN SELECT threat_id FROM page_capture_targets WHERE target_key = ? LIMIT 200`).all("k")
        .map((x) => String((x as { detail: string }).detail)).join(" | ");
      expect(plan).toMatch(/SEARCH page_capture_targets USING (COVERING )?INDEX sqlite_autoindex_page_capture_targets_1 \(target_key=\?\)/);
    });

    it("re-review 2: expiry tombstones the capture's takedown_evidence rows and purges old aliases", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status)
        VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft')`);
      rawDb.exec(`INSERT INTO takedown_evidence (id, takedown_id, evidence_type, title, storage_url, metadata_json)
        VALUES ('tde_pc_other_td1', 'td1', 'screenshot', 'other', '/keep', '{"final_url":"https://keep"}')`);
      await runPageCapture(env, { driver: fakeDriver({}).driver, now: () => NOW, resolve: resolveHost });
      const id = String(rows(`SELECT id FROM page_captures`)[0]!["id"]);
      expect(String(rows(`SELECT metadata_json FROM takedown_evidence WHERE id = ?`, `tde_${id}_td1`)[0]!["metadata_json"])).toMatch(/final_url/);

      await sweepExpiredCaptures(db, r2.bucket, new Date(NOW.getTime() + 181 * 86_400_000));
      expect(rows(`SELECT storage_key, storage_url, metadata_json FROM takedown_evidence WHERE id = ?`, `tde_${id}_td1`)[0]).toEqual({
        storage_key: null, storage_url: null, metadata_json: '{"expired":true}',
      });
      // Another capture's evidence row is untouched.
      expect(rows(`SELECT storage_url FROM takedown_evidence WHERE id = 'tde_pc_other_td1'`)[0]!["storage_url"]).toBe("/keep");
      expect(rows(`SELECT COUNT(*) AS n FROM page_capture_targets`)[0]!["n"]).toBe(0);
    });

    it("re-review 3: per-page unique-host cap fails closed and is noted on the capture row", async () => {
      const budget = makePageHostBudget(3);
      expect(["a.com", "b.com", "c.com"].map((h) => budget.admit(h))).toEqual([true, true, true]);
      expect(budget.admit("B.com")).toBe(true); // already admitted
      expect(budget.admit("d.com")).toBe(false);
      expect(budget.capped).toBe(true);
      expect(budget.hosts).toBe(3);
      expect(makePageHostBudget().admit("x.com")).toBe(true);
      expect(CAPTURE_MAX_HOSTS_PER_PAGE).toBe(40);

      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      await runPageCapture(env, { driver: fakeDriver({ "https://acme-sso-login.com/": raw({ hostCapHit: true }) }).driver, now: () => NOW, resolve: resolveHost });
      expect(rows(`SELECT status, error FROM page_captures`)[0]).toEqual({ status: "captured", error: HOST_CAP_NOTE });

      const src = readFileSync(resolve(__dirname, "..", "src", "lib", "page-capture-browser.ts"), "utf8");
      expect(src).toMatch(/ctx\.budget\.admit\(host\)/);
    });

    it("HIGH: expiry clears screenshot_url on ALIAS-linked takedowns too, but only when it points at that capture", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "cs_a", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      await enqueueAutoCaptures(db, [{ threatId: "cs_b", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status)
        VALUES ('td_a', 'b1', 'domain', 'x', 'x', 'threat', 'cs_a', 'draft'),
               ('td_b', 'b1', 'domain', 'x', 'x', 'threat', 'cs_b', 'draft')`);
      await runPageCapture(env, { driver: fakeDriver({}).driver, now: () => NOW, resolve: resolveHost });
      expect(rows(`SELECT COUNT(*) AS n FROM takedown_requests WHERE screenshot_url IS NOT NULL`)[0]!["n"]).toBe(2);
      // An operator re-pointed td_b at another image afterwards — must survive.
      rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status)
        VALUES ('td_c', 'b1', 'domain', 'x', 'x', 'threat', 'cs_b', 'draft')`);
      const id = String(rows(`SELECT id FROM page_captures`)[0]!["id"]);
      rawDb.prepare(`INSERT INTO takedown_evidence (id, takedown_id, evidence_type, title) VALUES (?, 'td_c', 'screenshot', 't')`).run(`tde_${id}_td_c`);
      rawDb.exec(`UPDATE takedown_requests SET screenshot_url = '/operator.png' WHERE id = 'td_c'`);
      // Aliases purged first (14d) — the unlink must not depend on them.
      rawDb.exec(`DELETE FROM page_capture_targets`);

      await sweepExpiredCaptures(db, r2.bucket, new Date(NOW.getTime() + 181 * 86_400_000));
      expect(rows(`SELECT id, screenshot_url FROM takedown_requests ORDER BY id`)).toEqual([
        { id: "td_a", screenshot_url: null },
        { id: "td_b", screenshot_url: null },
        { id: "td_c", screenshot_url: "/operator.png" },
      ]);
      const plan = rawDb.prepare(`EXPLAIN QUERY PLAN SELECT id FROM takedown_requests WHERE id IN (SELECT takedown_id FROM takedown_evidence WHERE id > ? AND id < ?)`)
        .all("a", "b").map((x) => String((x as { detail: string }).detail)).join(" | ");
      expect(plan).not.toMatch(/SCAN (takedown_requests|takedown_evidence)\b/);
    });

    it("MEDIUM: catch-up links takedowns drafted AFTER the capture and threats deduped onto a captured target", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "cs_a", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      await runPageCapture(env, { driver: fakeDriver({}).driver, now: () => NOW, resolve: resolveHost });
      const id = String(rows(`SELECT id FROM page_captures`)[0]!["id"]);
      // Later: a new threat for the same page (deduped → alias only), and
      // Sparrow drafts takedowns for both threats plus an unrelated one.
      const later = new Date(NOW.getTime() + 3_600_000);
      expect(await enqueueAutoCaptures(db, [{ threatId: "cs_late", maliciousUrl: "https://acme-sso-login.com/x/.." }], later)).toBe(0);
      rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
        VALUES ('td_direct', 'b1', 'domain', 'x', 'x', 'threat', 'cs_a', 'draft', '2026-10-12 01:00:00'),
               ('td_alias', 'b1', 'domain', 'x', 'x', 'threat', 'cs_late', 'draft', '2026-10-12 01:01:00'),
               ('td_none', 'b1', 'domain', 'x', 'x', 'threat', 'no_capture', 'draft', '2026-10-12 01:02:00'),
               ('td_old', 'b1', 'domain', 'x', 'x', 'threat', 'cs_a', 'draft', '2026-09-01 00:00:00')`);

      const r = await catchUpCaptureEvidence(env, later);
      expect(r).toMatchObject({ scanned: 3, linked: 2, wrapped: true });
      const path = `/api/intel/captures/${id}/screenshot?variant=desktop`;
      expect(rows(`SELECT id, screenshot_url FROM takedown_requests ORDER BY id`)).toEqual([
        { id: "td_alias", screenshot_url: path },
        { id: "td_direct", screenshot_url: path },
        { id: "td_none", screenshot_url: null },
        { id: "td_old", screenshot_url: null }, // outside the 14-day window
      ]);
      expect(rows(`SELECT id FROM takedown_evidence ORDER BY id`)).toEqual([{ id: `tde_${id}_td_alias` }, { id: `tde_${id}_td_direct` }]);
      // Idempotent: a second pass links nothing new.
      expect((await catchUpCaptureEvidence(env, later)).linked).toBe(0);
      // Expired captures are never linked.
      rawDb.exec(`UPDATE takedown_requests SET screenshot_url = NULL; UPDATE page_captures SET status = 'expired'`);
      expect((await catchUpCaptureEvidence(env, later)).linked).toBe(0);
    });

    it("MEDIUM: catch-up keyset-walks with a KV cursor, wraps, and runs inside each run without blocking claims", async () => {
      const ins = rawDb.prepare(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
        VALUES (?, 'b1', 'domain', 'x', 'x', 'threat', 'nothing', 'draft', ?)`);
      for (let i = 0; i < CATCHUP_SCAN + 5; i++) ins.run(`td_${String(i).padStart(4, "0")}`, d1Ts(new Date(NOW.getTime() - i * 60_000)));
      const first = await catchUpCaptureEvidence(env, NOW);
      expect(first).toMatchObject({ scanned: CATCHUP_SCAN, wrapped: false });
      expect(await env.CACHE.get(CATCHUP_CURSOR_KEY)).toMatch(/\|td_0199$/);
      const second = await catchUpCaptureEvidence(env, NOW);
      expect(second).toMatchObject({ scanned: 5, wrapped: true });
      expect(await env.CACHE.get(CATCHUP_CURSOR_KEY)).toBeNull();

      // Indexed: the walk is a range on the partial catch-up index; both
      // capture probes are index searches.
      const plan = rawDb.prepare(`EXPLAIN QUERY PLAN ${CATCHUP_SQL}`).all("2026-09-28 00:00:00", "~", "~", "~", CATCHUP_SCAN)
        .map((x) => String((x as { detail: string }).detail)).join(" | ");
      expect(plan).toMatch(/SEARCH tr USING INDEX idx_takedown_requests_catchup \(created_at>\?\)/);
      expect(plan).toMatch(/SEARCH pc USING INDEX idx_page_captures_threat_created \(threat_id=\?\)/);
      expect(plan).toMatch(/SEARCH pt USING INDEX idx_page_capture_targets_threat \(threat_id=\?\)/);
      expect(plan).toMatch(/SEARCH pc USING INDEX idx_page_captures_target_created \(target_key=\?\)/);
      expect(plan).not.toMatch(/SCAN (tr|pc|pt)\b/);

      // A failing catch-up never blocks claims.
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const broken = Object.assign(Object.create(db) as D1Database, {
        prepare: (sql: string) => { if (sql === CATCHUP_SQL) throw new Error("catch-up down"); return db.prepare(sql); },
        batch: (st: D1PreparedStatement[]) => db.batch(st),
      });
      const stats = await runPageCapture({ ...env, DB: broken } as Env, { driver: fakeDriver({}).driver, now: () => NOW, resolve: resolveHost });
      expect(stats.catchup_error).toMatch(/catch-up down/);
      expect(stats.captured).toBe(1);
    });

    it("A1: only an exact `sandbox` CSP is kept", () => {
      expect(isSandboxPolicy("sandbox")).toBe(true);
      expect(isSandboxPolicy("  SandBox ; ")).toBe(true);
      expect(isSandboxPolicy("sandbox allow-scripts")).toBe(false);
      expect(isSandboxPolicy("sandbox; default-src *")).toBe(false);
      expect(isSandboxPolicy(null)).toBe(false);
      const loose = applySecurityHeaders(new Response("x", { headers: { "Content-Security-Policy": "sandbox allow-scripts allow-same-origin" } }), "/api/x");
      expect(loose.headers.get("Content-Security-Policy")).toMatch(/default-src 'self'/);
    });

    it("A2: the guard checks resolved IPs for any http(s) URL (sub-resources use the same guard)", async () => {
      const guard = makeNavigationGuard(async (h) => (h === "cdn.example-phish.com" ? ["169.254.169.254"] : [PUBLIC_IP]));
      expect(await guard("https://cdn.example-phish.com/logo.png")).toMatchObject({ ok: false, retryable: false });
      expect(await guard("https://fonts.example.com/x.css")).toEqual({ ok: true });
      const src = readFileSync(resolve(__dirname, "..", "src", "lib", "page-capture-browser.ts"), "utf8");
      // No static-only check left for sub-resources: every path goes through ctx.guard.
      expect(src).not.toMatch(/pageFetchHostStaticBlockReason/);
      expect(src.match(/await ctx\.guard\(url\)/g)).toHaveLength(2);
      expect(src).not.toMatch(/await page\.content\(/); // HTML is capped in-page (A3)
    });

    it("workers.dev: an attacker's Worker is capturable; our own account subdomain is refused (never retried)", async () => {
      const guard = makeNavigationGuard(async () => [PUBLIC_IP]);
      expect(await guard("https://gcash-login-web.workers.dev/")).toEqual({ ok: true });
      expect(await guard("https://x.y.workers.dev/login")).toEqual({ ok: true });
      expect(await guard("https://averrow-mcp.cleerox.workers.dev/")).toMatchObject({ ok: false, retryable: false });
      expect(await guard("https://cleerox.workers.dev/")).toMatchObject({ ok: false, retryable: false });
      expect(await guard("https://averrow.com/")).toMatchObject({ ok: false, retryable: false });
    });

    it("A4: the tenant takedown view never exposes screenshot_url (a staff capture path)", () => {
      const v = toTenantTakedownView({ id: "td1", screenshot_url: "/api/intel/captures/pc_x/screenshot?variant=desktop", staff_notes: "x", notes: "n" });
      expect(v).toEqual({ id: "td1", screenshot_url: null, notes: "n" });
    });

    it("A5 + lows: expiry nulls page metadata and clears takedown screenshot links to the expired capture", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status)
        VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft'),
               ('td_other', 'b1', 'domain', 'x', 'x', 'threat', 't9', 'draft')`);
      const fd = fakeDriver({});
      await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      rawDb.exec(`UPDATE takedown_requests SET screenshot_url = '/manual.png' WHERE id = 'td_other'`);
      const id = String(rows(`SELECT id FROM page_captures`)[0]!["id"]);
      expect(rows(`SELECT screenshot_url FROM takedown_requests WHERE id = 'td1'`)[0]!["screenshot_url"]).toMatch(id);

      const afterExpiry = new Date(NOW.getTime() + 181 * 86_400_000);
      await sweepExpiredCaptures(db, r2.bucket, afterExpiry);
      expect(capRow(id)).toMatchObject({
        status: "expired", final_url: null, redirect_chain_json: null, page_title: null, form_action_hosts_json: null,
        desktop_key: null, html_key: null,
      });
      expect(capRow(id)["desktop_sha256"]).toBeTruthy();
      expect(rows(`SELECT id, screenshot_url FROM takedown_requests ORDER BY id`)).toEqual([
        { id: "td1", screenshot_url: null },
        { id: "td_other", screenshot_url: "/manual.png" },
      ]);
      expect(r2.store.size).toBe(0);
    });

    it("lows: meta.json SHA-256 is stored and matches the object", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      await runPageCapture(env, { driver: fakeDriver({}).driver, now: () => NOW, resolve: resolveHost });
      const row = rows(`SELECT id, meta_sha256 FROM page_captures`)[0]!;
      const meta = r2.store.get(`captures/2026/10/${String(row["id"])}/meta.json`)!;
      expect(row["meta_sha256"]).toBe(await sha(meta.bytes));
      expect(meta.custom?.["sha256"]).toBe(row["meta_sha256"]);
    });

    it("lows: storeCapture won't finalize a row the reaper took back (AND status='capturing')", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const [claimed] = await claimCaptures(db, 1, NOW);
      rawDb.exec(`UPDATE page_captures SET status = 'queued'`); // reaped meanwhile
      await expect(storeCapture({ DB: db, PHISH_CAPTURES: r2.bucket }, claimed!, raw(), NOW)).rejects.toThrow(/reaped/);
      expect(rows(`SELECT status, desktop_key FROM page_captures`)[0]).toEqual({ status: "queued", desktop_key: null });
    });

    it("lows: a reaper / sweep failure doesn't block claims", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const flakyDb = Object.assign(Object.create(db) as D1Database, {
        prepare: (sql: string) => db.prepare(sql),
        batch: async (stmts: D1PreparedStatement[]) => {
          if (stmts.length === 3) throw new Error("reaper batch failed");
          return db.batch(stmts);
        },
      });
      const stats = await runPageCapture({ ...env, DB: flakyDb } as Env, { driver: fakeDriver({}).driver, now: () => NOW, resolve: resolveHost });
      expect(stats.reap_error).toMatch(/reaper batch failed/);
      expect(stats.captured).toBe(1);
    });

    it("lows: the agent still emits its agent_events row when the run throws", async () => {
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      mockDriver = fakeDriver({}, { openFails: true }).driver;
      const events: string[] = [];
      try {
        // The agent reads the wall clock; pin it to NOW so the enqueued rows
        // (stamped NOW) are not expired out of the claim window as real time passes.
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(NOW);
        const dbEv = Object.assign(Object.create(db) as D1Database, {
          prepare: (sql: string) => (sql.includes("INSERT INTO agent_events")
            ? { bind: (...a: unknown[]) => ({ run: async () => { events.push(String(a[1])); return { meta: {} }; } }) } as unknown as D1PreparedStatement
            : db.prepare(sql)),
        });
        await expect(pageCaptureAgent.execute({ env: { ...env, DB: dbEv } as Env, runId: "r9", agentName: "page_capture", input: {}, triggeredBy: "api" }))
          .rejects.toThrow(/browser session unavailable/);
        expect(events).toHaveLength(1);
        expect(JSON.parse(events[0]!)).toMatchObject({ run_id: "r9", error: expect.stringMatching(/browser session unavailable/) });
      } finally {
        mockDriver = null;
        vi.useRealTimers();
      }
    });
  });

  // ─── Decoy redirects (scanner cloaking) ───────────────────────────
  describe("decoy redirects", () => {
    const TARGET = "https://acme-okta-verify.com/";
    const youtube = raw({
      finalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      redirectChain: [TARGET, "https://www.youtube.com/watch?v=dQw4w9WgXcQ"],
      title: "Rick Astley - Never Gonna Give You Up (Official Video) - YouTube",
      formActions: ["/results"],
      bodyText: "Rick Astley Never Gonna Give You Up",
    });
    const seedTakedown = (id: string, threatId: string, created = "2026-10-12 00:00:00"): void => {
      rawDb.prepare(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
        VALUES (?, 'b1', 'domain', 'x', 'x', 'threat', ?, 'draft', ?)`).run(id, threatId, created);
    };

    it("an off-site bounce to a known decoy is stored blocked/offsite_redirect and never linked as evidence", async () => {
      insertThreat("t1");
      seedTakedown("td1", "t1");
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: TARGET }], NOW);
      const stats = await runPageCapture(env, { driver: fakeDriver({ [TARGET]: youtube }).driver, now: () => NOW, resolve: resolveHost });
      expect(stats).toMatchObject({ claimed: 1, blocked: 1, captured: 0, evidence_linked: 0 });

      const row = rows(`SELECT * FROM page_captures`)[0]!;
      expect(row).toMatchObject({ status: "blocked", anti_bot_wall: OFFSITE_REDIRECT_WALL, final_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
      // The screenshot is still stored (staff can see what the kit served us).
      expect(row["desktop_key"]).toBeTruthy();
      const meta = JSON.parse(new TextDecoder().decode(r2.store.get(`captures/2026/10/${String(row["id"])}/meta.json`)!.bytes)) as Record<string, unknown>;
      expect(meta).toMatchObject({ anti_bot_wall: "offsite_redirect", status: "blocked", final_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });

      // Neither the success-time linker nor catch-up attaches the decoy.
      expect(rows(`SELECT * FROM takedown_evidence`)).toEqual([]);
      expect(rows(`SELECT screenshot_url FROM takedown_requests`)).toEqual([{ screenshot_url: null }]);
      expect((await catchUpCaptureEvidence(env, NOW)).linked).toBe(0);
      expect(rows(`SELECT * FROM takedown_evidence`)).toEqual([]);
      expect(await linkCaptureEvidence(db, String(row["id"]), "t1", {
        status: "blocked", desktopKey: "k/desktop.png", mobileKey: null, desktopSha: "d", mobileSha: null, htmlSha: null,
        finalUrl: "https://www.youtube.com/", antiBotWall: OFFSITE_REDIRECT_WALL,
      }, NOW)).toBe(0);
    });

    it("a redirect within the target's registrable domain (www / login subdomain) is captured and linked", async () => {
      insertThreat("t1");
      seedTakedown("td1", "t1");
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: TARGET }], NOW);
      const sub = raw({ finalUrl: "https://login.acme-okta-verify.com/signin", redirectChain: [TARGET, "https://www.acme-okta-verify.com/", "https://login.acme-okta-verify.com/signin"] });
      const stats = await runPageCapture(env, { driver: fakeDriver({ [TARGET]: sub }).driver, now: () => NOW, resolve: resolveHost });
      expect(stats).toMatchObject({ captured: 1, blocked: 0, evidence_linked: 1 });
      expect(rows(`SELECT status, anti_bot_wall FROM page_captures`)).toEqual([{ status: "captured", anti_bot_wall: null }]);
    });

    it("an off-site redirect to a NON-decoy domain (shortener → kit) is captured: that page is the evidence", async () => {
      const SHORT = "https://bit.ly/3xAcme";
      insertThreat("t1");
      seedTakedown("td1", "t1");
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: SHORT }], NOW);
      const kit = raw({ finalUrl: "https://acme-sso-login.com/signin", redirectChain: [SHORT, "https://acme-sso-login.com/signin"] });
      const stats = await runPageCapture(env, { driver: fakeDriver({ [SHORT]: kit }).driver, now: () => NOW, resolve: resolveHost });
      expect(stats).toMatchObject({ captured: 1, evidence_linked: 1 });
      expect(rows(`SELECT status, anti_bot_wall FROM page_captures`)).toEqual([{ status: "captured", anti_bot_wall: null }]);
    });

    it("catch-up skips a newer decoy capture and falls back to an older real one (direct and alias), plan unchanged", async () => {
      const seedCap = (id: string, threatId: string, key: string, wall: string | null, created: string): void => {
        rawDb.prepare(
          `INSERT INTO page_captures (id, threat_id, target_url, target_key, status, desktop_key, desktop_sha256, anti_bot_wall, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'd', ?, ?)`,
        ).run(id, threatId, `https://${key}`, key, wall ? "blocked" : "captured", `captures/2026/10/${id}/desktop.png`, wall, created);
      };
      // Direct: t1's newest capture is the decoy; an older one is the kit.
      seedCap("pc_good", "t1", "acme-okta-verify.com/", null, "2026-10-11 00:00:00");
      seedCap("pc_decoy", "t1", "acme-okta-verify.com/", OFFSITE_REDIRECT_WALL, "2026-10-11 12:00:00");
      // Alias: t2 was deduped onto a target whose only good capture is older than its decoy.
      seedCap("pc_alias_good", "t3", "kit.example.net/", null, "2026-10-10 00:00:00");
      seedCap("pc_alias_decoy", "t3", "kit.example.net/", OFFSITE_REDIRECT_WALL, "2026-10-11 06:00:00");
      rawDb.exec(`INSERT INTO page_capture_targets (target_key, threat_id, created_at) VALUES ('kit.example.net/', 't2', '2026-10-11 07:00:00')`);
      // Only-decoy threat: nothing to link.
      seedCap("pc_only_decoy", "t4", "decoy-only.example/", OFFSITE_REDIRECT_WALL, "2026-10-11 00:00:00");
      seedTakedown("td1", "t1");
      seedTakedown("td2", "t2");
      seedTakedown("td4", "t4");

      const r = await catchUpCaptureEvidence(env, NOW);
      expect(r).toMatchObject({ scanned: 3, linked: 2 });
      expect(rows(`SELECT id, screenshot_url FROM takedown_requests ORDER BY id`)).toEqual([
        { id: "td1", screenshot_url: "/api/intel/captures/pc_good/screenshot?variant=desktop" },
        { id: "td2", screenshot_url: "/api/intel/captures/pc_alias_good/screenshot?variant=desktop" },
        { id: "td4", screenshot_url: null },
      ]);
      expect(rows(`SELECT id FROM takedown_evidence ORDER BY id`)).toEqual([{ id: "tde_pc_alias_good_td2" }, { id: "tde_pc_good_td1" }]);

      const plan = rawDb.prepare(`EXPLAIN QUERY PLAN ${CATCHUP_SQL}`).all("2026-09-28 00:00:00", "~", "~", "~", CATCHUP_SCAN)
        .map((x) => String((x as { detail: string }).detail)).join(" | ");
      expect(plan).toMatch(/SEARCH pc USING INDEX idx_page_captures_threat_created \(threat_id=\?\)/);
      expect(plan).toMatch(/SEARCH pc USING INDEX idx_page_captures_target_created \(target_key=\?\)/);
      expect(plan).not.toMatch(/SCAN (tr|pc|pt)\b/);
    });
  });

  // ─── Retention sweep ──────────────────────────────────────────────
  describe("kit matching (IOK, context only)", () => {
    const KIT_HTML = "<html><head><title>123 Reg</title></head><body><form action=\"https://www.123-reg.co.uk/order/basket/add\">" +
      "<input type=\"hidden\" name=\"X-CSRF-Token\" value=\"63c2690a6e94180ff183110c4cd9ff7719014722\"></form></body></html>";

    it("evaluates the vendored rules after a successful capture and records matches + the ruleset stamp", async () => {
      insertThreat("t1");
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({ "https://acme-sso-login.com/": raw({ html: KIT_HTML, title: "123 Reg" }) });
      createAlertSpy.mockClear();

      const stats = await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      expect(stats).toMatchObject({ captured: 1, kit_evaluated: 1, kit_matches: 1, kit_errors: 0, kit_budget_exhausted: 0 });
      const id = String(rows(`SELECT id FROM page_captures`)[0]!["id"]);
      const { IOK_RULESET } = await import("../src/lib/iok-ruleset");
      expect(rows(`SELECT capture_id, rule_id, rule_title, rule_tags_json, approx_fields_json, ruleset_commit, matched_at FROM page_capture_kit_matches`)).toEqual([
        { capture_id: id, rule_id: "123-reg-63c26", rule_title: "123 Reg Phishing kit 63c26", rule_tags_json: JSON.stringify(["kit", "target.123_reg"]),
          approx_fields_json: JSON.stringify(["html"]), ruleset_commit: IOK_RULESET.source.commit, matched_at: d1Ts(NOW) },
      ]);
      expect(capRow(id)).toMatchObject({ status: "captured", kit_ruleset_commit: IOK_RULESET.source.commit, kit_evaluated_at: d1Ts(NOW), kit_eval_status: "complete" });

      // Context only: no alert, no severity / triage write, no other table touched.
      expect(createAlertSpy).not.toHaveBeenCalled();
      const writes = log.filter((l) => /^\s*(INSERT|UPDATE|DELETE)/i.test(l.sql)).map((l) => l.sql);
      // The write's TARGET table (a page_captures INSERT may read threats in
      // a guard subquery — NO_AUTO_CAPTURE_FEEDS — which is not a write).
      expect(writes.some((w) => /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:alerts|threats)\b/i.test(w))).toBe(false);
      expect(log.every((l) => !l.error)).toBe(true);
    });

    it("subset_fields: stored per match; rows written before the column read as title / js / css only", async () => {
      const { loadKitMatches } = await import("../src/lib/iok-kit-matches");
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, status) VALUES ('pc_s', 't1', 'https://x.test/', 'captured')`);
      rawDb.exec(`INSERT INTO page_capture_kit_matches (capture_id, rule_id, rule_title, approx_fields_json, subset_fields_json, ruleset_commit) VALUES
        ('pc_s', 'new-row', 'N', '["cookies","html"]', '["cookies"]', 'c'),
        ('pc_s', 'old-row', 'O', '["html","title","js"]', NULL, 'c')`);
      const got = (await loadKitMatches(db, ["pc_s"])).get("pc_s")!;
      expect(got.map((m) => [m.rule_id, m.approximate_fields, m.subset_fields])).toEqual([
        ["new-row", ["cookies", "html"], ["cookies"]],
        ["old-row", ["html", "title", "js"], ["title", "js"]],
      ]);
    });

    it("re-evaluating under a refreshed ruleset replaces the capture's rows (stale matches removed)", async () => {
      const { recordKitMatches } = await import("../src/lib/iok-kit-matches");
      const { IOK_RULESET } = await import("../src/lib/iok-ruleset");
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, status) VALUES ('pc_r', 't1', 'https://x.test/', 'captured'), ('pc_o', 't2', 'https://y.test/', 'captured')`);
      rawDb.exec(`INSERT INTO page_capture_kit_matches (capture_id, rule_id, rule_title, ruleset_commit) VALUES
        ('pc_r', 'rule-removed-upstream', 'Gone', 'oldcommit'), ('pc_o', 'other-capture-rule', 'Keep', 'oldcommit')`);
      const input = { html: KIT_HTML, title: null, finalUrl: "https://x.test/", targetUrl: "https://x.test/", redirectChain: [] };
      await recordKitMatches(db, "pc_r", input, IOK_RULESET, NOW);
      expect(rows(`SELECT capture_id, rule_id FROM page_capture_kit_matches ORDER BY capture_id, rule_id`)).toEqual([
        { capture_id: "pc_o", rule_id: "other-capture-rule" },
        { capture_id: "pc_r", rule_id: "123-reg-63c26" },
      ]);
    });

    it("clipped input and an exhausted budget are stamped as such, never as a clean check", async () => {
      const { recordKitMatches } = await import("../src/lib/iok-kit-matches");
      const { IOK_RULESET } = await import("../src/lib/iok-ruleset");
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, status) VALUES ('pc_big', 't1', 'https://x.test/', 'captured')`);
      const big = `<html>${"x".repeat(1_000_050)}</html>`;
      const res = await recordKitMatches(db, "pc_big", { html: big, title: null, finalUrl: "https://x.test/", targetUrl: null, redirectChain: [] }, IOK_RULESET, NOW);
      expect(res).toMatchObject({ status: "truncated", matched: 0 });
      expect(capRow("pc_big")).toMatchObject({ kit_eval_status: "truncated", kit_ruleset_commit: IOK_RULESET.source.commit });

      // Budget exhaustion: a ruleset far heavier than the work budget allows.
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, status) VALUES ('pc_part', 't1', 'https://x.test/', 'captured')`);
      const first = { id: "first", title: "First", tags: [], sel: { s: [[{ f: "dom" as const, op: "contains" as const, v: ["KIT"] }]] }, cond: { t: "ref" as const, n: "s" } };
      const heavy = Array.from({ length: 2000 }, (_, i) => ({ ...first, id: `h${i}`, sel: { s: [[{ f: "dom" as const, op: "contains" as const, v: [`nope${i}`] }]] } }));
      const part = await recordKitMatches(db, "pc_part",
        { html: `KIT${"y".repeat(999_000)}`, title: null, finalUrl: "https://x.test/", targetUrl: null, redirectChain: [] },
        { ...IOK_RULESET, rules: [first, ...heavy] }, NOW);
      expect(part.status).toBe("partial");
      expect(part.skipped).toBeGreaterThan(0);
      expect(capRow("pc_part")).toMatchObject({ kit_eval_status: "partial", kit_ruleset_commit: IOK_RULESET.source.commit });
      expect(rows(`SELECT rule_id FROM page_capture_kit_matches WHERE capture_id = 'pc_part'`)).toEqual([{ rule_id: "first" }]);
    });

    it("the expiry sweep deletes an expired capture's kit matches", async () => {
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, status, captured_at, expires_at, kit_ruleset_commit, kit_eval_status)
        VALUES ('pc_old', 't1', 'https://x.test/', 'captured', '2026-01-01 00:00:00', '2026-06-30 00:00:00', 'c1', 'complete'),
               ('pc_live', 't2', 'https://y.test/', 'captured', '2026-10-01 00:00:00', '2027-03-30 00:00:00', 'c1', 'complete')`);
      rawDb.exec(`INSERT INTO page_capture_kit_matches (capture_id, rule_id, rule_title, ruleset_commit) VALUES
        ('pc_old', 'r1', 'R1', 'c1'), ('pc_old', 'r2', 'R2', 'c1'), ('pc_live', 'r1', 'R1', 'c1')`);
      const res = await sweepExpiredCaptures(db, r2.bucket, NOW);
      expect(res.expired).toBe(1);
      expect(rows(`SELECT capture_id, rule_id FROM page_capture_kit_matches`)).toEqual([{ capture_id: "pc_live", rule_id: "r1" }]);
      expect(capRow("pc_old")).toMatchObject({ status: "expired", kit_ruleset_commit: "c1" });
    });

    it("re-evaluating the same capture upserts (no duplicate rows)", async () => {
      const { recordKitMatches } = await import("../src/lib/iok-kit-matches");
      const { IOK_RULESET } = await import("../src/lib/iok-ruleset");
      rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, status) VALUES ('pc_r', 't1', 'https://x.test/', 'captured')`);
      const input = { html: KIT_HTML, title: null, finalUrl: "https://x.test/", targetUrl: "https://x.test/", redirectChain: [] };
      expect((await recordKitMatches(db, "pc_r", input, IOK_RULESET, NOW)).matched).toBe(1);
      expect((await recordKitMatches(db, "pc_r", input, IOK_RULESET, new Date(NOW.getTime() + 60_000))).matched).toBe(1);
      expect(rows(`SELECT COUNT(*) AS n FROM page_capture_kit_matches WHERE capture_id = 'pc_r'`)[0]!["n"]).toBe(1);
      expect(rows(`SELECT matched_at FROM page_capture_kit_matches`)[0]!["matched_at"]).toBe(d1Ts(new Date(NOW.getTime() + 60_000)));
    });

    it("a clean page is stamped evaluated with no match rows", async () => {
      insertThreat("t1");
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({ "https://acme-sso-login.com/": raw() });
      const stats = await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      expect(stats).toMatchObject({ captured: 1, kit_evaluated: 1, kit_matches: 0 });
      expect(rows(`SELECT COUNT(*) AS n FROM page_capture_kit_matches`)[0]!["n"]).toBe(0);
      expect(capRow(String(rows(`SELECT id FROM page_captures`)[0]!["id"]))["kit_ruleset_commit"]).toMatch(/^[0-9a-f]{40}$/);
    });

    it("skips off-site decoy captures (the HTML is the decoy's, not the kit's)", async () => {
      insertThreat("t1");
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({ "https://acme-sso-login.com/": raw({ html: KIT_HTML, finalUrl: "https://www.youtube.com/watch?v=x" }) });
      const stats = await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      expect(stats).toMatchObject({ blocked: 1, kit_evaluated: 0, kit_matches: 0 });
      expect(rows(`SELECT COUNT(*) AS n FROM page_capture_kit_matches`)[0]!["n"]).toBe(0);
      expect(capRow(String(rows(`SELECT id FROM page_captures`)[0]!["id"]))["kit_ruleset_commit"]).toBeNull();
    });

    it("a matching failure never fails the capture", async () => {
      rawDb.exec(`DROP TABLE page_capture_kit_matches`);
      insertThreat("t1");
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({ "https://acme-sso-login.com/": raw({ html: KIT_HTML }) });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const stats = await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      warn.mockRestore();
      expect(stats).toMatchObject({ captured: 1, failed: 0, kit_errors: 1, kit_evaluated: 0 });
      expect(capRow(String(rows(`SELECT id FROM page_captures`)[0]!["id"]))["status"]).toBe("captured");
    });
  });

  // ─── Network evidence (migration 0335) ────────────────────────────
  describe("network evidence", () => {
    const SERVED = "<html><title>Sign in</title><form action=\"/post.php\"></form></html>";
    async function evidence(over: { headers?: Record<string, string>; body?: string; cookies?: Array<Record<string, unknown>> } = {}) {
      const c = new NetworkCollector();
      c.noteRequest("GET", "https://acme-sso-login.com/signin", "document");
      c.noteRequest("POST", "https://acme-sso-login.com/gate.php", "xhr");
      return c.finish(
        {
          url: () => "https://acme-sso-login.com/signin", status: () => 200,
          // Content-Length present, no Content-Encoding: the only case where the size is known without CDP events.
          headers: () => over.headers ?? { "content-type": "text/html", "x-powered-by": "PHP/8.1", "content-length": String(new TextEncoder().encode(over.body ?? SERVED).byteLength) },
          buffer: async () => new TextEncoder().encode(over.body ?? SERVED),
        },
        {
          url: () => "https://acme-sso-login.com/signin",
          cookies: async () => over.cookies ?? [{ name: "PHPSESSID", value: "SECRETVALUE123", domain: "acme-sso-login.com", path: "/", secure: true, httpOnly: true }],
        },
      );
    }
    async function captureOnce(network?: NetworkEvidence, html = SERVED): Promise<string> {
      insertThreat("t1");
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({ "https://acme-sso-login.com/": raw({ html, network }) });
      await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      return String(rows(`SELECT id FROM page_captures`)[0]!["id"]);
    }
    const netKey = (id: string): string => `captures/2026/10/${id}/network.json`;

    it("stores ONE compact JSON object beside the other evidence, hashed in D1 and in meta.json", async () => {
      const id = await captureOnce(await evidence());
      const obj = r2.store.get(netKey(id))!;
      expect(obj.contentType).toBe("application/json");
      const parsed = JSON.parse(new TextDecoder().decode(obj.bytes)) as Record<string, unknown>;
      expect(parsed).toMatchObject({ version: 1, capture_id: id, status: "complete", requests_complete: true });
      expect((parsed["main_response"] as { body: string }).body).toBe(SERVED);
      expect((parsed["cookies"] as Array<{ name: string; value: string }>)[0]).toMatchObject({ name: "PHPSESSID", value: "SECRETVALUE123" });
      expect((parsed["requests"] as unknown[]).length).toBe(2);

      const digest = await sha(obj.bytes);
      expect(obj.custom).toMatchObject({ capture_id: id, sha256: digest });
      expect(capRow(id)).toMatchObject({
        status: "captured", net_evidence_status: "complete", net_evidence_sha256: digest, net_requests: 2, net_headers: 3, net_cookies: 1,
      });
      const meta = JSON.parse(new TextDecoder().decode(r2.store.get(`captures/2026/10/${id}/meta.json`)!.bytes)) as Record<string, unknown>;
      expect((meta["objects"] as Record<string, { sha256: string; key: string }>)["network"]).toMatchObject({ key: netKey(id), sha256: digest });
      expect(meta["network"]).toEqual({ status: "complete", requests: 2, cookies: 1, headers: 3, body_bytes: SERVED.length });
      // No header / cookie value, body or request URL in meta.json or in D1.
      const metaText = JSON.stringify(meta);
      expect(metaText).not.toContain("SECRETVALUE123");
      expect(metaText).not.toContain("PHP/8.1");
      expect(JSON.stringify(capRow(id))).not.toContain("SECRETVALUE123");
      // meta_sha256 still covers the final meta.json.
      expect(capRow(id)["meta_sha256"]).toBe(await sha(r2.store.get(`captures/2026/10/${id}/meta.json`)!.bytes));
    });

    it("never writes header / cookie values to a log line or an agent_events row", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const info = vi.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        await captureOnce(await evidence());
        const emitted = JSON.stringify([...warn.mock.calls, ...info.mock.calls]);
        expect(emitted).not.toContain("SECRETVALUE123");
        // Nothing the evidence holds reaches D1: every capture / match / evidence row is clean.
        const d1 = JSON.stringify([
          ...rows(`SELECT * FROM page_captures`), ...rows(`SELECT * FROM page_capture_kit_matches`), ...rows(`SELECT * FROM takedown_evidence`),
        ]);
        expect(d1).not.toContain("SECRETVALUE123");
        expect(d1).not.toContain("PHP/8.1");
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    });

    it("a capture without network evidence (older driver) is stored exactly as before: NULL flags, no object", async () => {
      const id = await captureOnce(undefined);
      expect(capRow(id)).toMatchObject({ status: "captured", net_evidence_status: null, net_evidence_sha256: null, net_requests: null, net_cookies: null });
      expect(r2.store.has(netKey(id))).toBe(false);
    });

    it("failed collection: capture still succeeds, flagged 'failed', no object", async () => {
      const failed = await new NetworkCollector().finish(null, null);
      const id = await captureOnce(failed);
      expect(capRow(id)).toMatchObject({ status: "captured", net_evidence_status: "failed", net_evidence_sha256: null });
      expect(r2.store.has(netKey(id))).toBe(false);
    });

    it("the R2 write of network.json failing flags 'failed' but never fails the capture, and IOK falls back to the approximations", async () => {
      const put = r2.bucket.put.bind(r2.bucket);
      (r2.bucket as unknown as { put: unknown }).put = async (key: string, ...rest: unknown[]) => {
        if (key.endsWith("/network.json")) throw new Error("r2 put failed");
        return (put as (k: string, ...r: unknown[]) => Promise<unknown>)(key, ...rest);
      };
      const KIT = "<html><form><input type=\"hidden\" name=\"X-CSRF-Token\" value=\"63c2690a6e94180ff183110c4cd9ff7719014722\"></form></html>";
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const id = await captureOnce(await evidence({ body: KIT }), KIT);
        expect(capRow(id)).toMatchObject({ status: "captured", net_evidence_status: "failed", net_evidence_sha256: null, net_requests: null });
        // Evaluated without the artifact it could not store: html is the DOM stand-in again.
        expect(rows(`SELECT rule_id, approx_fields_json FROM page_capture_kit_matches`)).toEqual([
          { rule_id: "123-reg-63c26", approx_fields_json: JSON.stringify(["html"]) },
        ]);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("r2 put failed"); // reason class only
      } finally {
        warn.mockRestore();
      }
    });

    it("kit matching reads the stored artifacts: html exact, so approximate_fields is empty", async () => {
      const KIT = "<html><form><input type=\"hidden\" name=\"X-CSRF-Token\" value=\"63c2690a6e94180ff183110c4cd9ff7719014722\"></form></html>";
      await captureOnce(await evidence({ body: KIT }), KIT);
      expect(rows(`SELECT rule_id, approx_fields_json FROM page_capture_kit_matches`)).toEqual([
        { rule_id: "123-reg-63c26", approx_fields_json: "[]" },
      ]);
    });

    it("a script-injected string matches on an old capture and not on one that has the response as served", async () => {
      const KIT = "<html><form><input type=\"hidden\" name=\"X-CSRF-Token\" value=\"63c2690a6e94180ff183110c4cd9ff7719014722\"></form></html>";
      // DOM has the kit string, the served response does not.
      await captureOnce(await evidence({ body: "<html><script>/* builds the form later */</script></html>" }), KIT);
      expect(rows(`SELECT rule_id FROM page_capture_kit_matches`)).toEqual([]);
    });

    it("the kimsuky negation rule fires only with exact headers, end to end", async () => {
      const FAKE = ["<meta http-equiv=\"Content-Type\" content=\"text/html; charset=windows-1252\">", "<body bgcolor=\"white\">", "<center>",
        "<h1>404 Not Found</h1>", "</center>", "<hr>", "<center>nginx</center>"].join("\n");
      const id = await captureOnce(await evidence({ body: FAKE, headers: { server: "Apache", "content-type": "text/html", "content-length": String(FAKE.length) } }), FAKE);
      expect(rows(`SELECT rule_id, approx_fields_json FROM page_capture_kit_matches`).map((r) => r["rule_id"])).toContain("kimsuky-nginx-fake-error-9b43f670");
      expect(capRow(id)["kit_eval_status"]).toBe("complete");
    });

    it("the kimsuky rule does not fire on a capture without headers", async () => {
      const FAKE = ["<meta http-equiv=\"Content-Type\" content=\"text/html; charset=windows-1252\">", "<body bgcolor=\"white\">", "<center>",
        "<h1>404 Not Found</h1>", "</center>", "<hr>", "<center>nginx</center>"].join("\n");
      const id = await captureOnce(undefined, FAKE);
      expect(rows(`SELECT rule_id FROM page_capture_kit_matches`).map((r) => r["rule_id"])).not.toContain("kimsuky-nginx-fake-error-9b43f670");
      expect(capRow(id)["kit_eval_status"]).toBe("complete"); // a not-applicable rule is not a partial evaluation
    });

    it("the sweep deletes network.json for every expired capture, whatever net_evidence_status says", async () => {
      const seed = (id: string, status: string | null): void => {
        rawDb.prepare(
          `INSERT INTO page_captures (id, threat_id, target_url, status, desktop_key, html_key, expires_at, net_evidence_status, net_evidence_sha256)
           VALUES (?, 't', 'https://x.com/', 'captured', ?, ?, '2026-10-11 00:00:00', ?, 'abc')`,
        ).run(id, `captures/2026/04/${id}/desktop.png`, `captures/2026/04/${id}/page.html`, status);
      };
      seed("with", "complete");
      seed("part", "partial");
      seed("none", null);
      seed("fail", "failed");
      const r = await sweepExpiredCaptures(db, r2.bucket, NOW);
      expect(r.expired).toBe(4);
      // Every expired capture's sibling network.json is deleted, whatever status was recorded
      // (a put that committed and then threw leaves an object with no status; deleting a missing key is a no-op).
      for (const id of ["with", "part", "none", "fail"]) expect(r2.deleted).toContain(`captures/2026/04/${id}/network.json`);
      // The hash trail stays, like the other hashes.
      expect(capRow("with")).toMatchObject({ status: "expired", net_evidence_sha256: "abc" });
    });

    it("expiry sweep removes a freshly stored object end to end", async () => {
      const id = await captureOnce(await evidence());
      expect(r2.store.has(netKey(id))).toBe(true);
      rawDb.prepare(`UPDATE page_captures SET expires_at = '2026-10-11 00:00:00' WHERE id = ?`).run(id);
      await sweepExpiredCaptures(db, r2.bucket, NOW);
      expect(r2.store.has(netKey(id))).toBe(false);
    });
  });

  describe("retention sweep", () => {
    const seedStored = (id: string, status: string, expiresAt: string): void => {
      rawDb.prepare(
        `INSERT INTO page_captures (id, threat_id, target_url, status, desktop_key, mobile_key, html_key, desktop_sha256, expires_at)
         VALUES (?, 't', 'https://x.com/', ?, ?, ?, ?, 'd', ?)`,
      ).run(id, status, `captures/2026/04/${id}/desktop.png`, `captures/2026/04/${id}/mobile.png`, `captures/2026/04/${id}/page.html`, expiresAt);
    };

    it("expires past-due rows: keys nulled, hashes kept, objects (incl. meta.json) deleted", async () => {
      seedStored("old", "captured", "2026-10-11 00:00:00");
      seedStored("oldblk", "blocked", "2026-10-11 00:00:00");
      seedStored("live", "captured", "2027-01-01 00:00:00");
      const r = await sweepExpiredCaptures(db, r2.bucket, NOW);
      expect(r).toMatchObject({ expired: 2, objectsDeleted: 10 }); // 4 keys + meta.json + network.json per capture
      expect(capRow("old")).toMatchObject({ status: "expired", desktop_key: null, mobile_key: null, html_key: null, desktop_sha256: "d" });
      expect(capRow("live")).toMatchObject({ status: "captured" });
      expect(r2.deleted).toContain("captures/2026/04/old/meta.json");
      // The sweep's SELECT is an index range, not a walk of every stored row.
      const plan = rawDb.prepare(`EXPLAIN QUERY PLAN SELECT id FROM page_captures WHERE status IN ('captured', 'blocked') AND expires_at < ? LIMIT 90`).all(d1Ts(NOW))
        .map((x) => String((x as { detail: string }).detail)).join(" | ");
      expect(plan).toMatch(/USING INDEX idx_page_captures_status_expiry \(status=\? AND expires_at<\?\)/);
    });

    it("runs only in UTC hour 0, once per day (KV stamp) — no minute gate", async () => {
      seedStored("old", "captured", "2026-10-11 00:00:00");
      const kv = fakeKv();
      const e = { DB: db, CACHE: kv, PHISH_CAPTURES: r2.bucket };
      expect((await maybeDailySweep(e, new Date("2026-10-12T01:00:00Z"))).ran).toBe(false);
      expect(capRow("old")["status"]).toBe("captured");
      expect((await maybeDailySweep(e, new Date("2026-10-12T00:40:00Z"))).ran).toBe(true);
      expect(kv.store.has(`${SWEEP_STAMP_PREFIX}2026-10-12`)).toBe(true);
      expect((await maybeDailySweep(e, new Date("2026-10-12T00:50:00Z"))).ran).toBe(false);
      expect(capRow("old")["status"]).toBe("expired");
    });
  });

  // ─── Routes: auth + response headers ──────────────────────────────
  describe("routes", () => {
    const SECRET = "test-secret-page-capture";
    let audits: unknown[][];

    const stubStmt = (row: Record<string, unknown>) => {
      const s = {
        bind: () => s,
        first: async () => row,
        all: async () => ({ results: [row] }),
        run: async () => ({ meta: { changes: 0 } }),
      };
      return s;
    };
    const routeEnv = (): Env => {
      audits = [];
      const wrapped = {
        prepare: (sql: string) => (/\busers\b/.test(sql) ? stubStmt({ status: "active" }) : db.prepare(sql)),
        batch: (s: D1PreparedStatement[]) => db.batch(s),
        withSession: () => wrapped,
      };
      return {
        ...env,
        JWT_SECRET: SECRET,
        DB: wrapped,
        AUDIT_DB: { prepare: () => ({ bind: (...a: unknown[]) => ({ run: async () => { audits.push(a); return {}; } }) }) },
      } as unknown as Env;
    };
    const bearer = async (role: UserRole, sub = `u-${role}`): Promise<string> => {
      const payload: Omit<JWTPayload, "iat" | "exp"> = { sub, email: `${role}@averrow.com`, role };
      return `Bearer ${await signJWT(payload, SECRET, 300)}`;
    };
    const call = async (e: Env, method: string, path: string, auth?: string): Promise<Response> => {
      const router = Router();
      registerThreatRoutes(router);
      const headers: Record<string, string> = auth ? { Authorization: auth } : {};
      const res = (await router.fetch(new Request(`https://averrow.com${path}`, { method, headers }), e)) as Response | undefined;
      if (!res) throw new Error(`no route for ${method} ${path}`);
      return res;
    };

    async function seedStoredCapture(): Promise<string> {
      insertThreat("t1");
      await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: "https://acme-sso-login.com/" }], NOW);
      const fd = fakeDriver({ "https://acme-sso-login.com/": raw({ mobilePng: null }) });
      await runPageCapture(env, { driver: fd.driver, now: () => NOW, resolve: resolveHost });
      return String(rows(`SELECT id FROM page_captures`)[0]!["id"]);
    }

    it("screenshot: staff only; PNG with private cache + nosniff; variant validated", async () => {
      const id = await seedStoredCapture();
      const e = routeEnv();
      const path = `/api/intel/captures/${id}/screenshot?variant=desktop`;
      expect((await call(e, "GET", path)).status).toBe(401);
      expect((await call(e, "GET", path, await bearer("client"))).status).toBe(403);
      const ok = await call(e, "GET", path, await bearer("auditor"));
      expect(ok.status).toBe(200);
      expect(ok.headers.get("Content-Type")).toBe("image/png");
      expect(ok.headers.get("Cache-Control")).toBe("private, max-age=3600");
      expect(ok.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(new Uint8Array(await ok.arrayBuffer())).toEqual(PNG_D);
      // Mobile not stored → 404; unknown variant → 400; malformed id → 404.
      expect((await call(e, "GET", `/api/intel/captures/${id}/screenshot?variant=mobile`, await bearer("analyst"))).status).toBe(404);
      expect((await call(e, "GET", `/api/intel/captures/${id}/screenshot?variant=html`, await bearer("analyst"))).status).toBe(400);
      expect((await call(e, "GET", `/api/intel/captures/..%2Fx/screenshot`, await bearer("analyst"))).status).toBe(404);
    });

    it("html: download-only attachment, never text/html, sandbox CSP + nosniff (survives the security-header pass)", async () => {
      const id = await seedStoredCapture();
      const e = routeEnv();
      const path = `/api/intel/captures/${id}/html`;
      expect((await call(e, "GET", path)).status).toBe(401);
      expect((await call(e, "GET", path, await bearer("client"))).status).toBe(403);
      const res = applySecurityHeaders(await call(e, "GET", path, await bearer("analyst")), path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
      expect(res.headers.get("Content-Type")).not.toMatch(/html/);
      expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="capture-${id}.html.txt"`);
      expect(res.headers.get("Content-Security-Policy")).toBe("sandbox");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(await res.text()).toContain("<form");
    });

    it("routes 503 when the bucket binding is absent", async () => {
      const e = { ...routeEnv(), PHISH_CAPTURES: undefined } as Env;
      const res = await call(e, "GET", `/api/intel/captures/pc_00000000-0000-0000-0000-000000000000/html`, await bearer("analyst"));
      expect(res.status).toBe(503);
    });

    it("POST capture: edit_alerts only, audited, 409 while open, 404 for non-IdP threats", async () => {
      insertThreat("t1");
      insertThreat("t_plain", { technique: null });
      const e = routeEnv();
      const path = "/api/intel/identity-threats/detections/t1/capture";
      expect((await call(e, "POST", path)).status).toBe(401);
      for (const role of ["client", "auditor", "sales", "billing"] as const) {
        expect((await call(e, "POST", path, await bearer(role))).status).toBe(403);
      }
      const ok = await call(e, "POST", path, await bearer("analyst"));
      expect(ok.status).toBe(202);
      const body = await ok.json() as { success: boolean; data: { id: string; status: string } };
      expect(body.data.status).toBe("queued");
      expect(capRow(body.data.id)).toMatchObject({ threat_id: "t1", requested_by: "u-analyst", status: "queued" });
      expect(audits.map((a) => a[2])).toEqual(["page_capture_requested"]);

      expect((await call(e, "POST", path, await bearer("support"))).status).toBe(409);
      expect((await call(e, "POST", "/api/intel/identity-threats/detections/t_plain/capture", await bearer("analyst"))).status).toBe(404);
      expect((await call(e, "POST", "/api/intel/identity-threats/detections/nope/capture", await bearer("analyst"))).status).toBe(404);
    });

    it("POST capture: 20/hour per-user rate limit", async () => {
      insertThreat("t1");
      const e = routeEnv();
      const windowKey = Math.floor(Date.now() / 3_600_000);
      await e.CACHE.put(`rl:page_capture:u-analyst:${windowKey}`, "20");
      const res = await call(e, "POST", "/api/intel/identity-threats/detections/t1/capture", await bearer("analyst"));
      expect(res.status).toBe(429);
      expect(rows(`SELECT COUNT(*) AS n FROM page_captures`)[0]!["n"]).toBe(0);
    });
  });
});

// ─── Pure helpers ──────────────────────────────────────────────────
describe("page capture pure helpers", () => {
  it("formActionHosts resolves relative / empty actions against the final URL, http(s) only", () => {
    expect(formActionHosts(["", "/post", "https://Collector.Evil.net/x", "javascript:void(0)", "mailto:a@b.c"], "https://kit.example.com/login"))
      .toEqual(["kit.example.com", "collector.evil.net"]);
  });

  it("detectAntiBotWall: challenge phrases, blank decoys, and normal pages", () => {
    expect(detectAntiBotWall({ title: "Attention Required! | Cloudflare", bodyText: "", formActions: [] })).toBe("cf_challenge");
    expect(detectAntiBotWall({ title: "", bodyText: "Verifying you are human. This may take a few seconds.", formActions: [] })).toBe("cf_challenge");
    expect(detectAntiBotWall({ title: "", bodyText: "   ", formActions: [] })).toBe("blank_page");
    expect(detectAntiBotWall({ title: "Sign in", bodyText: "Email", formActions: [""] })).toBeNull();
  });

  it("detectAntiBotWall: off-site decoy bounce is offsite_redirect, ahead of challenge / blank", () => {
    const page = { title: "Sign in", bodyText: "Email", formActions: [""] };
    const t = "https://acme-okta-verify.com/login";
    expect(detectAntiBotWall({ ...page, targetUrl: t, finalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" })).toBe(OFFSITE_REDIRECT_WALL);
    // Whatever renders on the decoy is the decoy's page — even a challenge or blank.
    expect(detectAntiBotWall({ title: "Just a moment...", bodyText: "", formActions: [], targetUrl: t, finalUrl: "https://www.google.com/sorry" })).toBe("offsite_redirect");
    expect(detectAntiBotWall({ title: "", bodyText: "", formActions: [], targetUrl: t, finalUrl: "https://youtu.be/x" })).toBe("offsite_redirect");
    // Same registrable domain (subdomain / www hop) → not a decoy.
    expect(detectAntiBotWall({ ...page, targetUrl: t, finalUrl: "https://login.acme-okta-verify.com/x" })).toBeNull();
    // Off-site but not a decoy (shortener → kit) → evidence.
    expect(detectAntiBotWall({ ...page, targetUrl: "https://bit.ly/abc", finalUrl: "https://acme-sso-login.com/" })).toBeNull();
    // Missing final URL / text-only callers → old behaviour.
    expect(detectAntiBotWall({ ...page, targetUrl: t, finalUrl: null })).toBeNull();
    expect(detectAntiBotWall({ title: "", bodyText: "", formActions: [], targetUrl: t, finalUrl: t })).toBe("blank_page");
  });

  it("isDecoyRedirect: matches the final HOST front door (apex / www. / m.), with a path rule", () => {
    const lure = "https://acme-okta-verify.com/login";
    // The incident: an Okta lure bouncing the scanner to Rick Astley.
    expect(isDecoyRedirect(lure, "https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(true);
    expect(isDecoyRedirect(lure, "https://m.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(true);
    expect(isDecoyRedirect(lure, "https://youtu.be/dQw4w9WgXcQ")).toBe(true);
    // Vendor front page → decoy; the attacker's own tenant / the real consent page → evidence.
    expect(isDecoyRedirect("https://acme-okta.com/", "https://www.okta.com/")).toBe(true);
    expect(isDecoyRedirect("https://acme-okta.com/", "https://acme-sso.okta.com/")).toBe(false);
    expect(isDecoyRedirect(lure, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x")).toBe(false);
    expect(isDecoyRedirect(lure, "https://www.microsoft.com/en-us/")).toBe(true);
    expect(isDecoyRedirect(lure, "https://www.microsoft.com/en-us")).toBe(true);
    expect(isDecoyRedirect(lure, "https://www.apple.com/uk/")).toBe(true);
    // Kits hosted ON a listed platform, reached through a shortener → evidence.
    for (const fin of [
      "https://sites.google.com/view/x", "https://docs.google.com/forms/d/e/x/viewform", "https://forms.office.com/r/x",
      "https://onedrive.live.com/?id=x", "https://express.adobe.com/page/x/", "https://www.dropbox.com/s/abc",
      "https://www.paypal.com/invoice/p/1", "https://github.com/attacker/kit", "https://na2.docusign.net/Signing/x",
    ]) {
      expect(isDecoyRedirect("https://bit.ly/abc", fin), fin).toBe(false);
      expect(isDecoyRedirect("https://1drv.ms/u/s!x", fin), fin).toBe(false);
    }
    // Same site, product surface → front page IS a bounce; the decoy page itself is not.
    expect(isDecoyRedirect("https://docs.google.com/forms/d/e/x/viewform", "https://www.google.com/")).toBe(true);
    expect(isDecoyRedirect("https://youtube.com/watch?v=1", "https://www.youtube.com/watch?v=1")).toBe(false);
    expect(isDecoyRedirect("https://www.okta.com/", "https://www.okta.com/")).toBe(false);
    // Other shapes.
    expect(isDecoyRedirect("http://203.0.113.9/login", "https://www.google.com/")).toBe(true); // IP target
    expect(isDecoyRedirect(lure, "https://203.0.113.9/")).toBe(false);
    expect(isDecoyRedirect(lure, "https://www.YouTube.com./watch")).toBe(true);
    expect(isDecoyRedirect(lure, "not a url")).toBe(false);
    expect(isDecoyRedirect(lure, "https://youtube.com.evil.net/")).toBe(false);
    expect(isDecoyRedirect(lure, "https://www.google.co.uk/")).toBe(false); // ccTLD variants deliberately absent
    expect(DECOY_REDIRECT_HOSTS.has("bit.ly")).toBe(false);
    for (const h of CONTENT_DECOY_HOSTS) expect(DECOY_REDIRECT_HOSTS.has(h)).toBe(true);
  });

  it("isDecoyRedirect round 2: tiers, Wikipedia editions, Microsoft login, locale and Google pass-through paths", () => {
    const lure = "https://acme-okta-verify.com/login";
    const d = (fin: string, target = lure): boolean => isDecoyRedirect(target, fin);
    // Regression anchors.
    expect(d("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(true);
    expect(d("https://acme-sso.okta.com/", "https://acme-okta.com/")).toBe(false);
    expect(d("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x")).toBe(false);

    // 1. Wikipedia language editions (+ mobile) are the front door; other hosts aren't.
    for (const fin of ["https://en.wikipedia.org/wiki/Phishing", "https://simple.wikipedia.org/wiki/Phishing",
      "https://pt-br.wikipedia.org/wiki/X", "https://de.m.wikipedia.org/wiki/X", "https://www.wikipedia.org/"]) {
      expect(d(fin), fin).toBe(true);
    }
    expect(d("https://en.wikipedia.org.evil.net/wiki/X")).toBe(false);
    expect(d("https://login.wikipedia.org.attacker.com/")).toBe(false);
    // Yahoo regional left alone (not a front door).
    expect(d("https://uk.yahoo.com/")).toBe(false);

    // 2. Brand front doors: any path on apex / www / m.
    for (const fin of ["https://www.microsoft.com/en-us/microsoft-365", "https://www.apple.com/lae/",
      "https://www.okta.com/pricing", "https://www.amazon.com/gp/help", "https://www.netflix.com/browse",
      "https://www.cloudflare.com/learning/", "https://www.office.com/launch/word", "https://www.msn.com/en-us/news"]) {
      expect(d(fin), fin).toBe(true);
    }
    expect(d("https://forms.office.com/r/x")).toBe(false); // product subdomain, still evidence
    // Microsoft login: a decoy unless it's an OAuth request (client_id).
    expect(d("https://login.microsoftonline.com/")).toBe(true);
    expect(d("https://login.microsoftonline.com/common/login")).toBe(true);
    expect(d("https://login.microsoftonline.com/common/oauth2/authorize?response_type=code&client_id=abc")).toBe(false);
    // …and only that login host.
    expect(d("https://login.okta.com/")).toBe(false);
    expect(d("https://login.live.com/")).toBe(false);

    // 3. Homepage tier: "/" or a real locale shape only.
    for (const fin of ["https://www.dropbox.com/", "https://www.paypal.com/en-us", "https://www.paypal.com/en_GB/",
      "https://www.linkedin.com/", "https://www.facebook.com/"]) {
      expect(d(fin), fin).toBe(true);
    }
    for (const fin of ["https://github.com/tj", "https://x.com/ev", "https://www.paypal.com/me", "https://www.dropbox.com/sh",
      "https://www.dropbox.com/s/abc", "https://www.paypal.com/invoice/p/1", "https://www.facebook.com/acme.login"]) {
      expect(d(fin), fin).toBe(false);
    }

    // 4. google.com AMP viewer / redirector can render attacker content.
    expect(d("https://www.google.com/amp/s/attacker.example/page")).toBe(false);
    expect(d("https://www.google.com/url?q=https://attacker.example/")).toBe(false);
    expect(d("https://www.google.com/search?q=x")).toBe(true);
    expect(d("https://www.google.com/urls")).toBe(true); // only the /url path itself
    expect(d("https://www.google.com/", "https://docs.google.com/forms/x")).toBe(true);
  });

  it("CaptureRefusedError is distinguishable from transient errors", () => {
    expect(new CaptureRefusedError("x")).toBeInstanceOf(Error);
    expect(new CaptureRefusedError("x").name).toBe("CaptureRefusedError");
  });

  it("applySecurityHeaders keeps a handler's sandbox CSP and sets the site CSP otherwise", () => {
    const sandboxed = applySecurityHeaders(new Response("x", { headers: { "Content-Security-Policy": "sandbox" } }), "/api/x");
    expect(sandboxed.headers.get("Content-Security-Policy")).toBe("sandbox");
    const plain = applySecurityHeaders(new Response("x"), "/api/x");
    expect(plain.headers.get("Content-Security-Policy")).toMatch(/default-src 'self'/);
    const loose = applySecurityHeaders(new Response("x", { headers: { "Content-Security-Policy": "default-src *" } }), "/api/x");
    expect(loose.headers.get("Content-Security-Policy")).toMatch(/default-src 'self'/);
  });
});
