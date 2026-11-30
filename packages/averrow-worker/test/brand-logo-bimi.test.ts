import { describe, it, expect, vi, afterEach } from "vitest";
import {
  joinTxtData, parseBimiRecord, bimiLogoUrl, validateBimiSvg, resolveBimiLogo,
  refreshBrandLogo, runBrandLogoBatch, parseBrandLogoBackfillParams, brandLogoPath,
  brandLogoSvgKey, brandLogoCheckedKey, isOwnBrandLogoUrl, BIMI_SVG_MAX_BYTES,
  runBrandLogoDailyRefresh, BRAND_LOGO_REFRESH_CURSOR_KEY,
} from "../src/lib/brand-logo-bimi";
import { handleBrandLogo, BRAND_LOGO_CACHE_CONTROL } from "../src/handlers/brandLogo";
import { BRAND_LOGO_CSP, applySecurityHeaders, isKeptHandlerPolicy } from "../src/middleware/security";
import { enrichBrand } from "../src/lib/brand-enricher";
import type { FetchDeps } from "../src/lib/page-fetch";
import type { Env } from "../src/types";

// ── fixtures ───────────────────────────────────────────────────────
const MIN_SVG =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<svg version="1.2" baseProfile="tiny-ps" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 96 96">' +
  '<title>Acme</title><defs><linearGradient id="g"><stop offset="0" stop-color="#000"/></linearGradient></defs>' +
  '<style>.a{fill:url(#g)}</style><rect width="96" height="96" fill="url(#g)"/><use xlink:href="#g"/></svg>';

const ok = (svg: string) => validateBimiSvg(svg, new TextEncoder().encode(svg).length);

// ── fake KV / D1 ───────────────────────────────────────────────────
class FakeKV {
  store = new Map<string, { value: string; metadata: unknown }>();
  puts: string[] = [];
  deletes: string[] = [];
  async get(k: string) { return this.store.get(k)?.value ?? null; }
  async getWithMetadata(k: string) {
    const e = this.store.get(k);
    return { value: e?.value ?? null, metadata: e?.metadata ?? null };
  }
  async put(k: string, v: string, opts?: { metadata?: unknown }) {
    this.puts.push(k);
    this.store.set(k, { value: v, metadata: opts?.metadata ?? null });
  }
  async delete(k: string) { this.deletes.push(k); this.store.delete(k); }
}

function fakeDb(rows: Array<{ id: string; canonical_domain: string; logo_url: string | null }>) {
  const writes: Array<{ sql: string; binds: unknown[] }> = [];
  const reads: Array<{ sql: string; binds: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      let binds: unknown[] = [];
      const stmt = {
        bind(...b: unknown[]) { binds = b; return stmt; },
        async run() { writes.push({ sql, binds }); return { meta: { changes: 1 } }; },
        async all() {
          reads.push({ sql, binds });
          const [cursor, limit] = binds as [string, number];
          return { results: rows.filter((r) => r.id > cursor).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit) };
        },
      };
      return stmt;
    },
    batch: async () => [],
  };
  return { db, writes, reads };
}

function makeEnv(kv: FakeKV, db: unknown): Env {
  return { CACHE: kv, DB: db } as unknown as Env;
}

// ── fake network ───────────────────────────────────────────────────
function dohJson(status: number, txt: string[]): Response {
  return new Response(JSON.stringify({ Status: status, Answer: txt.map((t) => ({ type: 16, data: `"${t}"` })) }), {
    headers: { "content-type": "application/dns-json" },
  });
}

function deps(opts: {
  txt?: Record<string, { status: number; txt: string[] } | "throw">;
  files?: Record<string, Response | (() => Response) | "throw">;
  ips?: Record<string, string[]>;
}): FetchDeps & { fetched: string[] } {
  const fetched: string[] = [];
  return {
    fetched,
    resolve: async (host) => opts.ips?.[host] ?? ["93.184.216.34"],
    fetchImpl: async (url) => {
      fetched.push(url);
      const u = new URL(url);
      if (u.hostname === "cloudflare-dns.com") {
        const name = u.searchParams.get("name")!.replace(/^default\._bimi\./, "");
        const t = opts.txt?.[name];
        if (t === "throw") throw new Error("network");
        return dohJson(t?.status ?? 3, t?.txt ?? []);
      }
      const f = opts.files?.[url];
      if (f === "throw") throw new Error("network");
      if (!f) return new Response("nope", { status: 404 });
      return typeof f === "function" ? f() : f;
    },
  };
}

