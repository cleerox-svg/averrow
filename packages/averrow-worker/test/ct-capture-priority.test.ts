// CertStream page-capture per-tier quotas + pacing (lib/ct-capture-priority.ts).

import { describe, it, expect } from "vitest";
import { isUncapturableCtHost, CT_UNSERVED_ACCOUNT_APEX_SUFFIXES,
  CT_CAPTURES_PER_DAY,
  CT_TIER_QUOTAS,
  allocateCtCaptures,
  ctCaptureTier,
  ctChosenLabels,
  hasCredentialLure,
  idpRollover,
  tierAllowance,
  usedFromRecord,
  zeroTierCounts,
  type CtCaptureTier,
  type CtTierCounts,
} from "../src/lib/ct-capture-priority";

const at = (hh: number, mm = 0): Date => new Date(Date.UTC(2026, 11, 3, hh, mm));
const used = (over: Partial<CtTierCounts> = {}): CtTierCounts => ({ ...zeroTierCounts(), ...over });
const many = (t: CtCaptureTier, n: number): CtCaptureTier[] => Array<CtCaptureTier>(n).fill(t);

describe("CertStream capture tiers", () => {
  it("quotas: idp 250, tenant 100, lure 40, other 10 — 400/day", () => {
    expect(CT_TIER_QUOTAS).toEqual({ idp: 250, tenant: 100, lure: 40, other: 10 });
    expect(CT_CAPTURES_PER_DAY).toBe(400);
  });

  it("IdP-family first, then shared-hosting tenants, then credential-lure names, then the rest", () => {
    expect(ctCaptureTier({ host: "okta-secure-login.top", key: "okta-secure-login.top", sharedSuffix: null, idpFamily: true })).toBe("idp");
    expect(ctCaptureTier({ host: "microsoftonline-login.pages.dev", key: "microsoftonline-login.pages.dev", sharedSuffix: "pages.dev", idpFamily: true })).toBe("idp");
    expect(ctCaptureTier({ host: "gcash-login-web.workers.dev", key: "gcash-login-web.workers.dev", sharedSuffix: "workers.dev", idpFamily: false })).toBe("tenant");
    expect(ctCaptureTier({ host: "poltronieri-login.top", key: "poltronieri-login.top", sharedSuffix: null, idpFamily: false })).toBe("lure");
    expect(ctCaptureTier({ host: "secure.acme-promo.com", key: "acme-promo.com", sharedSuffix: null, idpFamily: false })).toBe("lure");
    expect(ctCaptureTier({ host: "acme-promo.com", key: "acme-promo.com", sharedSuffix: null, idpFamily: false })).toBe("other");
  });

  it("lure words match whole tokens (or compounds of lure words), never substrings", () => {
    expect(ctChosenLabels("gcash-login-web.workers.dev", "gcash-login-web.workers.dev", "workers.dev")).toBe("gcash-login-web");
    expect(ctChosenLabels("login.acme-x.co.uk", "acme-x.co.uk", null)).toBe("login.acme-x");
    for (const h of ["acme-signin.com", "acme-sign-in.com", "acme-verify.net", "my-wallet-acme.io", "acme-password.com",
      "acme-account.com", "acme-sso.com", "acme-auth.com", "acme-securelogin.com", "loginverify-acme.com", "acme-login2.com"]) {
      expect(hasCredentialLure(h, h, null), h).toBe(true);
    }
    for (const h of ["acme-accountant.com", "insecure-acme.com", "association-acme.com", "lesson-acme.com", "author-acme.com",
      "acmeverify.net", "ssoportal-acme.com", "authorize-acme.com", "acme-promo.com"]) {
      expect(hasCredentialLure(h, h, null), h).toBe(false);
    }
    // The matched brand glued to lure words.
    expect(hasCredentialLure("paypallogin.com", "paypallogin.com", null, "paypal")).toBe(true);
    expect(hasCredentialLure("metamaskwallet.com", "metamaskwallet.com", null, "metamask")).toBe(true);
    expect(hasCredentialLure("gcashlogin-web.pages.dev", "gcashlogin-web.pages.dev", "pages.dev", "gcash")).toBe(true);
    expect(hasCredentialLure("secureloginpaypal.net", "secureloginpaypal.net", null, "paypal")).toBe(true);
    expect(hasCredentialLure("paypallogin.com", "paypallogin.com", null)).toBe(false); // no brand → no glued match
    for (const [h, b] of [["acmeaccountant.com", "acme"], ["insecureacme.com", "acme"], ["acmeauthor.com", "acme"], ["acmepromo.com", "acme"]] as const) {
      expect(hasCredentialLure(h, h, null, b), h).toBe(false);
    }
    expect(ctCaptureTier({ host: "paypallogin.com", key: "paypallogin.com", sharedSuffix: null, idpFamily: false, brandKeyword: "paypal" })).toBe("lure");
    // A short brand keyword is never glued (accounting / verifying with brand "ing").
    expect(hasCredentialLure("accounting.com", "accounting.com", null, "ing")).toBe(false);
    expect(hasCredentialLure("verifying-acme.com", "verifying-acme.com", null, "ing")).toBe(false);
    expect(hasCredentialLure("gcashlogin.com", "gcashlogin.com", null, "gcash")).toBe(true);
    expect(hasCredentialLure("ubslogin.com", "ubslogin.com", null, "ubs")).toBe(false);
    // The hosting suffix never counts.
    expect(hasCredentialLure("acme.secure.workers.dev", "secure.workers.dev", "workers.dev")).toBe(true);
    expect(hasCredentialLure("acme-promo.pages.dev", "acme-promo.pages.dev", "pages.dev")).toBe(false);
  });
});

