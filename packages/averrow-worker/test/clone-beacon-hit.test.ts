import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Router } from "itty-router";
import type { IRequest } from "itty-router";
import type { Env } from "../src/types";
import {
  BEACON_GIF_BYTES,
  CLAIM_RELEASE_BACKOFF_MS,
  CLONE_BEACON_SOURCE_TYPE,
  CLONE_HOST_RECHECK_CLAIM_SQL,
  RECHECK_DAILY_CAP_PER_BEACON,
  cloneBeaconCapDiagKvKey,
  cloneHostRecheckClaimStmt,
  beaconGifResponse,
  buildCloneBeaconAlertContent,
  defangHost,
  processCloneBeaconHit,
  resetCloneBeaconHitState,
} from "../src/handlers/cloneBeaconHit";
import { runPageCapture, type CaptureDriver, type RawCapture } from "../src/lib/page-capture";
import {
  CLONE_HOSTS_BY_CAPTURE_SQL,
  buildCloneBeaconLoginAlertContent,
  isCloneLoginEvidence,
  onCloneBeaconCaptureFinalized,
} from "../src/lib/clone-beacon-alerts";
import {
  BeaconRequestLimiter,
  CLONE_HOST_DAILY_CAP,
  CLONE_HOSTS_DAY_COUNT_SQL,
  COALESCE_FLUSH_INTERVAL_MS,
  CloneBeaconHitCoalescer,
  generateBeaconToken,
  resetCloneBeaconLookupCache,
  runCloneBeaconHitsRetention,
} from "../src/lib/clone-beacon";
import { registerPublicRoutes } from "../src/routes/public";
import { applySecurityHeaders } from "../src/middleware/security";
import { d1FromSqlite, fakeKv, hasSqlite, openMigratedDb, type SqliteDb, type StatementLogEntry } from "./sqlite-d1-harness";

const JWT_SECRET = "test-secret-0123456789abcdef0123456789";
// Self-authenticating tokens (random part + MAC) minted under JWT_SECRET.
let TOKEN = "";
let REVOKED = "";
let UNKNOWN = ""; // valid MAC, no clone_beacons row
/** Shape-valid but the MAC is wrong. */
const FORGED = "ZZZZZZZZZZZZZZZZZZZZZZ0123456789abcdef01234567";
beforeAll(async () => {
  TOKEN = await generateBeaconToken({ JWT_SECRET });
  REVOKED = await generateBeaconToken({ JWT_SECRET });
  UNKNOWN = await generateBeaconToken({ JWT_SECRET });
});
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const T0 = Date.parse("2026-12-10T10:00:00Z");
const TODAY = "2026-12-10";

function hit(referer: string | null, opts: { token?: string; ip?: string; browser?: boolean; path?: string } = {}): Request {
  const headers: Record<string, string> = { "CF-Connecting-IP": opts.ip ?? "203.0.113.9" };
  if (opts.browser !== false) {
    headers["Sec-Fetch-Dest"] = "image";
    headers["User-Agent"] = CHROME_UA;
  } else {
    headers["User-Agent"] = "curl/8.5.0";
  }
  if (referer) headers["Referer"] = referer;
  return new Request(`https://averrow.com${opts.path ?? `/r/${opts.token ?? TOKEN}.gif`}`, { headers });
}

/** Asserts every bound statement carries exactly as many binds as `?`s. */
function arityChecked(db: D1Database, seen: Array<{ sql: string; binds: number; placeholders: number }>): D1Database {
  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop, recv) {
        if (prop === "bind") {
          return (...args: unknown[]) => {
            const placeholders = (sql.match(/\?/g) ?? []).length;
            seen.push({ sql, binds: args.length, placeholders });
            return wrap((target.bind as (...a: unknown[]) => D1PreparedStatement)(...args), sql);
          };
        }
        return Reflect.get(target, prop, recv);
      },
    });
  return new Proxy(db, {
    get(target, prop, recv) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
      return Reflect.get(target, prop, recv);
    },
  });
}

interface Fixture {
  raw: SqliteDb;
  db: D1Database;
  env: Env;
  kv: ReturnType<typeof fakeKv>;
  log: StatementLogEntry[];
  binds: Array<{ sql: string; binds: number; placeholders: number }>;
  deps: (now?: number) => Parameters<typeof processCloneBeaconHit>[2];
  limiter: BeaconRequestLimiter;
  coalescer: CloneBeaconHitCoalescer;
}

function fixture(): Fixture {
  const raw = openMigratedDb();
  raw.exec(`INSERT INTO organizations (id, name, slug, status) VALUES (7, 'Acme Inc', 'acme', 'active')`);
  raw.exec(`INSERT INTO users (id, email, name, role) VALUES ('u_owner', 'owner@acme.example', 'Owner', 'client')`);
  raw.exec(`INSERT INTO org_members (org_id, user_id, role, status) VALUES (7, 'u_owner', 'owner', 'active')`);
  raw.exec(`INSERT INTO brands (id, name, canonical_domain, tier, threat_count) VALUES ('b1', 'Acme', 'acme.com', 'customer', 5)`);
  raw.exec(`INSERT INTO org_brands (org_id, brand_id) VALUES (7, 'b1')`);
  raw.exec(`INSERT INTO brand_safe_domains (brand_id, domain, source) VALUES ('b1', 'acme-login.net', 'manual')`);
  raw.exec(`INSERT INTO clone_beacons (id, org_id, brand_id, label, allowed_hosts_json) VALUES ('${TOKEN}', 7, 'b1', 'Main login', '["partner.example"]')`);
  raw.exec(`INSERT INTO clone_beacons (id, org_id, brand_id, label, revoked_at) VALUES ('${REVOKED}', 7, 'b1', 'Old', '2026-12-01 00:00:00')`);
  const log: StatementLogEntry[] = [];
  const binds: Fixture["binds"] = [];
  const db = arityChecked(d1FromSqlite(raw, { log }), binds);
  const kv = fakeKv();
  const env = { DB: db, CACHE: kv, JWT_SECRET } as unknown as Env;
  const limiter = new BeaconRequestLimiter();
  const coalescer = new CloneBeaconHitCoalescer();
  return {
    raw, db, env, kv, log, binds, limiter, coalescer,
    deps: (now = T0) => ({ writeDb: db, readDb: db, nowMs: () => now, limiter, coalescer, waitUntil: () => {} }),
  };
}

beforeEach(() => {
  resetCloneBeaconLookupCache();
  resetCloneBeaconHitState();
});

function rows<T>(raw: SqliteDb, sql: string): T[] {
  return raw.prepare(sql).all() as T[];
}

// ─── Constant response ────────────────────────────────────────────────