const svgResponse = (body: string, ct = "image/svg+xml") => () => new Response(body, { status: 200, headers: { "content-type": ct } });

afterEach(() => vi.restoreAllMocks());

// ── parsing ────────────────────────────────────────────────────────
describe("BIMI TXT parsing", () => {
  it("joins split DoH character-strings", () => {
    expect(joinTxtData('"v=BIMI1; l=https://a" ".example/x.svg"')).toBe("v=BIMI1; l=https://a.example/x.svg");
    expect(joinTxtData("v=BIMI1;")).toBe("v=BIMI1;");
  });

  it("parses l= and a= and ignores unknown tags", () => {
    expect(parseBimiRecord("v=BIMI1; l=https://x.example/l.svg; a=https://x.example/v.pem; lps=foo"))
      .toEqual({ logo: "https://x.example/l.svg", authority: "https://x.example/v.pem" });
    expect(parseBimiRecord("v=BIMI1;l=https://x.example/l.svg;a=;"))
      .toEqual({ logo: "https://x.example/l.svg", authority: "" });
  });

  it("requires v=BIMI1 as the first tag (drops wildcard SPF answers)", () => {
    expect(parseBimiRecord("v=spf1 -all")).toBeNull();
    expect(parseBimiRecord("l=https://x/l.svg; v=BIMI1")).toBeNull();
    expect(parseBimiRecord("")).toBeNull();
  });

  it("an empty l= (Google's wallet-only record) is not a logo", () => {
    const r = parseBimiRecord("v=BIMI1; l=; a=; lps=googlewallet-noreply-bimi")!;
    expect(r.logo).toBe("");
    expect(bimiLogoUrl(r)).toBeNull();
  });

  it("only https l= URLs without credentials", () => {
    expect(bimiLogoUrl({ logo: "http://x.example/l.svg", authority: null })).toBeNull();
    expect(bimiLogoUrl({ logo: "https://u:p@x.example/l.svg", authority: null })).toBeNull();
    expect(bimiLogoUrl({ logo: "not a url", authority: null })).toBeNull();
    expect(bimiLogoUrl({ logo: "https://x.example/l.svg", authority: null })?.toString()).toBe("https://x.example/l.svg");
  });
});

// ── SVG validation ─────────────────────────────────────────────────
describe("validateBimiSvg", () => {
  it("accepts a minimal SVG Tiny PS logo (incl. xmlns:xlink and #fragment refs)", () => {
    expect(ok(MIN_SVG)).toEqual({ ok: true });
  });

  it.each([
    ["script", MIN_SVG.replace("<title>", "<script>alert(1)</script><title>")],
    ["onload", MIN_SVG.replace('viewBox="0 0 96 96"', 'viewBox="0 0 96 96" onload="alert(1)"')],
    ["foreignObject", MIN_SVG.replace("<title>", "<foreignObject><div/></foreignObject><title>")],
    ["external xlink:href", MIN_SVG.replace('xlink:href="#g"', 'xlink:href="https://evil.example/x.svg#a"')],
    ["external href", MIN_SVG.replace('<use xlink:href="#g"/>', '<use href="//evil.example/x"/>')],
    ["image", MIN_SVG.replace("<title>", '<image href="#x"/><title>')],
    ["iframe", MIN_SVG.replace("<title>", "<iframe/><title>")],
    ["a", MIN_SVG.replace("<title>", '<a href="#x">x</a><title>')],
    ["animate set", MIN_SVG.replace("<title>", '<set attributeName="href" to="javascript:alert(1)"/><title>')],
    ["javascript url", MIN_SVG.replace("<title>Acme", "<title>javascript:alert(1)")],
    ["data url", MIN_SVG.replace(".a{fill:url(#g)}", ".a{background:url(data:image/png;base64,AA)}")],
    ["external css url", MIN_SVG.replace(".a{fill:url(#g)}", ".a{fill:url(https://evil.example/x)}")],
    ["css import", MIN_SVG.replace(".a{fill:url(#g)}", "@import 'https://evil.example/x.css';")],
    ["doctype/entity", MIN_SVG.replace("<svg", '<!DOCTYPE svg [<!ENTITY x "y">]><svg')],
    ["prefixed script", MIN_SVG.replace("<title>", '<svg:script xmlns:svg="http://www.w3.org/2000/svg">alert(1)</svg:script><title>')],
    ["not svg root", "<html><body>hi</body></html>"],
    ["unterminated", MIN_SVG.replace("</svg>", "")],
  ])("rejects %s", (_name, svg) => {
    expect(ok(svg).ok).toBe(false);
  });

  it("rejects oversize", () => {
    expect(validateBimiSvg(MIN_SVG, BIMI_SVG_MAX_BYTES + 1)).toEqual({ ok: false, reason: "oversize" });
  });
});

