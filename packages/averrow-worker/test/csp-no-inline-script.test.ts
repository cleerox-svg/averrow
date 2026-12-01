// CSP: no 'unsafe-inline' in script-src on any page we serve (2026-12).
//
// Three layers, all pinned here:
//   1. the policies (Worker `buildContentSecurityPolicy` and public/_headers);
//   2. every Worker-rendered HTML page is free of inline executable scripts, on*=
//      handlers and javascript: URLs, and loads its scripts from files that exist
//      under public/js/;
//   3. when the SPAs / marketing site have been built into public/, the BUILT
//      pages are clean too (skipped when public/ has no build, e.g. a bare
//      worker test run; the build steps assert the same thing themselves).
// Plus unit tests of the scanner / externalizer the builds use.

import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildContentSecurityPolicy, applySecurityHeaders } from "../src/middleware/security";
import { renderPrivacyPage } from "../src/templates/privacy";
import { renderTermsPage } from "../src/templates/terms";
import { renderNotFoundPage } from "../src/templates/not-found";
import { renderMagicLinkConfirmPage } from "../src/templates/magic-link-confirm";
import { renderStatusPage } from "../src/templates/status";
import { wrapPage, THEME_PREPAINT_SCRIPT } from "../src/templates/shared";
import {
  findInlineScriptViolations, externalizeInlineScripts, findScripts, cspHash,
} from "../../shared/scripts/inline-scripts.mjs";

const PUBLIC = resolve(__dirname, "../public");

const directive = (csp: string, name: string) =>
  csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? "";

describe("script-src has no 'unsafe-inline'", () => {
  it("Worker policy, every path", () => {
    for (const path of [undefined, "/", "/scan", "/scan/", "/assess", "/ops/", "/tenant/", "/status", "/privacy"]) {
      const sc = directive(buildContentSecurityPolicy(path), "script-src");
      expect(sc, String(path)).not.toContain("'unsafe-inline'");
      expect(sc, String(path)).not.toContain("'unsafe-eval'");
      expect(sc, String(path)).not.toMatch(/\*|https?:\s|data:|blob:/);
      expect(sc.startsWith("script-src 'self'")).toBe(true);
    }
  });

  it("applySecurityHeaders overwrites a handler-set permissive policy", () => {
    const res = applySecurityHeaders(new Response("x", { headers: { "Content-Security-Policy": "script-src 'unsafe-inline'" } }), "/");
    expect(directive(res.headers.get("Content-Security-Policy")!, "script-src")).not.toContain("'unsafe-inline'");
  });

  it("public/_headers (static assets: marketing, /ops, /tenant)", () => {
    const file = readFileSync(join(PUBLIC, "_headers"), "utf8");
    const csps = file.split("\n").filter((l) => l.trim().startsWith("Content-Security-Policy:"));
    expect(csps).toHaveLength(1);
    expect(directive(csps[0]!.trim().slice("Content-Security-Policy:".length).trim(), "script-src")).not.toContain("'unsafe-inline'");
    // style-src is deliberately unchanged (style="" attributes), see security.ts.
    expect(directive(csps[0]!, "style-src")).toContain("'unsafe-inline'");
  });
});