describe("pacing", () => {
  it("IdP is not paced; tenant / lure / other accrue linearly with a 10% floor from 00:00", () => {
    expect(tierAllowance("idp", at(0))).toBe(250);
    expect([tierAllowance("tenant", at(0)), tierAllowance("lure", at(0)), tierAllowance("other", at(0))]).toEqual([10, 4, 1]);
    expect([tierAllowance("tenant", at(6)), tierAllowance("lure", at(6)), tierAllowance("other", at(6))]).toEqual([25, 10, 3]);
    expect([tierAllowance("tenant", at(12)), tierAllowance("lure", at(12)), tierAllowance("other", at(12))]).toEqual([50, 20, 5]);
    // The full quota is reachable by the end of the day.
    const lastSecond = new Date(Date.UTC(2026, 11, 3, 23, 59, 59));
    expect([tierAllowance("tenant", lastSecond), tierAllowance("lure", lastSecond), tierAllowance("other", lastSecond)]).toEqual([100, 40, 10]);
    const day = allocateCtCaptures([...many("idp", 300), ...many("tenant", 300), ...many("lure", 300), ...many("other", 300)], used(), lastSecond);
    expect(day.usedAfter).toEqual({ idp: 250, tenant: 100, lure: 40, other: 10 });
  });

  it("a burst in the first hours cannot spend the tenant tier for the day", () => {
    const early = allocateCtCaptures(many("tenant", 800), used(), at(1, 30));
    expect(early.allowed).toHaveLength(10);
    const noon = allocateCtCaptures(many("tenant", 800), early.usedAfter, at(12));
    expect(noon.usedAfter.tenant).toBe(50);
  });

  it("IdP is enqueued immediately up to 250 regardless of the hour, even after a tenant flood", () => {
    const tenant = allocateCtCaptures(many("tenant", 800), used(), at(0, 5));
    const idp = allocateCtCaptures(many("idp", 300), tenant.usedAfter, at(0, 10));
    expect(idp.allowed).toHaveLength(250);
    expect(idp.cappedByTier.idp).toBe(50);
  });

  it("from 18:00 UTC the tenant tier may borrow IdP quota IdP is not on pace to need — paced 18:00 → 24:00", () => {
    expect(idpRollover(0, at(17, 59))).toBe(0);
    expect(idpRollover(100, at(18))).toBe(0); // the borrow itself starts at 0
    // 21:00: surplus = 250 - 100 - ceil(250 × 0.125) = 118, half of it available.
    expect(idpRollover(100, at(21))).toBe(59);
    expect(idpRollover(240, at(21))).toBe(0);
    // One flush just after 18:00 cannot enqueue the whole surplus.
    const early = allocateCtCaptures(many("tenant", 500), used({ idp: 0, tenant: 75 }), at(18, 5));
    expect(early.usedAfter.tenant).toBeLessThan(75 + 20);
    const late = allocateCtCaptures(many("tenant", 500), used({ idp: 100, tenant: 75 }), at(21));
    expect(late.usedAfter.tenant).toBe(tierAllowance("tenant", at(21)) + 59);
    // Never past the 400 total.
    const full = allocateCtCaptures(many("tenant", 500), used({ idp: 0, tenant: 0, lure: 40, other: 10 }), at(23, 59));
    expect(full.usedAfter.tenant + 50).toBeLessThanOrEqual(400);
  });

  it("tier order within a flush, stable within a tier; per-tier counts", () => {
    const tiers: CtCaptureTier[] = ["other", "lure", "tenant", "idp", "other", "lure"];
    const a = allocateCtCaptures(tiers, used(), at(12));
    expect(a.allowed).toEqual([3, 2, 1, 5, 0, 4]);
    expect(a.queuedByTier).toEqual({ idp: 1, tenant: 1, lure: 2, other: 2 });
    const b = allocateCtCaptures(tiers, used({ other: 5, lure: 20 }), at(12));
    expect(b.allowed).toEqual([3, 2]);
    expect(b.cappedByTier).toEqual({ idp: 0, tenant: 0, lure: 2, other: 2 });
  });
});

