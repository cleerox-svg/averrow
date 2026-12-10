// lib/page-capture-impersonation.ts — who a captured password page must name
// to be a live FAKE (2026-12-05): the threat's target brand and its IdP
// vendor. Pure builders + the one-row lookup against SQLite derived from
// migrations/.

import { describe, it, expect } from "vitest";
import { classifyCapturePage, containsWordOutsideFederated, LOGIN_PAGE_REASON, type PageStateInput } from "../src/lib/page-capture-state";
import {
  BEACON_IMPERSONATION_MAX_BRANDS,
  BEACON_IMPERSONATION_SQL,
  IMPERSONATION_SQL,
  TITLE_ONLY_BRAND_WORDS,
  brandImpersonationTarget,
  buildImpersonationContext,
  idpImpersonationTarget,
  loadImpersonationContext,
} from "../src/lib/page-capture-impersonation";
import { hasSqlite, openDerivedDb, d1FromSqlite } from "./sqlite-d1-harness";

describe("brandImpersonationTarget", () => {
  it("a distinctive brand counts by name, canonical and owner label; the trusted canonical is its own host", () => {
    expect(brandImpersonationTarget("Proton", "proton.me", true)).toEqual({
      kind: "brand", names: ["proton.me", "proton"], titleNames: [], officialHosts: ["proton.me"],
    });
    expect(brandImpersonationTarget("Trust Wallet", "trustwallet.com", true)?.names).toEqual(["trustwallet.com", "trust wallet", "trustwallet"]);
  });

  it("an UNTRUSTED canonical is a name but never an official host", () => {
    expect(brandImpersonationTarget("Pendo", "pendo.io", false)).toMatchObject({ names: ["pendo.io", "pendo"], officialHosts: [] });
  });

  it("short names (≤ 4) count only in the title; generic-word brand names (isGenericBrandName) only by canonical domain", () => {
    expect(brandImpersonationTarget("DHL", "dhl.com", true)).toMatchObject({ names: ["dhl.com"], titleNames: ["dhl"] });
    expect(brandImpersonationTarget("Bbc", "bbc.com", true)).toMatchObject({ names: ["bbc.com"], titleNames: ["bbc"] });
    expect(brandImpersonationTarget("Mail", "mail.ru", true)).toMatchObject({ names: ["mail.ru"], titleNames: [] });
    expect(brandImpersonationTarget("Line", "line.me", true)).toMatchObject({ names: ["line.me"], titleNames: [] });
  });

  it("NRD generic keywords (apple, amazon, dropbox, stripe) still count by name: the threat is already attributed", () => {
    expect(brandImpersonationTarget("Apple", "apple.com", true)).toMatchObject({ names: ["apple.com", "apple"], titleNames: [], officialHosts: ["apple.com"] });
    expect(brandImpersonationTarget("Dropbox", "dropbox.com", true)?.names).toEqual(["dropbox.com", "dropbox"]);
    expect(brandImpersonationTarget("Stripe", "stripe.com", true)?.names).toEqual(["stripe.com", "stripe"]);
  });

  it("junk canonicals are ignored; trusted safe domains are official hosts", () => {
    expect(brandImpersonationTarget("Steam", "realbenjo", false)).toMatchObject({ names: ["steam"], officialHosts: [] });
    expect(brandImpersonationTarget("npm", "217.69.3.51", false)).toMatchObject({ names: [], titleNames: ["npm"] });
    expect(brandImpersonationTarget("Acme", "acme.com", true, ["*.acme-cdn.net", "acme.co.uk"])?.officialHosts)
      .toEqual(["acme.com", "acme-cdn.net", "acme.co.uk"]);
    expect(brandImpersonationTarget(null, null, false)).toBeNull();
  });
});

