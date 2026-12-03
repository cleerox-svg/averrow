import { describe, it, expect, vi, afterEach } from "vitest";
import {
  geolocateSendingIp, reserveSpamTrapIpinfoLookup, SPAM_TRAP_IPINFO_DAILY_CAP,
} from "../src/lib/spam-trap-intel";
import { handleSpamTrapEmail } from "../src/spam-trap";
import { handleSpamTrapReparseAuth, REPARSE_MAX_LIMIT } from "../src/handlers/spamTrap";

afterEach(() => {
  vi.unstubAllGlobals();
});

function memKv(seed: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(seed));
  return {
    data,
    async get(k: string) { return data.has(k) ? data.get(k)! : null; },
    async put(k: string, v: string) { data.set(k, v); },
  };
}

interface Rec { sql: string; binds: unknown[] }

function fakeDb(opts: { rows?: unknown[]; log: Rec[]; events?: string[]; throwOnSelect?: boolean }) {
  return {
    async batch(stmts: Array<{ run(): Promise<unknown> }>) {
      const out: unknown[] = [];
      for (const st of stmts) out.push(await st.run());
      return out;
    },
    prepare(sql: string) {
      let binds: unknown[] = [];
      const stmt = {
        bind(...b: unknown[]) { binds = b; return stmt; },
        async first() { opts.log.push({ sql, binds }); return null; },
        async all() {
          opts.log.push({ sql, binds });
          if (opts.throwOnSelect) throw new Error("D1_ERROR: no such column: secret_col at offset 12");
          return { results: opts.rows ?? [] };
        },
        async run() {
          opts.log.push({ sql, binds });
          opts.events?.push(sql.trim().replace(/\s+/g, " "));
          return { meta: { changes: 1, last_row_id: 42 } };
        },
      };
      return stmt;
    },
  };
}

// ─── M2: transient ipinfo failures are not cached as a miss ───────────

describe("geolocateSendingIp ipinfo miss caching", () => {
  it("does not cache a MISS on an ipinfo HTTP error", async () => {
    vi.stubGlobal("fetch", async () => new Response("boom", { status: 503 }));
    const kv = memKv();
    const env = { CACHE: kv } as never;
    expect(await geolocateSendingIp(env, "45.33.32.156")).toBeNull();
    expect(kv.data.has("spam_trap:ipinfo:45.33.32.156")).toBe(false);
  });

  it("does not cache a MISS on a 429 or a timeout", async () => {
    const kv = memKv();
    const env = { CACHE: kv } as never;
    vi.stubGlobal("fetch", async () => new Response("", { status: 429 }));
    await geolocateSendingIp(env, "45.33.32.156");
    vi.stubGlobal("fetch", async () => { throw new Error("timeout"); });
    await geolocateSendingIp(env, "45.33.32.156");
    expect(kv.data.has("spam_trap:ipinfo:45.33.32.156")).toBe(false);
  });

  it("caches a MISS when ipinfo answered without a location", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ ip: "45.33.32.156", bogon: true }));
    const kv = memKv();
    await geolocateSendingIp({ CACHE: kv } as never, "45.33.32.156");
    expect(kv.data.get("spam_trap:ipinfo:45.33.32.156")).toBe("MISS");
  });

  it("caches and returns a resolved answer", async () => {
    vi.stubGlobal("fetch", async () => Response.json({
      ip: "45.33.32.156", country: "US", loc: "37.5,-122.1", org: "AS63949 Akamai Connected Cloud",
    }));
    const kv = memKv();
    const geo = await geolocateSendingIp({ CACHE: kv } as never, "45.33.32.156");
    expect(geo).toMatchObject({ countryCode: "US", asn: "AS63949", org: "Akamai Connected Cloud", lat: 37.5 });
    expect(kv.data.has("spam_trap:ipinfo:45.33.32.156")).toBe(true);
  });
});

// ─── M1: spam-trap daily ipinfo cap ───────────────────────────────────

