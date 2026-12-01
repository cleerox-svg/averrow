/**
 * Security headers middleware.
 * Adds defense-in-depth HTTP headers to every response.
 */

const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";

/**
 * Paths whose pages may load Cloudflare Turnstile (free scan): the
 * homepage hero form, /scan and the /assess form. Only these get
 * challenges.cloudflare.com in script-src / connect-src / frame-src
 * (appsec L1). Today all three pages are static assets served with the
 * public/_headers policy (its `/*` rule gives EVERY static marketing page the
 * Turnstile policy; only /ops/* and /tenant/* are narrowed by their own rules); this keeps any Worker-rendered response on those
 * paths consistent with it, and every other Worker response stricter.
 */
export function cspAllowsTurnstile(pathname: string | undefined): boolean {
  if (pathname === undefined) return false;
  return pathname === "/" || pathname === "/scan" || pathname.startsWith("/scan/")
    || pathname === "/assess" || pathname.startsWith("/assess/");
}

export function buildContentSecurityPolicy(pathname?: string): string {
  const turnstile = cspAllowsTurnstile(pathname);
  const t = turnstile ? ` ${TURNSTILE_ORIGIN}` : "";
  return [
    "default-src 'self'",
    // No public JS CDNs (jsdelivr / cdnjs / unpkg): nothing loads from them,
    // and allowing a shared CDN lets injected markup pull any package's code
    // from it (third-party JS supply-chain hardening, 2026-11-16).
    // static.cloudflareinsights.com stays: Cloudflare Web Analytics can be
    // injected at the zone level, outside the repo.
    // No 'unsafe-inline' (2026-12): every page we serve loads its scripts from
    // 'self' files (ops/tenant appearance bootstrap, Astro inline scripts
    // externalized post-build, Worker pages' public/js/*.js). style-src keeps
    // 'unsafe-inline' (style="" attributes), which is a separate, lower-risk gap.
    `script-src 'self' https://static.cloudflareinsights.com${t}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://*.basemaps.cartocdn.com https://*.tile.openstreetmap.org https://www.google.com https://*.google.com https://t3.gstatic.com https://*.gstatic.com https://*.mzstatic.com https://*.googleusercontent.com",
    `connect-src 'self' https://averrow.com https://www.averrow.com https://averrow.ca https://www.averrow.ca https://trustradar.ca https://www.trustradar.ca https://accounts.google.com https://oauth2.googleapis.com https://*.basemaps.cartocdn.com https://basemaps.cartocdn.com https://cloudflareinsights.com${t}`,
    // Cloudflare Turnstile (free scan): api.js + its challenge iframe.
    ...(turnstile ? [`frame-src ${TURNSTILE_ORIGIN}`] : []),
    "worker-src 'self' blob:",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self' https://accounts.google.com",
  ].join("; ");
}

/** True only when a CSP value is EXACTLY the bare `sandbox` directive
 *  (whitespace / case / a trailing `;` normalized). Anything else — incl.
 *  `sandbox allow-scripts` or `sandbox; default-src *` — is not kept. */
export function isSandboxPolicy(csp: string | null): boolean {
  if (!csp) return false;
  return csp.trim().replace(/;\s*$/, "").trim().toLowerCase() === "sandbox";
}

/** CSP for served brand logos (handlers/brandLogo.ts): an SVG opened
 *  directly gets no scripts, no external loads and a sandbox. Kept by
 *  applySecurityHeaders on an EXACT match only, like `sandbox`. */
export const BRAND_LOGO_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** True when a handler-set CSP is one applySecurityHeaders must keep: the
 *  bare `sandbox` policy or exactly BRAND_LOGO_CSP. Both are stricter than
 *  the site policy; anything else is overwritten. */
export function isKeptHandlerPolicy(csp: string | null): boolean {
  return isSandboxPolicy(csp) || csp === BRAND_LOGO_CSP;
}

/** `pathname` scopes the Turnstile CSP sources; omitted → not allowed. */
export function applySecurityHeaders(response: Response, pathname?: string): Response {
  const headers = new Headers(response.headers);

  // Prevent clickjacking
  headers.set("X-Frame-Options", "DENY");

  // Prevent MIME-type sniffing
  headers.set("X-Content-Type-Options", "nosniff");

  // Basic XSS protection (legacy browsers)
  headers.set("X-XSS-Protection", "1; mode=block");

  // Referrer policy — send origin only to same-origin, nothing to cross-origin
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");

  // Permissions policy — disable features we don't use
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");

  // Content Security Policy. A handler that set exactly `sandbox`
  // (attacker-controlled evidence downloads — handlers/pageCaptures.ts)
  // keeps it: replacing it with the site policy would DROP the sandbox.
  // Brand logos keep BRAND_LOGO_CSP (exact match) for the same reason.
  // Any other handler-set policy is overwritten with the site policy.
  if (!isKeptHandlerPolicy(headers.get("Content-Security-Policy"))) {
    headers.set("Content-Security-Policy", buildContentSecurityPolicy(pathname));
  }

  // HSTS — enforce HTTPS (1 year, include subdomains)
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
