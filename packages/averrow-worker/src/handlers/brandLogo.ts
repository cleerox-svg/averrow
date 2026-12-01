/**
 * GET /api/brand-logo/:file — serve a brand's stored BIMI logo
 * (lib/brand-logo-bimi.ts). Public, no auth: a BIMI logo is published by the
 * brand for public display, and the response carries nothing but the SVG
 * (no brand name, domain, source URL or fetch time).
 *
 * `:file` is `<brandId>.svg`. The year-long `immutable` cache is sent ONLY
 * when `?v=` equals the first 8 hex of the stored content hash: KV is
 * eventually consistent, so a colo can still hold the previous SVG for a new
 * `?v=` — that response gets a short cache instead of pinning stale bytes
 * under the new version. The SVG is re-validated on every serve
 * (`validateBimiSvg`; 404 if it fails), so tightening the validator retires
 * already-stored logos. The response is locked down in case it is opened
 * directly instead of through <img>: `BRAND_LOGO_CSP` (no scripts, no
 * external loads, sandboxed — kept by applySecurityHeaders, see
 * middleware/security.ts), nosniff, and `image/svg+xml; charset=utf-8` (the bytes were
 * validated as UTF-8; the charset overrides any other declared encoding).
 */

import type { Env } from "../types";
import { brandLogoSvgKey, validateBimiSvg, type BrandLogoMeta } from "../lib/brand-logo-bimi";
import { BRAND_LOGO_CSP } from "../middleware/security";

export const BRAND_LOGO_CACHE_CONTROL = "public, max-age=31536000, immutable";
/** Unversioned / version-mismatch responses and 404s. */
export const BRAND_LOGO_SHORT_CACHE_CONTROL = "public, max-age=300";
const FILE_RE = /^([A-Za-z0-9_.:-]{1,128})\.svg$/;

function notFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": BRAND_LOGO_SHORT_CACHE_CONTROL,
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
  if (!validateBimiSvg(svg, new TextEncoder().encode(svg).length).ok) return notFound();

  const v = new URL(request.url).searchParams.get("v");
  const versionMatches = !!meta?.hash && v !== null && v === meta.hash.slice(0, 8);
  const etag = meta?.hash ? `"${meta.hash.slice(0, 32)}"` : null;
  const headers = new Headers({
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Content-Security-Policy": BRAND_LOGO_CSP,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": versionMatches ? BRAND_LOGO_CACHE_CONTROL : BRAND_LOGO_SHORT_CACHE_CONTROL,
    "Cross-Origin-Resource-Policy": "same-site",
  });
  if (etag) headers.set("ETag", etag);
  if (etag && request.headers.get("If-None-Match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : svg, { status: 200, headers });
}