describe("spam-trap ipinfo daily cap", () => {
  it("skips ipinfo once the daily cap is reached", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const kv = memKv({ [`spam_trap:ipinfo_calls:${day}`]: String(SPAM_TRAP_IPINFO_DAILY_CAP) });
    const fetchSpy = vi.fn(async () => Response.json({ ip: "45.33.32.156", country: "US" }));
    vi.stubGlobal("fetch", fetchSpy);
    expect(await geolocateSendingIp({ CACHE: kv } as never, "45.33.32.156")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails closed when KV throws", async () => {
    const env = { CACHE: { get: async () => { throw new Error("kv down"); }, put: async () => undefined } } as never;
    expect(await reserveSpamTrapIpinfoLookup(env)).toBe(false);
  });

  it("counts reservations per UTC day", async () => {
    const kv = memKv();
    const now = new Date("2026-12-03T10:00:00Z");
    expect(await reserveSpamTrapIpinfoLookup({ CACHE: kv } as never, now)).toBe(true);
    expect(kv.data.get("spam_trap:ipinfo_calls:2026-12-03")).toBe("1");
  });
});

// ─── M1: the capture is stored before any geo lookup ──────────────────

describe("handleSpamTrapEmail geo ordering", () => {
  it("INSERTs the capture before calling ipinfo, then UPDATEs geo", async () => {
    const events: string[] = [];
    const log: Rec[] = [];
    vi.stubGlobal("fetch", async () => {
      events.push("FETCH");
      return Response.json({ ip: "168.113.175.63", country: "RU", loc: "45,39", org: "AS12345 Example" });
    });
    const raw = [
      "Received: from mail.nash-yug.ru (168.113.175.63)",
      "        by cloudflare-email.net (cloudflare) id fKBV9HH7Nydp",
      "        for <support-fp01@averrow.ca>; Mon, 01 Dec 2026 10:00:00 +0000",
      "From: John <john@nash-yug.ru>",
      "Subject: Business proposal",
      "",
      "Dear friend, reply to barr@outlook.com",
    ].join("\r\n");
    const env = { DB: fakeDb({ log, events }), CACHE: memKv() } as never;
    await handleSpamTrapEmail({
      from: "john@nash-yug.ru",
      to: "support-fp01@averrow.ca",
      headers: new Headers({ subject: "Business proposal" }),
      raw: new Response(raw).body!,
      rawSize: raw.length,
      setReject() {},
      async forward() {},
    }, env);
    const insertAt = events.findIndex((e) => e.startsWith("INSERT INTO spam_trap_captures"));
    const fetchAt = events.indexOf("FETCH");
    const geoAt = events.findIndex((e) => e.startsWith("UPDATE spam_trap_captures SET country_code"));
    expect(insertAt).toBeGreaterThanOrEqual(0);
    expect(fetchAt).toBeGreaterThan(insertAt);
    expect(geoAt).toBeGreaterThan(fetchAt);
    const insert = log.find((r) => r.sql.includes("INSERT INTO spam_trap_captures"))!;
    expect(insert.sql).not.toMatch(/country_code/);
    expect(insert.binds).toContain("168.113.175.63");
    const geo = log.find((r) => r.sql.includes("SET country_code"))!;
    expect(geo.binds).toEqual(["RU", null, 45, 39, "AS12345", "Example", 42]);
  });
});

// ─── B1: IOCs are computed after the capture is stored ───────────────

function trapMessage(raw: string) {
  return {
    from: "john@nash-yug.ru",
    to: "support-fp01@averrow.ca",
    headers: new Headers({ subject: "Business proposal" }),
    raw: new Response(raw).body!,
    rawSize: raw.length,
    setReject() {},
    async forward() {},
  };
}

