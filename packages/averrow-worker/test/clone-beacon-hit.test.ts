import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Router } from "itty-router";
import type { IRequest } from "itty-router";
import type { Env } from "../src/types";
import {
  BEACON_GIF_BYTES,
  CLONE_BEACON_SOURCE_TYPE,
  beaconGifResponse,
  buildCloneBeaconAlertContent,
  processCloneBeaconHit,
  resetCloneBeaconHitState,
} from "../src/handlers/cloneBeaconHit";
import {
  BeaconRequestLimiter,
  CLONE_HOST_DAILY_CAP,
  COALESCE_FLUSH_INTERVAL_MS,
  CloneBeaconHitCoalescer,
  resetCloneBeaconLookupCache,
  runCloneBeaconHitsRetention,
} from "../src/lib/clone-beacon";
import { registerPublicRoutes } from "../src/routes/public";
import { applySecurityHeaders } from "../src/middleware/security";
import { d1FromSqlite, fakeKv, hasSqlite, openMigratedDb, type SqliteDb, type StatementLogEntry } from "./sqlite-d1-harness";

const TOKEN = "AbCdEfGhIjKlMnOpQrStUv";
const REVOKED = "RrRrRrRrRrRrRrRrRrRrRr";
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
  raw.exec(`INSERT INTO brand_safe_domains (brand_id, domain, source) VALUES ('b1', 'acme-login.net', 'manual')`);
  raw.exec(`INSERT INTO clone_beacons (id, org_id, brand_id, label, allowed_hosts_json) VALUES ('${TOKEN}', 7, 'b1', 'Main login', '["partner.example"]')`);
  raw.exec(`INSERT INTO clone_beacons (id, org_id, brand_id, label, revoked_at) VALUES ('${REVOKED}', 7, 'b1', 'Old', '2026-12-01 00:00:00')`);
  const log: StatementLogEntry[] = [];
  const binds: Fixture["binds"] = [];
  const db = arityChecked(d1FromSqlite(raw, { log }), binds);
  const kv = fakeKv();
  const env = { DB: db, CACHE: kv, JWT_SECRET: "test-secret-0123456789abcdef0123456789" } as unknown as Env;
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
      `/r/ZZZZZZZZZZZZZZZZZZZZZZ.gif`,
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
    const r = await processCloneBeaconHit(hit("https://evil.example/", { token: "ZZZZZZZZZZZZZZZZZZZZZZ" }), env, deps);
    expect(r.outcome).toBe("rate_limited");
    expect(f.log.length).toBe(before.log);
    expect(kvReads).toBe(before.kv);
  });

  it("unknown and revoked tokens do nothing but the lookup", async () => {
    const f = fixture();
    expect((await processCloneBeaconHit(hit("https://evil.example/", { token: "ZZZZZZZZZZZZZZZZZZZZZZ" }), f.env, f.deps())).outcome).toBe("unknown_token");
    expect((await processCloneBeaconHit(hit("https://evil.example/", { token: REVOKED }), f.env, f.deps())).outcome).toBe("unknown_token");
    expect((await processCloneBeaconHit(hit("https://evil.example/", { path: "/r/x.gif" }), f.env, f.deps())).outcome).toBe("malformed");
    expect(rows(f.raw, "SELECT * FROM clone_beacon_hits")).toEqual([]);
    expect(rows(f.raw, "SELECT * FROM alerts")).toEqual([]);
  });

  it("non-browser hits are not counted at all", async () => {
    const f = fixture();
    const r = await processCloneBeaconHit(hit("https://evil.example/", { browser: false }), f.env, f.deps());
    expect(r.outcome).toBe("not_browser");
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

    const alerts = rows<Record<string, unknown>>(f.raw,
      "SELECT id, brand_id, org_id, user_id, alert_type, severity, status, source_type, source_id, title, summary, details, staff_notes, resolution_notes FROM alerts");
    expect(alerts).toHaveLength(1);
    const a = alerts[0]!;
    expect(a).toMatchObject({
      brand_id: "b1", org_id: 7, user_id: "u_owner", alert_type: "phishing_detected", severity: "high",
      status: "new", source_type: CLONE_BEACON_SOURCE_TYPE, source_id: "acme-secure-login.example", resolution_notes: null,
    });
    expect(hosts[0]!.alert_id).toBe(a.id);
    expect(String(a.summary)).toMatch(/reported by the visitor's browser/);
    expect(String(a.summary)).toMatch(/lead to verify/);
    expect(String(a.summary)).toMatch(/unverified|not been verified/);
    for (const text of [a.title, a.summary, a.details]) expect(String(text)).not.toContain(TOKEN);
    for (const text of [a.title, a.summary]) expect(String(text).toLowerCase()).not.toMatch(/beacon|referer|css|gif/);
    expect(JSON.parse(String(a.details))).toEqual({
      host: "acme-secure-login.example", first_seen: "2026-12-10 10:00:00", beacon_label: "Main login", verification: "unverified",
    });

    const caps = rows<Record<string, unknown>>(f.raw, "SELECT id, threat_id, target_url, target_key, status FROM page_captures");
    expect(caps).toEqual([{
      id: r.firstSighting!.captureId, threat_id: null, target_url: "https://acme-secure-login.example/",
      target_key: "acme-secure-login.example/", status: "queued",
    }]);
    expect(String(a.staff_notes)).toContain(String(r.firstSighting!.captureId));

    expect(rows(f.raw, "SELECT * FROM threats")).toEqual([]);
    expect(rows(f.raw, "SELECT threat_count FROM brands WHERE id = 'b1'")).toEqual([{ threat_count: 5 }]);
    expect(rows(f.raw, "SELECT host, kind, hits FROM clone_beacon_hits")).toEqual([{ host: "acme-secure-login.example", kind: "clone", hits: 1 }]);

    // SQL bind arity for every statement the path bound.
    expect(f.binds.length).toBeGreaterThan(5);
    for (const b of f.binds) expect(b.binds, b.sql).toBe(b.placeholders);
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

  it("a failing alert write never throws out of the background work", async () => {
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
    expect(r.outcome).toBe("claimed");
    expect(r.firstSighting?.alertId).toBeNull();
    expect(r.firstSighting?.errors.some((e) => e.startsWith("alert:"))).toBe(true);
    expect(rows(f.raw, "SELECT alert_id FROM clone_beacon_hosts")).toEqual([{ alert_id: null }]);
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
    expect(c.title).toContain("x.example");
    expect(c.summary).toContain("served from x.example");
    expect(c.details.verification).toBe("unverified");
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
