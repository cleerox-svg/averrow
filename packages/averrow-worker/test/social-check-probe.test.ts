/**
 * Social handle probe must never report "profile exists" (available:false)
 * without evidence (2026-11-30): 53,247 social_profiles were flagged
 * impersonation/suspicious from 200s that meant nothing —
 *   - TikTok answers 200 for ANY handle from Cloudflare egress;
 *   - Instagram (and other walls) redirect to a login / consent page.
 * `available: null` (couldn't check) is the "not a threat" path every caller
 * already handles.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { checkSocialHandles, type SocialCheckResult } from "../src/lib/social-check";

type Reply = { status: number; finalUrl?: string; redirected?: boolean };

function fakeResponse(r: Reply): Response {
  const res = new Response(null, { status: r.status });
  if (r.finalUrl !== undefined) Object.defineProperty(res, "url", { value: r.finalUrl });
  if (r.redirected !== undefined) Object.defineProperty(res, "redirected", { value: r.redirected });
  return res;
}

/** Stub fetch; `reply(url)` decides each platform's answer. */
function stubFetch(reply: (url: string) => Reply) {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return fakeResponse(reply(url));
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const byPlatform = (rs: SocialCheckResult[], p: string) => rs.find((r) => r.platform === p)!;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("checkSocialHandles — evidence rules", () => {
  it("200 on the requested profile URL ⇒ exists (available:false)", async () => {
    stubFetch((url) => ({ status: 200, finalUrl: url }));
    const rs = await checkSocialHandles("acmecorp");
    for (const p of ["twitter", "instagram", "linkedin", "github", "youtube"]) {
      expect(byPlatform(rs, p).available).toBe(false);
    }
  });

  it("trailing-slash / case / www differences still count as the same profile", async () => {
    stubFetch((url) => ({ status: 200, finalUrl: url.replace("https://www.", "https://").replace(/\/$/, "").toUpperCase() }));
    const rs = await checkSocialHandles("acmecorp");
    expect(byPlatform(rs, "instagram").available).toBe(false);
    expect(byPlatform(rs, "github").available).toBe(false);
  });

  it("200 after a redirect to a login page ⇒ couldn't check (null), never false", async () => {
    stubFetch((url) => {
      if (url.includes("instagram.com")) return { status: 200, finalUrl: "https://www.instagram.com/accounts/login/?next=%2Facmecorp%2F", redirected: true };
      if (url.includes("linkedin.com")) return { status: 200, finalUrl: "https://www.linkedin.com/authwall?trk=x", redirected: true };
      if (url.includes("youtube.com")) return { status: 200, finalUrl: "https://consent.youtube.com/m?continue=x", redirected: true };
      if (url.includes("x.com")) return { status: 200, finalUrl: "https://x.com/", redirected: true };
      return { status: 200, finalUrl: url };
    });
    const rs = await checkSocialHandles("acmecorp");
    expect(byPlatform(rs, "instagram").available).toBeNull();
    expect(byPlatform(rs, "linkedin").available).toBeNull();
    expect(byPlatform(rs, "youtube").available).toBeNull();
    expect(byPlatform(rs, "twitter").available).toBeNull();
    expect(byPlatform(rs, "github").available).toBe(false);
    // The probed URL is still reported.
    expect(byPlatform(rs, "instagram").url).toBe("https://www.instagram.com/acmecorp/");
  });

  it("404 on the requested profile URL ⇒ available (true)", async () => {
    stubFetch((url) => ({ status: 404, finalUrl: url }));
    const rs = await checkSocialHandles("acmecorp");
    for (const p of ["twitter", "instagram", "linkedin", "github", "youtube"]) {
      expect(byPlatform(rs, p).available).toBe(true);
    }
  });

  it("TikTok is never probed and always null, even when it would answer 200", async () => {
    const fn = stubFetch((url) => ({ status: 200, finalUrl: url }));
    const rs = await checkSocialHandles("acmecorp");
    const tiktok = byPlatform(rs, "tiktok");
    expect(tiktok.available).toBeNull();
    expect(tiktok.url).toBe("https://www.tiktok.com/@acmecorp");
    expect(fn.mock.calls.some(([u]) => String(u).includes("tiktok.com"))).toBe(false);
  });

  it("no final URL reported: redirected ⇒ null, not redirected ⇒ status decides", async () => {
    stubFetch((url) => (url.includes("github.com") ? { status: 200, finalUrl: "", redirected: true } : { status: 200, finalUrl: "" }));
    const rs = await checkSocialHandles("acmecorp");
    expect(byPlatform(rs, "github").available).toBeNull();
    expect(byPlatform(rs, "instagram").available).toBe(false);
  });

  it("ambiguous status and network errors stay null", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("github.com")) throw new Error("timeout");
      return fakeResponse({ status: 429, finalUrl: url });
    }));
    const rs = await checkSocialHandles("acmecorp");
    for (const r of rs) expect(r.available).toBeNull();
  });
});