describe("idpImpersonationTarget", () => {
  it("a named vendor of an IdP-family threat; never generic_sso or a non-family technique", () => {
    expect(idpImpersonationTarget("idp_lookalike", "entra")).toMatchObject({ kind: "idp", idpVendor: true, officialHosts: [] });
    expect(idpImpersonationTarget("idp_lookalike", "entra")?.names).toContain("microsoft");
    expect(idpImpersonationTarget("idp_tenant_abuse", "okta")?.names).toEqual(["okta"]);
    expect(idpImpersonationTarget("idp_lookalike", "generic_sso")).toBeNull();
    expect(idpImpersonationTarget("credential_harvesting", "okta")).toBeNull();
    expect(idpImpersonationTarget(null, "okta")).toBeNull();
    expect(idpImpersonationTarget("idp_lookalike", "toString")).toBeNull();
  });

  it("buildImpersonationContext: brand and vendor together; nothing for a null row", () => {
    expect(buildImpersonationContext(null)).toEqual({ targets: [] });
    const ctx = buildImpersonationContext({
      technique: "idp_lookalike", impersonated_idp: "okta", brand_name: "Kraken", canonical_domain: "kraken.com", canonical_trusted: 1, safe_domains: "kraken.io",
    });
    expect(ctx.targets.map((t) => t.kind)).toEqual(["brand", "idp"]);
    expect(ctx.targets[0]!.officialHosts).toEqual(["kraken.com", "kraken.io"]);
  });
});

