/**
 * Rows stored for the v2 shadow only (classified_by = 'v2_shadow', an app only
 * a context search term returned) are not findings: every reader that lists or
 * counts app-store listings for people must filter them out with
 * appStoreV1VisibleSql (lib/app-store-visibility.ts). Readers that only select
 * impersonation / suspicious rows never see them (their classification is
 * 'unknown'). Static audit, like test/cluster-retirement.test.ts.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { APP_STORE_V2_SHADOW_ONLY, appStoreV1VisibleSql } from "../src/lib/app-store-visibility";

const src = (f: string) => readFileSync(resolve(__dirname, "..", "src", f), "utf8");

describe("app-store visibility of v2-shadow-only rows", () => {
  it("the predicate", () => {
    expect(APP_STORE_V2_SHADOW_ONLY).toBe("v2_shadow");
    expect(appStoreV1VisibleSql()).toBe("COALESCE(classified_by, '') <> 'v2_shadow'");
    expect(appStoreV1VisibleSql("al")).toBe("COALESCE(al.classified_by, '') <> 'v2_shadow'");
  });

  it("human-facing listers / counters filter them out", () => {
    const expectations: Array<[string, number]> = [
      ["handlers/tenantAppStoreModule.ts", 8], // 7 summary counts + the findings list
      ["handlers/appStoreMonitor.ts", 2],      // list (+ its count, same WHERE) and the overview totals
      ["lib/cube-builder.ts", 1],              // app_store_brand_summary
      ["handlers/search.ts", 1],               // global search
    ];
    for (const [file, n] of expectations) {
      expect((src(file).match(/appStoreV1VisibleSql\(/g) ?? []).length, file).toBe(n);
    }
  });

  it("every other app_store_listings reader selects only impersonation / suspicious (or a single row by id)", () => {
    for (const file of ["agents/analyst.ts", "agents/nexus.ts", "agents/sparrow.ts", "agents/narrator.ts", "agents/observer.ts",
      "handlers/briefing.ts", "scanners/trademark-monitor.ts", "lib/brand-scoring.ts", "lib/alert-backfill.ts"]) {
      const text = src(file);
      const hits = [...text.matchAll(/FROM app_store_listings/g)];
      expect(hits.length, file).toBeGreaterThan(0);
      for (const m of hits) {
        const at = m.index ?? 0;
        const window = text.slice(Math.max(0, at - 600), at + 500);
        expect(/classification\s*(=|IN)\s*\(?\s*'(impersonation|suspicious)/.test(window), `${file} @${at}`).toBe(true);
      }
    }
    // brand-aggregates builds its FROM through baseSelect(table, where).
    expect(src("lib/brand-aggregates.ts")).toMatch(/baseSelect\('app_store_listings',\s*"WHERE t\.classification IN \('impersonation','suspicious'\)/);
  });
});