describe("GET /r/:token.gif — constant response", () => {
  function routed(): { router: ReturnType<typeof Router>; ctx: ExecutionContext; scheduled: Promise<unknown>[] } {
    const router = Router();
    registerPublicRoutes(router as unknown as Parameters<typeof registerPublicRoutes>[0]);
    const scheduled: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { scheduled.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext;
    return { router, ctx, scheduled };
  }

  async function snapshot(res: Response): Promise<{ status: number; body: number[]; headers: Array<[string, string]> }> {
    const body = Array.from(new Uint8Array(await res.arrayBuffer()));
    return { status: res.status, body, headers: [...res.headers.entries()].sort(([a], [b]) => a.localeCompare(b)) };
  }

  it.skipIf(!hasSqlite())("valid, unknown, revoked, malformed and rate-limited tokens get byte-identical responses", async () => {
    const f = fixture();
    const { router, ctx, scheduled } = routed();
    const env = { ...f.env, ASSETS: { fetch: async () => new Response("nf", { status: 404 }) } } as unknown as Env;
    const paths = [
      `/r/${TOKEN}.gif`,
      `/r/${FORGED}.gif`,
      `/r/${UNKNOWN}.gif`,
      `/r/${REVOKED}.gif`,
      `/r/short.gif`,
      `/r/${TOKEN}.png`,
      `/r/a/b/c`,
    ];
    const snaps = [];
    for (const p of paths) {
      const url = new URL(`https://averrow.com${p}`);
      const res = await (router as unknown as { fetch: (r: IRequest, ...a: unknown[]) => Promise<Response> })
        .fetch(hit("https://evil.example/", { path: p }) as unknown as IRequest, env, ctx);
      snaps.push(await snapshot(applySecurityHeaders(res, url.pathname)));
    }
    // Rate-limited: the response is built before any work, so it can't differ.
    snaps.push(await snapshot(applySecurityHeaders(beaconGifResponse(), `/r/${TOKEN}.gif`)));
    await Promise.allSettled(scheduled);

    const first = snaps[0]!;
    expect(first.status).toBe(200);
    expect(first.body).toEqual(Array.from(BEACON_GIF_BYTES));
    expect(BEACON_GIF_BYTES.length).toBe(43);
    for (const s of snaps) expect(s).toEqual(first);
    const h = new Map(first.headers);
    expect(h.get("content-type")).toBe("image/gif");
    expect(h.get("cache-control")).toMatch(/no-store/);
    expect(h.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(h.has("set-cookie")).toBe(false);
    for (const k of h.keys()) expect(k.startsWith("access-control-")).toBe(false);
  });

  it("is served on averrow.com only; other hosts fall through to the catch-all", async () => {
    const { router, ctx } = routed();
    const env = { ASSETS: { fetch: async () => new Response("nf", { status: 404 }) } } as unknown as Env;
    const res = await (router as unknown as { fetch: (r: IRequest, ...a: unknown[]) => Promise<Response> })
      .fetch(new Request(`https://other.example/r/${TOKEN}.gif`) as unknown as IRequest, env, ctx);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
  });

  it("lrxradar.com's honeypot catch-all stays hostname-gated (index.ts answers before the router)", () => {
    const src = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
    expect(src).toMatch(/url\.hostname === "lrxradar\.com" && !ROSTER_BAIT_PAGES\.includes/);
  });
});

// ─── Background processing ────────────────────────────────────────────

describe.skipIf(!hasSqlite())("processCloneBeaconHit", () => {
  it("runs the per-IP limiter BEFORE the token lookup (no KV / D1 when limited)", async () => {
    const f = fixture();
    const limiter = new BeaconRequestLimiter({ capacity: 1, refillPerMinute: 0 });
    let kvReads = 0;
    const kv = { ...f.kv, get: async () => { kvReads++; return null; } } as unknown as KVNamespace;
    const env = { ...f.env, CACHE: kv } as Env;
    const deps = { ...f.deps(), limiter };
    expect((await processCloneBeaconHit(hit("https://evil.example/"), env, deps)).outcome).toBe("claimed");
    const before = { log: f.log.length, kv: kvReads };
    const r = await processCloneBeaconHit(hit("https://evil.example/", { token: UNKNOWN }), env, deps);
    expect(r.outcome).toBe("rate_limited");
    expect(f.log.length).toBe(before.log);
    expect(kvReads).toBe(before.kv);
  });

  it("a forged token (bad MAC) is unknown_token with no KV or D1 lookup at all", async () => {
    const f = fixture();
    let kvReads = 0;
    const kv = { ...f.kv, get: async () => { kvReads++; return null; } } as unknown as KVNamespace;
    const r = await processCloneBeaconHit(hit("https://evil.example/", { token: FORGED }), { ...f.env, CACHE: kv } as Env, f.deps());
    expect(r.outcome).toBe("unknown_token");
    expect(kvReads).toBe(0);
    expect(f.log).toEqual([]);
    // Without JWT_SECRET nothing verifies (fail closed), still no lookup.
    const r2 = await processCloneBeaconHit(hit("https://evil.example/"), { ...f.env, CACHE: kv, JWT_SECRET: "" } as Env, f.deps());
    expect(r2.outcome).toBe("unknown_token");
    expect(kvReads).toBe(0);
    expect(f.log).toEqual([]);
  });

  it("unknown and revoked tokens do nothing but the lookup", async () => {
    const f = fixture();
    expect((await processCloneBeaconHit(hit("https://evil.example/", { token: UNKNOWN }), f.env, f.deps())).outcome).toBe("unknown_token");
    expect((await processCloneBeaconHit(hit("https://evil.example/", { token: REVOKED }), f.env, f.deps())).outcome).toBe("unknown_token");
    expect((await processCloneBeaconHit(hit("https://evil.example/", { path: "/r/x.gif" }), f.env, f.deps())).outcome).toBe("malformed");
    expect(rows(f.raw, "SELECT * FROM clone_beacon_hits")).toEqual([]);
    expect(rows(f.raw, "SELECT * FROM alerts")).toEqual([]);
  });

  it("non-browser hits are not counted at all — and are dropped BEFORE the token lookup", async () => {
    const f = fixture();
    let kvReads = 0;
    const kv = { ...f.kv, get: async () => { kvReads++; return null; } } as unknown as KVNamespace;
    const r = await processCloneBeaconHit(hit("https://evil.example/", { browser: false }), { ...f.env, CACHE: kv } as Env, f.deps());
    expect(r.outcome).toBe("not_browser");
    expect(kvReads).toBe(0);
    expect(f.log).toEqual([]);
    expect(f.coalescer.size).toBe(0);
    expect(rows(f.raw, "SELECT * FROM clone_beacon_hits")).toEqual([]);
    expect(rows(f.raw, "SELECT * FROM clone_beacon_hosts")).toEqual([]);
  });

  it("an official host (subdomain of the brand's own domain) is counted, never claimed", async () => {
    const f = fixture();
    for (const ref of ["https://login.acme.com/signin", "https://acme-login.net/"]) {
      const r = await processCloneBeaconHit(hit(ref), f.env, f.deps());
      expect(r.kind).toBe("official");
    }
    expect(rows(f.raw, "SELECT host, kind, hits FROM clone_beacon_hits ORDER BY host")).toEqual([
      { host: "acme-login.net", kind: "official", hits: 1 },
      { host: "login.acme.com", kind: "official", hits: 1 },
    ]);
    expect(rows(f.raw, "SELECT * FROM clone_beacon_hosts")).toEqual([]);
    expect(rows(f.raw, "SELECT * FROM alerts")).toEqual([]);
  });

  it("an allowlisted host is counted, never claimed", async () => {
    const f = fixture();
    const r = await processCloneBeaconHit(hit("https://eu.partner.example/"), f.env, f.deps());
    expect(r.kind).toBe("allowlisted");
    expect(rows(f.raw, "SELECT * FROM clone_beacon_hosts")).toEqual([]);
  });

  it("a failed official-domain read classifies `unknown`: counted, never claimed", async () => {
    const f = fixture();
    const readDb = {
      prepare: (sql: string) => {
        if (sql.includes("brand_safe_domains")) throw new Error("D1_ERROR: boom");
        return f.db.prepare(sql);
      },
    } as unknown as D1Database;
    const r = await processCloneBeaconHit(hit("https://evil.example/"), f.env, { ...f.deps(), readDb });
    expect(r.kind).toBe("unknown");
    expect(r.outcome).toBe("counted");
    expect(rows(f.raw, "SELECT host, kind FROM clone_beacon_hits")).toEqual([{ host: "evil.example", kind: "unknown" }]);
    expect(rows(f.raw, "SELECT * FROM clone_beacon_hosts")).toEqual([]);
    expect(rows(f.raw, "SELECT * FROM alerts")).toEqual([]);
  });

  it("IP-literal, non-public and platform / blocked hosts are never claimed", async () => {
    const f = fixture();
    const refs = [
      "http://10.0.0.5/login", "http://8.8.8.8/", "http://[2001:db8::1]/", "http://localhost:3000/",
      "https://intranet.local/", "https://box.internal/", "https://averrow.com/x", "https://x.cleerox.workers.dev/",
    ];
    for (const ref of refs) {
      const r = await processCloneBeaconHit(hit(ref), f.env, f.deps());
      expect(r.kind === "ignored" || r.kind === "benign_proxy", ref).toBe(true);
    }
    expect(rows(f.raw, "SELECT * FROM clone_beacon_hosts")).toEqual([]);
    expect(rows(f.raw, "SELECT * FROM alerts")).toEqual([]);
    const stored = rows<{ host: string }>(f.raw, "SELECT DISTINCT host FROM clone_beacon_hits WHERE kind = 'ignored'").map((r) => r.host);
    expect(stored).toEqual(["(non-public)"]);
  });

  it("first clone sighting: one claim, one org-private alert (not auto-dismissed), a target-only capture, no threat", async () => {
    const f = fixture();
    const r = await processCloneBeaconHit(hit("https://www.Acme-Secure-Login.example/signin?x=1"), f.env, f.deps());
    expect(r.outcome).toBe("claimed");
    expect(r.kind).toBe("clone");
    expect(r.firstSighting?.errors).toEqual([]);

    const hosts = rows<Record<string, unknown>>(f.raw, "SELECT org_id, brand_id, host, beacon_id, threat_id, alert_id FROM clone_beacon_hosts");
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatchObject({ org_id: 7, brand_id: "b1", host: "acme-secure-login.example", beacon_id: TOKEN, threat_id: null });
    expect(rows(f.raw, "SELECT display_host FROM clone_beacon_hosts")).toEqual([{ display_host: "www.acme-secure-login.example" }]);

    const alerts = rows<Record<string, unknown>>(f.raw,
      "SELECT id, brand_id, org_id, user_id, alert_type, severity, status, source_type, source_id, title, summary, details, staff_notes, resolution_notes FROM alerts");
    expect(alerts).toHaveLength(1);
    const a = alerts[0]!;
    // Matching / dedupe key is the stripped host; the text names the host as sent.
    expect(a).toMatchObject({
      brand_id: "b1", org_id: 7, user_id: "u_owner", alert_type: "phishing_detected", severity: "high",
      status: "new", source_type: CLONE_BEACON_SOURCE_TYPE, source_id: "acme-secure-login.example", resolution_notes: null,
    });
    // Customer-facing text is defanged; the raw host stays in details.
    expect(String(a.title)).toContain("www[.]acme-secure-login[.]example");
    expect(String(a.title)).not.toContain("www.acme-secure-login.example");
    expect(String(a.summary)).not.toContain("acme-secure-login.example");
    expect(hosts[0]!.alert_id).toBe(a.id);
    expect(String(a.summary)).toMatch(/reported by the visitor's browser/);
    expect(String(a.summary)).toMatch(/lead to verify/);
    expect(String(a.summary)).toMatch(/unverified|not been verified/);
    for (const text of [a.title, a.summary, a.details]) expect(String(text)).not.toContain(TOKEN);
    for (const text of [a.title, a.summary]) expect(String(text).toLowerCase()).not.toMatch(/beacon|referer|css|gif/);
    expect(JSON.parse(String(a.details))).toEqual({
      host: "www.acme-secure-login.example", first_seen: "2026-12-10 10:00:00", beacon_label: "Main login", verification: "unverified",
    });

    const caps = rows<Record<string, unknown>>(f.raw, "SELECT id, threat_id, target_url, target_key, status FROM page_captures");
    expect(caps).toEqual([{
      id: r.firstSighting!.captureId, threat_id: null, target_url: "https://www.acme-secure-login.example/",
      target_key: "acme-secure-login.example/", status: "queued",
    }]);
    expect(String(a.staff_notes)).toContain(String(r.firstSighting!.captureId));
    expect(String(a.staff_notes)).toContain("https://www.acme-secure-login.example/"); // raw in the staff note
    expect(rows(f.raw, "SELECT capture_id FROM clone_beacon_hosts")).toEqual([{ capture_id: r.firstSighting!.captureId }]);

    expect(rows(f.raw, "SELECT * FROM threats")).toEqual([]);
    expect(rows(f.raw, "SELECT threat_count FROM brands WHERE id = 'b1'")).toEqual([{ threat_count: 5 }]);
    expect(rows(f.raw, "SELECT host, kind, hits FROM clone_beacon_hits")).toEqual([{ host: "acme-secure-login.example", kind: "clone", hits: 1 }]);

    // SQL bind arity for every statement the path bound.
    expect(f.binds.length).toBeGreaterThan(5);
    for (const b of f.binds) expect(b.binds, b.sql).toBe(b.placeholders);
    for (const b of f.binds) expect(b.binds, b.sql).toBeLessThanOrEqual(100);
    // The label came from the cached record — no separate label read.
    expect(f.log.some((e) => /SELECT label FROM clone_beacons/.test(e.sql))).toBe(false);
  });

  it("a second hit on the same host only counts (memo or claim conflict), never a second alert", async () => {
    const f = fixture();
    await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps());
    const r2 = await processCloneBeaconHit(hit("https://evil.example/a"), f.env, f.deps(T0 + 1000));
    expect(r2.outcome).toBe("claim_not_won");
    resetCloneBeaconHitState(); // drop the claim memo: the claim's ON CONFLICT still holds
    const r3 = await processCloneBeaconHit(hit("https://evil.example/b"), f.env, f.deps(T0 + COALESCE_FLUSH_INTERVAL_MS + 1));
    expect(r3.outcome).toBe("claim_not_won");
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM alerts")).toEqual([{ n: 1 }]);
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM page_captures")).toEqual([{ n: 1 }]);
    expect(rows(f.raw, "SELECT hits FROM clone_beacon_hits")).toEqual([{ hits: 3 }]);
  });

  it("the per-beacon daily new-host cap stops claims (counted only)", async () => {
    const f = fixture();
    for (let i = 0; i < CLONE_HOST_DAILY_CAP; i++) {
      f.raw.exec(`INSERT INTO clone_beacon_hosts (org_id, brand_id, host, beacon_id, first_seen) VALUES (7, 'b1', 'h${i}.example', '${TOKEN}', '${TODAY} 0${i % 10}:00:00')`);
    }
    const r = await processCloneBeaconHit(hit("https://fresh-clone.example/"), f.env, f.deps());
    expect(r.outcome).toBe("claim_cap_reached");
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM clone_beacon_hosts")).toEqual([{ n: CLONE_HOST_DAILY_CAP }]);
    expect(rows(f.raw, "SELECT * FROM alerts")).toEqual([]);
    expect(rows(f.raw, "SELECT host, kind FROM clone_beacon_hits")).toEqual([{ host: "fresh-clone.example", kind: "clone" }]);
  });

  it("a failing alert write never throws out of the background work, and RELEASES the claim so a later hit retries", async () => {
    const f = fixture();
    const writeDb = new Proxy(f.db, {
      get(target, prop, recv) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (/INSERT INTO alerts/.test(sql)) throw new Error("D1_ERROR: no");
            return target.prepare(sql);
          };
        }
        return Reflect.get(target, prop, recv);
      },
    });
    const r = await processCloneBeaconHit(hit("https://evil.example/"), f.env, { ...f.deps(), writeDb });
    expect(r.outcome).toBe("claim_released");
    expect(r.firstSighting?.alertId).toBeNull();
    expect(r.firstSighting?.released).toBe(true);
    expect(r.firstSighting?.errors.some((e) => e.startsWith("alert:"))).toBe(true);
    expect(rows(f.raw, "SELECT * FROM clone_beacon_hosts")).toEqual([]);
    expect(rows(f.raw, "SELECT * FROM page_captures")).toEqual([]); // nothing else done without an alert
    // A 10-min negative memo bounds the retries; after it the next hit retries.
    const r1b = await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps(T0 + 1000));
    expect(r1b.outcome).toBe("claim_backoff");
    const r2 = await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps(T0 + CLAIM_RELEASE_BACKOFF_MS + 1000));
    expect(r2.outcome).toBe("claimed");
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM alerts")).toEqual([{ n: 1 }]);
  });

  it("coalesces: a second hit inside the flush interval is not written until the key is due", async () => {
    const f = fixture();
    await processCloneBeaconHit(hit("https://login.acme.com/"), f.env, f.deps());
    await processCloneBeaconHit(hit("https://login.acme.com/"), f.env, f.deps(T0 + 5_000));
    expect(rows(f.raw, "SELECT hits FROM clone_beacon_hits")).toEqual([{ hits: 1 }]);
    await processCloneBeaconHit(hit("https://login.acme.com/"), f.env, f.deps(T0 + COALESCE_FLUSH_INTERVAL_MS + 1));
    expect(rows(f.raw, "SELECT hits FROM clone_beacon_hits")).toEqual([{ hits: 3 }]);
  });
});