describe.skipIf(!hasSqlite())("loadImpersonationContext (real SQLite)", () => {
  it("one row: the threat's brand, trust from TRUSTED_BRAND_CANONICAL_SQL, trusted safe domains only", async () => {
    const raw = openDerivedDb(["threats", "brands", "brand_safe_domains"]);
    raw.exec(`INSERT INTO brands (id, name, canonical_domain, source, tier, tranco_rank) VALUES
      ('b1', 'Acme', 'acme.com', 'manual', 'monitored', NULL),
      ('b2', 'Shady', 'shady-login.com', 'ai_attributed', 'monitored', 5)`);
    raw.exec(`INSERT INTO brand_safe_domains (id, brand_id, domain, source) VALUES
      ('s1', 'b1', 'acme.co.uk', 'manual'), ('s2', 'b1', 'acme-auto.net', 'auto_detected')`);
    raw.exec(`INSERT INTO threats (id, source_feed, threat_type, malicious_domain, target_brand_id, technique, impersonated_idp, status) VALUES
      ('t1', 'certstream', 'phishing', 'x.com', 'b1', 'idp_lookalike', 'entra', 'active'),
      ('t2', 'certstream', 'phishing', 'y.com', 'b2', NULL, NULL, 'active'),
      ('t3', 'certstream', 'phishing', 'z.com', NULL, NULL, NULL, 'active')`);
    const db = d1FromSqlite(raw);
    const t1 = await loadImpersonationContext(db, "t1");
    expect(t1.error).toBeNull();
    expect(t1.context.targets[0]).toMatchObject({ kind: "brand", officialHosts: ["acme.com", "acme.co.uk"] });
    expect(t1.context.targets[1]).toMatchObject({ kind: "idp", idpVendor: true });
    expect((await loadImpersonationContext(db, "t2")).context.targets[0]).toMatchObject({ names: ["shady-login.com", "shady", "shady-login"], officialHosts: [] });
    expect((await loadImpersonationContext(db, "t3")).context).toEqual({ targets: [] });
    expect((await loadImpersonationContext(db, "nope")).context).toEqual({ targets: [] });
    expect((await loadImpersonationContext(db, null)).context).toEqual({ targets: [] });
    // Index-only access: threats PK, brands PK, idx_safe_domains_brand.
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${IMPERSONATION_SQL}`).all("t1").map((x) => String((x as { detail: string }).detail)).join(" | ");
    expect(plan).not.toMatch(/SCAN (t|b|s)\b/);
  });

  it("a TARGET-ONLY capture (no threat) is judged against the clone beacon's brand — host row or overflow slot", async () => {
    const raw = openDerivedDb(["threats", "brands", "brand_safe_domains", "clone_beacon_hosts", "clone_beacon_overflow"],
      { indexes: ["idx_clone_beacon_hosts_capture", "idx_clone_beacon_overflow_capture", "idx_safe_domains_brand"] });
    raw.exec(`INSERT INTO brands (id, name, canonical_domain, source, tier) VALUES
      ('b1', 'Acme', 'acme.com', 'manual', 'customer'), ('b2', 'Globex', 'globex.com', 'manual', 'customer')`);
    raw.exec(`INSERT INTO clone_beacon_hosts (org_id, brand_id, host, beacon_id, first_seen, capture_id) VALUES (7, 'b1', 'evil.example', 'bk', '2026-12-10 00:00:00', 'pc_host')`);
    raw.exec(`INSERT INTO clone_beacon_overflow (beacon_id, day, slot, org_id, brand_id, host, display_host, sampled_at, capture_id)
      VALUES ('bk', '2026-12-10', 0, 8, 'b2', 'late.example', 'late.example', '2026-12-10 05:00:00', 'pc_slot')`);
    const db = d1FromSqlite(raw);
    const host = await loadImpersonationContext(db, null, "pc_host");
    expect(host.error).toBeNull();
    expect(host.context.targets).toHaveLength(1);
    expect(host.context.targets[0]).toMatchObject({ kind: "brand", officialHosts: ["acme.com"] });
    expect((await loadImpersonationContext(db, null, "pc_slot")).context.targets[0]).toMatchObject({ names: expect.arrayContaining(["globex.com"]) });
    expect((await loadImpersonationContext(db, null, "pc_none")).context).toEqual({ targets: [] });
    // A threat capture still reads the threat's brand, never the beacon's.
    expect((await loadImpersonationContext(db, "t_missing", "pc_host")).context).toEqual({ targets: [] });
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${BEACON_IMPERSONATION_SQL}`).all("pc_host", "pc_host", 5).map((x) => String((x as { detail: string }).detail)).join(" | ");
    expect(plan).toMatch(/idx_clone_beacon_hosts_capture/);
    expect(plan).toMatch(/idx_clone_beacon_overflow_capture/);
  });

  it("many orgs claimed the same target-only capture: brands read in a deterministic order, up to 20 (the victim brand is not dropped arbitrarily)", async () => {
    expect(BEACON_IMPERSONATION_MAX_BRANDS).toBe(20);
    expect(BEACON_IMPERSONATION_SQL).toMatch(/ORDER BY b\.id\s+LIMIT \?/);
    const raw = openDerivedDb(["threats", "brands", "brand_safe_domains", "clone_beacon_hosts", "clone_beacon_overflow"],
      { indexes: ["idx_clone_beacon_hosts_capture", "idx_clone_beacon_overflow_capture", "idx_safe_domains_brand"] });
    for (let i = 24; i >= 0; i--) {
      const id = `b${String(i).padStart(2, "0")}`;
      raw.exec(`INSERT INTO brands (id, name, canonical_domain, source, tier) VALUES ('${id}', 'Brand${i}', 'brand${i}.com', 'manual', 'customer')`);
      raw.exec(`INSERT INTO clone_beacon_hosts (org_id, brand_id, host, beacon_id, first_seen, capture_id) VALUES (${100 + i}, '${id}', 'shared.example', 'bk${i}', '2026-12-10 00:00:00', 'pc_shared')`);
    }
    const ctx = await loadImpersonationContext(d1FromSqlite(raw), null, "pc_shared");
    const brands = ctx.context.targets.filter((t) => t.kind === "brand");
    expect(brands).toHaveLength(20);
    expect(brands[0]).toMatchObject({ officialHosts: ["brand0.com"] });
    expect(brands[19]).toMatchObject({ officialHosts: ["brand19.com"] });
  });
});

