// AppSec L2: customer-uploaded SVG is served inert (sandbox CSP, nosniff, attachment),
// and applySecurityHeaders keeps that policy instead of replacing it with the site policy.
import { describe, it, expect } from "vitest";
import { handleServeTrademarkAssetImage } from "../src/handlers/tenantTrademarkModule";
import { applySecurityHeaders, BRAND_LOGO_CSP } from "../src/middleware/security";
import type { Env } from "../src/types";
import type { AuthContext } from "../src/middleware/auth";

const CTX: AuthContext = { userId: "u", email: "t@example.com", role: "client", orgId: "42", orgRole: "analyst", embeddedScope: undefined };

function env(contentType: string): Env {
  return {
    DB: { prepare: () => ({ bind: () => ({ first: async () => ({ brand_id: "b1" }) }) }) },
    TRADEMARK_ASSETS: {
      get: async () => ({
        body: new Uint8Array([1, 2, 3]),
        writeHttpMetadata: (h: Headers) => h.set("Content-Type", contentType),
      }),
    },
  } as unknown as Env;
}

async function serve(contentType: string) {
  return handleServeTrademarkAssetImage(new Request("https://averrow.com/x"), env(contentType), "42", "tm-asset-up-1", CTX);
}

describe("trademark asset image serving", () => {
  it("SVG: sandbox CSP, nosniff, attachment — and the policy survives applySecurityHeaders", async () => {
    const res = await serve("image/svg+xml");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Security-Policy")).toBe(BRAND_LOGO_CSP);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toBe("attachment");
    const final = applySecurityHeaders(res, "/api/orgs/42/modules/trademark/assets/x/image");
    expect(final.headers.get("Content-Security-Policy")).toBe(BRAND_LOGO_CSP);
    expect(final.headers.get("Content-Security-Policy")).toContain("sandbox");
  });

  it("raster: nosniff, no forced download, normal site CSP", async () => {
    const res = await serve("image/png");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toBeNull();
    expect(res.headers.get("Content-Security-Policy")).toBeNull();
    expect(applySecurityHeaders(res).headers.get("Content-Security-Policy")).toContain("default-src 'self'");
  });
});
