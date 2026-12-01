#!/usr/bin/env node
/**
 * Post-build step: make every built page CSP-clean ("no 'unsafe-inline' in
 * script-src", 2026-12). Runs after `astro build`, before sync-to-worker.
 *
 * Astro still emits inline executable scripts: its island-hydration loader
 * (one per page with an island), `is:inline` scripts (the theme pre-paint, the
 * analytics beacon, the home redirect, the retired-URL redirect stubs, the
 * takedown-flow pre-paint) and any small hoisted script it decides to inline.
 * Instead of allowing them by hash (which has to be kept in sync with the
 * policy), each body is written to dist/_astro/inline-<sha256>.js and the tag
 * becomes `<script src="/_astro/inline-<sha256>.js">`. Same position, same
 * attributes, same execution order: a blocking classic script in <head> still
 * runs before first paint, and a type="module" script is still deferred.
 *
 * Then it FAILS the build if any page still has an inline executable script, an
 * on*= handler attribute or a javascript: URL (findInlineScriptViolations), so
 * a new `is:inline` script or `onclick=` can't ship by accident.
 *
 * JSON-LD blocks (type="application/ld+json") are data, never executed, and
 * stay inline.
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { externalizeInlineScripts, findInlineScriptViolations } from "../../shared/scripts/inline-scripts.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(here, "..", "dist");
const OUT_DIR = join(DIST, "_astro");

function htmlFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, name.name);
    if (name.isDirectory()) out.push(...htmlFiles(p));
    else if (name.name.endsWith(".html")) out.push(p);
  }
  return out;
}

if (!existsSync(DIST)) {
  console.error(`[externalize-inline-scripts] No dist/ at ${DIST}. Did astro build run?`);
  process.exit(1);
}

mkdirSync(OUT_DIR, { recursive: true });
const written = new Set();
let pages = 0;
let rewritten = 0;
const problems = [];

for (const file of htmlFiles(DIST)) {
  const html = readFileSync(file, "utf8");
  const out = externalizeInlineScripts(html, {
    prefix: "inline",
    urlBase: "/_astro/",
    emit(fileName, source) {
      if (written.has(fileName)) return;
      written.add(fileName);
      writeFileSync(join(OUT_DIR, fileName), source.trim() + "\n");
    },
  });
  pages++;
  if (out !== html) {
    writeFileSync(file, out);
    rewritten++;
  }
  for (const v of findInlineScriptViolations(out)) problems.push(`${relative(DIST, file)}: ${v}`);
}

if (problems.length) {
  console.error(`[externalize-inline-scripts] ${problems.length} CSP violation(s) left in the built pages:`);
  for (const p of problems.slice(0, 40)) console.error(`  - ${p}`);
  console.error("script-src has no 'unsafe-inline': move the code to an external file, or use a listener instead of an on*= attribute.");
  process.exit(1);
}
console.log(`[externalize-inline-scripts] ${pages} pages scanned, ${rewritten} rewritten, ${written.size} script file(s) written, 0 violations`);