// ── resolution ─────────────────────────────────────────────────────
describe("resolveBimiLogo", () => {
  const L = "https://cdn.acme.example/bimi.svg";
  const rec = { status: 0, txt: [`v=BIMI1; l=${L}; a=https://cdn.acme.example/vmc.pem`] };

  it("returns the validated SVG with its sha256", async () => {
    const out = await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": rec }, files: { [L]: svgResponse(MIN_SVG) } }));
    expect(out.kind).toBe("logo");
    if (out.kind === "logo") {
      expect(out.svg).toBe(MIN_SVG);
      expect(out.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(out.sourceUrl).toBe(L);
    }
  });

  it("no record / NXDOMAIN / empty l= / multiple records → none", async () => {
    expect(await resolveBimiLogo("acme.example", deps({}))).toEqual({ kind: "none", reason: "no_record" });
    expect(await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": { status: 0, txt: ["v=spf1 -all"] } } })))
      .toEqual({ kind: "none", reason: "no_record" });
    expect(await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": { status: 0, txt: ["v=BIMI1; l=; a=;"] } } })))
      .toEqual({ kind: "none", reason: "empty_l" });
    expect(await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": { status: 0, txt: [rec.txt[0]!, rec.txt[0]!] } } })))
      .toEqual({ kind: "none", reason: "multiple_records" });
  });

  it("DNS failure / SERVFAIL is transient", async () => {
    expect((await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": "throw" } }))).kind).toBe("transient");
    expect(await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": { status: 2, txt: [] } } })))
      .toEqual({ kind: "transient", reason: "dns_rcode_2" });
  });

  it("rejects a bad domain without any lookup", async () => {
    const d = deps({});
    expect(await resolveBimiLogo("not a domain", d)).toEqual({ kind: "none", reason: "bad_domain" });
    expect(d.fetched).toEqual([]);
  });

  it("refuses a logo host resolving to a private IP (SSRF)", async () => {
    const d = deps({ txt: { "acme.example": rec }, files: { [L]: svgResponse(MIN_SVG) }, ips: { "cdn.acme.example": ["10.0.0.5"] } });
    expect(await resolveBimiLogo("acme.example", d)).toEqual({ kind: "none", reason: "blocked_host" });
    expect(d.fetched.some((u) => u === L)).toBe(false);
  });

  it("refuses a redirect to http or to a private host", async () => {
    const toHttp = deps({
      txt: { "acme.example": rec },
      files: { [L]: () => new Response(null, { status: 302, headers: { location: "http://cdn.acme.example/x.svg" } }) },
    });
    expect(await resolveBimiLogo("acme.example", toHttp)).toEqual({ kind: "none", reason: "non_https_url" });
    const toMeta = deps({
      txt: { "acme.example": rec },
      files: { [L]: () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } }) },
    });
    expect(await resolveBimiLogo("acme.example", toMeta)).toEqual({ kind: "none", reason: "blocked_host" });
  });

  it("rejects a non-SVG content type, an oversize body and an invalid SVG", async () => {
    expect(await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": rec }, files: { [L]: svgResponse(MIN_SVG, "text/html") } })))
      .toEqual({ kind: "none", reason: "not_svg_content_type" });
    const big = MIN_SVG.replace("<title>Acme</title>", `<title>${"x".repeat(BIMI_SVG_MAX_BYTES)}</title>`);
    expect(await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": rec }, files: { [L]: svgResponse(big) } })))
      .toEqual({ kind: "none", reason: "oversize" });
    const bad = MIN_SVG.replace("<title>", "<script>1</script><title>");
    expect(await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": rec }, files: { [L]: svgResponse(bad) } })))
      .toEqual({ kind: "none", reason: "invalid_svg:forbidden_element:script" });
  });

  it("5xx and network errors on the SVG are transient; 404 is none", async () => {
    expect((await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": rec }, files: { [L]: () => new Response("x", { status: 503 }) } }))).kind).toBe("transient");
    expect((await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": rec }, files: { [L]: "throw" } }))).kind).toBe("transient");
    expect(await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": rec } }))).toEqual({ kind: "none", reason: "http_404" });
  });
});

// ── refresh / backfill ─────────────────────────────────────────────
describe("refreshBrandLogo + runBrandLogoBatch", () => {
  const L = "https://cdn.acme.example/bimi.svg";
  const net = () => deps({
    txt: { "acme.example": { status: 0, txt: [`v=BIMI1; l=${L}`] }, "plain.example": { status: 3, txt: [] } },
    files: { [L]: svgResponse(MIN_SVG) },
  });

  it("dry run resolves but writes nothing", async () => {
    const kv = new FakeKV();
    const { db, writes } = fakeDb([]);
    const r = await refreshBrandLogo(makeEnv(kv, db), { id: "brand_acme", canonical_domain: "acme.example", logo_url: null }, { dryRun: true, deps: net() });
    expect(r.action).toBe("would_set");
    expect(r.logo_url).toMatch(/^\/api\/brand-logo\/brand_acme\.svg\?v=[0-9a-f]{8}$/);
    expect(kv.puts).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("apply stores the SVG in KV, then writes logo_url guarded on NULL-or-ours, and marks checked", async () => {
    const kv = new FakeKV();
    const { db, writes } = fakeDb([]);
    const r = await refreshBrandLogo(makeEnv(kv, db), { id: "brand_acme", canonical_domain: "acme.example", logo_url: null }, { dryRun: false, deps: net() });
    expect(r.action).toBe("set");
    expect(kv.store.get(brandLogoSvgKey("brand_acme"))?.value).toBe(MIN_SVG);
    expect(kv.puts[0]).toBe(brandLogoSvgKey("brand_acme"));
    expect(kv.store.has(brandLogoCheckedKey("brand_acme"))).toBe(true);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.sql).toMatch(/logo_url IS NULL OR logo_url LIKE \?/);
    expect(writes[0]!.binds).toEqual([r.logo_url, "brand_acme", "/api/brand-logo/%"]);
  });

  it("never touches a hand-set logo_url", async () => {
    const kv = new FakeKV();
    const { db, writes } = fakeDb([]);
    const r = await refreshBrandLogo(makeEnv(kv, db), { id: "brand_acme", canonical_domain: "acme.example", logo_url: "https://cdn.x/logo.png" }, { dryRun: false, deps: net() });
    expect(r.action).toBe("kept_manual");
    expect(writes).toEqual([]);
    expect(kv.store.has(brandLogoSvgKey("brand_acme"))).toBe(false);
  });

  it("clears our logo when BIMI disappears (D1 first, then KV)", async () => {
    const kv = new FakeKV();
    await kv.put(brandLogoSvgKey("brand_plain"), MIN_SVG);
    const { db, writes } = fakeDb([]);
    const r = await refreshBrandLogo(makeEnv(kv, db), { id: "brand_plain", canonical_domain: "plain.example", logo_url: "/api/brand-logo/brand_plain.svg?v=deadbeef" }, { dryRun: false, deps: net() });
    expect(r.action).toBe("cleared");
    expect(writes[0]!.sql).toMatch(/SET logo_url = NULL/);
    expect(kv.deletes).toEqual([brandLogoSvgKey("brand_plain")]);
  });

  it("unchanged content does not rewrite", async () => {
    const kv = new FakeKV();
    const { db } = fakeDb([]);
    const first = await refreshBrandLogo(makeEnv(kv, db), { id: "brand_acme", canonical_domain: "acme.example", logo_url: null }, { dryRun: true, deps: net() });
    const { db: db2, writes } = fakeDb([]);
    const r = await refreshBrandLogo(makeEnv(kv, db2), { id: "brand_acme", canonical_domain: "acme.example", logo_url: first.logo_url! }, { dryRun: false, deps: net() });
    expect(r.action).toBe("unchanged");
    expect(writes).toEqual([]);
  });

  it("transient failure keeps the stored logo", async () => {
    const kv = new FakeKV();
    const { db, writes } = fakeDb([]);
    const r = await refreshBrandLogo(makeEnv(kv, db), { id: "brand_acme", canonical_domain: "acme.example", logo_url: "/api/brand-logo/brand_acme.svg?v=aaaaaaaa" },
      { dryRun: false, deps: deps({ txt: { "acme.example": "throw" } }) });
    expect(r.action).toBe("transient");
    expect(writes).toEqual([]);
    expect(kv.deletes).toEqual([]);
  });

  it("batch: pages by cursor, skips recently checked unless force, dry run writes nothing", async () => {
    const rows = [
      { id: "b1", canonical_domain: "acme.example", logo_url: null },
      { id: "b2", canonical_domain: "plain.example", logo_url: null },
      { id: "b3", canonical_domain: "plain.example", logo_url: null },
    ];
    const kv = new FakeKV();
    await kv.put(brandLogoCheckedKey("b2"), "none:no_record");
    kv.puts = [];
    const { db, writes, reads } = fakeDb(rows);
    const env = makeEnv(kv, db);

    const dry = await runBrandLogoBatch(env, { limit: 2, cursor: "", dryRun: true, force: false, budgetMs: 10_000 }, net());
    expect(dry.scanned).toBe(2);
    expect(dry.skipped_recent).toBe(1);
    expect(dry.counts).toEqual({ would_set: 1 });
    expect(dry.next_cursor).toBe("b2");
    expect(dry.done).toBe(false);
    expect(kv.puts).toEqual([]);
    expect(writes).toEqual([]);
    expect(reads[0]!.sql).toMatch(/b\.tier IN \('monitored', 'customer'\)/);

    const applied = await runBrandLogoBatch(env, { limit: 2, cursor: "b2", dryRun: false, force: false, budgetMs: 10_000 }, net());
    expect(applied.counts).toEqual({ none: 1 });
    expect(applied.done).toBe(true);
    expect(applied.next_cursor).toBeNull();

    const forced = await runBrandLogoBatch(env, { limit: 5, cursor: "", dryRun: false, force: true, budgetMs: 10_000 }, net());
    expect(forced.skipped_recent).toBe(0);
    expect(forced.counts).toEqual({ set: 1, none: 2 });
  });

  it("daily refresh advances and wraps its KV cursor", async () => {
    const kv = new FakeKV();
    const { db } = fakeDb([{ id: "b1", canonical_domain: "plain.example", logo_url: null }]);
    const r = await runBrandLogoDailyRefresh(makeEnv(kv, db), net());
    expect(r.done).toBe(true);
    expect(kv.store.get(BRAND_LOGO_REFRESH_CURSOR_KEY)?.value).toBe("");
  });

  it("parses backfill params (dry run by default, bounded limit)", () => {
    const p = parseBrandLogoBackfillParams(new URLSearchParams(""));
    expect(p.ok && p.params).toMatchObject({ limit: 20, cursor: "", dryRun: true, force: false });
    const a = parseBrandLogoBackfillParams(new URLSearchParams("limit=50&cursor=brand_x&dry_run=0&force=1"));
    expect(a.ok && a.params).toMatchObject({ limit: 50, cursor: "brand_x", dryRun: false, force: true });
    expect(parseBrandLogoBackfillParams(new URLSearchParams("limit=51")).ok).toBe(false);
    expect(parseBrandLogoBackfillParams(new URLSearchParams("limit=0")).ok).toBe(false);
  });
});

// ── serve route ────────────────────────────────────────────────────
describe("GET /api/brand-logo/:file", () => {
  it("serves the stored SVG with locked-down headers", async () => {
    const kv = new FakeKV();
    await kv.put(brandLogoSvgKey("brand_acme"), MIN_SVG, { metadata: { hash: "ab".repeat(32), source_url: "https://x", fetched_at: "t" } });
    const res = await handleBrandLogo(new Request("https://averrow.com/api/brand-logo/brand_acme.svg?v=abababab"), makeEnv(kv, {}), "brand_acme.svg");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    expect(res.headers.get("content-security-policy")).toBe(BRAND_LOGO_CSP);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe(BRAND_LOGO_CACHE_CONTROL);
    expect(await res.text()).toBe(MIN_SVG);
    // Only the SVG: no source URL or brand metadata leaks into headers.
    expect([...res.headers.values()].join(" ")).not.toContain("https://x");

    const again = await handleBrandLogo(new Request("https://averrow.com/api/brand-logo/brand_acme.svg"), makeEnv(kv, {}), "brand_acme.svg");
    const wrapped = applySecurityHeaders(again, "/api/brand-logo/brand_acme.svg");
    expect(wrapped.headers.get("content-security-policy")).toBe(BRAND_LOGO_CSP);
  });

  it("404 when absent or malformed", async () => {
    const env = makeEnv(new FakeKV(), {});
    expect((await handleBrandLogo(new Request("https://a/api/brand-logo/nope.svg"), env, "nope.svg")).status).toBe(404);
    expect((await handleBrandLogo(new Request("https://a/api/brand-logo/x"), env, "x.png")).status).toBe(404);
    expect((await handleBrandLogo(new Request("https://a/api/brand-logo/x"), env, "..%2Fetc.svg")).status).toBe(404);
  });

  it("security middleware keeps only exact handler policies", () => {
    expect(isKeptHandlerPolicy(BRAND_LOGO_CSP)).toBe(true);
    expect(isKeptHandlerPolicy("sandbox")).toBe(true);
    expect(isKeptHandlerPolicy(`${BRAND_LOGO_CSP}; script-src *`)).toBe(false);
    expect(isKeptHandlerPolicy("default-src *")).toBe(false);
  });
});

// ── enrichBrand path ───────────────────────────────────────────────
describe("enrichBrand logo path", () => {
  const L = "https://cdn.acme.example/bimi.svg";
  function stubFetch() {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(url);
      if (u.hostname === "cloudflare-dns.com") {
        const name = u.searchParams.get("name")!;
        const type = u.searchParams.get("type");
        if (type === "TXT" && name === "default._bimi.acme.example") return dohJson(0, [`v=BIMI1; l=${L}`]);
        if (type === "A") return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }));
        return new Response(JSON.stringify({ Status: 3 }));
      }
      if (url === L) return svgResponse(MIN_SVG)();
      return new Response("nope", { status: 404 });
    });
  }

  it("stores the BIMI logo under the brand id and returns our path", async () => {
    stubFetch();
    const kv = new FakeKV();
    const env = makeEnv(kv, {});
    const r = await enrichBrand("acme.example", kv as unknown as KVNamespace, env, "brand_acme");
    expect(isOwnBrandLogoUrl(r.logo_url)).toBe(true);
    expect(kv.store.get(brandLogoSvgKey("brand_acme"))?.value).toBe(MIN_SVG);
    expect(r.website_url).toBe("https://acme.example");
  });

  it("returns logo_url null without a brand id (nowhere to store it)", async () => {
    stubFetch();
    const kv = new FakeKV();
    const r = await enrichBrand("acme.example", kv as unknown as KVNamespace, makeEnv(kv, {}));
    expect(r.logo_url).toBeNull();
    expect(kv.store.has(brandLogoSvgKey("brand_acme"))).toBe(false);
  });

  it("brandLogoPath encodes the id and versions by hash", () => {
    expect(brandLogoPath("a b", "0123456789abcdef")).toBe("/api/brand-logo/a%20b.svg?v=01234567");
  });
});