describe("Worker-rendered pages have no inline script", () => {
  const stubEnv = {
    // computePlatformStatus / listIncidents fail on this stub; the page degrades
    // to its "loading" shell, which is the markup under test.
    DB: { prepare: () => { throw new Error("no db"); } },
    CACHE: { get: async () => null, put: async () => undefined },
  } as never;

  const pages: Array<[string, () => string | Promise<string>]> = [
    ["privacy (wrapPage)", () => renderPrivacyPage()],
    ["terms (wrapPage)", () => renderTermsPage()],
    ["wrapPage", () => wrapPage("t", "d", "<p>x</p>")],
    ["404", () => renderNotFoundPage()],
    ["magic-link confirm", () => renderMagicLinkConfirmPage("tok", "jane@acme.com")],
    ["status", () => renderStatusPage(stubEnv)],
  ];

  it.each(pages)("%s", async (_name, render) => {
    const html = await render();
    expect(html.length).toBeGreaterThan(200);
    expect(findInlineScriptViolations(html)).toEqual([]);
    // Every external script it loads is a file we ship.
    for (const s of findScripts(html)) {
      if (s.src === undefined) continue;
      expect(s.src.startsWith("/js/"), s.src).toBe(true);
      expect(existsSync(join(PUBLIC, s.src)), s.src).toBe(true);
    }
  });

  it("the pre-paint script is a blocking external script (no defer/async: runs before paint)", () => {
    expect(THEME_PREPAINT_SCRIPT).toBe('<script src="/js/theme-prepaint.js"></script>');
  });

  it("public/js files carry no template placeholders and no inline-handler helpers", () => {
    for (const f of readdirSync(join(PUBLIC, "js"))) {
      const src = readFileSync(join(PUBLIC, "js", f), "utf8");
      expect(src, f).not.toMatch(/\$\{|__[A-Z_]+__/);
      expect(src.length).toBeGreaterThan(100);
    }
  });
});

describe("built pages (when present)", () => {
  function htmlFiles(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      if (name === "node_modules") continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) out.push(...htmlFiles(p));
      else if (name.endsWith(".html")) out.push(p);
    }
    return out;
  }
  const built = existsSync(PUBLIC) ? htmlFiles(PUBLIC) : [];

  it.skipIf(built.length === 0)("every built HTML page under public/ is free of inline scripts / handlers / javascript: URLs", () => {
    const problems: string[] = [];
    for (const f of built) {
      for (const v of findInlineScriptViolations(readFileSync(f, "utf8"))) problems.push(`${f.slice(PUBLIC.length)}: ${v}`);
    }
    expect(problems).toEqual([]);
  });

  it.skipIf(built.length === 0)("every built page's local script src exists in public/", () => {
    const missing: string[] = [];
    for (const f of built) {
      for (const s of findScripts(readFileSync(f, "utf8"))) {
        if (!s.src || !s.src.startsWith("/") || s.src.startsWith("//")) continue;
        if (!existsSync(join(PUBLIC, s.src.split("?")[0]!))) missing.push(`${f.slice(PUBLIC.length)} -> ${s.src}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe("inline-script scanner / externalizer", () => {
  it("flags inline classic + module scripts, handlers and javascript: URLs; allows data blocks and src", () => {
    const html = `<!doctype html><html><head>
      <!-- <script>commented()</script> -->
      <script>a()</script><script type="module">b()</script>
      <script src="/x.js"></script><script type="application/ld+json">{"a":">"}</script>
      <script type="importmap">{}</script>
      <style>.x::after{content:"<script>"}</style>
      </head><body><button onclick="go()" data-x=">">b</button><a href=" javascript:alert(1)">x</a>
      <a href="/ok" title="onclick=">fine</a></body></html>`;
    const v = findInlineScriptViolations(html);
    expect(v).toHaveLength(5);
    expect(v.join("\n")).toMatch(/inline <script>: a\(\)/);
    expect(v.join("\n")).toMatch(/type="module"/);
    expect(v.join("\n")).toMatch(/importmap/);
    expect(v.join("\n")).toMatch(/handler <button onclick/);
    expect(v.join("\n")).toMatch(/javascript: URL <a href/);
  });

  it("externalizes in place, keeps attributes and order, dedupes by content, leaves JSON-LD", () => {
    const html = `<head><script>one()</script><script type="module" data-k="v">two()</script><script type="application/ld+json">{}</script><script>one()</script></head>`;
    const files = new Map<string, string>();
    const out = externalizeInlineScripts(html, { prefix: "inline", urlBase: "/_astro/", emit: (n, s) => files.set(n, s) });
    expect(findInlineScriptViolations(out)).toEqual([]);
    expect(files.size).toBe(2);
    const srcs = findScripts(out).map((s) => s.src);
    expect(srcs[0]).toBe(srcs[3]);
    expect(srcs[1]).not.toBe(srcs[0]);
    expect(out).toContain('<script type="module" data-k="v" src="/_astro/');
    expect(out).toContain('<script type="application/ld+json">{}</script>');
    for (const [name, src] of files) expect(out).toContain(`/_astro/${name}`), expect(src).toMatch(/one\(\)|two\(\)/);
  });

  it("cspHash is the sha256 of the exact bytes (for the rare case a hash is ever needed)", () => {
    expect(cspHash("")).toBe("'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='");
  });
});
