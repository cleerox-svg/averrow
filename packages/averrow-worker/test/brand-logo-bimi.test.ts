import { describe, it, expect, vi, afterEach } from "vitest";
import {
  joinTxtData, parseBimiRecord, bimiLogoUrl, validateBimiSvg, resolveBimiLogo,
  refreshBrandLogo, runBrandLogoBatch, parseBrandLogoBackfillParams, brandLogoPath,
  brandLogoSvgKey, brandLogoCheckedKey, isOwnBrandLogoUrl, BIMI_SVG_MAX_BYTES,
  runBrandLogoDailyRefresh, BRAND_LOGO_REFRESH_CURSOR_KEY, resolveLogoForEnrichment,
  BRAND_LOGO_ELIGIBLE_SQL, BRAND_LOGO_DAILY_PAGE,
} from "../src/lib/brand-logo-bimi";
import { handleBrandLogo, BRAND_LOGO_CACHE_CONTROL, BRAND_LOGO_SHORT_CACHE_CONTROL } from "../src/handlers/brandLogo";
import { hasSqlite, openDerivedDb, openMigratedDb, d1FromSqlite, type SqliteDb } from "./sqlite-d1-harness";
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
      .toEqual({ kind: "none", reason: "invalid_svg:element_not_allowed:script" });
  });

  it("5xx and network errors on the SVG are transient; 404 is none", async () => {
    expect((await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": rec }, files: { [L]: () => new Response("x", { status: 503 }) } }))).kind).toBe("transient");
    expect((await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": rec }, files: { [L]: "throw" } }))).kind).toBe("transient");
    expect(await resolveBimiLogo("acme.example", deps({ txt: { "acme.example": rec } }))).toEqual({ kind: "none", reason: "http_404" });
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
    ["animate set", MIN_SVG.replace("<title>", '<set attributeName="fill" to="red"/><title>')],
    ["filter (not on the allow-list)", MIN_SVG.replace("<title>", "<filter id=\"f\"/><title>")],
    ["pattern (not on the allow-list)", MIN_SVG.replace("<title>", "<pattern id=\"p\"/><title>")],
    ["javascript url", MIN_SVG.replace("<title>Acme", "<title>javascript:alert(1)")],
    ["data url", MIN_SVG.replace(".a{fill:url(#g)}", ".a{background:url(data:image/png;base64,AA)}")],
    ["external css url", MIN_SVG.replace(".a{fill:url(#g)}", ".a{fill:url(https://evil.example/x)}")],
    ["css import", MIN_SVG.replace(".a{fill:url(#g)}", "@import 'https://evil.example/x.css';")],
    ["css image-set", MIN_SVG.replace(".a{fill:url(#g)}", ".a{background:image-set('#a' 1x)}")],
    ["xml character reference", MIN_SVG.replace(".a{fill:url(#g)}", ".a{fill:u&#114;l(https://evil.example/x)}")],
    ["character reference in an attribute", MIN_SVG.replace('fill="url(#g)"', 'fill="&#117;rl(#g)"')],
    ["css backslash escape", MIN_SVG.replace(".a{fill:url(#g)}", ".a{fill:\\75 rl(https://evil.example/x)}")],
    ["xml-stylesheet processing instruction", MIN_SVG.replace("<svg", '<?xml-stylesheet href="https://evil.example/x.css"?><svg')],
    ["any other processing instruction", MIN_SVG.replace("<title>", "<?php echo 1 ?><title>")],
    ["CDATA", MIN_SVG.replace(".a{fill:url(#g)}", "<![CDATA[.a{fill:red}]]>")],
    ["doctype/entity", MIN_SVG.replace("<svg", '<!DOCTYPE svg [<!ENTITY x "y">]><svg')],
    ["root without the svg namespace", MIN_SVG.replace(' xmlns="http://www.w3.org/2000/svg"', "")],
    ["root in the XHTML namespace", MIN_SVG.replace('xmlns="http://www.w3.org/2000/svg"', 'xmlns="http://www.w3.org/1999/xhtml"')],
    ["child redeclaring a foreign default namespace", MIN_SVG.replace("<title>", '<g xmlns="http://www.w3.org/1999/XSL/Transform"/><title>')],
    ["prefixed script", MIN_SVG.replace("<title>", '<svg:script xmlns:svg="http://www.w3.org/2000/svg">alert(1)</svg:script><title>')],
    ["xhtml root", '<html xmlns="http://www.w3.org/1999/xhtml"><body>hi</body></html>'],
    ["unterminated", MIN_SVG.replace("</svg>", "")],
  ])("rejects %s", (_name, svg) => {
    expect(ok(svg).ok).toBe(false);
  });

  it("rejects oversize", () => {
    expect(validateBimiSvg(MIN_SVG, BIMI_SVG_MAX_BYTES + 1)).toEqual({ ok: false, reason: "oversize" });
  });

  // Security re-review probes (L-A encoding, L-B href prefix, xml:base).
  const S = (inner: string, rootAttrs = "", enc = "UTF-8") =>
    `<?xml version="1.0" encoding="${enc}"?><svg xmlns="http://www.w3.org/2000/svg"${rootAttrs}>${inner}</svg>`;
  it.each([
    ["baseline external href", S('<use href="https://evil.example/a.svg#a"/>'), "external_href"],
    ["digit prefix href", S('<use xmlns:x1="http://www.w3.org/1999/xlink" x1:href="https://evil.example/a.svg#a"/>'), "external_href"],
    ["underscore prefix href", S('<use xmlns:_x="http://www.w3.org/1999/xlink" _x:href="https://evil.example/a.svg#a"/>'), "external_href"],
    ["dotted/dashed prefix href", S('<use xmlns:a.b-c="http://www.w3.org/1999/xlink" a.b-c:href="https://evil.example/a.svg#a"/>'), "external_href"],
    ["ISO-2022-JP onload", S("<g/>", ' o\x1b(Bnload="alert(document.domain)"', "ISO-2022-JP"), "control_character"],
    ["ISO-2022-JP href", S('<use xmlns:xlink="http://www.w3.org/1999/xlink" xlink:h\x1b(Bref="https://evil/x#a"/>', "", "ISO-2022-JP"), "control_character"],
    ["ISO-2022-JP url()", S('<rect fill="u\x1b(Brl(https://evil/x#a)"/>', "", "ISO-2022-JP"), "control_character"],
    ["non-UTF-8 declared encoding alone", S("<g/>", "", "ISO-8859-1"), "non_utf8_encoding"],
    ["unquoted declared encoding", '<?xml version="1.0" encoding=UTF-16?><svg xmlns="http://www.w3.org/2000/svg"><g/></svg>', "non_utf8_encoding"],
    ["NUL character", S("<g/>\u0000"), "control_character"],
    ["xml:base", S('<g xml:base="https://evil.example/"><use href="#a"/></g>'), "xml_base"],
  ])("rejects %s", (_name, svg, reason) => {
    expect(ok(svg)).toEqual({ ok: false, reason });
  });

  it("accepts UTF-8 (any case), no encoding, tabs/CR/LF, and a prefixed #fragment href", () => {
    expect(ok(S("<g/>", "", "utf-8")).ok).toBe(true);
    expect(ok('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg">\t<g/>\r\n</svg>').ok).toBe(true);
    expect(ok(S('<use xmlns:x1="http://www.w3.org/1999/xlink" x1:href="#a"/>')).ok).toBe(true);
  });
});

// ── apply / batch (fake D1) ────────────────────────────────────────
const LOGO_URL = "https://cdn.acme.example/bimi.svg";
const net = () => deps({
  txt: { "acme.example": { status: 0, txt: [`v=BIMI1; l=${LOGO_URL}`] }, "plain.example": { status: 3, txt: [] } },
  files: { [LOGO_URL]: svgResponse(MIN_SVG) },
});

describe("refreshBrandLogo + runBrandLogoBatch", () => {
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

  it("new content under an existing ?v=OLD path rewrites KV and logo_url", async () => {
    const kv = new FakeKV();
    const { db, writes } = fakeDb([]);
    const r = await refreshBrandLogo(makeEnv(kv, db), { id: "brand_acme", canonical_domain: "acme.example", logo_url: "/api/brand-logo/brand_acme.svg?v=00000000" }, { dryRun: false, deps: net() });
    expect(r.action).toBe("set");
    expect(writes[0]!.binds[0]).toBe(r.logo_url);
    expect(r.logo_url).not.toContain("v=00000000");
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

  it("unchanged content with the KV object present does not rewrite", async () => {
    const kv = new FakeKV();
    const { db } = fakeDb([]);
    const first = await refreshBrandLogo(makeEnv(kv, db), { id: "brand_acme", canonical_domain: "acme.example", logo_url: null }, { dryRun: false, deps: net() });
    kv.puts = [];
    const { db: db2, writes } = fakeDb([]);
    const r = await refreshBrandLogo(makeEnv(kv, db2), { id: "brand_acme", canonical_domain: "acme.example", logo_url: first.logo_url! }, { dryRun: false, deps: net() });
    expect(r.action).toBe("unchanged");
    expect(writes).toEqual([]);
    expect(kv.puts).not.toContain(brandLogoSvgKey("brand_acme"));
  });

  it("unchanged path but the KV object missing → repaired (rewritten)", async () => {
    const kv = new FakeKV();
    const { db } = fakeDb([]);
    const dry = await refreshBrandLogo(makeEnv(kv, db), { id: "brand_acme", canonical_domain: "acme.example", logo_url: null }, { dryRun: true, deps: net() });
    const row = { id: "brand_acme", canonical_domain: "acme.example", logo_url: dry.logo_url! };
    expect((await refreshBrandLogo(makeEnv(kv, db), row, { dryRun: true, deps: net() })).action).toBe("would_repair");
    const { db: db2, writes } = fakeDb([]);
    const r = await refreshBrandLogo(makeEnv(kv, db2), row, { dryRun: false, deps: net() });
    expect(r.action).toBe("repaired");
    expect(kv.store.get(brandLogoSvgKey("brand_acme"))?.value).toBe(MIN_SVG);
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

  it("a shared-hosting canonical domain is never looked up", async () => {
    const d = deps({});
    expect(await resolveBimiLogo("brand-login.github.io", d)).toEqual({ kind: "none", reason: "shared_hosting_domain" });
    expect(d.fetched).toEqual([]);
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

    // limit counts PROCESSED brands: b1 processed, b2 skipped (free), b3 processed.
    const dry = await runBrandLogoBatch(env, { limit: 2, cursor: "", dryRun: true, force: false, budgetMs: 10_000 }, net());
    expect(dry.scanned).toBe(3);
    expect(dry.skipped_recent).toBe(1);
    expect(dry.processed).toBe(2);
    expect(dry.counts).toEqual({ would_set: 1, none: 1 });
    expect(kv.puts).toEqual([]);
    expect(writes).toEqual([]);
    expect(reads[0]!.sql).toContain("INDEXED BY idx_brands_tier");
    expect(reads[0]!.sql).toContain(BRAND_LOGO_ELIGIBLE_SQL);

    const one = await runBrandLogoBatch(env, { limit: 1, cursor: "", dryRun: false, force: false, budgetMs: 10_000 }, net());
    expect(one.processed).toBe(1);
    expect(one.next_cursor).toBe("b2"); // b2 is a free skip examined in the same chunk
    expect(one.done).toBe(false);

    const rest = await runBrandLogoBatch(env, { limit: 5, cursor: "b2", dryRun: false, force: false, budgetMs: 10_000 }, net());
    expect(rest.counts).toEqual({ none: 1 });
    expect(rest.skipped_recent).toBe(0);
    expect(rest.done).toBe(true);
    expect(rest.next_cursor).toBeNull();

    const forced = await runBrandLogoBatch(env, { limit: 5, cursor: "", dryRun: false, force: true, budgetMs: 10_000 }, net());
    expect(forced.skipped_recent).toBe(0);
    expect(forced.processed).toBe(3);
  });

  it("daily cadence: checked brands don't consume the 64-brand quota", async () => {
    // 200 brands, the first 150 checked recently: one daily run must still
    // reach and process the 50 unchecked ones (before the fix the 64-row page
    // was spent on skips and a pass took longer than the 30-day marker).
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: `b${String(i).padStart(3, "0")}`, canonical_domain: "plain.example", logo_url: null }));
    const kv = new FakeKV();
    for (const r of rows.slice(0, 150)) await kv.put(brandLogoCheckedKey(r.id), "none:no_record");
    const { db } = fakeDb(rows);
    const r = await runBrandLogoDailyRefresh(makeEnv(kv, db), net());
    expect(r.skipped_recent).toBe(150);
    expect(r.processed).toBe(50);
    expect(r.done).toBe(true);
    expect(kv.store.get(BRAND_LOGO_REFRESH_CURSOR_KEY)?.value).toBe("");

    // With more unchecked brands than the quota, it stops at 64 and resumes.
    const rows2 = Array.from({ length: 100 }, (_, i) => ({ id: `c${String(i).padStart(3, "0")}`, canonical_domain: "plain.example", logo_url: null }));
    const kv2 = new FakeKV();
    const { db: db2 } = fakeDb(rows2);
    const r2 = await runBrandLogoDailyRefresh(makeEnv(kv2, db2), net());
    expect(r2.processed).toBe(BRAND_LOGO_DAILY_PAGE);
    expect(kv2.store.get(BRAND_LOGO_REFRESH_CURSOR_KEY)?.value).toBe(`c${String(BRAND_LOGO_DAILY_PAGE - 1).padStart(3, "0")}`);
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

// ── eligibility (real SQLite) ──────────────────────────────────────
describe.skipIf(!hasSqlite())("eligibility: only trusted tier brands (real SQLite)", () => {
  function seeded(): { raw: SqliteDb; env: Env; kv: FakeKV } {
    const raw = openDerivedDb(["brands"]);
    raw.exec("CREATE INDEX idx_brands_tier ON brands(tier)");
    const ins = raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier, source, tranco_rank, logo_url) VALUES (?, ?, ?, ?, ?, ?, ?)");
    ins.run("a_trusted", "A", "acme.example", "monitored", "tranco", 500, null);
    ins.run("b_tracked", "B", "acme.example", "tracked", "tranco", 500, null);
    ins.run("c_ai", "C", "acme.example", "monitored", "ai_attributed", 500, null);
    ins.run("d_public", "D", "acme.example", "customer", "public_assess", null, null);
    ins.run("e_rank", "E", "acme.example", "monitored", "tranco", 90000, null);
    ins.run("f_customer", "F", "acme.example", "customer", "tranco", null, null);
    ins.run("g_shared", "G", "acme.github.io", "monitored", "manual", null, null);
    const kv = new FakeKV();
    return { raw, env: { CACHE: kv, DB: d1FromSqlite(raw) } as unknown as Env, kv };
  }

  it("the backfill only processes trusted monitored/customer brands", async () => {
    const { raw, env } = seeded();
    const r = await runBrandLogoBatch(env, { limit: 50, cursor: "", dryRun: false, force: false, budgetMs: 10_000 }, net());
    expect(r.results.map((x) => x.brand_id).sort()).toEqual(["a_trusted", "f_customer"]);
    const set = raw.prepare("SELECT id FROM brands WHERE logo_url IS NOT NULL ORDER BY id").all() as Array<{ id: string }>;
    expect(set.map((x) => x.id)).toEqual(["a_trusted", "f_customer"]);
    // g_shared is a tier/trusted row but a shared-hosting domain: skipped, no lookup.
    expect(r.scanned).toBe(3);
  });

  it("the enrich path ignores untrusted / tracked brands without a lookup", async () => {
    const { env } = seeded();
    for (const id of ["b_tracked", "c_ai", "d_public", "e_rank", "g_shared"]) {
      const d = deps({ txt: { "acme.example": { status: 0, txt: [`v=BIMI1; l=${LOGO_URL}`] } }, files: { [LOGO_URL]: svgResponse(MIN_SVG) } });
      expect(await resolveLogoForEnrichment(env, id, 5_000, d)).toBeNull();
      expect(d.fetched).toEqual([]);
    }
    expect(await resolveLogoForEnrichment(env, "a_trusted", 5_000, net())).toMatch(/^\/api\/brand-logo\/a_trusted\.svg\?v=/);
  });

  it("enrich path: a timed-out lookup stores nothing and marks transient", async () => {
    const { raw, env, kv } = seeded();
    const hang: FetchDeps = { resolve: async () => ["93.184.216.34"], fetchImpl: () => new Promise<Response>(() => {}) };
    expect(await resolveLogoForEnrichment(env, "a_trusted", 20, hang)).toBeNull();
    expect(kv.store.has(brandLogoSvgKey("a_trusted"))).toBe(false);
    expect(kv.store.get(brandLogoCheckedKey("a_trusted"))?.value).toBe("transient:timeout");
    const row = raw.prepare("SELECT logo_url FROM brands WHERE id = 'a_trusted'").all() as Array<{ logo_url: string | null }>;
    expect(row[0]!.logo_url).toBeNull();
  });

  it("enrich path: a hand-set logo is left alone without any KV write", async () => {
    const { raw, env, kv } = seeded();
    raw.prepare("UPDATE brands SET logo_url = 'https://cdn.x/l.png' WHERE id = 'a_trusted'").run();
    const d = net();
    expect(await resolveLogoForEnrichment(env, "a_trusted", 5_000, d)).toBeNull();
    expect(d.fetched).toEqual([]);
    expect(kv.puts).toEqual([]);
  });
});

describe.skipIf(!hasSqlite())("candidate page plan (all migrations)", () => {
  it("drives from idx_brands_tier, not the brands primary key", () => {
    const raw = openMigratedDb();
    const plan = raw.prepare(
      `EXPLAIN QUERY PLAN SELECT b.id, b.canonical_domain, b.logo_url FROM brands b INDEXED BY idx_brands_tier
        WHERE ${BRAND_LOGO_ELIGIBLE_SQL} AND b.id > ? AND b.canonical_domain IS NOT NULL AND b.canonical_domain <> ''
        ORDER BY b.id LIMIT ?`,
    ).all("", 500) as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(" | ")).toContain("idx_brands_tier");
  });
});

// ── serve route ────────────────────────────────────────────────────
describe("GET /api/brand-logo/:file", () => {
  const HASH = "ab".repeat(32);
  async function seededKv(svg = MIN_SVG): Promise<FakeKV> {
    const kv = new FakeKV();
    await kv.put(brandLogoSvgKey("brand_acme"), svg, { metadata: { hash: HASH, source_url: "https://x", fetched_at: "t" } });
    return kv;
  }
  const get = (kv: FakeKV, qs: string) =>
    handleBrandLogo(new Request(`https://averrow.com/api/brand-logo/brand_acme.svg${qs}`), makeEnv(kv, {}), "brand_acme.svg");

  it("serves the stored SVG with locked-down headers and the immutable cache on a matching ?v", async () => {
    const kv = await seededKv();
    const res = await get(kv, "?v=abababab");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toBe(BRAND_LOGO_CSP);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe(BRAND_LOGO_CACHE_CONTROL);
    expect(await res.text()).toBe(MIN_SVG);
    expect([...res.headers.values()].join(" ")).not.toContain("https://x");

    const wrapped = applySecurityHeaders(await get(kv, "?v=abababab"), "/api/brand-logo/brand_acme.svg");
    expect(wrapped.headers.get("content-security-policy")).toBe(BRAND_LOGO_CSP);
  });

  it("a missing or mismatched ?v gets a short cache, never immutable", async () => {
    const kv = await seededKv();
    expect((await get(kv, "?v=12345678")).headers.get("cache-control")).toBe(BRAND_LOGO_SHORT_CACHE_CONTROL);
    expect((await get(kv, "")).headers.get("cache-control")).toBe(BRAND_LOGO_SHORT_CACHE_CONTROL);
  });

  it("re-validates on serve: a stored SVG that no longer passes is a 404", async () => {
    const kv = await seededKv(MIN_SVG.replace("<title>", "<script>1</script><title>"));
    const res = await get(kv, "?v=abababab");
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe(BRAND_LOGO_SHORT_CACHE_CONTROL);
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
describe.skipIf(!hasSqlite())("enrichBrand logo path", () => {
  function stubFetch() {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(url);
      if (u.hostname === "cloudflare-dns.com") {
        const name = u.searchParams.get("name")!;
        const type = u.searchParams.get("type");
        if (type === "TXT" && name === "default._bimi.acme.example") return dohJson(0, [`v=BIMI1; l=${LOGO_URL}`]);
        if (type === "A") return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }));
        return new Response(JSON.stringify({ Status: 3 }));
      }
      if (url === LOGO_URL) return svgResponse(MIN_SVG)();
      return new Response("nope", { status: 404 });
    });
  }
  function envWith(tier: string): { env: Env; kv: FakeKV; raw: SqliteDb } {
    const raw = openDerivedDb(["brands"]);
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier, source, tranco_rank) VALUES ('brand_acme', 'Acme', 'acme.example', ?, 'tranco', 100)").run(tier);
    const kv = new FakeKV();
    return { env: { CACHE: kv, DB: d1FromSqlite(raw) } as unknown as Env, kv, raw };
  }

  it("stores the BIMI logo for an eligible brand and returns our path", async () => {
    stubFetch();
    const { env, kv, raw } = envWith("monitored");
    const r = await enrichBrand("acme.example", kv as unknown as KVNamespace, env, "brand_acme");
    expect(isOwnBrandLogoUrl(r.logo_url)).toBe(true);
    expect(kv.store.get(brandLogoSvgKey("brand_acme"))?.value).toBe(MIN_SVG);
    const row = raw.prepare("SELECT logo_url FROM brands WHERE id = 'brand_acme'").all() as Array<{ logo_url: string }>;
    expect(row[0]!.logo_url).toBe(r.logo_url);
    expect(r.website_url).toBe("https://acme.example");
  });

  it("a tracked brand (hourly brand_logo_hq job) gets no logo and no lookup", async () => {
    stubFetch();
    const { env, kv } = envWith("tracked");
    const r = await enrichBrand("acme.example", kv as unknown as KVNamespace, env, "brand_acme");
    expect(r.logo_url).toBeNull();
    expect(kv.store.has(brandLogoSvgKey("brand_acme"))).toBe(false);
  });

  it("returns logo_url null without a brand id", async () => {
    stubFetch();
    const { env, kv } = envWith("monitored");
    const r = await enrichBrand("acme.example", kv as unknown as KVNamespace, env);
    expect(r.logo_url).toBeNull();
    expect(kv.store.has(brandLogoSvgKey("brand_acme"))).toBe(false);
  });

  it("brandLogoPath encodes the id and versions by hash", () => {
    expect(brandLogoPath("a b", "0123456789abcdef")).toBe("/api/brand-logo/a%20b.svg?v=01234567");
  });
});
