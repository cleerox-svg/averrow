// Page state + scheduled re-captures (migration 0342,
// docs/PHISH_PAGE_CAPTURE_SPEC_2026-10.md "Page state and re-captures"):
// finalize-time classification, the +6h/+24h/+72h chain and its stop rules,
// the due-sweep, claim ordering and the takedown-evidence exclusion — the real
// SQL against an in-memory SQLite derived from migrations/ (page_captures
// indexes replayed from 0290 + 0342). The capture driver is an injected fake.

import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hasSqlite, openDerivedDb, d1FromSqlite, fakeKv, type SqliteDb, type StatementLogEntry } from "./sqlite-d1-harness";
import { splitStatements } from "./migration-schema";
import {
  CATCHUP_SQL,
  RECAPTURE_DUE_SQL,
  catchUpCaptureEvidence,
  CAPTURE_BATCH,
  RECAPTURE_RESERVED_SLOTS,
  claimCaptures,
  d1Ts,
  recaptureReservedSlots,
  enqueueAutoCaptures,
  enqueueManualCapture,
  promoteDueRecaptures,
  runPageCapture,
  selectPrimaryCapture,
  type CaptureDriver,
  type CaptureRow,
  type RawCapture,
} from "../src/lib/page-capture";
import type { Env } from "../src/types";

const TABLES = ["page_captures", "page_capture_targets", "page_capture_kit_matches", "threats", "takedown_requests", "takedown_evidence", "brands", "brand_safe_domains",
  // The clone-beacon login-form hook reads these after a login-form capture (lib/clone-beacon-alerts.ts).
  "clone_beacon_hosts", "clone_beacons", "clone_beacon_overflow", "alerts"];
const MIGRATIONS = ["0290_page_captures.sql", "0342_page_capture_state.sql"].map((f) => resolve(__dirname, "..", "migrations", f));
const T0 = new Date("2026-12-01T00:05:00Z");
const hours = (h: number): Date => new Date(T0.getTime() + h * 3_600_000);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const TARGET = "https://acme-sso-login.com/";
const resolveHost = async (): Promise<string[]> => ["93.184.216.34"];

const KIT_HTML = "<html><head><title>123 Reg</title></head><body><form action=\"https://www.123-reg.co.uk/order/basket/add\">" +
  "<input type=\"hidden\" name=\"X-CSRF-Token\" value=\"63c2690a6e94180ff183110c4cd9ff7719014722\"></form></body></html>";

function raw(over: Partial<RawCapture> = {}): RawCapture {
  return {
    finalUrl: "https://acme-sso-login.com/signin",
    httpStatus: 200,
    redirectChain: [TARGET, "https://acme-sso-login.com/signin"],
    title: "Welcome",
    formActions: [],
    bodyText: "Nothing to see here yet, but this page has some ordinary text on it.",
    html: "<html><body>Nothing</body></html>",
    desktopPng: PNG,
    mobilePng: PNG,
    blockedNavigation: null,
    passwordFields: 0,
    identityInputs: 0,
    identityNearForm: false,
    ...over,
  };
}

const LIVE = raw({ title: "Sign in to Acme", formActions: [""], bodyText: "Sign in with your Acme account", passwordFields: 1, identityInputs: 1, identityNearForm: true });
const PARKED = raw({ title: "acme-sso-login.com", bodyText: "This domain may be for sale! Related searches", finalUrl: "https://acme-sso-login.com/lander" });
const CF_INTERSTITIAL = raw({
  httpStatus: 403, title: "Suspected Phishing | Cloudflare",
  bodyText: "Warning: Suspected Phishing Site Ahead! This link has been flagged as phishing.",
  formActions: [""],
});

/** One outcome per capture call, in order (the last repeats). */
function sequenceDriver(outcomes: Array<RawCapture | Error>): { driver: CaptureDriver; calls: string[] } {
  const calls: string[] = [];
  let i = 0;
  return {
    calls,
    driver: {
      async open() {
        return {
          async capture(req) {
            calls.push(req.targetUrl);
            const o = outcomes[Math.min(i++, outcomes.length - 1)]!;
            if (o instanceof Error) throw o;
            return o;
          },
          async close() { /* no-op */ },
        };
      },
    },
  };
}