// ─── Alert content / triage ───────────────────────────────────────────

describe("alert content and auto-triage", () => {
  it("wording names the host as unverified and reported by the visitor's browser", () => {
    const c = buildCloneBeaconAlertContent("x.example", "2026-12-10 10:00:00", null);
    expect(c.title).toContain("x[.]example");
    expect(c.summary).toContain("served from x[.]example");
    for (const t of [c.title, c.summary]) expect(t).not.toContain("x.example");
    expect(c.details.host).toBe("x.example"); // raw
    expect(c.details.verification).toBe("unverified");
  });

  it("defangs every dot, and the login re-alert text too", () => {
    expect(defangHost("a.b.evil.com")).toBe("a[.]b[.]evil[.]com");
    const c = buildCloneBeaconLoginAlertContent("www.evil.example", "2026-12-12 10:00:00", "L", "a_old");
    expect(c.title).toBe("The host you closed now serves a login form: www[.]evil[.]example");
    for (const t of [c.title, c.summary]) expect(t).not.toContain("www.evil.example");
    expect(c.details).toEqual({
      host: "www.evil.example", first_seen: "2026-12-12 10:00:00", beacon_label: "L", verification: "login_form_captured", previous_alert_id: "a_old",
    });
  });

  it("createAlert has no auto-triage branch for this source / type (pinned)", () => {
    const src = readFileSync(resolve(__dirname, "../src/lib/alerts.ts"), "utf8");
    // Only sourceType 'threat' consults threat enrichment; phishing_detected is
    // in none of the alert-type branches.
    expect(src).toMatch(/params\.sourceType === 'threat'/);
    expect(src).not.toMatch(/clone_beacon/);
    const triage = readFileSync(resolve(__dirname, "../src/lib/alert-triage.ts"), "utf8");
    const lookalikeSet = /LOOKALIKE_TRIAGE_ALERT_TYPES[^=]*=\s*new Set\(\[([^\]]*)\]/.exec(triage)?.[1] ?? "";
    expect(lookalikeSet).not.toContain("phishing_detected");
    expect(CLONE_BEACON_SOURCE_TYPE).not.toBe("threat");
  });
});

