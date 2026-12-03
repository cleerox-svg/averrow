/**
 * Cloudflare Email Routing trap-rejection feed (feeds/cf_email_routing.ts,
 * migration 0346), its retention (lib/email-routing-retention.ts) and the
 * `routing_rejections` stats block (lib/email-routing-stats.ts).
 *
 * Fixture rows follow the documented emailRoutingAdaptive shape
 * (developers.cloudflare.com/analytics/graphql-api/tutorials/querying-email-routing):
 * `from` with a display name, `status` camelCase (`deliveryFailed`),
 * isSpam as 0/1, spamScore numeric. `ruleMatched` / `isNDR` are present in the
 * fixture but no longer selected (an unknown field fails the whole query).
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  cf_email_routing,
  runCfEmailRouting,
  parseRoutingRow,
  parseAddress,
  isStoredStatus,
  classifyRecipient,
  readStartMs,
  advanceCursor,
  isTrapRecipient,
  readZone,
  ADDRESS_MAX,
  FIELD_MAX,
  RUN_BUDGET_MS,
  isGraphqlAuthError,
  resolveEmailAnalyticsToken,
  cursorKey,
  zoneIdKey,
  PAGE_LIMIT,
  MAX_ROWS_PER_ZONE,
  BACKFILL_DAYS,
  OVERLAP_MS,
} from "../src/feeds/cf_email_routing";
import { feedModules } from "../src/feeds";
import { HONEYPOT_STATIC_LOCAL_PARTS, WORKER_ROUTED_MAIL_DOMAINS, serveHoneypotPage } from "../src/honeypot";
import { inboundMailRoute } from "../src/lib/inbound-mail-route";
import { purgeExpiredEmailRoutingEvents } from "../src/lib/email-routing-retention";
import { computeRoutingRejections } from "../src/lib/email-routing-stats";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import type { Env } from "../src/types";

const ZONES: Record<string, string> = {
  "averrow.ca": "zone-averrow",
  "lrxradar.com": "zone-lrx",
  "trustradar.ca": "zone-trust",
};

function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    datetime: "2026-12-03T10:00:00Z",
    sessionId: "S1",
    messageId: "<m1@x>",
    from: "Bad Guy <Spoof@Evil.example>",
    to: "info-cp01@averrow.ca",
    subject: "Invoice",
    status: "rejected",
    action: "drop",
    ruleMatched: "r1",
    spf: "fail",
    dkim: "none",
    dmarc: "fail",
    arc: "none",
    errorDetail: "DMARC policy reject",
    isSpam: 1,
    isNDR: 0,
    spamScore: 7.5,
    ...over,
  };
}

// ─── Pure helpers ──────────────────────────────────────────────────

describe("parsing", () => {
  it("parses a dataset row, lowercasing the status and stripping the display name", () => {
    const e = parseRoutingRow(row({ status: "deliveryFailed" }))!;
    expect(e.status).toBe("deliveryfailed");
    expect(e.from).toBe("spoof@evil.example");
    expect(e.fromDomain).toBe("evil.example");
    expect(e.to).toBe("info-cp01@averrow.ca");
    expect(e.toLocal).toBe("info-cp01");
    expect(e.eventKey).toBe("S1");
    expect(e.isSpam).toBe(1);
    expect(e.spamScore).toBe(7.5);
  });

  it("falls back to datetime|messageId when sessionId is empty, truncates subject, rejects rows without datetime/status", () => {
    const e = parseRoutingRow(row({ sessionId: "", subject: "x".repeat(900) }))!;
    expect(e.eventKey).toBe("2026-12-03T10:00:00Z|<m1@x>");
    expect(e.subject).toHaveLength(300);
    expect(parseRoutingRow(row({ datetime: null }))).toBeNull();
    expect(parseRoutingRow(row({ status: "" }))).toBeNull();
    expect(parseRoutingRow("nope")).toBeNull();
  });

  it("length-caps every stored attacker-controlled string", () => {
    const long = "x".repeat(2000);
    const e = parseRoutingRow(row({
      from: `${"a".repeat(400)}@evil.example`, to: `${"b".repeat(400)}@averrow.ca`,
      sessionId: long, messageId: long, action: long, spf: long, dkim: long, dmarc: long, arc: long,
      errorDetail: long, subject: long, status: `rejected${long}`,
    }))!;
    expect(e.from).toHaveLength(ADDRESS_MAX);
    expect(e.to).toHaveLength(ADDRESS_MAX);
    for (const v of [e.eventKey, e.messageId, e.action, e.spf, e.dkim, e.dmarc, e.arc, e.status]) expect(v!.length).toBe(FIELD_MAX);
    expect(e.subject).toHaveLength(300);
    expect(e.errorDetail).toHaveLength(500);
    // Fallback key (no sessionId) stays bounded too.
    expect(parseRoutingRow(row({ sessionId: "", messageId: long }))!.eventKey.length).toBeLessThanOrEqual(FIELD_MAX * 2);
  });

  it("only spam-trap recipients are trap traffic — the Worker's own email() routing", () => {
    for (const to of [
      "dmarc_rua@averrow.ca", "DMARC_RUA@trustradar.ca",
      "abuse@averrow.ca", "phishing@lrxradar.com", "report@averrow.ca", "Security@trustradar.ca",
      "report-acme@averrow.ca", "abuse-acme@averrow.ca", "verify-acme@averrow.ca", "verify_acme@averrow.ca",
    ]) {
      expect(isTrapRecipient(to), to).toBe(false);
      expect(inboundMailRoute(to)).not.toBe("spam_trap");
    }
    expect(inboundMailRoute("dmarc_rua@averrow.ca")).toBe("dmarc_rua");
    expect(inboundMailRoute("report-acme@averrow.ca")).toBe("abuse_mailbox");
    for (const to of ["info-cp01@averrow.ca", "ceo@averrow.ca", "reporter@averrow.ca", "abuser@averrow.ca", "dmarc_rua@lrxradar.com", ""]) {
      expect(isTrapRecipient(to), to).toBe(true);
    }
  });

  it("advanceCursor never moves a cursor backwards", () => {
    expect(advanceCursor(null, "2026-12-03T10:00:00.000Z")).toBe("2026-12-03T10:00:00.000Z");
    expect(advanceCursor("garbage", "2026-12-03T10:00:00.000Z")).toBe("2026-12-03T10:00:00.000Z");
    expect(advanceCursor("2026-12-03T09:00:00.000Z", "2026-12-03T10:00:00.000Z")).toBe("2026-12-03T10:00:00.000Z");
    expect(advanceCursor("2026-12-03T11:00:00.000Z", "2026-12-03T10:00:00.000Z")).toBeNull();
    expect(advanceCursor("2026-12-03T10:00:00.000Z", "2026-12-03T10:00:00.000Z")).toBeNull();
    expect(advanceCursor("2026-12-03T10:00:00.000Z", null)).toBeNull();
  });

  it("parseAddress handles bare, bracketed and invalid input", () => {
    expect(parseAddress("a@b.c")).toBe("a@b.c");
    expect(parseAddress("<A@B.C>")).toBe("a@b.c");
    expect(parseAddress("no address")).toBeNull();
    expect(parseAddress(42)).toBeNull();
  });

  it("stores only events that did not reach a destination or the Worker (case-insensitive)", () => {
    for (const s of ["delivered", "Forwarded", "HANDLED"]) expect(isStoredStatus(s)).toBe(false);
    for (const s of ["rejected", "dropped", "error", "deliveryFailed", "somethingNew"]) expect(isStoredStatus(s)).toBe(true);
  });

  it("classifies recipients: planted seed, static honeypot address, else guessed", () => {
    const planted = new Set(["paste-c012-amz-0318@trustradar.ca"]);
    expect(classifyRecipient("Paste-C012-AMZ-0318@trustradar.ca", planted)).toBe("planted_seed");
    expect(classifyRecipient("hr-hp01@lrxradar.com", planted)).toBe("static");
    expect(classifyRecipient("spider-honey-team-20261203@averrow.ca", planted)).toBe("static");
    expect(classifyRecipient("hr-hp01@gmail.com", planted)).toBe("guessed");
    expect(classifyRecipient("ceo@averrow.ca", planted)).toBe("guessed");
  });

  it("every static local part is published by the honeypot pages", () => {
    const html = ["team", "careers", "contact", "about"].map(async (p) => serveHoneypotPage(p, "averrow.com").text());
    return Promise.all(html).then((pages) => {
      const all = pages.join("\n");
      for (const local of HONEYPOT_STATIC_LOCAL_PARTS) expect(all).toContain(`${local}@averrow.ca`);
    });
  });

  it("readStartMs: backfill floor, overlap, clamp", () => {
    const now = Date.parse("2026-12-03T12:00:00Z");
    const floor = now - BACKFILL_DAYS * 86_400_000;
    expect(readStartMs(null, now)).toBe(floor);
    expect(readStartMs("garbage", now)).toBe(floor);
    expect(readStartMs("2026-12-03T11:00:00.000Z", now)).toBe(Date.parse("2026-12-03T11:00:00Z") - OVERLAP_MS);
    expect(readStartMs("2026-10-01T00:00:00Z", now)).toBe(floor);
  });

  it("recognises GraphQL authorization errors", () => {
    expect(isGraphqlAuthError([{ message: "not authorized for that account" }])).toBe(true);
    expect(isGraphqlAuthError([{ message: "x", extensions: { code: "authz" } }])).toBe(true);
    expect(isGraphqlAuthError([{ message: "cannot request data older than 7 days" }])).toBe(false);
    expect(isGraphqlAuthError(null)).toBe(false);
  });

  it("prefers the dedicated token, falls back to CF_API_TOKEN", () => {
    expect(resolveEmailAnalyticsToken({ CF_EMAIL_ANALYTICS_API_TOKEN: "d", CF_API_TOKEN: "s" })).toEqual({ token: "d", tokenName: "CF_EMAIL_ANALYTICS_API_TOKEN" });
    expect(resolveEmailAnalyticsToken({ CF_EMAIL_ANALYTICS_API_TOKEN: " ", CF_API_TOKEN: "s" })).toEqual({ token: "s", tokenName: "CF_API_TOKEN" });
    expect(resolveEmailAnalyticsToken({})).toEqual({ token: undefined, tokenName: "CF_API_TOKEN" });
  });
});

// ─── Feed against the migrated schema ─────────────────────────────

type ZoneRows = (zoneId: string, start: string, end: string, limit: number) => unknown[] | Response;

interface Rig { raw: SqliteDb; env: Env; kv: ReturnType<typeof fakeKv>; gql: Array<{ zone: string; start: string; end: string; query: string }> }

function rig(rowsFor: ZoneRows, opts: {
  token?: string;
  zonesStatus?: number;
  zonesResult?: (name: string) => unknown[];
  onZoneLookup?: (name: string) => void;
} = {}): Rig {
  const raw = openMigratedDb();
  const kv = fakeKv();
  const env = { DB: d1FromSqlite(raw), CACHE: kv, CF_API_TOKEN: opts.token ?? "tok" } as unknown as Env;
  const gql: Rig["gql"] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/zones?name=")) {
      if (opts.zonesStatus) return new Response("denied", { status: opts.zonesStatus });
      const name = decodeURIComponent(u.split("name=")[1] ?? "");
      opts.onZoneLookup?.(name);
      const result = opts.zonesResult ? opts.zonesResult(name) : [{ id: ZONES[name], name }];
      return new Response(JSON.stringify({ success: true, result }), { status: 200 });
    }
    if (u.endsWith("/graphql")) {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: { zoneTag: string; start: string; end: string } };
      const limit = Number(/limit: (\d+)/.exec(body.query)?.[1]);
      gql.push({ zone: body.variables.zoneTag, start: body.variables.start, end: body.variables.end, query: body.query });
      const r = rowsFor(body.variables.zoneTag, body.variables.start, body.variables.end, limit);
      if (r instanceof Response) return r;
      // The dataset only returns rows inside the window.
      const lo = Date.parse(body.variables.start), hi = Date.parse(body.variables.end);
      const inWindow = r.filter((x) => {
        const t = Date.parse(String((x as { datetime?: unknown }).datetime));
        return t >= lo && t <= hi;
      });
      return new Response(JSON.stringify({ data: { viewer: { zones: [{ emailRoutingAdaptive: inWindow }] } }, errors: null }), { status: 200 });
    }
    return new Response("no route", { status: 500 });
  }));
  return { raw, env, kv, gql };
}

const ctxOf = (env: Env) => ({ env, feedName: "cf_email_routing", feedUrl: "https://api.cloudflare.com/client/v4/graphql" });
const count = (raw: SqliteDb, sql: string, ...args: unknown[]) => (raw.prepare(sql).all(...args)[0] as { n: number }).n;
const NOW = Date.parse("2026-12-03T12:00:00Z");

describe.skipIf(!hasSqlite())("cf_email_routing feed", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("is registered and seeded hourly", () => {
    expect(feedModules.cf_email_routing).toBe(cf_email_routing);
    const raw = openMigratedDb();
    const cfg = raw.prepare("SELECT schedule_cron, enabled, feed_type FROM feed_configs WHERE feed_name = 'cf_email_routing'").all()[0];
    expect(cfg).toEqual({ schedule_cron: "0 * * * *", enabled: 1, feed_type: "ingest" });
  });

  it("stores only non-delivered events, classifies recipients, never creates threats/alerts, itemsNew 0", async () => {
    const r = rig((zone) => zone === "zone-averrow"
      ? [
          row({ sessionId: "A1", status: "rejected", to: "info-cp01@averrow.ca" }),
          row({ sessionId: "A2", status: "Delivered" }),
          row({ sessionId: "A3", status: "handled" }),
          row({ sessionId: "A4", status: "dropped", to: "paste-c012-amz-0318@averrow.ca" }),
          row({ sessionId: "A5", status: "deliveryFailed", to: "random@averrow.ca", from: "x@spam.example" }),
        ]
      : []);
    r.raw.prepare("INSERT INTO seed_addresses (address, domain, channel, status) VALUES (?, ?, ?, ?)").run("paste-c012-amz-0318@averrow.ca", "averrow.ca", "paste", "retired");
    const threatsBefore = count(r.raw, "SELECT COUNT(*) AS n FROM threats");
    const alertsBefore = count(r.raw, "SELECT COUNT(*) AS n FROM alerts");

    const res = await runCfEmailRouting(ctxOf(r.env), NOW);
    expect(res).toMatchObject({ itemsFetched: 5, itemsNew: 0, itemsDuplicate: 0, itemsError: 0 });
    expect(res.warning).toBeUndefined();

    const rows = r.raw.prepare("SELECT event_key, status, recipient_kind, from_domain, domain, zone_id, event_at FROM email_routing_events ORDER BY event_key").all();
    expect(rows).toEqual([
      { event_key: "A1", status: "rejected", recipient_kind: "static", from_domain: "evil.example", domain: "averrow.ca", zone_id: "zone-averrow", event_at: "2026-12-03 10:00:00" },
      { event_key: "A4", status: "dropped", recipient_kind: "planted_seed", from_domain: "evil.example", domain: "averrow.ca", zone_id: "zone-averrow", event_at: "2026-12-03 10:00:00" },
      { event_key: "A5", status: "deliveryfailed", recipient_kind: "guessed", from_domain: "spam.example", domain: "averrow.ca", zone_id: "zone-averrow", event_at: "2026-12-03 10:00:00" },
    ]);
    expect(count(r.raw, "SELECT COUNT(*) AS n FROM threats")).toBe(threatsBefore);
    expect(count(r.raw, "SELECT COUNT(*) AS n FROM alerts")).toBe(alertsBefore);
    // Zone ids resolved at runtime and cached; one window per zone from the 7-day backfill floor.
    expect(r.kv.store.get(zoneIdKey("averrow.ca"))).toBe("zone-averrow");
    expect(new Set(r.gql.map((g) => g.zone))).toEqual(new Set(Object.values(ZONES)));
    expect(r.gql.find((g) => g.zone === "zone-averrow")!.start).toBe(new Date(NOW - BACKFILL_DAYS * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z"));
    expect(r.gql.every((g) => g.query.includes("orderBy: [datetime_ASC]"))).toBe(true);
    for (const id of Object.values(ZONES)) expect(r.kv.store.get(cursorKey(id))).toBe(new Date(NOW).toISOString());
  });

  it("never stores rejected mail for the DMARC rua address or the Abuse Mailbox (skipped_non_trap)", async () => {
    const r = rig((zone) => zone === "zone-averrow"
      ? [
          row({ sessionId: "T1", to: "info-cp01@averrow.ca" }),
          row({ sessionId: "N1", to: "dmarc_rua@averrow.ca" }),
          row({ sessionId: "N2", to: "Abuse@averrow.ca" }),
          row({ sessionId: "N3", to: "security@averrow.ca" }),
          row({ sessionId: "N4", to: "report-acme@averrow.ca" }),
          row({ sessionId: "N5", to: "abuse-acme@averrow.ca" }),
          row({ sessionId: "N6", to: "verify-acme@averrow.ca" }),
          row({ sessionId: "N7", to: "report-acme@averrow.ca", status: "delivered" }),
        ]
      : []);
    const res = await runCfEmailRouting(ctxOf(r.env), NOW);
    expect(res).toMatchObject({ itemsFetched: 8, itemsNew: 0, itemsDuplicate: 0, itemsError: 0 });
    // Delivered N7 is not counted: only rejected non-trap events are "skipped".
    expect(res.warning).toMatch(/skipped_non_trap 6\b/);
    const keys = r.raw.prepare("SELECT event_key FROM email_routing_events").all() as Array<{ event_key: string }>;
    expect(keys.map((k) => k.event_key)).toEqual(["T1"]);
  });

  it("a saved cursor never moves backwards when a run re-reads the overlap and stops early", async () => {
    const cursor = new Date(NOW - 3_600_000).toISOString();
    let calls = 0;
    const r = rig((zone, start) => {
      if (zone !== "zone-lrx") return [];
      calls++;
      if (calls > 1) return new Response("boom", { status: 500 });
      // One full page, 100 ms apart: progress = start + 100 s, still inside the overlap.
      const base = Date.parse(start);
      return Array.from({ length: PAGE_LIMIT }, (_, i) => row({ sessionId: `C${i}`, datetime: new Date(base + (i + 1) * 100).toISOString() }));
    });
    r.kv.store.set(cursorKey("zone-lrx"), cursor);
    const res = await runCfEmailRouting(ctxOf(r.env), NOW);
    expect(res.itemsError).toBe(1);
    expect(r.kv.store.get(cursorKey("zone-lrx"))).toBe(cursor);
    // A zone that read past its cursor still advances.
    expect(r.kv.store.get(cursorKey("zone-averrow"))).toBe(new Date(NOW).toISOString());
  });

  it("an unreadable cursor skips that zone instead of overwriting the stored cursor", async () => {
    const cursor = new Date(NOW - 60_000).toISOString();
    const r = rig(() => []);
    r.kv.store.set(cursorKey("zone-lrx"), cursor);
    const realGet = r.kv.get.bind(r.kv);
    (r.kv as { get: (k: string) => Promise<string | null> }).get = async (k: string) => {
      if (k === cursorKey("zone-lrx")) throw new Error("kv down");
      return realGet(k);
    };
    const res = await runCfEmailRouting(ctxOf(r.env), NOW);
    expect(r.gql.some((q) => q.zone === "zone-lrx")).toBe(false);
    expect(r.kv.store.get(cursorKey("zone-lrx"))).toBe(cursor);
    expect(res.itemsError).toBe(1);
  });

  it("only a genuinely full PAGE_LIMIT page in one second is stepped past", async () => {
    const raw = openMigratedDb();
    const db = d1FromSqlite(raw) as unknown as Parameters<typeof readZone>[0]["db"];
    const cursorIso = new Date(NOW - 3_600_000).toISOString();
    const sameSecond = (n: number) => Array.from({ length: n }, (_, i) => row({ sessionId: `S${n}-${i}`, datetime: new Date(NOW - 3_600_000 - OVERLAP_MS).toISOString() }));
    const run = async (maxRows: number) => {
      vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
        const limit = Number(/limit: (\d+)/.exec(JSON.parse(String(init?.body)).query)?.[1]);
        return new Response(JSON.stringify({ data: { viewer: { zones: [{ emailRoutingAdaptive: sameSecond(limit) }] } } }), { status: 200 });
      }));
      return readZone({ db, token: "t", tokenName: "CF_API_TOKEN", zoneId: "z", domain: "averrow.ca", cursorIso, nowMs: NOW, maxRows, deadlineMs: Date.now() + 60_000 });
    };
    // The cap shrank `limit` to 300: not a saturated second — keep the start, no skip.
    const shrunk = await run(300);
    expect(shrunk).toMatchObject({ read: 300, capped: true, skippedSeconds: 0 });
    expect(shrunk.cursor).toBe(new Date(NOW - 3_600_000 - OVERLAP_MS).toISOString());
    // A full PAGE_LIMIT page inside one second is stepped past and counted.
    const full = await run(PAGE_LIMIT);
    expect(full).toMatchObject({ read: PAGE_LIMIT, capped: true, skippedSeconds: 1 });
    expect(full.cursor).toBe(new Date(NOW - 3_600_000 - OVERLAP_MS + 1000).toISOString());
  });

  it("starts no zone lookup or query once the 80 s budget is spent", async () => {
    expect(RUN_BUDGET_MS).toBe(80_000);
    let clock = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const lookups: string[] = [];
    const r = rig(() => [row()], {
      onZoneLookup: (name) => { lookups.push(name); clock += RUN_BUDGET_MS; },
    });
    const res = await runCfEmailRouting(ctxOf(r.env), NOW);
    vi.restoreAllMocks();
    expect(lookups).toEqual(["averrow.ca"]);
    expect(r.gql).toEqual([]);
    expect(res.warning).toMatch(/row\/time cap reached/);
  });

  it("the zone lookup requires an exact name match (no first-result fallback)", async () => {
    const r = rig((zone) => [row({ sessionId: `ok-${zone}` })], {
      zonesResult: (name) => (name === "lrxradar.com" ? [{ id: "zone-wrong", name: "notlrxradar.com" }] : [{ id: ZONES[name], name }]),
    });
    const res = await runCfEmailRouting(ctxOf(r.env), NOW);
    expect(res.itemsError).toBe(1);
    expect(res.warning).toMatch(/lrxradar\.com: CF zones lookup lrxradar\.com: no zone named exactly/);
    expect(r.gql.some((g) => g.zone === "zone-wrong")).toBe(false);
  });

  it("selects only fields the feed stores (no ruleMatched / isNDR)", async () => {
    const r = rig(() => []);
    await runCfEmailRouting(ctxOf(r.env), NOW);
    expect(r.gql[0]!.query).not.toMatch(/ruleMatched|isNDR/);
  });

  it("a rerun re-reads the overlap and dedupes (ON CONFLICT DO NOTHING)", async () => {
    // Inside the OVERLAP_MS re-read before the first run's cursor (NOW).
    const rows = [row({ sessionId: "D1", datetime: "2026-12-03T11:55:00Z" }), row({ sessionId: "D2", status: "error", datetime: "2026-12-03T11:58:00Z" })];
    const r = rig((zone) => (zone === "zone-lrx" ? rows : []));
    await runCfEmailRouting(ctxOf(r.env), NOW);
    r.gql.length = 0;
    const res = await runCfEmailRouting(ctxOf(r.env), NOW + 3_600_000);
    expect(res.itemsDuplicate).toBe(2);
    expect(count(r.raw, "SELECT COUNT(*) AS n FROM email_routing_events")).toBe(2);
    const lrx = r.gql.find((g) => g.zone === "zone-lrx")!;
    expect(lrx.start).toBe(new Date(NOW - OVERLAP_MS).toISOString().replace(/\.\d{3}Z$/, "Z"));
  });

  it("pages a full page from its last datetime and caps rows per zone", async () => {
    let calls = 0;
    const r = rig((zone, start, _end, limit) => {
      if (zone !== "zone-trust") return [];
      calls++;
      const base = Date.parse(start);
      // Always a full page, one second apart: the zone cap must stop it.
      return Array.from({ length: limit }, (_, i) => row({
        sessionId: `P${calls}-${i}`,
        datetime: new Date(base + (i + 1) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      }));
    });
    const res = await runCfEmailRouting(ctxOf(r.env), NOW);
    const trust = r.gql.filter((g) => g.zone === "zone-trust");
    expect(trust).toHaveLength(MAX_ROWS_PER_ZONE / PAGE_LIMIT);
    // Page 2 starts at page 1's last datetime.
    expect(Date.parse(trust[1]!.start) - Date.parse(trust[0]!.start)).toBe(PAGE_LIMIT * 1000);
    expect(res.itemsFetched).toBe(MAX_ROWS_PER_ZONE);
    expect(res.warning).toMatch(/row\/time cap reached/);
    expect(count(r.raw, "SELECT COUNT(*) AS n FROM email_routing_events")).toBe(MAX_ROWS_PER_ZONE);
    // Cursor stops where the read stopped, not at now.
    expect(Date.parse(r.kv.store.get(cursorKey("zone-trust"))!)).toBeLessThan(NOW);
  });

  it.each([401, 403])("HTTP %i from GraphQL fails the pull naming Zone Analytics Read", async (status) => {
    const r = rig(() => new Response("denied", { status }));
    await expect(runCfEmailRouting(ctxOf(r.env), NOW)).rejects.toThrow(
      new RegExp(`CF_API_TOKEN lacks Zone › Analytics › Read on [a-z.]+ \\(HTTP ${status}\\)`),
    );
  });

  it("a GraphQL authz error fails the pull, even when other zones worked", async () => {
    const r = rig((zone) => zone === "zone-averrow"
      ? new Response(JSON.stringify({ data: null, errors: [{ message: "not authorized for that account", extensions: { code: "authz" } }] }), { status: 200 })
      : [row({ sessionId: `ok-${zone}` })]);
    await expect(runCfEmailRouting(ctxOf(r.env), NOW)).rejects.toThrow(/lacks Zone › Analytics › Read on averrow\.ca \(GraphQL/);
    // Rows read from the authorised zones are kept.
    expect(count(r.raw, "SELECT COUNT(*) AS n FROM email_routing_events")).toBe(2);
  });

  it("a 403 on the zone lookup fails the pull naming Zone Read", async () => {
    const r = rig(() => [], { zonesStatus: 403 });
    await expect(runCfEmailRouting(ctxOf(r.env), NOW)).rejects.toThrow(/lacks Zone › Zone › Read on/);
  });

  it("names the dedicated token when it is set", async () => {
    const r = rig(() => new Response("denied", { status: 403 }));
    (r.env as unknown as Record<string, string>).CF_EMAIL_ANALYTICS_API_TOKEN = "dedicated";
    await expect(runCfEmailRouting(ctxOf(r.env), NOW)).rejects.toThrow(/CF_EMAIL_ANALYTICS_API_TOKEN lacks/);
  });

  it("no token configured → failed pull, no request", async () => {
    const r = rig(() => []);
    (r.env as unknown as Record<string, unknown>).CF_API_TOKEN = undefined;
    await expect(runCfEmailRouting(ctxOf(r.env), NOW)).rejects.toThrow(/neither CF_EMAIL_ANALYTICS_API_TOKEN nor CF_API_TOKEN/);
    expect(r.gql).toEqual([]);
  });

  it("a non-auth failure on one zone is a warning; on every zone it fails the pull", async () => {
    const one = rig((zone) => (zone === "zone-lrx" ? new Response("boom", { status: 500 }) : []));
    const res = await runCfEmailRouting(ctxOf(one.env), NOW);
    expect(res.itemsError).toBe(1);
    expect(res.warning).toMatch(/lrxradar\.com: /);
    vi.unstubAllGlobals();
    const all = rig(() => new Response("boom", { status: 500 }));
    await expect(runCfEmailRouting(ctxOf(all.env), NOW)).rejects.toThrow(/every zone failed/);
  });

  it("covers exactly the Worker-routed trap domains", async () => {
    const r = rig(() => []);
    await runCfEmailRouting(ctxOf(r.env), NOW);
    // First run: the 7-day backfill in 24h windows per zone.
    expect(r.gql).toHaveLength(WORKER_ROUTED_MAIL_DOMAINS.size * BACKFILL_DAYS);
    expect(new Set(r.gql.map((g) => g.zone)).size).toBe(WORKER_ROUTED_MAIL_DOMAINS.size);
    for (const g of r.gql) expect(Date.parse(g.end) - Date.parse(g.start)).toBeLessThanOrEqual(86_400_000);
  });
});

// ─── Retention + stats ─────────────────────────────────────────────

describe.skipIf(!hasSqlite())("retention and stats", () => {
  function seed(raw: SqliteDb, rows: Array<{ key: string; age_days: number; status: string; from_domain: string | null; kind: string }>): void {
    const ins = raw.prepare(`INSERT INTO email_routing_events (zone_id, domain, event_key, event_at, from_domain, to_addr, status, recipient_kind)
      VALUES ('z', 'averrow.ca', ?, datetime('now', ?), ?, 'a@averrow.ca', ?, ?)`);
    for (const r of rows) ins.run(r.key, `-${r.age_days} days`, r.from_domain, r.status, r.kind);
  }

  it("purges events older than 90 days in bounded batches", async () => {
    const raw = openMigratedDb();
    seed(raw, [
      ...Array.from({ length: 5 }, (_, i) => ({ key: `old${i}`, age_days: 100, status: "rejected", from_domain: "a.example", kind: "guessed" })),
      { key: "new", age_days: 1, status: "rejected", from_domain: "a.example", kind: "guessed" },
    ]);
    const env = { DB: d1FromSqlite(raw) } as unknown as Env;
    const res = await purgeExpiredEmailRoutingEvents(env, { batchSize: 2, maxBatches: 2 });
    expect(res).toEqual({ deleted: 4, batches: 2, more_remaining: true, error: null });
    const res2 = await purgeExpiredEmailRoutingEvents(env, { batchSize: 2 });
    expect(res2).toMatchObject({ deleted: 1, more_remaining: false, error: null });
    expect(count(raw, "SELECT COUNT(*) AS n FROM email_routing_events")).toBe(1);
  });

  it("the purge is an indexed range on event_at", () => {
    const raw = openMigratedDb();
    const plan = raw.prepare("EXPLAIN QUERY PLAN SELECT id FROM email_routing_events WHERE event_at < datetime('now', '-90 days') ORDER BY event_at LIMIT 500").all() as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(" ")).toMatch(/idx_email_routing_events_event_at/);
  });

  it("the top-sender-domains read is an event_at range (no from_domain index)", () => {
    const raw = openMigratedDb();
    const plan = raw.prepare(`EXPLAIN QUERY PLAN SELECT from_domain, COUNT(*) AS count FROM email_routing_events
      WHERE event_at >= datetime('now', '-30 days') AND from_domain IS NOT NULL
      GROUP BY from_domain ORDER BY count DESC, from_domain ASC LIMIT 10`).all() as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(" ")).toMatch(/idx_email_routing_events_event_at/);
  });

  it("computes the routing_rejections block", async () => {
    const raw = openMigratedDb();
    seed(raw, [
      { key: "a", age_days: 1, status: "rejected", from_domain: "a.example", kind: "guessed" },
      { key: "b", age_days: 2, status: "rejected", from_domain: "a.example", kind: "static" },
      { key: "c", age_days: 10, status: "dropped", from_domain: "b.example", kind: "planted_seed" },
      { key: "d", age_days: 20, status: "rejected", from_domain: null, kind: "guessed" },
      { key: "e", age_days: 45, status: "error", from_domain: "c.example", kind: "guessed" },
    ]);
    const env = { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env;
    const block = await computeRoutingRejections(env);
    expect(block.by_status).toEqual([
      { status: "rejected", last_7d: 2, last_30d: 3 },
      { status: "dropped", last_7d: 0, last_30d: 1 },
    ]);
    expect(block.total_7d).toBe(2);
    expect(block.total_30d).toBe(4);
    expect(block.top_from_domains).toEqual([{ from_domain: "a.example", count: 2 }, { from_domain: "b.example", count: 1 }]);
    expect(block.by_recipient_kind).toEqual(expect.arrayContaining([
      { recipient_kind: "guessed", count: 2 }, { recipient_kind: "static", count: 1 }, { recipient_kind: "planted_seed", count: 1 },
    ]));
    expect(block.last_event_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });
});
