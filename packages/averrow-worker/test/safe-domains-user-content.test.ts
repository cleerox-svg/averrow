// User-content hosts (lib/safeDomains.ts): path-hosted user content is never
// resolved as an official subdomain of the vendor's apex, and
// isUserContentHost covers both SHARED_HOSTING_DOMAINS and the path-hosted
// brand apexes (which stay OUT of SHARED_HOSTING_DOMAINS so DMARC / BIMI /
// Site Script Watch keep treating them as the brand's own).
import { describe, it, expect } from "vitest";
import {
  PATH_HOSTED_USER_CONTENT_APEXES, PATH_HOSTED_SHARED_HOSTS, SHARED_HOSTING_DOMAINS, isUnderSharedHosting,
  isUserContentHost, isPathHostedContentHost,
  resolveOfficialDomain, type OfficialDomainRow,
} from "../src/lib/safeDomains";

const canon = (domain: string, trusted: 0 | 1 = 1): OfficialDomainRow =>
  ({ domain, brand_id: `b_${domain}`, brand_name: domain, source: "canonical_domain", trusted });

describe("isUserContentHost", () => {
  it("covers path-hosted user content and the path-hosted brand apexes", () => {
    for (const h of [
      "sites.google.com", "docs.google.com", "drive.google.com", "forms.gle", "storage.googleapis.com",
      "lh3.googleusercontent.com", "raw.githubusercontent.com", "gist.githubusercontent.com",
      "dl.dropboxusercontent.com", "1drv.ms", "onedrive.live.com", "forms.office.com", "acme.app.box.com",
      "dropbox.com", "www.dropbox.com", "box.com", "bit.ly", "tinyurl.com", "x.github.io",
      "script.google.com", "drive.usercontent.google.com", "sway.office.com",
      "acme.typeform.com", "form.jotform.com", "www.canva.com",
    ]) expect(isUserContentHost(h), h).toBe(true);
    for (const h of ["google.com", "mail.google.com", "acme.com", "login.microsoftonline.com", "github.com", "gitlab.com", "office.com"]) {
      expect(isUserContentHost(h), h).toBe(false);
    }
  });

  it("brand apexes stay out of SHARED_HOSTING_DOMAINS (first-party for DMARC / BIMI / Site Script Watch)", () => {
    for (const apex of ["typeform.com", "jotform.com", "canva.com", "dropbox.com", "box.com", "bit.ly"]) {
      expect(PATH_HOSTED_USER_CONTENT_APEXES.has(apex), apex).toBe(true);
    }
    for (const apex of PATH_HOSTED_USER_CONTENT_APEXES) {
      expect(SHARED_HOSTING_DOMAINS.has(apex), apex).toBe(false);
      expect(isUnderSharedHosting(apex), apex).toBe(false);
    }
  });
});

describe("path-hosted content hosts", () => {
  it("every PATH_HOSTED_SHARED_HOSTS entry is also shared hosting; the content-host check covers both lists", () => {
    for (const h of PATH_HOSTED_SHARED_HOSTS) expect(SHARED_HOSTING_DOMAINS.has(h), h).toBe(true);
    for (const h of ["drive.google.com", "forms.gle", "1drv.ms", "onedrive.live.com", "dropbox.com", "www.dropbox.com"]) {
      expect(isPathHostedContentHost(h), h).toBe(true);
    }
    // Tenant-subdomain shared hosting is not path-hosted.
    for (const h of ["acme.myshopify.com", "x.github.io", "google.com"]) expect(isPathHostedContentHost(h), h).toBe(false);
  });
});

describe("resolveOfficialDomain — user-content host", () => {
  it("refuses a subdomain match when the host is user content", () => {
    expect(resolveOfficialDomain("sites.google.com", [canon("google.com")]).trusted).toBeNull();
    expect(resolveOfficialDomain("raw.githubusercontent.com", [canon("githubusercontent.com")]).trusted).toBeNull();
    expect(resolveOfficialDomain("onedrive.live.com", [canon("live.com")]).trusted).toBeNull();
    expect(resolveOfficialDomain("www.dropbox.com", [canon("dropbox.com")]).trusted?.exact).toBe(true);
    expect(resolveOfficialDomain("mail.google.com", [canon("google.com")]).trusted?.official_domain).toBe("google.com");
  });

  it("an exact match on a user-content host still resolves (lookalike triage of the apex itself)", () => {
    expect(resolveOfficialDomain("docs.google.com", [canon("docs.google.com")]).trusted?.exact).toBe(true);
  });
});