// ─── Retention wiring ─────────────────────────────────────────────────

describe("clone_beacon_hits retention", () => {
  it("Navigator calls it in the UTC hour-0 block, hour-only gate, skipped over the soft cap", () => {
    const src = readFileSync(resolve(__dirname, "../src/cron/navigator.ts"), "utf8");
    const call = src.indexOf("runCloneBeaconHitsRetention(store(env, 'core')");
    expect(call).toBeGreaterThan(0);
    const gate = src.lastIndexOf("if (scheduledTime.getUTCHours() === 0 && !isOverCap())", call);
    expect(gate).toBeGreaterThan(src.indexOf("purgeExpiredContactRate(env)"));
    expect(src.slice(gate, call)).not.toMatch(/getUTCMinutes|getMinutes/);
  });

  it.skipIf(!hasSqlite())("purges rows older than 180 days and never throws", async () => {
    const raw = openMigratedDb();
    const d1 = d1FromSqlite(raw);
    raw.exec(`INSERT INTO clone_beacon_hits (beacon_id, host, day, kind, hits, first_seen, last_seen) VALUES
      ('t','h','2026-05-01','clone',1,'x','x'), ('t','h','2026-12-01','clone',1,'x','x')`);
    expect(await runCloneBeaconHitsRetention(d1, "2026-12-10T00:05:00Z")).toEqual({ deleted: 1, batches: 1, more_remaining: false, error: null });
    const broken = { prepare: () => { throw new Error("boom"); } } as unknown as D1Database;
    expect((await runCloneBeaconHitsRetention(broken, "2026-12-10T00:05:00Z")).error).toBe("boom");
  });
});

// ─── Hardening (appsec follow-up) ─────────────────────────────────────