describe("handleSpamTrapEmail actor IOCs", () => {
  const raw = [
    "Received: from mail.nash-yug.ru (168.113.175.63)",
    "        by cloudflare-email.net (cloudflare) id fKBV9HH7Nydp",
    "        for <support-fp01@averrow.ca>; Mon, 01 Dec 2026 10:00:00 +0000",
    "From: John <john@nash-yug.ru>",
    "Subject: Business proposal",
    "",
    "Dear friend, reply to barr@outlook.com or call +234 803 123 4567",
  ].join("\r\n");

  it("stores the capture without IOCs, then UPDATEs actor_iocs", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const events: string[] = [];
    const log: Rec[] = [];
    await handleSpamTrapEmail(trapMessage(raw), { DB: fakeDb({ log, events }), CACHE: memKv() } as never);
    const insert = log.find((r) => r.sql.includes("INSERT INTO spam_trap_captures"))!;
    expect(insert.sql).not.toMatch(/actor_iocs/);
    const iocAt = log.findIndex((r) => r.sql.includes("SET actor_iocs"));
    expect(iocAt).toBeGreaterThan(log.indexOf(insert));
    const ioc = log[iocAt]!;
    expect(JSON.parse(ioc.binds[0] as string)).toMatchObject({ emails: ["barr@outlook.com"], phones: ["+2348031234567"] });
    expect(ioc.binds[1]).toBe(42);
  });

  it("a 5 MB quoted-printable body is processed quickly and the capture is kept", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const big = [
      "Received: from mail.nash-yug.ru (168.113.175.63)",
      "        by cloudflare-email.net (cloudflare) id x; Mon, 01 Dec 2026 10:00:00 +0000",
      "From: John <john@nash-yug.ru>",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "é".repeat(5_000_000),
    ].join("\r\n");
    const log: Rec[] = [];
    const t0 = performance.now();
    await handleSpamTrapEmail(trapMessage(big), { DB: fakeDb({ log }), CACHE: memKv() } as never);
    expect(log.some((r) => r.sql.includes("INSERT INTO spam_trap_captures"))).toBe(true);
    // Whole handler, incl. reading the 10 MB stream; the decode itself is <200 ms (intel test).
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

// ─── M4: reparse-auth is paged, change-guarded and audited ────────────

const CF_HEADERS = [
  "Received: from mail.nash-yug.ru (168.113.175.63)",
  "        by cloudflare-email.net (cloudflare) id x; Mon, 01 Dec 2026 10:00:00 +0000",
  "Authentication-Results: mx.cloudflare.net; spf=fail smtp.mailfrom=nash-yug.ru; dkim=none; dmarc=none",
].join("\n");

function reparseRow(id: number, over: Record<string, unknown> = {}) {
  return {
    id, raw_headers: CF_HEADERS, subject: "Hello", from_address: "a@nash-yug.ru", reply_to: null,
    trap_address: "support-fp01@averrow.ca", sending_ip: "168.113.175.63", helo_hostname: "mail.nash-yug.ru",
    fanout_key: "stk_0000000000000000", country_code: "RU",
    spf_result: "fail", spf_domain: "nash-yug.ru", dkim_result: "none", dkim_domain: null, dmarc_result: "none", dmarc_disposition: null,
    ...over,
  };
}

function reparseEnv(rows: unknown[]) {
  const log: Rec[] = [];
  const audit: Rec[] = [];
  const env = {
    DB: fakeDb({ rows, log }),
    AUDIT_DB: fakeDb({ log: audit }),
    CACHE: memKv(),
  } as never;
  return { env, log, audit };
}

describe("POST /api/spam-trap/reparse-auth", () => {
  it("reads one keyset page and returns next_cursor when the page is full", async () => {
    const { env, log } = reparseEnv([reparseRow(11), reparseRow(12)]);
    const res = await handleSpamTrapReparseAuth(
      new Request("https://x/api/spam-trap/reparse-auth?cursor=10&limit=2", { method: "POST" }), env, "usr_1");
    const body = await res.json() as Record<string, unknown>;
    const select = log[0]!;
    expect(select.sql).toMatch(/WHERE id > \? AND raw_headers IS NOT NULL\s+ORDER BY id\s+LIMIT \?/);
    expect(select.binds).toEqual([10, 2]);
    expect(body).toMatchObject({ success: true, scanned: 2, next_cursor: 12, done: false, cursor: 10 });
  });

  it("caps limit and defaults the cursor", async () => {
    const { env, log } = reparseEnv([]);
    const res = await handleSpamTrapReparseAuth(
      new Request("https://x/api/spam-trap/reparse-auth?limit=99999", { method: "POST" }), env, "usr_1");
    expect(log[0]!.binds).toEqual([0, REPARSE_MAX_LIMIT]);
    expect(await res.json()).toMatchObject({ next_cursor: null, done: true });
  });

  it("rejects a bad cursor", async () => {
    const { env } = reparseEnv([]);
    const res = await handleSpamTrapReparseAuth(
      new Request("https://x/api/spam-trap/reparse-auth?cursor=-1", { method: "POST" }), env, "usr_1");
    expect(res.status).toBe(400);
  });

  it("writes nothing for an unchanged row (auth columns included)", async () => {
    const { env, log } = reparseEnv([reparseRow(5)]);
    const res = await handleSpamTrapReparseAuth(
      new Request("https://x/api/spam-trap/reparse-auth", { method: "POST" }), env, "usr_1");
    expect(log.filter((r) => r.sql.trim().startsWith("UPDATE"))).toEqual([]);
    expect(await res.json()).toMatchObject({ updated: 0, ip_fixed: 0, fanout_keyed: 0 });
  });

  it("fixes a wrong IP and keys an unkeyed row, auditing the call", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const { env, log, audit } = reparseEnv([reparseRow(7, { sending_ip: "127.0.0.1", fanout_key: null, spf_result: null })]);
    const res = await handleSpamTrapReparseAuth(
      new Request("https://x/api/spam-trap/reparse-auth", { method: "POST" }), env, "usr_1");
    expect(await res.json()).toMatchObject({ updated: 1, ip_fixed: 1, fanout_keyed: 1, dry_run: false });
    expect(log.some((r) => r.sql.includes("SET sending_ip") && r.binds[0] === "168.113.175.63")).toBe(true);
    expect(log.some((r) => r.sql.includes("SET fanout_key"))).toBe(true);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.binds).toContain("spam_trap_reparse");
    expect(audit[0]!.binds).toContain("usr_1");
  });

  // B2: a page ends at the first row the geo budget can't cover, so looping
  // on next_cursor until done geolocates every row.
  it("ends the page at the first row skipped for the geo budget", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const rows = Array.from({ length: 60 }, (_, i) => reparseRow(100 + i, { country_code: null }));
    const { env } = reparseEnv(rows);
    const res = await handleSpamTrapReparseAuth(
      new Request("https://x/api/spam-trap/reparse-auth?limit=60", { method: "POST" }), env, "usr_1");
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ scanned: 50, next_cursor: 149, done: false });
  });

  it("geo-skipped rows end the page even when the page was not full", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const rows = Array.from({ length: 55 }, (_, i) => reparseRow(1 + i, { country_code: null }));
    const { env } = reparseEnv(rows);
    const res = await handleSpamTrapReparseAuth(
      new Request("https://x/api/spam-trap/reparse-auth?limit=200", { method: "POST" }), env, "usr_1");
    expect(await res.json()).toMatchObject({ scanned: 50, next_cursor: 50, done: false });
  });

  // L-a: one D1 round-trip per row, and a lower page cap.
  it("writes a row's changes in one batch", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const { env } = reparseEnv([reparseRow(7, { sending_ip: "127.0.0.1", fanout_key: null, spf_result: null })]);
    let batches = 0;
    const db = (env as { DB: { batch: (s: never[]) => Promise<unknown> } }).DB;
    const orig = db.batch.bind(db);
    db.batch = async (s: never[]) => { batches++; expect(s.length).toBe(3); return orig(s); };
    await handleSpamTrapReparseAuth(new Request("https://x/api/spam-trap/reparse-auth", { method: "POST" }), env, "usr_1");
    expect(batches).toBe(1);
    expect(REPARSE_MAX_LIMIT).toBe(200);
  });

  // L-b: a 500 never echoes the raw error.
  it("returns a generic error on failure", async () => {
    const env = { DB: fakeDb({ log: [], throwOnSelect: true }), AUDIT_DB: fakeDb({ log: [] }), CACHE: memKv() } as never;
    const res = await handleSpamTrapReparseAuth(
      new Request("https://x/api/spam-trap/reparse-auth", { method: "POST" }), env, "usr_1");
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toMatch(/secret_col|D1_ERROR/);
    expect(JSON.parse(text)).toMatchObject({ success: false });
  });

  it("dry_run counts changes, writes nothing and is not audited", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { env, log, audit } = reparseEnv([reparseRow(7, { sending_ip: "127.0.0.1", fanout_key: null })]);
    const res = await handleSpamTrapReparseAuth(
      new Request("https://x/api/spam-trap/reparse-auth?dry_run=1", { method: "POST" }), env, "usr_1");
    expect(await res.json()).toMatchObject({ dry_run: true, ip_fixed: 1, fanout_keyed: 1 });
    expect(log.filter((r) => r.sql.trim().startsWith("UPDATE"))).toEqual([]);
    expect(audit).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