describe("federated sign-in buttons and vendor brands are not impersonation evidence (review M, 2026-12-05)", () => {
  const page = (over: Partial<PageStateInput>): PageStateInput => ({
    httpStatus: 200, title: "Sign in", bodyText: "Email Password", formActions: [""],
    targetUrl: "https://portal.example-saas.net/", finalUrl: "https://portal.example-saas.net/login",
    antiBotWall: null, passwordFields: 1, identityInputs: 1, identityNearForm: true, kitMatched: false, ...over,
  });
  const row = (brand: string, canonical: string, technique: string | null = null, idp: string | null = null) =>
    buildImpersonationContext({ technique, impersonated_idp: idp, brand_name: brand, canonical_domain: canonical, canonical_trusted: 1, safe_domains: null });

  it("brand Google + impersonated_idp google: body 'Continue with Google' → login_page; title 'Google Sign in' → live", () => {
    const ctx = row("Google", "google.com", "idp_lookalike", "google");
    expect(ctx.targets[0]).toMatchObject({ kind: "brand", noBody: true });
    expect(classifyCapturePage(page({ bodyText: "Email Password Sign in Continue with Google", impersonation: ctx })))
      .toEqual({ state: "other", reason: LOGIN_PAGE_REASON });
    // Even a non-federated body mention does not count for the vendor brand.
    expect(classifyCapturePage(page({ bodyText: "Use your Google Account", impersonation: ctx })).reason).toBe(LOGIN_PAGE_REASON);
    expect(classifyCapturePage(page({ title: "Google Sign in", bodyText: "Continue with Google", impersonation: ctx })))
      .toEqual({ state: "live_login", reason: "password_field" });
  });

  it("brand Microsoft + entra: 'Sign in with Microsoft' in the body → login_page", () => {
    const ctx = row("Microsoft", "microsoft.com", "idp_lookalike", "entra");
    expect(classifyCapturePage(page({ bodyText: "Sign in with Microsoft  Username Password", impersonation: ctx })).reason).toBe(LOGIN_PAGE_REASON);
  });

  it("Apple brand: body 'Sign in with Apple' only → login_page; body 'Your Apple ID' → live", () => {
    const ctx = row("Apple", "apple.com");
    expect(ctx.targets[0]!.noBody).toBeUndefined();
    expect(classifyCapturePage(page({ bodyText: "Email Password or Sign in with Apple", impersonation: ctx })))
      .toEqual({ state: "other", reason: LOGIN_PAGE_REASON });
    expect(classifyCapturePage(page({ bodyText: "Sign in to manage your Apple ID", impersonation: ctx })))
      .toEqual({ state: "live_login", reason: "password_field" });
    // Other button phrasings, across whitespace / case.
    for (const b of ["Log in with   Amazon", "LOGIN WITH Amazon", "Continue with\nAmazon", "Sign up with Amazon", "Connect with Amazon"]) {
      expect(classifyCapturePage(page({ bodyText: `Email Password ${b}`, impersonation: row("Amazon", "amazon.com") })).reason, b).toBe(LOGIN_PAGE_REASON);
    }
    // A button AND a real mention: the real mention counts.
    expect(classifyCapturePage(page({ bodyText: "Sign in with Apple. Your Apple ID password", impersonation: ctx })).state).toBe("live_login");
  });

  it("platform-word brands (Windows, Apache, …) count only in the title", () => {
    expect(TITLE_ONLY_BRAND_WORDS.has("windows")).toBe(true);
    const ctx = row("Windows", "windows.net");
    expect(ctx.targets[0]).toMatchObject({ names: ["windows.net"], titleNames: ["windows"] });
    // RD Web Access page attributed to "Windows".
    expect(classifyCapturePage(page({ title: "RD Web Access", bodyText: "Enter your Windows domain credentials. Domain\\user name Password", impersonation: ctx })))
      .toEqual({ state: "other", reason: LOGIN_PAGE_REASON });
    expect(classifyCapturePage(page({ title: "Microsoft Windows Sign In", bodyText: "Password", impersonation: ctx })))
      .toEqual({ state: "live_login", reason: "password_field" });
  });

  it("containsWordOutsideFederated", () => {
    expect(containsWordOutsideFederated("continue with google", "google")).toBe(false);
    expect(containsWordOutsideFederated("google account", "google")).toBe(true);
    expect(containsWordOutsideFederated("continue with google or your google account", "google")).toBe(true);
    expect(containsWordOutsideFederated("sign-in with apple", "apple")).toBe(false);
  });
});
