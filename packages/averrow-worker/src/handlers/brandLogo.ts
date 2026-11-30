/**
 * GET /api/brand-logo/:file — serve a brand's stored BIMI logo
 * (lib/brand-logo-bimi.ts). Public, no auth: a BIMI logo is published by the
 * brand for public display, and the response carries nothing but the SVG
 * (no brand name, domain, source URL or fetch time).
 *
 * `:file` is `<brandId>.svg`; the `?v=<hash8>` query only versions the URL
 * for the immutable cache and is not checked. The SVG passed validation at
 * store time; the response is still locked down in case it is opened
 * directly instead of through <img>: `BRAND_LOGO_CSP` (no scripts, no
 * external loads, sandboxed — kept by applySecurityHeaders, see
 * middleware/security.ts), nosniff, and an exact SVG content type.
 */

import type { Env } from "../types";
import { brandLogoSvgKey, type BrandLogoMeta } from "../lib/brand-logo-bimi";
import { BRAND_LOGO_CSP } from "../middleware/security";

export const BRAND_LOGO_CACHE_CONTROL = "public, max-age=31536000, immutable";
const FILE_RE = /^([A-Za-z0-9_.:-]{1,128})\.svg$/;

function notFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function handleBrandLogo(request: Request, env: Env, file: string | undefined): Promise<Response> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(file ?? "");
  } catch {
    return notFound();
  }
  const m = FILE_RE.exec(decoded);
  if (!m) return notFound();
  const brandId = m[1]!;

  let svg: string | null = null;
  let meta: BrandLogoMeta | null = null;
  try {
    const got = await env.CACHE.getWithMetadata<BrandLogoMeta>(brandLogoSvgKey(brandId));
    svg = got.value;
    meta = got.metadata;
  } catch {
    return new Response("Unavailable", { status: 503, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
  }
  if (svg === null) return notFound();

  const etag = meta?.hash ? `"${meta.hash.slice(0, 32)}"` : null;
  const headers = new Headers({
    "Content-Type": "image/svg+xml",
    "Content-Security-Policy": BRAND_LOGO_CSP,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": BRAND_LOGO_CACHE_CONTROL,
    "Cross-Origin-Resource-Policy": "same-site",
  });
  if (etag) headers.set("ETag", etag);
  if (etag && request.headers.get("If-None-Match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : svg, { status: 200, headers });
}