describe.skipIf(!hasSqlite())("processCloneBeaconHit — hardening", () => {
  const DAY = 86_400_000;

  it("a TRACKED-tier brand the org owns still alerts (tier gate bypassed for the opt-in beacon)", async () => {
    const f = fixture();
    f.raw.exec(`UPDATE brands SET tier = 'tracked' WHERE id = 'b1'`);
    const r = await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps());
    expect(r.outcome).toBe("claimed");
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM alerts")).toEqual([{ n: 1 }]);
    expect(rows<{ alert_id: string | null }>(f.raw, "SELECT alert_id FROM clone_beacon_hosts")[0]!.alert_id).not.toBeNull();
  });

  it("a beacon whose brand is not in org_brands for its org claims and alerts nothing", async () => {
    const f = fixture();
    f.raw.exec(`DELETE FROM org_brands`);
    const r = await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps());
    expect(r.outcome).toBe("brand_not_owned");
    expect(rows(f.raw, "SELECT * FROM clone_beacon_hosts")).toEqual([]);
    expect(rows(f.raw, "SELECT * FROM alerts")).toEqual([]);
    expect(rows(f.raw, "SELECT host, kind FROM clone_beacon_hits")).toEqual([{ host: "evil.example", kind: "clone" }]);
  });

  it("no active org member: the claim is released, and a later hit (member added) alerts", async () => {
    const f = fixture();
    f.raw.exec(`UPDATE org_members SET status = 'removed'`);
    const r = await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps());
    expect(r.outcome).toBe("claim_released");
    expect(r.firstSighting?.errors).toContain("alert: org has no active member");
    expect(rows(f.raw, "SELECT * FROM clone_beacon_hosts")).toEqual([]);
    f.raw.exec(`UPDATE org_members SET status = 'active'`);
    expect((await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps(T0 + 2000))).outcome).toBe("claim_backoff");
    const r2 = await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps(T0 + CLAIM_RELEASE_BACKOFF_MS + 2000));
    expect(r2.outcome).toBe("claimed");
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM alerts")).toEqual([{ n: 1 }]);
  });

  it("a deduped createAlert (the host's alert already exists, e.g. a lost insert response): the existing alert is stamped and the claim KEPT", async () => {
    const f = fixture();
    f.raw.exec(`INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, source_type, source_id, org_id, status)
      VALUES ('a_old', 'b1', 'u_owner', 'phishing_detected', 'high', 'x', 'x', 'clone_beacon', 'evil.example', 7, 'new')`);
    const r = await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps());
    expect(r.outcome).toBe("claimed");
    expect(r.firstSighting?.alertId).toBe("a_old");
    expect(r.firstSighting?.existingAlert).toBe(true);
    expect(rows(f.raw, "SELECT alert_id, capture_id IS NOT NULL AS cap FROM clone_beacon_hosts")).toEqual([{ alert_id: "a_old", cap: 1 }]);
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM alerts")).toEqual([{ n: 1 }]);
    expect(rows<{ staff_notes: string }>(f.raw, "SELECT staff_notes FROM alerts")[0]!.staff_notes).toContain(String(r.firstSighting!.captureId));
    // No loop: the next hit is a plain claim conflict.
    resetCloneBeaconHitState();
    expect((await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps(T0 + 1000))).outcome).toBe("claim_not_won");
    // The lookup is bounded and seeks idx_alerts_source.
    const lookup = f.log.find((e) => /SELECT a\.id FROM alerts a/.test(e.sql))!.sql;
    const plan = (f.raw.prepare(`EXPLAIN QUERY PLAN ${lookup}`).all("clone_beacon", "evil.example", "phishing_detected", "b1", 7) as Array<{ detail: string }>)
      .map((x) => x.detail).join("\n");
    expect(plan).toMatch(/idx_alerts_source/);
  });

  it("coalescer tail: a burst's last hits on a host that goes quiet are written by the next hit to ANY key", async () => {
    const f = fixture();
    await processCloneBeaconHit(hit("https://login.acme.com/"), f.env, f.deps());
    await processCloneBeaconHit(hit("https://login.acme.com/"), f.env, f.deps(T0 + 1_000));
    await processCloneBeaconHit(hit("https://login.acme.com/"), f.env, f.deps(T0 + 2_000));
    expect(rows(f.raw, "SELECT hits FROM clone_beacon_hits WHERE host = 'login.acme.com'")).toEqual([{ hits: 1 }]);
    // login.acme.com goes quiet; a hit on another host past the interval flushes its tail.
    await processCloneBeaconHit(hit("https://acme-login.net/"), f.env, f.deps(T0 + COALESCE_FLUSH_INTERVAL_MS + 10));
    expect(rows(f.raw, "SELECT host, hits FROM clone_beacon_hits ORDER BY host")).toEqual([
      { host: "acme-login.net", hits: 1 },
      { host: "login.acme.com", hits: 3 },
    ]);
  });

  it("at the daily cap no visitor count lets a host claim (no forgeable corroborated budget); one cap diagnostic per beacon per day", async () => {
    const f = fixture();
    for (let i = 0; i < CLONE_HOST_DAILY_CAP; i++) {
      f.raw.exec(`INSERT INTO clone_beacon_hosts (org_id, brand_id, host, beacon_id, first_seen) VALUES (7, 'b1', 'h${i}.example', '${TOKEN}', '${TODAY} 0${i % 10}:00:00')`);
    }
    const ips = ["198.51.100.7", "192.0.2.44", "203.0.113.50", "198.18.0.9"];
    for (const [k, ip] of ips.entries()) {
      const r = await processCloneBeaconHit(hit("https://real-clone.example/", { ip }), f.env, f.deps(T0 + k * (COALESCE_FLUSH_INTERVAL_MS + 1)));
      expect(r.outcome).toBe("claim_cap_reached");
    }
    expect(rows(f.raw, "SELECT visitor_buckets >= 2 AS many FROM clone_beacon_hits WHERE host = 'real-clone.example'")).toEqual([{ many: 1 }]);
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM alerts")).toEqual([{ n: 0 }]);
    expect(rows(f.raw, "SELECT agent_id, type, severity FROM agent_outputs")).toEqual([{ agent_id: "clone_beacon", type: "diagnostic", severity: "medium" }]);
    const diag = rows<{ summary: string }>(f.raw, "SELECT summary FROM agent_outputs")[0]!.summary;
    expect(diag).toContain("Main login");
    expect(diag).not.toContain(TOKEN);
    expect(diag).not.toMatch(/corroborat|distinct visitors/i);
    expect(await f.kv.get(cloneBeaconCapDiagKvKey(TOKEN, TODAY))).not.toBeNull();
    // A new isolate on the same day: the KV stamp keeps it at one diagnostic.
    resetCloneBeaconHitState();
    await processCloneBeaconHit(hit("https://third.example/", { ip: "203.0.113.51" }), f.env, f.deps(T0 + 9 * COALESCE_FLUSH_INTERVAL_MS));
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM agent_outputs")).toEqual([{ n: 1 }]);
  });

  it("the cap pre-check reads the PRIMARY, never the replica", async () => {
    const f = fixture();
    const readDb = new Proxy(f.db, {
      get(target, prop, recv) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql === CLONE_HOSTS_DAY_COUNT_SQL) throw new Error("replica must not be used for the cap");
            return target.prepare(sql);
          };
        }
        return Reflect.get(target, prop, recv);
      },
    });
    const r = await processCloneBeaconHit(hit("https://evil.example/"), f.env, { ...f.deps(), readDb });
    expect(r.outcome).toBe("claimed");
  });

  it("a claim that loses to the cap (race) is claim_cap_reached and NOT memoized; a genuine conflict is claim_not_won and memoized", async () => {
    const f = fixture();
    // The pre-check says "room left", but by claim time the cap is full.
    let lie = true;
    const writeDb = new Proxy(f.db, {
      get(target, prop, recv) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql === CLONE_HOSTS_DAY_COUNT_SQL && lie) return target.prepare("SELECT 0 AS n WHERE ? IS NOT NULL OR ? OR ? OR ?");
            return target.prepare(sql);
          };
        }
        return Reflect.get(target, prop, recv);
      },
    });
    for (let i = 0; i < CLONE_HOST_DAILY_CAP; i++) {
      f.raw.exec(`INSERT INTO clone_beacon_hosts (org_id, brand_id, host, beacon_id, first_seen) VALUES (7, 'b1', 'h${i}.example', '${TOKEN}', '${TODAY} 0${i % 10}:00:00')`);
    }
    const r1 = await processCloneBeaconHit(hit("https://race.example/"), f.env, { ...f.deps(), writeDb });
    expect(r1.outcome).toBe("claim_cap_reached");
    // Not memoized: once there is room again, the same isolate claims.
    f.raw.exec(`DELETE FROM clone_beacon_hosts`);
    lie = false;
    const r2 = await processCloneBeaconHit(hit("https://race.example/"), f.env, { ...f.deps(T0 + 1000), writeDb });
    expect(r2.outcome).toBe("claimed");
    // Genuine conflict (claimed by another isolate): the row exists → claim_not_won, memoized.
    resetCloneBeaconHitState();
    f.raw.exec(`INSERT INTO clone_beacon_hosts (org_id, brand_id, host, beacon_id, first_seen) VALUES (7, 'b1', 'other-isolate.example', '${TOKEN}', '${TODAY} 09:00:00')`);
    const r3 = await processCloneBeaconHit(hit("https://other-isolate.example/"), f.env, f.deps(T0 + 2000));
    expect(r3.outcome).toBe("claim_not_won");
    const claims = f.log.filter((e) => /INSERT INTO clone_beacon_hosts/.test(e.sql)).length;
    expect((await processCloneBeaconHit(hit("https://other-isolate.example/"), f.env, f.deps(T0 + 3000))).outcome).toBe("claim_not_won");
    expect(f.log.filter((e) => /INSERT INTO clone_beacon_hosts/.test(e.sql)).length).toBe(claims); // memo: no new claim
  });

  it("per-beacon per-day distinct-host cap in clone_beacon_hits folds new CLONE hosts into (other); official hosts never fold", async () => {
    const f = fixture();
    const stmt = f.raw.prepare(`INSERT INTO clone_beacon_hits (beacon_id, host, day, kind, hits, first_seen, last_seen) VALUES (?, ?, ?, 'clone', 1, 'x', 'x')`);
    for (let i = 0; i < 200; i++) stmt.run(TOKEN, `seed${i}.example`, TODAY);
    await processCloneBeaconHit(hit("https://login.acme.com/"), f.env, f.deps());
    await processCloneBeaconHit(hit("https://fresh-forged.example/", { ip: "192.0.2.77" }), f.env, f.deps(T0 + 1));
    expect(rows(f.raw, "SELECT host, kind, hits FROM clone_beacon_hits WHERE host NOT LIKE 'seed%' ORDER BY host, kind")).toEqual([
      { host: "(other)", kind: "clone", hits: 1 },
      { host: "login.acme.com", kind: "official", hits: 1 },
    ]);
  });

  it("~200 forged hosts can't fold a CLAIMED host into (other)", async () => {
    const f = fixture();
    const first = await processCloneBeaconHit(hit("https://real-clone.example/"), f.env, f.deps());
    expect(first.outcome).toBe("claimed");
    const D2 = T0 + DAY;
    const day2 = "2026-12-11";
    const stmt = f.raw.prepare(`INSERT INTO clone_beacon_hits (beacon_id, host, day, kind, hits, first_seen, last_seen) VALUES (?, ?, ?, 'clone', 1, 'x', 'x')`);
    for (let i = 0; i < 200; i++) stmt.run(TOKEN, `forged${i}.example`, day2);
    await processCloneBeaconHit(hit("https://real-clone.example/", { ip: "192.0.2.5" }), f.env, f.deps(D2));
    expect(rows(f.raw, `SELECT host, hits FROM clone_beacon_hits WHERE day = '${day2}' AND host NOT LIKE 'forged%'`)).toEqual([
      { host: "real-clone.example", hits: 1 },
    ]);
  });

  it("a deduped beacon capture names the EXISTING capture of the page in staff_notes", async () => {
    const f = fixture();
    f.raw.exec(`INSERT INTO page_captures (id, threat_id, target_url, target_key, status, attempts, queued_at, created_at)
      VALUES ('pc_feed', 't_feed', 'https://evil.example/', 'evil.example/', 'captured', 1, '${TODAY} 09:00:00', '${TODAY} 09:00:00')`);
    const r = await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps());
    expect(r.outcome).toBe("claimed");
    expect(r.firstSighting?.captureId).toBeNull();
    expect(r.firstSighting?.existingCaptureId).toBe("pc_feed");
    expect(rows<{ staff_notes: string }>(f.raw, "SELECT staff_notes FROM alerts")[0]!.staff_notes).toContain("pc_feed");
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM page_captures")).toEqual([{ n: 1 }]);
  });

  it("a deduped beacon capture whose existing capture already FINISHED showing a login form is evaluated at once", async () => {
    const f = fixture();
    f.raw.exec(`INSERT INTO page_captures (id, threat_id, target_url, target_key, status, attempts, queued_at, created_at, page_state, page_state_reason, has_password_field)
      VALUES ('pc_done', NULL, 'https://evil.example/', 'evil.example/', 'captured', 1, '${TODAY} 09:00:00', '${TODAY} 09:00:00', 'live_login', 'password_field', 1)`);
    const r = await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps());
    expect(r.outcome).toBe("claimed");
    expect(r.firstSighting?.existingCaptureId).toBe("pc_done");
    expect(r.firstSighting?.loginChecks?.[0]?.outcome).toBe("noted"); // the alert is open
    expect(rows(f.raw, "SELECT capture_id, login_notified_capture_id FROM clone_beacon_hosts")).toEqual([{ capture_id: "pc_done", login_notified_capture_id: "pc_done" }]);
    expect(rows<{ staff_notes: string }>(f.raw, "SELECT staff_notes FROM alerts")[0]!.staff_notes).toMatch(/pc_done[\s\S]*shows a login form/);
  });

  // ── Re-check closed hosts (item 2) ──

  it("re-check: a claimed host whose alert was CLOSED and keeps receiving clone hits gets a fresh target-only capture, at most once per 72 h", async () => {
    const f = fixture();
    const first = await processCloneBeaconHit(hit("https://www.evil.example/"), f.env, f.deps());
    const firstAlert = first.firstSighting!.alertId!;

    // Alert still open: a later hit re-checks nothing.
    resetCloneBeaconHitState();
    const open = await processCloneBeaconHit(hit("https://www.evil.example/", { ip: "198.51.100.1" }), f.env, f.deps(T0 + DAY));
    expect(open.rechecks).toBeUndefined();
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM page_captures")).toEqual([{ n: 1 }]);

    f.raw.exec(`UPDATE alerts SET status = 'resolved' WHERE id = '${firstAlert}'`);
    resetCloneBeaconHitState();
    const D2 = T0 + DAY + 10 * 60_000;
    const r = await processCloneBeaconHit(hit("https://www.evil.example/", { ip: "198.51.100.1" }), f.env, f.deps(D2));
    expect(r.rechecks).toHaveLength(1);
    expect(r.rechecks![0]!.outcome).toBe("queued");
    const capId = r.rechecks![0]!.captureId!;
    expect(rows(f.raw, `SELECT threat_id, target_url, status FROM page_captures WHERE id = '${capId}'`)).toEqual([
      { threat_id: null, target_url: "https://www.evil.example/", status: "queued" },
    ]);
    expect(rows(f.raw, "SELECT capture_id, last_recapture_at, alert_id FROM clone_beacon_hosts")).toEqual([
      { capture_id: capId, last_recapture_at: "2026-12-11 10:10:00", alert_id: firstAlert },
    ]);
    // No new ALERT from hits alone — that is decided by the capture.
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM alerts")).toEqual([{ n: 1 }]);

    // Forged hits from many networks inside 72 h: nothing more (new isolates too).
    for (const [k, ip] of ["192.0.2.1", "203.0.113.7", "198.18.0.1"].entries()) {
      resetCloneBeaconHitState();
      const again = await processCloneBeaconHit(hit("https://www.evil.example/", { ip }), f.env, f.deps(D2 + (k + 1) * 3_600_000));
      expect(again.rechecks).toBeUndefined();
    }
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM page_captures")).toEqual([{ n: 2 }]);

    // After 72 h: one more.
    resetCloneBeaconHitState();
    const later = await processCloneBeaconHit(hit("https://www.evil.example/", { ip: "192.0.2.9" }), f.env, f.deps(D2 + 72 * 3_600_000 + 1000));
    expect(later.rechecks?.[0]?.outcome).toBe("queued");
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM page_captures")).toEqual([{ n: 3 }]);
    for (const b of f.binds) expect(b.binds, b.sql).toBe(b.placeholders);
  });

  it("re-check: at most RECHECK_DAILY_CAP_PER_BEACON per beacon per UTC day (atomic, in the UPDATE)", async () => {
    const f = fixture();
    const first = await processCloneBeaconHit(hit("https://evil.example/"), f.env, f.deps());
    f.raw.exec(`UPDATE alerts SET status = 'false_positive' WHERE id = '${first.firstSighting!.alertId}'`);
    const D2 = T0 + DAY;
    for (let i = 0; i < RECHECK_DAILY_CAP_PER_BEACON; i++) {
      f.raw.exec(`INSERT INTO clone_beacon_hosts (org_id, brand_id, host, beacon_id, first_seen, last_recapture_at)
        VALUES (7, 'b1', 'r${i}.example', '${TOKEN}', '${TODAY} 01:00:00', '2026-12-11 0${i % 10}:00:00')`);
    }
    resetCloneBeaconHitState();
    const r = await processCloneBeaconHit(hit("https://evil.example/", { ip: "198.51.100.1" }), f.env, f.deps(D2 + 10 * 3_600_000));
    expect(r.rechecks).toBeUndefined();
    expect(rows(f.raw, "SELECT last_recapture_at FROM clone_beacon_hosts WHERE host = 'evil.example'")).toEqual([{ last_recapture_at: null }]);
    // Next UTC day the budget is fresh.
    resetCloneBeaconHitState();
    const r2 = await processCloneBeaconHit(hit("https://evil.example/", { ip: "198.51.100.1" }), f.env, f.deps(D2 + DAY));
    expect(r2.rechecks?.[0]?.outcome).toBe("queued");
  });

  it("re-check claim binds its placeholders and seeks the per-beacon re-check index", () => {
    const f = fixture();
    const seen: string[] = [];
    const db = { prepare: (sql: string) => { seen.push(sql); return f.db.prepare(sql); } } as unknown as D1Database;
    cloneHostRecheckClaimStmt(db, { orgId: 7, brandId: "b1", host: "h", now: T0 });
    expect(seen).toEqual([CLONE_HOST_RECHECK_CLAIM_SQL]);
    expect(f.binds.at(-1)).toMatchObject({ binds: 11, placeholders: 11 });
    const plan = (f.raw.prepare(`EXPLAIN QUERY PLAN ${CLONE_HOST_RECHECK_CLAIM_SQL}`)
      .all("x", 7, "b1", "h", "resolved", "false_positive", "c", "s", "e", 10, 10) as Array<{ detail: string }>)
      .map((x) => x.detail).join("\n");
    expect(plan).toMatch(/idx_clone_beacon_hosts_beacon_recapture/);
    expect(plan).not.toMatch(/SCAN (x|clone_beacon_hosts)(?! USING)/);
  });

  it("the old bucket-based re-alert is gone (realerted_at is no longer written)", () => {
    const src = readFileSync(resolve(__dirname, "../src/handlers/cloneBeaconHit.ts"), "utf8");
    expect(src).not.toMatch(/realerted_at|visited again|maybeRealertCloneHost/);
  });
});