describe.skipIf(!hasSqlite())("page state + scheduled re-captures (real SQLite)", () => {
  let rawDb: SqliteDb;
  let log: StatementLogEntry[];
  let db: D1Database;
  let env: Env;

  const rows = (sql: string, ...p: unknown[]): Array<Record<string, unknown>> =>
    rawDb.prepare(sql).all(...p) as Array<Record<string, unknown>>;
  const caps = (): Array<Record<string, unknown>> =>
    rows(`SELECT id, status, page_state, page_state_reason, recapture_seq, recapture_of, recapture_base_at, next_recapture_at,
                 has_password_field, credential_inputs, anti_bot_wall, requested_by, created_at
            FROM page_captures ORDER BY created_at, recapture_seq`);
  const run = (at: Date, outcomes: Array<RawCapture | Error>) =>
    runPageCapture(env, { driver: sequenceDriver(outcomes).driver, now: () => at, scheduledTime: at, resolve: resolveHost });

  beforeEach(async () => {
    rawDb = openDerivedDb(TABLES);
    for (const f of MIGRATIONS) {
      for (const stmt of splitStatements(readFileSync(f, "utf8"))) {
        if (/^CREATE\s+(UNIQUE\s+)?INDEX/i.test(stmt)) rawDb.exec(stmt);
      }
    }
    log = [];
    db = d1FromSqlite(rawDb, { log });
    env = {
      DB: Object.assign(db, { withSession: () => db }),
      CACHE: fakeKv(),
      BROWSER: { fetch: async () => new Response("") } as unknown as Fetcher,
      PHISH_CAPTURES: { put: async () => ({}), delete: async () => undefined } as unknown as R2Bucket,
    } as unknown as Env;
    // The threat targets brand Acme (trusted canonical acme.com): a password
    // page naming "Acme" off acme.com is impersonation evidence.
    rawDb.exec(`INSERT INTO brands (id, name, canonical_domain, source, tier) VALUES ('b_acme', 'Acme', 'acme.com', 'manual', 'monitored')`);
    rawDb.exec(`INSERT INTO threats (id, source_feed, threat_type, malicious_domain, malicious_url, technique, target_brand_id, status, created_at)
      VALUES ('t1', 'certstream', 'phishing', 'acme-sso-login.com', '${TARGET}', 'idp_lookalike', 'b_acme', 'active', '${d1Ts(T0)}')`);
    await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: TARGET }], T0);
  });

  it("a live kit (password field) → live_login with field counts; no re-capture", async () => {
    const stats = await run(T0, [LIVE]);
    expect(stats).toMatchObject({ captured: 1, recaptures_scheduled: 0, page_states: { live_login: 1 } });
    expect(caps()).toEqual([expect.objectContaining({
      status: "captured", page_state: "live_login", page_state_reason: "password_field",
      has_password_field: 1, credential_inputs: 2, next_recapture_at: null, recapture_seq: 0,
    })]);
    expect(log.every((l) => !l.error)).toBe(true);
  });

  it("a driver that reports no field counts stores NULL counts (older / fake drivers)", async () => {
    const { passwordFields: _p, identityInputs: _i, identityNearForm: _n, ...noCounts } = LIVE;
    await run(T0, [noCounts as RawCapture]);
    expect(caps()[0]).toMatchObject({ has_password_field: null, credential_inputs: null, page_state: "other" });
  });

  it("an IOK kit match upgrades a field-less render to live_login (kit_match)", async () => {
    const stats = await run(T0, [raw({ html: KIT_HTML, title: "123 Reg", formActions: ["https://www.123-reg.co.uk/order/basket/add"] })]);
    expect(stats.kit_matches).toBe(1);
    expect(caps()[0]).toMatchObject({ page_state: "live_login", page_state_reason: "kit_match", next_recapture_at: null });
  });

  it("Cloudflare's phishing interstitial is stored as `captured` + takedown (not blocked), never linked as evidence, ends the chain", async () => {
    rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
      VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', '${d1Ts(T0)}')`);
    const stats = await run(T0, [CF_INTERSTITIAL]);
    expect(stats).toMatchObject({ captured: 1, blocked: 0, evidence_linked: 0, recaptures_scheduled: 0, page_states: { takedown: 1 } });
    expect(caps()[0]).toMatchObject({ status: "captured", anti_bot_wall: null, page_state: "takedown", page_state_reason: "cf_phishing_interstitial", next_recapture_at: null });
    expect(rows(`SELECT COUNT(*) AS n FROM takedown_evidence`)[0]!["n"]).toBe(0);
    expect(rows(`SELECT screenshot_url FROM takedown_requests`)[0]!["screenshot_url"]).toBeNull();
  });

  it("parked → +6h, +24h, +72h from the FIRST capture, then the chain stops", async () => {
    const s0 = await run(T0, [PARKED]);
    expect(s0.recaptures_scheduled).toBe(1);
    const first = caps()[0]!;
    expect(first).toMatchObject({ page_state: "parked_or_empty", next_recapture_at: d1Ts(hours(6)) });

    // Not due yet → nothing promoted.
    expect(await promoteDueRecaptures(db, hours(5.9))).toBe(0);

    // +6h (a few minutes late): re-capture 1 queued and captured, still parked → next due at +24h from the FIRST.
    const s1 = await run(hours(6.1), [PARKED]);
    expect(s1).toMatchObject({ recaptures_queued: 1, recaptures_claimed: 1, recaptures_scheduled: 1 });
    let all = caps();
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ next_recapture_at: null });
    expect(all[1]).toMatchObject({
      recapture_seq: 1, recapture_of: first["id"], recapture_base_at: first["created_at"], requested_by: null,
      status: "captured", next_recapture_at: d1Ts(hours(24)),
    });

    await run(hours(24.1), [new Error("navigation failed: net::ERR_CONNECTION_RESET at https://acme-sso-login.com/")]);
    // A retryable failure re-queues the same row first (attempt cap 3) — drive it to the final failure.
    await run(hours(24.3), [new Error("navigation failed: net::ERR_CONNECTION_RESET")]);
    const s2 = await run(hours(24.5), [new Error("navigation failed: net::ERR_CONNECTION_RESET")]);
    // A re-capture that finds the target dead ends the chain (one dead re-check at most).
    expect(s2).toMatchObject({ failed: 1, recaptures_scheduled: 0, page_states: { unreachable: 1 } });
    all = caps();
    expect(all[2]).toMatchObject({ recapture_seq: 2, status: "failed", page_state: "unreachable", page_state_reason: "dead_target", next_recapture_at: null });
    expect(all).toHaveLength(3);
    // Nothing left to promote, ever.
    expect(await promoteDueRecaptures(db, hours(500))).toBe(0);
    expect(log.every((l) => !l.error)).toBe(true);
  });

  it("an HTTP 404 'takedown' (cloaking kits 404 scanners) keeps the +6h/+24h/+72h schedule; a later live kit ends it", async () => {
    const NOT_FOUND = raw({ httpStatus: 404, title: "404 Not Found", bodyText: "Not Found. The requested URL was not found on this server." });
    const s0 = await run(T0, [NOT_FOUND]);
    expect(s0).toMatchObject({ captured: 1, recaptures_scheduled: 1, page_states: { takedown: 1 } });
    expect(caps()[0]).toMatchObject({ status: "captured", page_state: "takedown", page_state_reason: "http_404", next_recapture_at: d1Ts(hours(6)) });

    // The 404 capture does not block the due-sweep or the next schedule.
    const s1 = await run(hours(6.1), [NOT_FOUND]);
    expect(s1).toMatchObject({ recaptures_queued: 1, recaptures_scheduled: 1 });
    expect(caps()[1]).toMatchObject({ recapture_seq: 1, page_state_reason: "http_404", next_recapture_at: d1Ts(hours(24)) });

    await run(hours(24.1), [LIVE]);
    expect(caps().map((c) => [c["recapture_seq"], c["page_state"], c["next_recapture_at"]])).toEqual([
      [0, "takedown", null], [1, "takedown", null], [2, "live_login", null],
    ]);
    expect(await promoteDueRecaptures(db, hours(100))).toBe(0);
  });

  it("an http_404 capture landing from another path does not stop a pending chain; a suspension notice does", async () => {
    await run(T0, [PARKED]);
    const ins = rawDb.prepare(`INSERT INTO page_captures (id, threat_id, target_url, status, page_state, page_state_reason, created_at, queued_at)
      VALUES (?, 't1', '${TARGET}', 'captured', 'takedown', ?, ?, ?)`);
    ins.run("pc_m404", "http_404", d1Ts(hours(1)), d1Ts(hours(1)));
    expect(await promoteDueRecaptures(db, hours(6.1))).toBe(1);
    // Re-capture 1 is open; settle it non-terminal, then a suspension notice appears.
    rawDb.exec(`UPDATE page_captures SET status = 'captured', page_state = 'other', next_recapture_at = '${d1Ts(hours(24))}' WHERE recapture_seq = 1`);
    ins.run("pc_msusp", "suspension_notice", d1Ts(hours(7)), d1Ts(hours(7)));
    expect(await promoteDueRecaptures(db, hours(24.1))).toBe(0);
    expect(rows(`SELECT COUNT(*) AS n FROM page_captures WHERE next_recapture_at IS NOT NULL`)[0]!["n"]).toBe(0);
  });

  it("H2: an identity-only page (newsletter footer) is other / identity_field and keeps the re-capture chain", async () => {
    const NEWSLETTER = raw({ title: "Acme blog", bodyText: "Latest posts from Acme. Subscribe to our newsletter for updates.",
      formActions: ["/subscribe"], identityInputs: 1, identityNearForm: true });
    const s = await run(T0, [NEWSLETTER]);
    expect(s).toMatchObject({ recaptures_scheduled: 1, page_states: { other: 1 } });
    expect(caps()[0]).toMatchObject({ page_state: "other", page_state_reason: "identity_field", next_recapture_at: d1Ts(hours(6)) });
    // A later password-field capture ends it.
    await run(hours(6.1), [LIVE]);
    expect(caps().every((c) => c["next_recapture_at"] === null)).toBe(true);
  });

  it("H2: a sale lander with an email 'make an offer' box is parked and never takedown evidence", async () => {
    rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
      VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', '${d1Ts(T0)}')`);
    await run(T0, [raw({ finalUrl: "https://dan.com/buy-domain/acme-sso-login.com", title: "acme-sso-login.com is for sale",
      bodyText: "This domain may be for sale! Make an offer with your email.",
      formActions: ["/offer"], identityInputs: 1, identityNearForm: true })]);
    expect(caps()[0]).toMatchObject({ page_state: "parked_or_empty", page_state_reason: "domain_for_sale", next_recapture_at: d1Ts(hours(6)) });
    expect(rows(`SELECT COUNT(*) AS n FROM takedown_evidence`)[0]!["n"]).toBe(0);
  });

  it("a redirect to the vendor's OWN sign-in is other / redirected_to_official_idp: never linked, chain continues, a later strong live capture is linked", async () => {
    rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
      VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', '${d1Ts(T0)}')`);
    const s = await run(T0, [raw({
      finalUrl: "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fdrive.google.com",
      title: "Sign in - Google Accounts", formActions: [""], bodyText: "Sign in Use your Google Account Email or phone Next",
      identityInputs: 1, identityNearForm: true,
    })]);
    expect(s).toMatchObject({ evidence_linked: 0, recaptures_scheduled: 1, page_states: { other: 1 } });
    expect(caps()[0]).toMatchObject({ page_state: "other", page_state_reason: "redirected_to_official_idp", next_recapture_at: d1Ts(hours(6)) });
    expect(rows(`SELECT screenshot_url FROM takedown_requests WHERE id = 'td1'`)[0]!["screenshot_url"]).toBeNull();
    expect(rows(`SELECT COUNT(*) AS n FROM takedown_evidence`)[0]!["n"]).toBe(0);
    // Catch-up skips it too.
    expect((await catchUpCaptureEvidence(env, hours(1))).linked).toBe(0);
    // A later identity-only capture IS evidence (fills the empty slot); a strong live one then replaces it.
    await run(hours(6.1), [raw({ title: "Acme", bodyText: "Subscribe with your email for news and updates.", formActions: ["/s"], identityInputs: 1, identityNearForm: true })]);
    const linked = rows(`SELECT screenshot_url FROM takedown_requests WHERE id = 'td1'`)[0]!["screenshot_url"];
    expect(linked).toMatch(/^\/api\/intel\/captures\//);
    await run(hours(24.1), [LIVE]);
    expect(rows(`SELECT screenshot_url FROM takedown_requests WHERE id = 'td1'`)[0]!["screenshot_url"]).not.toBe(linked);
  });

  it("M1: a near-empty page whose login lives in a large iframe is linked as evidence (not blank, not empty)", async () => {
    rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
      VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', '${d1Ts(T0)}')`);
    const s = await run(T0, [raw({ title: "", bodyText: "", formActions: [], largeIframes: 1 })]);
    expect(s).toMatchObject({ captured: 1, blocked: 0, evidence_linked: 1 });
    expect(caps()[0]).toMatchObject({ status: "captured", anti_bot_wall: null, page_state: "other", page_state_reason: "iframe_content" });
  });

  it("M1: an empty_page capture is evidence-neutral (still linked)", async () => {
    rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
      VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', '${d1Ts(T0)}')`);
    const s = await run(T0, [raw({ title: "Home", bodyText: "Hi", formActions: [] })]);
    expect(caps()[0]).toMatchObject({ page_state: "parked_or_empty", page_state_reason: "empty_page" });
    expect(s.evidence_linked).toBe(1);
  });

  it("M2: a later live_login capture replaces a non-live screenshot_url; a live one is never replaced", async () => {
    rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
      VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', '${d1Ts(T0)}'),
             ('td_manual', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', '${d1Ts(T0)}')`);
    await run(T0, [raw({ title: "Welcome", bodyText: "A normal looking page with plenty of content on it, nothing more." })]);
    const first = String(caps()[0]!["id"]);
    // A screenshot_url that is not a capture path is never touched.
    rawDb.exec(`UPDATE takedown_requests SET screenshot_url = 'https://evidence.example/manual.png' WHERE id = 'td_manual'`);
    expect(rows(`SELECT screenshot_url FROM takedown_requests WHERE id = 'td1'`)[0]!["screenshot_url"])
      .toBe(`/api/intel/captures/${first}/screenshot?variant=desktop`);

    await run(hours(6.1), [LIVE]);
    const live = String(caps()[1]!["id"]);
    expect(rows(`SELECT id, screenshot_url FROM takedown_requests ORDER BY id`)).toEqual([
      { id: "td1", screenshot_url: `/api/intel/captures/${live}/screenshot?variant=desktop` },
      { id: "td_manual", screenshot_url: "https://evidence.example/manual.png" },
    ]);
    // Another live capture (manual) does not displace the first live one.
    expect(await enqueueManualCapture(db, "t1", TARGET, "u1", hours(7))).toMatch(/^pc_/);
    await run(hours(7), [LIVE]);
    expect(rows(`SELECT screenshot_url FROM takedown_requests WHERE id = 'td1'`)[0]!["screenshot_url"])
      .toBe(`/api/intel/captures/${live}/screenshot?variant=desktop`);
    expect(log.every((l) => !l.error)).toBe(true);
  });

  it("M3: a capture the reaper fails (worker killed at the attempt cap) still gets its next re-capture", async () => {
    rawDb.exec(`UPDATE page_captures SET status = 'capturing', attempts = 3, claimed_at = '${d1Ts(hours(0.5))}'`);
    const stats = await run(hours(1), []);
    expect(stats.reaped).toMatchObject({ failed: 1, recaptures_scheduled: 1 });
    expect(caps()[0]).toMatchObject({ status: "failed", next_recapture_at: d1Ts(hours(6)) });
    expect(await promoteDueRecaptures(db, hours(6.1))).toBe(1);
  });

  it("L1: a first capture that finishes late does not fire the past-due offsets back to back", async () => {
    // Queued at T0 but only captured 7h later: +6h is past → the next is +24h.
    await run(hours(7), [PARKED]);
    expect(caps()[0]).toMatchObject({ next_recapture_at: d1Ts(hours(24)) });
  });

  it("a re-capture that finds the live kit ends the chain and becomes the first live evidence", async () => {
    await run(T0, [PARKED]);
    await run(hours(6.1), [LIVE]);
    const all = caps();
    expect(all.map((c) => [c["recapture_seq"], c["page_state"], c["next_recapture_at"]])).toEqual([
      [0, "parked_or_empty", null], [1, "live_login", null],
    ]);
  });

  it("a live_login / takedown capture landing from ANY path (e.g. manual) stops a pending chain", async () => {
    await run(T0, [PARKED]);
    expect(caps()[0]!["next_recapture_at"]).toBe(d1Ts(hours(6)));
    // Manual capture before the re-capture is due, finds the kit.
    expect(await enqueueManualCapture(db, "t1", TARGET, "u1", hours(1))).toMatch(/^pc_/);
    await run(hours(1), [LIVE]);
    expect(caps().every((c) => c["next_recapture_at"] === null)).toBe(true);
    expect(await promoteDueRecaptures(db, hours(7))).toBe(0);
  });

  it("the due-sweep refuses (and clears the marker) when the threat already has a terminal capture", async () => {
    await run(T0, [PARKED]);
    rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, status, page_state, page_state_reason, created_at, queued_at)
      VALUES ('pc_manual_td', 't1', '${TARGET}', 'captured', 'takedown', 'cf_phishing_interstitial', '${d1Ts(hours(1))}', '${d1Ts(hours(1))}')`);
    expect(await promoteDueRecaptures(db, hours(6.1))).toBe(0);
    expect(rows(`SELECT COUNT(*) AS n FROM page_captures WHERE next_recapture_at IS NOT NULL`)[0]!["n"]).toBe(0);
  });

  it("an OPEN row of the threat (manual capture in flight) blocks the insert and keeps the marker for a later run", async () => {
    await run(T0, [PARKED]);
    const manual = await enqueueManualCapture(db, "t1", TARGET, "u1", hours(6));
    expect(manual).toMatch(/^pc_/);
    expect(await promoteDueRecaptures(db, hours(6.1))).toBe(0);
    expect(rows(`SELECT COUNT(*) AS n FROM page_captures WHERE next_recapture_at IS NOT NULL`)[0]!["n"]).toBe(1);
    // The manual capture finishes (not live) → the next sweep promotes.
    rawDb.exec(`UPDATE page_captures SET status = 'captured', page_state = 'other' WHERE id = '${manual}'`);
    expect(await promoteDueRecaptures(db, hours(6.2))).toBe(1);
  });

  it("the due-sweep is idempotent under concurrent runs: one re-capture row", async () => {
    await run(T0, [PARKED]);
    const results = await Promise.all([promoteDueRecaptures(db, hours(6.1)), promoteDueRecaptures(db, hours(6.1)), promoteDueRecaptures(db, hours(6.1))]);
    expect(results.reduce((a, b) => a + b, 0)).toBe(1);
    expect(rows(`SELECT COUNT(*) AS n FROM page_captures WHERE recapture_seq = 1`)[0]!["n"]).toBe(1);
    expect(await promoteDueRecaptures(db, hours(6.2))).toBe(0);
  });

  it("the 7-day target_key dedup does not block a re-capture of the same target", async () => {
    await run(T0, [PARKED]);
    // Auto-enqueue for the same target under another threat is deduped (unchanged)…
    expect(await enqueueAutoCaptures(db, [{ threatId: "t2", maliciousUrl: TARGET }], hours(1))).toBe(0);
    // …but the re-capture of t1's target is queued.
    expect(await promoteDueRecaptures(db, hours(6.1))).toBe(1);
  });

  it("manual captures never start a chain; policy refusals never re-capture", async () => {
    rawDb.exec(`UPDATE page_captures SET requested_by = 'u1'`);
    await run(T0, [PARKED]);
    expect(caps()[0]!["next_recapture_at"]).toBeNull();

    rawDb.exec(`INSERT INTO page_captures (id, threat_id, target_url, status, queued_at, created_at)
      VALUES ('pc_priv', 't3', 'https://private-host.example/', 'queued', '${d1Ts(T0)}', '${d1Ts(T0)}')`);
    const stats = await runPageCapture(env, {
      driver: sequenceDriver([PARKED]).driver, now: () => T0, scheduledTime: T0,
      resolve: async () => ["10.0.0.7"],
    });
    expect(stats.failed).toBe(1);
    expect(rows(`SELECT status, page_state, next_recapture_at FROM page_captures WHERE id = 'pc_priv'`)[0])
      .toEqual({ status: "failed", page_state: null, next_recapture_at: null });
  });

  describe("claim: re-capture slots reserved in every batch", () => {
    const ins = (id: string, opts: { manual?: boolean; seq?: number; at: string }): void => {
      rawDb.prepare(`INSERT INTO page_captures (id, threat_id, target_url, status, requested_by, recapture_seq, queued_at, created_at)
        VALUES (?, ?, 'https://x.example/', 'queued', ?, ?, ?, ?)`)
        .run(id, `t_${id}`, opts.manual ? "u1" : null, opts.seq ?? 0, opts.at, opts.at);
    };
    const ts = (h: number): string => d1Ts(hours(h));
    beforeEach(() => { rawDb.exec(`DELETE FROM page_captures`); });

    it("reserves 3 of 8 slots (scaled down for smaller limits)", () => {
      expect(recaptureReservedSlots(CAPTURE_BATCH)).toBe(RECAPTURE_RESERVED_SLOTS);
      expect(RECAPTURE_RESERVED_SLOTS).toBe(3);
      expect(recaptureReservedSlots(1)).toBe(0);
      expect(recaptureReservedSlots(3)).toBe(1);
      expect(recaptureReservedSlots(100)).toBe(3);
    });

    it("both kinds queued: manual first, then 3 re-captures (oldest first), then first captures (newest first)", async () => {
      ins("manual", { manual: true, at: ts(-10) });
      for (let i = 0; i < 10; i++) ins(`first_${i}`, { at: ts(-5 + i * 0.1) });
      for (let i = 0; i < 10; i++) ins(`re_${i}`, { seq: 1 + (i % 3), at: ts(-48 + i) });
      const got = (await claimCaptures(db, CAPTURE_BATCH, hours(1))).map((c) => c.id).sort();
      expect(got).toEqual(["first_6", "first_7", "first_8", "first_9", "manual", "re_0", "re_1", "re_2"].sort());
    });

    it("no manual: exactly 3 re-captures + 5 first captures; the oldest-queued re-captures go first", async () => {
      for (let i = 0; i < 10; i++) ins(`first_${i}`, { at: ts(-5 + i * 0.1) });
      for (let i = 0; i < 10; i++) ins(`re_${i}`, { seq: 1, at: ts(-48 + i) });
      const got = await claimCaptures(db, CAPTURE_BATCH, hours(1));
      expect(got.filter((c) => (c.recapture_seq ?? 0) > 0).map((c) => c.id).sort()).toEqual(["re_0", "re_1", "re_2"]);
      expect(got.filter((c) => (c.recapture_seq ?? 0) === 0).map((c) => c.id).sort()).toEqual(["first_5", "first_6", "first_7", "first_8", "first_9"]);
    });

    it("few re-captures queued: their unused slots go to first captures", async () => {
      for (let i = 0; i < 10; i++) ins(`first_${i}`, { at: ts(-5 + i * 0.1) });
      ins("re_only", { seq: 2, at: ts(-30) });
      const got = (await claimCaptures(db, CAPTURE_BATCH, hours(1))).map((c) => c.id);
      expect(got).toHaveLength(8);
      expect(got.filter((id) => id.startsWith("first_"))).toHaveLength(7);
      expect(got).toContain("re_only");
    });

    it("few first captures queued: re-captures fill the rest (oldest first), no slot idles", async () => {
      ins("first_a", { at: ts(-1) });
      ins("first_b", { at: ts(-2) });
      for (let i = 0; i < 10; i++) ins(`re_${i}`, { seq: 1, at: ts(-48 + i) });
      const got = (await claimCaptures(db, CAPTURE_BATCH, hours(1))).map((c) => c.id).sort();
      expect(got).toEqual(["first_a", "first_b", "re_0", "re_1", "re_2", "re_3", "re_4", "re_5"].sort());
    });

    it("only re-captures queued: a full batch of them, oldest first", async () => {
      for (let i = 0; i < 12; i++) ins(`re_${String(i).padStart(2, "0")}`, { seq: 1, at: ts(-48 + i) });
      const got = (await claimCaptures(db, CAPTURE_BATCH, hours(1))).map((c) => c.id).sort();
      expect(got).toEqual(["re_00", "re_01", "re_02", "re_03", "re_04", "re_05", "re_06", "re_07"]);
    });

    it("target-only (clone-beacon) captures are the LAST class, oldest first (FIFO): behind first captures and re-captures", async () => {
      const insTarget = (id: string, at: string): void => {
        rawDb.prepare(`INSERT INTO page_captures (id, threat_id, target_url, status, queued_at, created_at)
          VALUES (?, NULL, 'https://clone.example/', 'queued', ?, ?)`).run(id, at, at);
      };
      for (let i = 0; i < 10; i++) insTarget(`beacon_${i}`, ts(-0.5 + i * 0.01)); // newest of all
      for (let i = 0; i < 4; i++) ins(`first_${i}`, { at: ts(-5 + i * 0.1) });
      for (let i = 0; i < 2; i++) ins(`re_${i}`, { seq: 1, at: ts(-48 + i) });
      const got = (await claimCaptures(db, CAPTURE_BATCH, hours(1))).map((c) => c.id).sort();
      expect(got).toEqual(["beacon_0", "beacon_1", "first_0", "first_1", "first_2", "first_3", "re_0", "re_1"]);
      // Only beacon rows left: they are still claimed, oldest first.
      expect((await claimCaptures(db, 2, hours(1))).map((c) => c.id).sort()).toEqual(["beacon_2", "beacon_3"]);
    });

    it("a non-cron claim of 1 still prefers manual, then first captures", async () => {
      ins("re_a", { seq: 1, at: ts(-48) });
      ins("first_a", { at: ts(-1) });
      ins("manual", { manual: true, at: ts(-10) });
      expect((await claimCaptures(db, 1, hours(1))).map((c) => c.id)).toEqual(["manual"]);
      expect((await claimCaptures(db, 1, hours(1))).map((c) => c.id)).toEqual(["first_a"]);
      expect((await claimCaptures(db, 1, hours(1))).map((c) => c.id)).toEqual(["re_a"]);
      expect(await claimCaptures(db, 1, hours(1))).toEqual([]);
    });

    it("concurrent runs never claim the same row; together they take the queue in claim order", async () => {
      for (let i = 0; i < 6; i++) ins(`first_${i}`, { at: ts(-5 + i * 0.1) });
      for (let i = 0; i < 6; i++) ins(`re_${i}`, { seq: 1, at: ts(-48 + i) });
      const [a, b] = await Promise.all([claimCaptures(db, CAPTURE_BATCH, hours(1)), claimCaptures(db, CAPTURE_BATCH, hours(1))]);
      const ids = [...a!, ...b!].map((c) => c.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(12);
      // The first claim got its 3 reserved re-captures (the oldest) + 5 first captures.
      expect(a!.filter((c) => (c.recapture_seq ?? 0) > 0).map((c) => c.id).sort()).toEqual(["re_0", "re_1", "re_2"]);
      expect(rows(`SELECT COUNT(*) AS n FROM page_captures WHERE status = 'capturing' AND attempts = 1`)[0]!["n"]).toBe(12);
    });
  });

  it("a dead FIRST capture gets one +24h re-check; that re-check finding it dead ends the chain", async () => {
    const dead = new Error("target unresolvable: unresolvable");
    for (const h of [0, 0.2, 0.4]) await run(hours(h), [dead]);
    expect(caps()[0]).toMatchObject({ status: "failed", page_state: "unreachable", page_state_reason: "dead_target", next_recapture_at: d1Ts(hours(24)) });
    // Not promoted at +6h (no +6h re-check for a dead target).
    expect(await promoteDueRecaptures(db, hours(6.1))).toBe(0);
    for (const h of [24.1, 24.3, 24.5]) await run(hours(h), [dead]);
    const all = caps();
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ recapture_seq: 1, status: "failed", page_state: "unreachable", next_recapture_at: null });
    expect(await promoteDueRecaptures(db, hours(500))).toBe(0);
  });

  it("a password page that names no impersonation target is other / login_page: linked as evidence, chain continues", async () => {
    rawDb.exec(`UPDATE threats SET target_brand_id = NULL, technique = NULL WHERE id = 't1'`);
    const VPN = raw({ title: "NetBird", bodyText: "Sign in to NetBird Email Password Continue", formActions: [""], passwordFields: 1, identityInputs: 1, identityNearForm: true });
    const s0 = await run(T0, [VPN]);
    expect(s0).toMatchObject({ captured: 1, recaptures_scheduled: 1, page_states: { other: 1 } });
    expect(caps()[0]).toMatchObject({ page_state: "other", page_state_reason: "login_page", has_password_field: 1, next_recapture_at: d1Ts(hours(6)) });
  });

  it("the threat's IdP vendor named on a password page → live_login (no brand needed)", async () => {
    rawDb.exec(`UPDATE threats SET target_brand_id = NULL, technique = 'idp_lookalike', impersonated_idp = 'okta' WHERE id = 't1'`);
    await run(T0, [raw({ title: "Okta Sign In", bodyText: "Sign in", formActions: [""], passwordFields: 1, identityInputs: 1, identityNearForm: true })]);
    expect(caps()[0]).toMatchObject({ page_state: "live_login", page_state_reason: "password_field", next_recapture_at: null });
  });

  it("the impersonation read runs only for a page with a password field (a kit match alone needs no targets)", async () => {
    const reads = (): number => log.filter((l) => l.sql.includes("brand_safe_domains")).length;
    await run(T0, [PARKED]);
    expect(reads()).toBe(0);
    expect(caps()[0]).toMatchObject({ page_state: "parked_or_empty" });
    rawDb.exec(`DELETE FROM page_captures`);
    await enqueueAutoCaptures(db, [{ threatId: "t1", maliciousUrl: TARGET }], hours(1));
    const stats = await run(hours(1), [LIVE]);
    expect(reads()).toBe(1);
    expect(stats.impersonation_errors).toBe(0);
  });

  it("a failed impersonation lookup means 'none known' (login_page), never a failed capture", async () => {
    rawDb.exec(`DROP TABLE brand_safe_domains`);
    const stats = await run(T0, [LIVE]);
    expect(stats).toMatchObject({ captured: 1, impersonation_errors: 1 });
    expect(caps()[0]).toMatchObject({ status: "captured", page_state: "other", page_state_reason: "login_page" });
  });

  it("the due-sweep reads the partial index, never scans page_captures", () => {
    const plan = rawDb.prepare(`EXPLAIN QUERY PLAN ${RECAPTURE_DUE_SQL}`).all(d1Ts(T0), 5)
      .map((x) => String((x as { detail: string }).detail)).join(" | ");
    expect(plan).toMatch(/idx_page_captures_recapture_due/);
    expect(plan).not.toMatch(/SCAN page_captures\b(?! USING INDEX)/);
  });

  it("evidence catch-up skips takedown / parked captures and falls back to an older real one", async () => {
    rawDb.exec(`DELETE FROM page_captures`);
    rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
      VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', '${d1Ts(hours(80))}')`);
    const ins = rawDb.prepare(`INSERT INTO page_captures (id, threat_id, target_url, status, page_state, desktop_key, created_at, queued_at)
      VALUES (?, 't1', '${TARGET}', 'captured', ?, ?, ?, ?)`);
    ins.run("pc_live", "live_login", "captures/2026/12/pc_live/desktop.png", d1Ts(T0), d1Ts(T0));
    ins.run("pc_parked", "parked_or_empty", "captures/2026/12/pc_parked/desktop.png", d1Ts(hours(6)), d1Ts(hours(6)));
    ins.run("pc_takedown", "takedown", "captures/2026/12/pc_takedown/desktop.png", d1Ts(hours(72)), d1Ts(hours(72)));
    const r = await catchUpCaptureEvidence(env, hours(81));
    expect(r.linked).toBe(1);
    expect(rows(`SELECT screenshot_url FROM takedown_requests WHERE id = 'td1'`)[0]!["screenshot_url"])
      .toBe("/api/intel/captures/pc_live/screenshot?variant=desktop");
    expect(rows(`SELECT id FROM takedown_evidence`)).toEqual([{ id: "tde_pc_live_td1" }]);
    expect(CATCHUP_SQL).toMatch(/page_state/);
  });

  it("evidence catch-up ranks like the detail primary: identity_field beats a newer plain rendered page; redirected_to_official_idp is never linked", async () => {
    rawDb.exec(`DELETE FROM page_captures`);
    rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
      VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', '${d1Ts(hours(80))}')`);
    const ins = rawDb.prepare(`INSERT INTO page_captures (id, threat_id, target_url, status, page_state, page_state_reason, desktop_key, created_at, queued_at)
      VALUES (?, 't1', '${TARGET}', 'captured', ?, ?, ?, ?, ?)`);
    ins.run("pc_ident", "other", "identity_field", "k1", d1Ts(T0), d1Ts(T0));
    ins.run("pc_rendered", "other", "rendered", "k2", d1Ts(hours(6)), d1Ts(hours(6)));
    ins.run("pc_vendor", "other", "redirected_to_official_idp", "k3", d1Ts(hours(72)), d1Ts(hours(72)));
    expect((await catchUpCaptureEvidence(env, hours(81))).linked).toBe(1);
    expect(rows(`SELECT screenshot_url FROM takedown_requests WHERE id = 'td1'`)[0]!["screenshot_url"])
      .toBe("/api/intel/captures/pc_ident/screenshot?variant=desktop");
    const capRows = rows(`SELECT * FROM page_captures`) as unknown as CaptureRow[];
    expect(selectPrimaryCapture(capRows)?.id).toBe("pc_ident");
  });

  it("M2: evidence catch-up picks the earliest live_login capture over a newer eligible one", async () => {
    rawDb.exec(`DELETE FROM page_captures`);
    rawDb.exec(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, created_at)
      VALUES ('td1', 'b1', 'domain', 'x', 'x', 'threat', 't1', 'draft', '${d1Ts(hours(80))}')`);
    const ins = rawDb.prepare(`INSERT INTO page_captures (id, threat_id, target_url, status, page_state, page_state_reason, desktop_key, created_at, queued_at)
      VALUES (?, 't1', '${TARGET}', ?, ?, ?, ?, ?, ?)`);
    ins.run("pc_live1", "captured", "live_login", "password_field", "k1", d1Ts(T0), d1Ts(T0));
    ins.run("pc_live2", "captured", "live_login", "kit_match", "k2", d1Ts(hours(6)), d1Ts(hours(6)));
    ins.run("pc_wall", "blocked", "blocked", "cf_challenge", "k3", d1Ts(hours(24)), d1Ts(hours(24)));
    ins.run("pc_other", "captured", "other", "rendered", "k4", d1Ts(hours(72)), d1Ts(hours(72)));
    expect((await catchUpCaptureEvidence(env, hours(81))).linked).toBe(1);
    expect(rows(`SELECT screenshot_url FROM takedown_requests WHERE id = 'td1'`)[0]!["screenshot_url"])
      .toBe("/api/intel/captures/pc_live1/screenshot?variant=desktop");
    const plan = rawDb.prepare(`EXPLAIN QUERY PLAN ${CATCHUP_SQL}`).all(d1Ts(T0), "~", "~", "~", 200)
      .map((x) => String((x as { detail: string }).detail)).join(" | ");
    expect(plan).toMatch(/SEARCH pc USING INDEX idx_page_captures_threat_created \(threat_id=\?\)/);
    expect(plan).not.toMatch(/SCAN (tr|pc|pt)\b/);
  });
});
