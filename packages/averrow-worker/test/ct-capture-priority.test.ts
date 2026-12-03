// CertStream page-capture priority + daily budget (lib/ct-capture-priority.ts).

import { describe, it, expect } from "vitest";
import {
  CT_CAPTURES_PER_DAY,
  CT_CAPTURE_PRIORITY_RESERVE,
  allocateCtCaptures,
  ctCaptureTier,
  ctChosenLabels,
  hasCredentialLure,
  type CtCaptureTier,
} from "../src/lib/ct-capture-priority";

describe("CertStream capture tiers", () => {
  it("budget: 400/day, the last 100 reserved", () => {
    expect(CT_CAPTURES_PER_DAY).toBe(400);
    expect(CT_CAPTURE_PRIORITY_RESERVE).toBe(100);
  });

  it("IdP-family first, then shared-hosting tenants, then credential-lure names, then the rest", () => {
    expect(ctCaptureTier({ host: "okta-secure-login.top", key: "okta-secure-login.top", sharedSuffix: null, idpFamily: true })).toBe("idp");
    expect(ctCaptureTier({ host: "microsoftonline-login.pages.dev", key: "microsoftonline-login.pages.dev", sharedSuffix: "pages.dev", idpFamily: true })).toBe("idp");
    expect(ctCaptureTier({ host: "gcash-login-web.workers.dev", key: "gcash-login-web.workers.dev", sharedSuffix: "workers.dev", idpFamily: false })).toBe("tenant");
    expect(ctCaptureTier({ host: "coinbase-promo.workers.dev", key: "coinbase-promo.workers.dev", sharedSuffix: "workers.dev", idpFamily: false })).toBe("tenant");
    expect(ctCaptureTier({ host: "poltronieri-login.top", key: "poltronieri-login.top", sharedSuffix: null, idpFamily: false })).toBe("lure");
    expect(ctCaptureTier({ host: "secure.acme-promo.com", key: "acme-promo.com", sharedSuffix: null, idpFamily: false })).toBe("lure");
    expect(ctCaptureTier({ host: "acme-promo.com", key: "acme-promo.com", sharedSuffix: null, idpFamily: false })).toBe("other");
  });

  it("lure words: long words anywhere in a token; sso / auth only as a token or token prefix", () => {
    expect(ctChosenLabels("gcash-login-web.workers.dev", "gcash-login-web.workers.dev", "workers.dev")).toBe("gcash-login-web");
    expect(ctChosenLabels("login.acme-x.co.uk", "acme-x.co.uk", null)).toBe("login.acme-x");
    for (const h of ["acme-signin.com", "acmeverify.net", "my-wallet-acme.io", "acme-password-reset.com", "acme-account.com",
      "acme-sso.com", "ssoportal-acme.com", "acme-auth.com", "authorize-acme.com", "authverify-acme.com"]) {
      expect(hasCredentialLure(h, h, null)).toBe(true);
    }
    for (const h of ["association-acme.com", "lesson-acme.com", "author-acme.com", "acme-promo.com"]) {
      expect(hasCredentialLure(h, h, null)).toBe(false);
    }
    // The TLD / hosting suffix never counts (login.dev would be the suffix, not the name).
    expect(hasCredentialLure("acme.secure.workers.dev", "secure.workers.dev", "workers.dev")).toBe(true);
    expect(hasCredentialLure("acme-promo.pages.dev", "acme-promo.pages.dev", "pages.dev")).toBe(false);
  });
});

describe("allocateCtCaptures", () => {
  const t = (s: string): CtCaptureTier[] => s.split("").map((c) => ({ i: "idp", t: "tenant", l: "lure", o: "other" }[c] as CtCaptureTier));

  it("takes candidates in tier order, stable within a tier", () => {
    const a = allocateCtCaptures(t("oltiol"), 0);
    expect(a.allowed).toEqual([3, 2, 1, 5, 0, 4]);
    expect(a.usedAfter).toBe(6);
    expect(a.queuedByTier).toEqual({ idp: 1, tenant: 1, lure: 2, other: 2 });
  });

  it("the last 100 of the day are for idp / tenant only", () => {
    const a = allocateCtCaptures(t("olit"), 299);
    // used 299: idp → 300, tenant → 301; lure and other would need < 300.
    expect(a.allowed).toEqual([2, 3]);
    expect(a.usedAfter).toBe(301);
    expect(a.cappedByTier).toEqual({ idp: 0, tenant: 0, lure: 1, other: 1 });

    const b = allocateCtCaptures(t("lo"), 298);
    expect(b.allowed).toEqual([0, 1]); // lure → 299, other → 300
    expect(b.usedAfter).toBe(300);
  });

  it("bulk lower-tier names cannot use the reserve; the hard cap stops everything at 400", () => {
    const bulk = allocateCtCaptures(Array<CtCaptureTier>(500).fill("other"), 0);
    expect(bulk.allowed).toHaveLength(300);
    expect(bulk.cappedByTier.other).toBe(200);
    const idp = allocateCtCaptures(Array<CtCaptureTier>(150).fill("idp"), bulk.usedAfter);
    expect(idp.allowed).toHaveLength(100);
    expect(idp.usedAfter).toBe(400);
    expect(idp.cappedByTier.idp).toBe(50);
    expect(allocateCtCaptures(t("i"), 400).allowed).toEqual([]);
  });
});