// ─── Capture-state re-alert (item 1) ──────────────────────────────────

describe.skipIf(!hasSqlite())("capture-state re-alert (onCloneBeaconCaptureFinalized)", () => {
  async function claimed(f: Fixture): Promise<{ alertId: string; captureId: string }> {
    const r = await processCloneBeaconHit(hit("https://www.evil.example/"), f.env, f.deps());
    return { alertId: r.firstSighting!.alertId!, captureId: r.firstSighting!.captureId! };
  }
  const login = (f: Fixture, captureId: string, now = T0 + 3_600_000) =>
    onCloneBeaconCaptureFinalized(f.env, f.db, captureId, "live_login", "password_field", 1, { now });

  it("isCloneLoginEvidence: live_login, or other / login_page with a password field — never the vendor's own page", () => {
    expect(isCloneLoginEvidence("live_login", "kit_match", 0)).toBe(true);
    expect(isCloneLoginEvidence("other", "login_page", 1)).toBe(true);
    expect(isCloneLoginEvidence("other", "login_page", 0)).toBe(false);
    expect(isCloneLoginEvidence("other", "redirected_to_official_idp", 2)).toBe(false);
    expect(isCloneLoginEvidence("other", "identity_field", 0)).toBe(false);
    expect(isCloneLoginEvidence("takedown", null, 1)).toBe(false);
    expect(isCloneLoginEvidence(null, null, 1)).toBe(false);
  });

  it("a non-login capture touches no D1 at all", async () => {
    const f = fixture();
    const db = { prepare: () => { throw new Error("no D1 expected"); } } as unknown as D1Database;
    expect(await onCloneBeaconCaptureFinalized(f.env, db, "pc_x", "parked_or_empty", "domain_for_sale", 0)).toEqual([]);
    expect(await onCloneBeaconCaptureFinalized(f.env, db, "pc_x", "other", "rendered", 0)).toEqual([]);
  });

  it("OPEN alert: the login-form capture appends a staff note (once per capture), no new alert", async () => {
    const f = fixture();
    const { alertId, captureId } = await claimed(f);
    const r = await login(f, captureId);
    expect(r).toEqual([{ host: "evil.example", orgId: 7, outcome: "noted", alertId }]);
    const notes = rows<{ staff_notes: string; severity: string }>(f.raw, "SELECT staff_notes, severity FROM alerts")[0]!;
    expect(notes.staff_notes.split("\n")).toHaveLength(2); // the first-sighting note + this one
    expect(notes.staff_notes).toContain(`page capture ${captureId} of www.evil.example shows a login form (live_login / password_field)`);
    expect(notes.severity).toBe("high");
    expect((await login(f, captureId))[0]!.outcome).toBe("already_handled");
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM alerts")).toEqual([{ n: 1 }]);
  });

  it("CLOSED alert: ONE new alert per capture ('the host you closed now serves a login form'); a later capture can alert again", async () => {
    const f = fixture();
    const { alertId, captureId } = await claimed(f);
    f.raw.exec(`UPDATE alerts SET status = 'resolved' WHERE id = '${alertId}'`);
    const r = await login(f, captureId);
    expect(r[0]!.outcome).toBe("realerted");
    const a2 = r[0]!.alertId!;
    const alert = rows<Record<string, unknown>>(f.raw, `SELECT status, severity, title, summary, details, staff_notes, source_id, org_id FROM alerts WHERE id = '${a2}'`)[0]!;
    expect(alert).toMatchObject({ status: "new", severity: "high", source_id: "evil.example", org_id: 7 });
    expect(alert.title).toBe("The host you closed now serves a login form: www[.]evil[.]example");
    expect(String(alert.summary)).not.toContain("www.evil.example");
    expect(JSON.parse(String(alert.details))).toMatchObject({ host: "www.evil.example", previous_alert_id: alertId, verification: "login_form_captured" });
    expect(String(alert.staff_notes)).toContain(captureId);
    expect(rows(f.raw, "SELECT alert_id, login_notified_capture_id FROM clone_beacon_hosts")).toEqual([{ alert_id: a2, login_notified_capture_id: captureId }]);

    // Same capture again (a retried finalize): nothing.
    expect((await login(f, captureId))[0]!.outcome).toBe("already_handled");
    // The customer closes it again; a LATER capture showing a login form alerts again (no lifetime one-shot).
    f.raw.exec(`UPDATE alerts SET status = 'false_positive' WHERE id = '${a2}'`);
    f.raw.exec(`UPDATE clone_beacon_hosts SET capture_id = 'pc_later'`);
    const r3 = await onCloneBeaconCaptureFinalized(f.env, f.db, "pc_later", "other", "login_page", 1, { now: T0 + 5 * 86_400_000 });
    expect(r3[0]!.outcome).toBe("realerted");
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM alerts")).toEqual([{ n: 3 }]);
    for (const b of f.binds) expect(b.binds, b.sql).toBe(b.placeholders);
  });

  it("CLOSED but another OPEN alert for the host exists (dedupe): that alert is resolved and noted — no loop", async () => {
    const f = fixture();
    const { alertId, captureId } = await claimed(f);
    f.raw.exec(`UPDATE alerts SET status = 'resolved' WHERE id = '${alertId}'`);
    f.raw.exec(`INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, source_type, source_id, org_id, status)
      VALUES ('a_open', 'b1', 'u_owner', 'phishing_detected', 'high', 'x', 'x', 'clone_beacon', 'evil.example', 7, 'investigating')`);
    const r = await login(f, captureId);
    expect(r[0]).toMatchObject({ outcome: "existing_noted", alertId: "a_open" });
    expect(rows(f.raw, "SELECT alert_id FROM clone_beacon_hosts")).toEqual([{ alert_id: "a_open" }]);
    expect(rows<{ staff_notes: string }>(f.raw, "SELECT staff_notes FROM alerts WHERE id = 'a_open'")[0]!.staff_notes).toContain(captureId);
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM alerts")).toEqual([{ n: 2 }]);
  });

  it("no active member: no alert, the per-capture guard is released", async () => {
    const f = fixture();
    const { alertId, captureId } = await claimed(f);
    f.raw.exec(`UPDATE alerts SET status = 'resolved' WHERE id = '${alertId}'`);
    f.raw.exec(`UPDATE org_members SET status = 'removed'`);
    const r = await login(f, captureId);
    expect(r[0]!.outcome).toBe("failed");
    expect(r[0]!.errors).toContain("alert: org has no active member");
    expect(rows(f.raw, "SELECT login_notified_capture_id FROM clone_beacon_hosts")).toEqual([{ login_notified_capture_id: null }]);
  });

  it("the brand left the org: settled, no alert", async () => {
    const f = fixture();
    const { alertId, captureId } = await claimed(f);
    f.raw.exec(`UPDATE alerts SET status = 'resolved' WHERE id = '${alertId}'`);
    f.raw.exec(`DELETE FROM org_brands`);
    expect((await login(f, captureId))[0]!.outcome).toBe("not_owned");
    expect(rows(f.raw, "SELECT COUNT(*) AS n FROM alerts")).toEqual([{ n: 1 }]);
  });

  it("end to end: runPageCapture finalizing the beacon's target-only capture with a password form re-alerts a CLOSED host", async () => {
    const f = fixture();
    const { alertId, captureId } = await claimed(f);
    f.raw.exec(`UPDATE alerts SET status = 'resolved' WHERE id = '${alertId}'`);
    const page = {
      finalUrl: "https://www.evil.example/", httpStatus: 200, redirectChain: ["https://www.evil.example/"],
      title: "Sign in", formActions: [""], bodyText: "Sign in to continue. Email Password", html: "<html><body><form><input type=password></form></body></html>",
      desktopPng: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]), mobilePng: null, blockedNavigation: null,
      passwordFields: 1, identityInputs: 1, identityNearForm: true,
    } as RawCapture;
    const driver: CaptureDriver = { async open() { return { async capture() { return page; }, async close() { /* no-op */ } }; } };
    const env = {
      ...f.env,
      DB: Object.assign(f.db, { withSession: () => f.db }),
      BROWSER: { fetch: async () => new Response("") } as unknown as Fetcher,
      PHISH_CAPTURES: { put: async () => ({}), delete: async () => undefined } as unknown as R2Bucket,
    } as unknown as Env;
    const at = new Date(T0 + 3_600_000);
    const stats = await runPageCapture(env, { driver, now: () => at, scheduledTime: at, resolve: async () => ["93.184.216.34"] });
    expect(stats.captured).toBe(1);
    const cap = rows<Record<string, unknown>>(f.raw, `SELECT page_state, page_state_reason FROM page_captures WHERE id = '${captureId}'`)[0]!;
    expect(["live_login", "other"]).toContain(cap.page_state);
    const all = rows<Record<string, unknown>>(f.raw, "SELECT id, status, title FROM alerts ORDER BY created_at, id");
    expect(all).toHaveLength(2);
    expect(all.find((x) => x.id !== alertId)).toMatchObject({ status: "new", title: "The host you closed now serves a login form: www[.]evil[.]example" });
    expect(rows(f.raw, "SELECT login_notified_capture_id FROM clone_beacon_hosts")).toEqual([{ login_notified_capture_id: captureId }]);
  });

  it("the host lookup by capture id is one partial-index seek", () => {
    const f = fixture();
    const plan = (f.raw.prepare(`EXPLAIN QUERY PLAN ${CLONE_HOSTS_BY_CAPTURE_SQL}`).all("pc_x", 10) as Array<{ detail: string }>)
      .map((x) => x.detail).join("\n");
    expect(plan).toMatch(/idx_clone_beacon_hosts_capture/);
  });

  it("runPageCapture calls the hook after evidence linking, gated on a login form (source pinned)", () => {
    const src = readFileSync(resolve(__dirname, "../src/lib/page-capture.ts"), "utf8");
    const link = src.indexOf("stats.evidence_linked += await linkCaptureEvidence(");
    const gate = src.indexOf("if (isCloneLoginCapture(state, reason, raw.passwordFields ?? 0))", link);
    const call = src.indexOf("onCloneBeaconCaptureFinalized(env, db, row.id, state, reason", gate);
    const after = src.indexOf("await afterCapture(db, row, state, reason, clock(), stats);", call);
    expect(link).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(link);
    expect(call).toBeGreaterThan(gate);
    expect(after).toBeGreaterThan(call);
    expect(src.slice(gate, after)).toMatch(/catch \{/);
  });
});

describe("handler wiring", () => {
  it("checks the browser filter and the MAC before the beacon lookup (source order pinned)", () => {
    const src = readFileSync(resolve(__dirname, "../src/handlers/cloneBeaconHit.ts"), "utf8");
    const body = src.slice(src.indexOf("export async function processCloneBeaconHit"));
    const browser = body.indexOf("isLikelyBrowserImageFetch(request)");
    const mac = body.indexOf("verifyBeaconToken(env, token)");
    const lookup = body.indexOf("lookupCloneBeacon(");
    expect(browser).toBeGreaterThan(0);
    expect(mac).toBeGreaterThan(browser);
    expect(lookup).toBeGreaterThan(mac);
    expect(src).toMatch(/bypassTierGate: true/);
  });
});