describe("usedFromRecord", () => {
  it("reads per-tier counters for today, zero for another day, legacy {day,count} as IdP spend", () => {
    expect(usedFromRecord({ day: "2026-12-03", count: 12, tiers: { idp: 5, tenant: 4, lure: 2, other: 1 } }, "2026-12-03"))
      .toEqual({ idp: 5, tenant: 4, lure: 2, other: 1 });
    expect(usedFromRecord({ day: "2026-12-02", count: 12, tiers: { idp: 5 } }, "2026-12-03")).toEqual(zeroTierCounts());
    expect(usedFromRecord({ day: "2026-12-03", count: 150 }, "2026-12-03")).toEqual(used({ idp: 150 }));
    expect(usedFromRecord(undefined, "2026-12-03")).toEqual(zeroTierCounts());
    expect(usedFromRecord({ day: "2026-12-03", tiers: { idp: "x", tenant: -3 } }, "2026-12-03")).toEqual(zeroTierCounts());
  });
});

describe("isUncapturableCtHost — bare account apexes that never serve a page", () => {
  it("exactly one label under workers.dev (wildcard or not) is uncapturable", () => {
    expect(CT_UNSERVED_ACCOUNT_APEX_SUFFIXES).toEqual(["workers.dev"]);
    for (const h of ["setero-main-account.workers.dev", "*.nexo-account.workers.dev", "ACCT.workers.dev.", "x.workers.dev"]) {
      expect(isUncapturableCtHost(h), h).toBe(true);
    }
  });
  it("a worker host under an account, the suffix itself, and other platforms' apexes are capturable", () => {
    for (const h of ["gcash.setero-main-account.workers.dev", "workers.dev", ".workers.dev", "acct.pages.dev", "acct.vercel.app",
      "notworkers.dev", "acct.myworkers.dev", "example.com"]) {
      expect(isUncapturableCtHost(h), h).toBe(false);
    }
  });
});
