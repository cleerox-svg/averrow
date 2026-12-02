/**
 * PATCH /api/brands/:brandId/official-apps 500'd on every call (2026-11-30):
 * `handleUpdateOfficialApps` wrote `brands.updated_at`, a column `brands`
 * has never had (prod pragma_table_info + every migration). The handler's
 * catch turned "no such column" into a 500, so 0 of ~114K brands ever got an
 * official_apps allowlist.
 *
 * Executes every `UPDATE brands …` string literal in the handler file
 * against the MIGRATION-DERIVED `brands` shape, so a phantom column fails
 * here instead of in production.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hasSqlite, openDerivedDb } from "./sqlite-d1-harness";
import { deriveSchema } from "./migration-schema";

const handlerSrc = readFileSync(
  resolve(__dirname, "..", "src", "handlers", "appStoreMonitor.ts"),
  "utf8",
);

/** Every quoted / template literal that starts with `UPDATE brands`. */
function brandUpdateStatements(src: string): string[] {
  const out: string[] = [];
  const re = /(["`])\s*(UPDATE\s+brands\b[\s\S]*?)\1/g;
  for (let m = re.exec(src); m; m = re.exec(src)) out.push(m[2]!.trim());
  return out;
}

describe("official-apps UPDATE matches the brands schema", () => {
  it("the migration-derived brands table has official_apps and NO updated_at", () => {
    const ddl = deriveSchema(["brands"]).ddl.join("\n");
    expect(ddl).toMatch(/\bofficial_apps\b/);
    expect(ddl).not.toMatch(/(^|[\s,(])updated_at\b/);
  });

  it("the handler file has at least one UPDATE brands statement", () => {
    expect(brandUpdateStatements(handlerSrc).length).toBeGreaterThan(0);
  });

  it("no UPDATE brands statement names updated_at", () => {
    for (const sql of brandUpdateStatements(handlerSrc)) {
      expect(sql).not.toMatch(/(^|[\s,])updated_at\b/);
    }
  });

  it.skipIf(!hasSqlite())("every UPDATE brands statement prepares and runs on the derived schema", () => {
    const db = openDerivedDb(["brands"]);
    db.exec("INSERT INTO brands (id, name, canonical_domain) VALUES ('b1', 'Acme', 'acme.example')");
    for (const sql of brandUpdateStatements(handlerSrc)) {
      // `id = ?` → the row id; a compare-and-set `… official_apps, '') = ?`
      // → the stored value (NULL reads as ''); any other placeholder → "[]".
      const binds = [...sql.matchAll(/(\bid\s*=\s*|official_apps,\s*''\)\s*=\s*)?\?/g)].map((m) =>
        m[1]?.startsWith("id") ? "b1" : m[1] ? "" : "[]");
      expect(() => db.prepare(sql).run(...binds)).not.toThrow();
    }
    const row = db.prepare("SELECT official_apps FROM brands WHERE id = 'b1'").all()[0] as { official_apps: string };
    expect(row.official_apps).toBe("[]");
  });
});
