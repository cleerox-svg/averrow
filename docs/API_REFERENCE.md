# API Reference

Complete reference for the Averrow API. All authenticated endpoints require a `Bearer` token in the `Authorization` header. Base URL: `https://acerrow.com`

> **URL-scan feature retired (2026-10-04).** `POST /api/scan`, `POST /api/scan/public`, `GET /api/scan/history`, the `/scan/:id` share page, `GET /api/signals`, `/api/dashboard/stats`, `/api/dashboard/sources`, `/api/dashboard/trend`, `/api/export/scans` and `/api/export/signals` were removed, along with the `url_scan` sync agent. They read or wrote the `scans` / `domain_cache` tables, which never existed in prod D1, so every call failed; no client called them. The API paths now 404 via the `/api/*` catch-all; `/scan/:id` falls through to the branded 404 page. `/api/heatmap` was removed earlier (PR-E). Pinned by `test/url-scan-retired.test.ts`.

## Authentication

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/auth/login` | — | Initiate Google OAuth login. Query `return_to?`. `return_to` is accepted only as a plain `/ops` or `/tenant` path (`^/(ops|tenant)(/[A-Za-z0-9._~\-/]*)?(\?[^#\\]*)?$`, no `.`/`..` segments, ≤200 chars — `validateReturnTo`, `handlers/auth.ts`; one gate shared by OAuth, magic link and passkeys, re-applied in `issueSession`); anything else falls back to the role default (staff `/ops/`, client `/tenant/`; a client never lands in `/ops`). Every session redirect is `<origin><path>#token=…` |
| GET | `/api/auth/invite` | — | Accept invite via token. On success the session lands on the role default (staff `/ops/#token=…`, client `/tenant/#token=…`). An invite never changes an existing staff account's role: acceptance by an account where any matching row (Google sub or case-insensitive email) is staff with a role different from the invite's is refused (302 `/ops/login?error=invite_account_conflict`, audited `invite_accept_refused_staff_role_change`, invite stays pending) — staff role changes go through `PATCH /api/admin/users/:id` only. Same-role re-acceptance works. An existing non-staff account whose role an invite changes (client → staff) gets `forced_logout:<id>` stamped (revoking pre-acceptance tokens, not the new session). The role write is pinned to the role read at lookup; a concurrent change refuses the acceptance. No tenant staff is also enforced in SQL against interleaving writes: a staff-role write matches 0 rows if the account gained an active customer org membership after the pre-check (refused, audited `invite_accept_refused_org_member`), and an org invite's `org_members` insert matches 0 rows if the account became staff after the pre-check (refused, audited `invite_accept_refused_staff_account`, no session issued). A refused acceptance leaves the invite pending. |
| GET | `/api/auth/callback` | — | OAuth callback handler. Every failure (Google error, bad state, token exchange, unverified email, no account, inactive account, any invite refusal) 302s to `/ops/login?error=<code>` — a stable code from `@averrow/shared` `AUTH_ERROR_CODES` (`packages/shared/src/auth-error-codes.ts`), never free text; the login page maps it to customer copy. Success for a `client` lands on `/tenant/#token=…`, staff on the `/ops` return path |
| POST | `/api/auth/refresh` | Cookie | Refresh access token. 200 `{ token, expires_in, user: { id, email, role }, me? }`. `me` is the full `GET /api/auth/me` `data` object (same shape, built by the shared `buildMePayload`) for the cookie session's user, with `passkey_required` matching the scope of the token just issued, so a cold SPA load can skip `/me`. It is best-effort: if building it fails, `me` is omitted and the refresh still succeeds (clients fall back to `GET /api/auth/me`) |
| POST | `/api/auth/logout` | Cookie | Logout and clear session |
| GET | `/api/auth/sessions` | JWT | Caller's own active sessions: `{ total, current_known, sessions[{ id, ip_masked, user_agent, issued_at, last_active_at, auth_method, is_current }] }`. Current session identified via the `radar_refresh` cookie (`current_known: false` when it can't be); max 50 rows, newest activity first. IP is masked server-side (IPv4 last octet, IPv6 beyond the /48). |
| DELETE | `/api/auth/sessions/:id` | JWT | Revoke one of the caller's own sessions: its refresh AND its live access tokens (rejected immediately, see "Session revocation" below). 200 `{ revoked: 1, revoked_current }` — `revoked_current` is `false` when the current session was identified (cookie, else the token's `sid`), `null` when it could not be (client should re-check via refresh and sign out locally if that fails). 400 for the current session, 404 if not theirs/already revoked, **403 for read-only identities** (`auditor`, incl. the MCP service account, and the UI-preview presets). `revocation_pending: true` if the KV write failed (refresh is still revoked; access tokens lapse within 30 min). |
| POST | `/api/auth/sessions/revoke-others` | JWT + cookie (or token `sid`) | Revoke every caller session except this device's, including their live access tokens. 200 `{ revoked }`; 409 if the current session can't be identified from the cookie or the token's `sid`; **403 for read-only identities**; `revocation_pending: true` on KV failure. |
| POST | `/api/auth/logout-all` | JWT | Sign out everywhere: revokes all caller sessions, stamps `forced_logout:<id>` (backdated 1s so a sign-in completed in the same second survives; every revoked session's id is also listed so its same-second tokens are still rejected), clears the refresh cookie. **403 for read-only identities**; `revocation_pending: true` on KV failure. |
| GET | `/api/auth/me` | User | Get current user info |
| POST | `/api/auth/magic-link/request` | — (rate-limited) | Request a magic sign-in link by email. Body: `{ email, return_to? }` (`return_to` validated as for `/api/auth/login`; invalid → role default). 400 bad email format, 429 per-email rate limit (3 / 15 min); otherwise always the same 200 body. Anti-enumeration: account lookup, token write, email send and audit run in `waitUntil` after the response, so response time does not depend on whether the account exists |
| GET | `/api/auth/magic-link/:token` | — (rate-limited) | Link in the email body. Validates the token **without consuming it** (mail scanners such as Google Workspace / Defender Safe Links prefetch links) and returns a small HTML interstitial (`Cache-Control: no-store`, `X-Robots-Tag: noindex`, shows the account as a masked email such as `j***@acme.com`) whose "Sign in to Averrow" button form-POSTs the token to `/api/auth/magic-link/verify`. Unusable token → 302 `/ops/login?error=invalid_link` \| `link_used_or_invalid` \| `link_expired` |
| POST | `/api/auth/magic-link/verify` | — (rate-limited, same-origin) | Consume the single-use magic-link token and sign in. Body (form-urlencoded, or JSON): `{ token }`. Login-CSRF guard: a present `Sec-Fetch-Site` must be `same-origin`; `Origin` must equal the site origin, or be `null` only together with `Sec-Fetch-Site: same-origin` (the interstitial uses referrer policy `strict-origin`, so browsers send the real origin) (else `signin_failed`, audited `magic_link_verify_cross_site`, token not consumed). Success: marks the token used (exactly once; a concurrent/second POST gets `link_used_or_invalid`), sets the refresh cookie and 302s to the SPA with `#token=` like the OAuth callback. Failure: 302 `/ops/login?error=<code>` |
| GET | `/api/profile` | User | Get editable profile (display_name, timezone, theme_preference, accent_preference, base_preference). Distinct from `/api/auth/me` (read-only session bootstrap, which also returns the appearance fields) |
| PATCH | `/api/profile` | User | Update a partial set of profile fields; pass `null` to clear a field back to its default. `theme_preference`: `dark`\|`light`. `accent_preference`: `indigo`\|`violet`\|`mono`\|`lime`. `base_preference`: `graphite`\|`navy` (migration 0317; exact match, anything else is 400). Body must be a JSON object |
| GET | `/api/invites/:token` | — | Validate an invite token before acceptance |
| GET | `/invite` | — | Invite landing page (HTML) |

**Session revocation (2026-10):** access tokens minted at login (every
method: OAuth, magic link, passkey, invite) and on refresh carry a `sid`
claim = `sessions.id`. `forced_logout:<user_id>` in KV (read once per request
by `requireAuth`, no extra read) accepts the legacy plain epoch number or
`{"ts": <epoch>|null, "sids": {"<sid>": <expiry epoch>}}`: a token is
rejected (401 `Session invalidated`) when `iat <= ts` or its `sid` is listed.
The self-service session endpoints add revoked sids (kept ~32 min, pruned on
write, never lowering `ts`); the admin force-logout, role PATCH, invite
acceptance and refresh-reuse writers still write the plain number, which
supersedes earlier sids. Tokens without `sid` (preview, service, pre-change)
only face `ts`. See `lib/forced-logout.ts`.

**Auth hardening (AUTH_AUDIT_2026-06):**
- **Access token TTL** is **30 min** (was 12h). The SPA holds it in memory
  only and silently refreshes via the HttpOnly `radar_refresh` cookie.
- **Refresh-token reuse detection (H-2):** `/api/auth/refresh` rotates the
  refresh token and remembers the prior hash. Re-presenting an already-
  rotated token outside a ~15s concurrency grace revokes the user's entire
  session family and force-logs-them-out (audit `refresh_token_reuse`).
- **Passkey-required staff sessions (H-3):** an `admin`/`super_admin` who
  signs in via Google or magic-link receives an *enrollment-scoped* session.
  `/api/auth/me` returns `passkey_required: true`, and every protected route
  returns **403 `passkey_enrollment_required`**. Only the passkey-bootstrap
  endpoints (`/api/passkeys/register/*`, `/api/auth/me`, `/api/auth/logout`,
  `GET /api/passkeys`) remain reachable. A full session is only issued when
  `method === 'passkey'`. Non-privileged roles are unaffected.

### Passkeys (WebAuthn)

Registration is auth-required (passkey is added to a signed-in user). Authentication is public (it produces a fresh session).

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/passkeys/register/begin` | User | Begin passkey registration (returns WebAuthn creation options) |
| POST | `/api/passkeys/register/finish` | User | Finish passkey registration (verifies attestation) |
| POST | `/api/passkeys/auth/begin` | — (rate-limited) | Begin passkey authentication (returns WebAuthn request options) |
| POST | `/api/passkeys/auth/finish` | — (rate-limited) | Finish passkey authentication; mints a session |
| GET | `/api/passkeys` | User | List the caller's registered passkeys |
| DELETE | `/api/passkeys/:id` | User | Delete one of the caller's passkeys |

## Public Endpoints (No Auth)

> **Cloudflare Turnstile (2026-10-05).** `POST /assess`, `POST /api/brand-scan/public`, `POST /api/leads`, `POST /api/v1/public/assess`, `POST /api/v1/public/leads` and `POST /api/v1/public/monitor` verify a Turnstile token server-side (`lib/turnstile.ts`) after their existing rate limit. Mode is the `TURNSTILE_MODE` var: `off` (default/unset — no check), `monitor` (verify + log `turnstile_verdict`, never block), `enforce` (block). Without the `TURNSTILE_SECRET_KEY` secret, `monitor` acts as `off` but `enforce` fails closed: **503** `{ "success": false, "error": "Verification unavailable" }` (form: 302 `/?error=verification_unavailable`). Token: header `CF-Turnstile-Response`, JSON `turnstileToken` (or `cf-turnstile-response`), or form field `cf-turnstile-response` (`POST /assess`). Verification requires siteverify `success`, a `hostname` in `averrow.com` / `www.averrow.com` / `averrow.ca` / `www.averrow.ca`, and — if the widget set `data-action` — the endpoint's action (`scan`, `lead` or `monitor`). In `enforce`, a siteverify timeout/outage blocks (fail closed). Blocked JSON calls get **403** `{ "success": false, "error": "Verification failed" }`; a blocked `POST /assess` form redirects **302** to `/?error=verification_failed`.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Health check |
| POST | `/api/scan/report` | **Retired 2026-10-05 → 410 Gone.** Returned threat-feed hit counts for any anonymous domain and had no caller; the free scan is `/api/brand-scan/public` |
| POST | `/api/brand-scan/public` | Free scan (rate-limited: per-IP 10/hour, the same KV bucket as `POST /assess` and `/api/v1/public/assess` — `publicAssessIpLimit`; **429** beyond). JSON `{ domain, turnstileToken? }` — strict hostname check (`normalizePublicHostname`, `lib/public-hostname.ts`, leading `www.` dropped), then reduced to its **registrable domain** (`toScanDomain`, built-in suffix table in `lib/registrable-domain.ts`: `shop.acme.co.uk` → `acme.co.uk`); invalid input or a bare public suffix (`co.uk`) → **400**. The response's `domain` is the reduced domain. Runs the email-security engine (8s wall-clock cap → **504** `{success:false,error:"The scan took too long. Please try again."}`) and a registration check of a ranked ~40-name lookalike sample (`lib/scan-lookalikes.ts`; NS over DoH, 8 concurrent, 6s total budget; KV `scan:lookalikes:<domain>`, 24h for a complete result, 1h for a partial one — SERVFAIL/timeouts count as unknown, never registered; nothing cached when no name got an answer). Never reads threat data. Response `{ id, domain, checked_at, email: { grade: "A+"\|"A"\|"B"\|"C"\|"D"\|"F", level: "strong"\|"partial"\|"weak" }, lookalikes: { registered: number \| null } }` (`toPublicScanData`, `lib/free-scan-view.ts`) — a score, a protection level and a registered-lookalike count only (disclosure decision 2026-11-08). `level` (`protectionLevel`) is computed from the stored checks, not the grade: `weak` = DMARC missing or `p=none`; `strong` = DMARC enforcing and (grade A/A+, or no MX with SPF `-all`); else `partial`. `registered` is `null` when no lookalike name got a definite DNS answer. The per-check SPF/DKIM/DMARC/MX/BIMI values and the sample size are stored in `public_view` for the emailed report but never returned here; no threat-data signal, no DKIM selector list, no lookalike names. Internal explainer: `docs/kb/free-scan.md`. The row (`brand_scans`) stores `feed_mentions` and `trust_score` as NULL for public scans (no threats cross-reference since PR #1805), the registered names (`registered_lookalikes`) and the public view (`public_view`, migration 0285). Rows are deleted after 90 days (Navigator hour-0, `lib/brand-scan-retention.ts`). **Turnstile** (`TURNSTILE_MODE`, action `scan`): token via `CF-Turnstile-Response` header or JSON `turnstileToken`; in `enforce` a missing/failed token → **403** `{success:false,error:"Verification failed"}` — see note under Public Endpoints. |
| GET | `/api/brand-scan/public/:id` | Free-scan result by id (UUID). Same `data` shape as the POST, read from the stored `brand_scans.public_view` (allowlisted on read). **404** `{success:false,error:"Scan not found"}` for an unknown/malformed id, a row older than 90 days (deleted), or a row without a public view (pre-0285 rows and staff scans). |
| GET | `/api/stats/public` | Public platform statistics |
| POST | `/api/contact` | Contact form submission (unauthenticated). JSON body `{ name, email, message` (all required)`, company?, companySize?, interest?, domain?, company_website? }`. Every text field must be a string (else 400); malformed JSON → 400. `name`, `company`, `companySize` and `interest` are limited to 200 characters each (400 over). `email` must be one plain mailbox (≤254 chars, atext local part, dotted domain — e.g. `javascript:x@y.com` or `a,b@y.com` → 400). `company_website` is a **honeypot** — real users never fill it; a non-empty value is silently accepted (200) but never persisted. Per-IP rate-limited: 5 per fixed 1-hour window (IPv6 keyed on the /64) → 429, counted by one atomic D1 statement in `contact_rate` (migration 0287), so concurrent requests can't slip past; the counter key is an HMAC of the IP, and the IP is **not stored** (`ip_address` is always NULL). A counter error fails open; a failed insert gives its slot back. `companySize` persists to `contact_submissions.company_size` (migration 0262). `domain` (optional, the demo form sends it) is normalised with `normalizePublicHostname` (`www.` stripped) and stored in `contact_submissions.domain`; an invalid value → 400. After the row is stored, staff are emailed the submission (internal inbox, Reply-To = the sender, first line "Unverified website submission", subject = fixed label + at most 40 characters of company). Daily platform-wide cap of 50 accepted emails per UTC day (atomic D1 counter in `contact_rate`; a failed send or missing `RESEND_API_KEY` gives the slot back; a D1 error fails closed). The first submission past the cap each day sends one "Daily email cap reached" notice to the same inbox; later ones are stored but not emailed. The outcome is recorded in `notified_at` / `notify_status` (`sent`/`failed`/`capped`/`cap_error`). An email failure never fails the submission. Expired `contact_rate` rows are purged in Navigator's hour-0 block. Staff list: `GET /api/admin/contact-submissions`. |
| POST | `/api/track` | Marketing analytics beacon (unauthenticated). JSON body `{ type: 'pageview'\|'click'\|'cta', page: string (starts with `/`, ≤255), ref?: string, ctaId?: string (≤64) }`. Referrer is classified server-side for AI-chat referral detection. Rate-limited per-IP (120/hr). Always responds **204** (invalid body → 400); insert runs via `ctx.waitUntil`. Raw IP is never stored (salted, truncated SHA-256 visitor hash). |
| POST | `/api/leads` | Free-scan report request (rate-limited, own `leads` preset: 10/min per IP — no longer shares the login `auth` bucket). JSON `{ email, domain, scan_id, consent: true, company?, turnstileToken? }`. **400** when `consent !== true`, the email is invalid or a free-mail address (`lib/freemail.ts`), the domain fails the hostname check (reduced to its registrable domain like the scan), or `scan_id` is not a UUID. `scan_id` is linked to the lead only when it is a scan of the same domain. Response `{ delivery: "emailed" \| "team_follow_up" }`: `emailed` only when the email's host is **exactly** the scanned registrable domain (no subdomains either way; `x@evil.zendesk.com` never matches), the domain is not a mailbox provider or multi-tenant SaaS host (`isMailOrSaasProviderDomain`, `lib/freemail.ts`), and a **scan-only** report was generated (`qualified_reports`, `generated_by='auto:lead_capture'`, 30-day link) and its link sent to that address. A scan-only report carries only the scan's email grade + SPF/DKIM/DMARC/MX/BIMI posture and the registered lookalike names that scan found — no threats, IPs, providers, campaigns or feed data, no AI call — and is deleted after 90 days with the scan. Otherwise `team_follow_up` — sales is notified and the prospect gets a short confirmation that the team will follow up (no name and no scanned domain echoed). `team_follow_up` does not guarantee an email arrived. Prospect email caps (KV, per UTC day, fail closed on KV error — the lead is still recorded): one email per lead, ≤3 per normalised address (lowercase, `+tag` dropped, gmail/googlemail dots dropped), ≤10 per recipient domain. The sales alert email is capped at 50/day platform-wide (dropped silently beyond); the in-app `new_lead` notification is always created. Stores `scan_leads.scan_id` + `consent_at`. **Turnstile** (`TURNSTILE_MODE`, action `lead`): token via `CF-Turnstile-Response` header or JSON `turnstileToken`; in `enforce` a missing/failed token → **403** `{success:false,error:"Verification failed"}` — see note under Public Endpoints. |
| POST | `/api/abuse-mailbox/unsubscribe` | RFC 8058 one-click unsubscribe target for abuse-mailbox responder emails. Token is an HMAC of the email address — no auth, no body |
| GET | `/api/abuse-mailbox/unsubscribe` | Manual-click fallback for the unsubscribe link (same HMAC token gate) |
| POST | `/api/stripe/webhook` | Stripe billing lifecycle webhook. No bearer auth — the handler verifies the `Stripe-Signature` HMAC before trusting any payload |
| GET | `/status` | Public platform status page (HTML). Server-rendered 30-day uptime rollup with per-day bars per category (Feeds / Agents / Processing). Inline script polls `/api/v1/public/platform-status` every 60s for live updates. |
| GET | `/status/incidents` | Public incident archive (HTML). Lists every public incident, newest first, grouped by month. Linked from the recent-incidents section on `/status`. Same visibility gate as the rest. |
| GET | `/status/feed.xml` | RSS 2.0 feed of public incidents (Content-Type `application/rss+xml`). Most recent 50, newest first by latest activity. Each item links to the `/status/incidents/:id` permalink. Cached 5 min. |
| GET | `/status/incidents/:id` | Public incident permalink (HTML). Mirrors the `/api/v1/public/incidents` visibility gate — only renders when the incident's `visibility='public'` AND `public_title` is set. Returns 404 with the same shell otherwise (no information leak about whether the id exists). Linked from each card on `/status`. |
| GET, HEAD | `/email/averrow-mark-r3.png` | Hosted R3 logo for emails (`EMAIL_LOGO_URL`; facelift Phase 4). Re-serves the ops-built PNG (`/ops/email/averrow-mark-r3.png`, from the `ASSETS` binding) with `Cache-Control: public, max-age=31536000, immutable`, `Content-Type: image/png` and the asset's `ETag` / `Last-Modified`; conditional requests pass through (304). Exists because Gmail's image proxy needs a long immutable cache and the frozen `public/_headers` can't cover the ops path. No static asset may be shipped at `/email/…` (assets match before the Worker). 404 `no-store` if the file is missing. `handlers/emailAssets.ts`. |
| GET | `/ops`, `/ops/*` | — | Staff SPA (averrow-ops). Real files (hashed assets, `sw.js`, `manifest.json`) are served as-is; any other path returns `/ops/index.html` with `Cache-Control: no-cache, no-store, must-revalidate` so React Router can render it. Bare `/ops` 302s to `/ops/`. Mount path constant: `OPS_BASE` (`lib/app-paths.ts`). Moved from `/v2` on 2026-11-15 (hard cut). |
| ANY | `/v2`, `/v2/*` | — | **Retired.** Plain `404 Not found` (`Cache-Control: no-store`). No redirect and no service-worker stub: old `/v2` links, bookmarks and emails are dead by owner decision (2026-11-15). Registered ahead of the catch-all so the marketing/SPA fallbacks never answer. Static files are served before the Worker runs, so this relies on the build never producing `public/v2/` (gitignored; the ops build deletes it). |

## Public API v1

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/public/stats` | Platform statistics (disclosure register L4/L12/L20, G1). **Threat total:** `total_threats` (number) and `threats_detected` (formatted string, e.g. "1.3M+") are the SAME all-time `COUNT(*) FROM threats` (cachedCount `count.threats.total`) — one published total. Other numeric fields: `active_threats`, `brands_monitored` (active `monitored_brands` rows), `active_feeds` (feeds with healthy/degraded status), `threat_campaigns`, `countries`, `providers_mapped`, `threats_today` (threats bucketed since 00:00 UTC, from `threat_cube_status`), `threats_classified_today` (= `threats_today`), `threat_types[]`.  The `certificates_today` and `brands_tracked` aliases were removed with the legacy SPA (2026-11-15). Formatted strings: `agents_deployed`, `feeds_protecting`, `threats_detected`, `brands_monitored_label` (the brand **catalog** size incl. passive `tier='tracked'` — not monitored coverage), `uptime_label`. **Removed:** `detection_time_label` (hard-coded, unmeasured) and `latest_insight_summary` (internal agent text). **`proof`** (cached 1h; `lib/public-proof.ts`): `lookalikes_found_30d` (int — registered lookalikes DISCOVERED in the last 30d: `registered = 1` and `COALESCE(first_seen, baseline_established_at)` in the last 30d, excluding the pre-seeder legacy rows created before 2026-09-30; key name kept for compatibility), `new_registrations_30d` (int — CONFIRMED new lookalike registrations in the last 30d: `registration_evidence IN ('nrd','observed')` (migration 0282) and `first_seen` in the last 30d — `observed` = a 0→1 transition on an already-baselined row, `nrd` = dated by the registries' newly-registered list, claimed only when we had not already seen the domain registered before that date), `operations_tracked` (int — distinct `COALESCE(component_id, id)` over `infrastructure_clusters` with status `active`/`accelerating`/`pivot` and `last_seen` in 30d, i.e. a NEXUS component counts once), `monitored_brands` (int — `tier IN ('monitored','customer')`, `MONITORED_BRAND_PREDICATE_SQL`), `brands_in_catalog` (int — all `brands` rows), `generated_at` (ISO — when the block was computed). All five counts are `null` when the compute failed; a failure is negative-cached for 10 min. (A registration→live velocity share was considered and is NOT published — disclosure register G16.) **D1 outage:** `total_threats`, `threats_detected`, `feeds_protecting` and `brands_monitored_label` fall back to the last successfully computed values (KV, 30-day expiry), else `null` — never an invented number. TTLs: base 5 min, proof 1h, marketing strings 10 min. |
| POST | `/api/v1/public/assess` | Domain assessment (rate-limited by `CF-Connecting-IP` in KV only; the requester IP is not stored in `assessments` — PR-E, 2026-10). Response `{ assessment_id, domain, brand_name, trust_score, grade, assessment_text, spf_policy, dmarc_policy, assessed_at }` — email posture (SPF/DMARC/MX) only; no threat/provider/campaign counts, threat types, monitored status or spam-trap data (detection-oracle fix 2026-10-05). The threat-derived staff values stay on the `assessments` row **Turnstile** (`TURNSTILE_MODE`, action `scan`): token via `CF-Turnstile-Response` header or JSON `turnstileToken`; in `enforce` a missing/failed token → **403** `{success:false,error:"Verification failed"}` — see note under Public Endpoints. |
| POST | `/api/v1/public/leads` | Lead capture. Caller `trust_score`/`grade` are ignored; `assessment_id` is linked only if that row exists, else the latest assessment for `domain`, else a placeholder with no score **Turnstile** (`TURNSTILE_MODE`, action `lead`): token via `CF-Turnstile-Response` header or JSON `turnstileToken`; in `enforce` a missing/failed token → **403** `{success:false,error:"Verification failed"}` — see note under Public Endpoints. |
| POST | `/api/v1/public/monitor` | Monitor request. Response `{ domain, brand_name, monitoring, message }` — the same whether or not the brand already existed; no `brand_id`, no threat count **Turnstile** (`TURNSTILE_MODE`, action `monitor`): token via `CF-Turnstile-Response` header or JSON `turnstileToken`; in `enforce` a missing/failed token → **403** `{success:false,error:"Verification failed"}` — see note under Public Endpoints. |
| GET | `/api/v1/public/email-security/:domain` | Public email security check. Rate limit 30/hour per IP (429). Read-only: returns the live scan (KV-cached 1h) and never writes brand state or creates alerts — those come only from the staff scan routes. The `dmarc` object carries the RFC 9989 tags `sp`, `np`, `t`, `psd` (null when absent) and `testing` (`t=y` or legacy `pct` < 100, scored one enforcement level lower; an `np`/`sp=none` gap under an enforcing policy costs 5 points). Entries cached before 2026-11-14 lack the new keys. Since rubric 3 (migration 0332) the `spf` object also carries `lookup_count`, `void_lookups` (lower bounds when `walk_status` is `unknown`), `walk_status` (`complete`\|`unknown`\|`no_record`\|`not_walked`\|`root_error` — root lookup failed, SPF not checked; such a result is not cached\|`carried_legacy`) and `findings` (`[{code, names?, count?}]`) from the bounded SPF include-tree walk (≤ 25 DoH queries, ≤ 4 s per scan; `docs/EMAIL_SECURITY_ENGINE.md`); entries cached before it lack them. This public check never calls RDAP, so it never reports `include_target_unregistered` (rubric 4 confirms dangling includes on brand scans only) |
| GET | `/api/v1/public/platform-status` | Platform uptime rollup (no auth) — feeds Home banner + Phase 3 public status page. Same payload as `/api/admin/platform-status`. KV-cached 60s. Returns the `PlatformStatus` body directly (never the `{success,error}` envelope); on a compute failure it returns HTTP 200 with a `PlatformStatus`-shaped `overall:'outage'` fallback so consumers can always read a valid `overall`. |
| GET | `/api/v1/public/milestones/latest` | Most recently fired platform milestone (e.g. "1,000,000 threats ingested"). Drives the Home celebration banner. Public, polled every 5 min by clients. |
| GET | `/api/v1/public/incidents` | Public incidents feed for `/status`. Returns only rows with `visibility='public'` AND `public_title` set. Stripped to `id`, `title`, `details`, `status`, `severity`, `affected_components`, `started_at`, `resolved_at`, `updates[]`. Internal title/description never exposed. |

## Dashboard

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/dashboard/overview` | Staff | Dashboard overview stats |
| GET | `/api/dashboard/top-brands` | Staff | Top targeted brands. The only client was the legacy pre-React SPA (deleted 2026-11-15), so it is a removal candidate; not pre-warmed |
| GET | `/api/dashboard/providers` | Staff | Provider summary |
| GET | `/api/dashboard/brand-admin` | Staff | Brand-scoped admin dashboard |

## Observatory

Staff-only (`requireStaff` — analyst, sales, support, billing, auditor, admin, super_admin; `client` → 403, no token → 401). These routes were public until 2026-10: `/live` and `/arcs` carry targeted brand names and `/brand-arcs` accepted any `brand_id`, which exposed which customer brands were under attack. No public, marketing or tenant surface calls them; tenants use the org-scoped `/api/orgs/:orgId/*` routes. Navigator pre-warms the `observatory_*` KV keys by calling the handlers directly; those keys only ever back this staff audience. `source_feed` absent, empty (`source_feed=`) and `all` are equivalent — no filter, one `…:all` cache key; `feeds` = everything except `spam_trap`, `spam_trap` = spam trap only; **any other value → 400** `{success:false,error}` (no cache key, no query — no caller sends a raw feed id).

**Shared params** (canonicalised before the KV key is built, so a garbage value never mints its own key or widens a scan): `period` is allow-listed `24h` / `7d` / `30d` / `90d`, anything else (including the retired `all`) → `7d`; windows are snapped to the top of the UTC hour. `limit` is an integer clamped to `[1, max]`; missing / empty / non-numeric → the endpoint default. **Caching:** every endpoint is KV-cached (TTL below); Navigator's warms (`NAVIGATOR_WARM_TARGETS`) refresh-ahead the landing-page keys — they recompute a key once its remaining TTL drops below `min(30 min, TTL/2)`, via an in-process request marker (`lib/cache-refresh.ts`) that no HTTP caller can set; over the D1 read-budget soft-cap the warms only fill misses. **Severity** fields are ranked (`critical` > `high` > `medium` > `low` > `unknown`), never alphabetical.

**Cube filters** (`/nodes`, `/arcs`, `/stats`, `/timeline`; `parseObservatoryFilters` in `handlers/observatory.ts`) — all optional, applied to the threat cubes only (never raw `threats`), every value a bound param (≤15 binds):
- `severity` — comma list (or repeated param) of `critical`, `high`, `medium`, `low`. Trimmed, lowercased, deduped, sorted. Anything else (incl. `info`, `unknown`) → 400 `Invalid severity …`.
- `threat_type` — comma list (or repeated param) of the `threats.threat_type` CHECK values (migration 0013): `botnet`, `c2`, `credential_harvesting`, `impersonation`, `malicious_ip`, `malicious_ssl`, `malware_distribution`, `phishing`, `scanning`, `typosquatting`. Same canonicalisation; anything else → 400 `Invalid threat_type …`.
- `brand` — ONE brand id (`/^[A-Za-z0-9_-]{1,128}$/`, compared exactly — not lowercased). A malformed id → 400 `Invalid brand`; two `brand` params → 400 `brand takes a single brand id`. **`/nodes` rejects `brand` with 400** — `threat_cube_geo` has no brand column, and `threat_cube_arcs` (which does) holds one centroid per country group, not the 0.1° grid nodes are built from.
- Absent, empty and `all` are "no filter". A filtered request's cache key gains the suffix `:f:<severities|all>:<types|all>:<brand|all>`; an unfiltered request's key is unchanged (so Navigator's warm keys still serve it). Validation runs before any KV read or query, so a bad value never mints a key.
- `/arcs` never takes its raw-threats fallback when a filter (or `source_feed`) is set — an empty filtered result is `data: []`.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/observatory/nodes` | Staff | Geo hotspot clusters from `threat_cube_geo`, 0.1° cells ordered by `threat_count` DESC. Params: `period`, `source_feed`, `limit` (1–2000, default 2000; part of the cache key), `severity`, `threat_type` (cube filters above; `brand` → 400). Per cell: `lat`, `lng`, `threat_count`, `critical`/`high`/`medium`/`low`, `top_severity` (ranked), `country_code` (the cell's highest-count country; the `XX` unknown sentinel is never picked — an all-unknown cell returns `null`), `top_threat_type` (highest-count type); ties break alphabetically. One base GROUP BY (cell × country × type × severity) folded per cell in the Worker (`foldNodeCells`). TTL 30 min for `24h`/`7d`, 4 h for `30d`/`90d` (`observatoryTtl`; refresh-warmed) |
| GET | `/api/observatory/arcs` | Staff | Country-to-brand attack corridors from `threat_cube_arcs` (≤2500, per country × brand × threat type). Params: `period`, `source_feed`, `severity`, `threat_type`, `brand` (cube filters above). Per arc: `sourcePosition`, `targetPosition`, `target_precision` (`hq` = `brands.hq_lat/hq_lng` or an exact built-in HQ entry; `country` = centroid of `brands.hq_country`), `threat_type`, `severity` (ranked), `source_region`, `target_brand`, `target_brand_id` (`brands.id`, the value the `brand` filter takes; the console sets the brand filter from it instead of looking a name up), `brand_name`, `volume`, `first_seen`, `last_seen`. Arcs whose brand cannot be placed are dropped and counted in top-level `dropped_unknown_target`; arcs without a source centroid in `dropped_no_source` (never drawn at [0,0]). No random jitter. `_fallback: true` when the unfiltered cube window was empty and the bounded raw-threats fallback served it. TTL 2 h for `24h`/`7d`, 4 h for `30d`/`90d` (fallback 5 min for every period) |
| GET | `/api/observatory/live` | Staff | Most recent active geolocated threats, including malicious domain/URL and `target_brand` name. Params: `source_feed`, `limit` (1–50, default 20). TTL 60 s |
| GET | `/api/observatory/brand-arcs` | Staff | Arcs targeting one brand (≤40, per attacking country × threat type). Params: `brand_id` (required; 400 when missing or not `^[A-Za-z0-9_-]{1,128}$`, checked before any cache read or query; **404 when unknown**), `period`, `source_feed`. Per arc: `sourcePosition`, `targetPosition`, `target_precision`, `threat_type`, `severity`, `source_region`, `country_code`, `volume`, `first_seen`, `last_seen`; top-level `brand`, `target_precision` (`null` when the brand cannot be placed — `data` is then `[]`), `dropped_unknown_target`, `dropped_no_source`, `_fallback`. KV key `observatory_brand_arcs:<period>:<source>:<brand_id>` (staff-global; `brand_id` last and colon-free, so unambiguous). TTL 15 min (fallback 5 min) |
| GET | `/api/observatory/stats` | Staff | Observatory summary stats. Params: `period`, `source_feed`, `severity`, `threat_type`, `brand` (cube filters above; they apply to every tile except `active_campaigns`, which is never filtered; with `brand`, `threats_mapped` / `countries` read `threat_cube_arcs` and `threats_total` reads `threat_cube_brand` — the same active / active+geolocated populations restricted to the brand, so `brands_monitored` is 0 or 1). `threats_mapped` (geo cube: active + geolocated), `threats_total` (status cube: **active only, same `source_feed` filter** — the same population minus the geo requirement), `geo_coverage_pct` (mapped / total, 0–100, `null` when total is 0), `countries` (distinct, excluding the `XX` unknown sentinel), `active_campaigns`, `brands_monitored`, `period` (canonical). TTL 30 min for `24h`/`7d`, 4 h for `30d`/`90d` (refresh-warmed) |
| GET | `/api/observatory/heatmap` | Staff | Global threat heatmap from `threat_cube_geo` (active, geolocated threats), bucketed per 0.1° cell × severity × threat type, ordered by `weight` DESC. Params: `period`, `source_feed`, `limit` (1–10000, default 10000). Per point: `lat`, `lng`, `severity`, `threat_type`, `weight` (= threat count in the bucket). (0,0) excluded. TTL 30 min for `24h`/`7d`, 4 h for `30d`/`90d` (refresh-warmed, Phase A2 warms `7d`) |
| GET | `/api/observatory/operations` | Staff | Active NEXUS clusters feed. Params: `status` (absent / empty / `all` = no filter, one cache key; else `accelerating` / `pivot` / `active` / `dormant` / `disrupted`; anything else → 400), `limit` (1–10, default 5). Retired rows (`retired_reason` set) are excluded for every `status`. No current ops/tenant caller (the Observatory side panel reads `/api/v1/operations?status=active`); not pre-warmed. TTL 15 min |

### Observatory lenses (Phase B)

Same `requireStaff` gate as above; handlers in `handlers/observatoryLenses.ts`. Differences from the endpoints above: **envelope** `{ success: true, data, meta: { generated_at, period? } }` (`generated_at` = when the cached payload was computed); an **invalid `period` (or other enumerated param) → 400** instead of being canonicalised — absent or empty still means the default; `limit` is still clamped, never rejected. Cached via `cachedValue` under `cv:observatory_lens.<endpoint>:<every canonical param>`; 400 / 404 responses never write a key. Not pre-warmed by Navigator. JSON-array columns are parsed defensively (malformed → `[]`) and capped at 20 entries; countries are ISO-2 upper-case with the `XX` sentinel dropped (the client maps them to centroids); ASNs are `AS<digits>`. No request-time aggregate over `threats`.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/observatory/operations-geo` | Staff | NEXUS operations for the map. Params: `status` (`active` default \| `all`; else 400), `limit` (1–50, default 25), `include_shared` (`0` default \| `1`; else 400). **Population: stable-id clusters only** — `infrastructure_clusters` rows whose id starts `cluster_` (`cluster_cert_`/`cluster_ip_`/`cluster_subnet_`/`cluster_registrar_`/`cluster_asn_`/`cluster_dev_`/`cluster_actor_`), read as a PRIMARY KEY range (``id >= 'cluster_' AND id < 'cluster`'`` — backtick is `_` + 1), status and retired filters written `+c.status` / `+c.retired_reason` so no status/threat_count index is taken; ≤5,000 rows, no SQL sort). The ~70K pre-2026-09-11 random-UUID legacy copies are never returned, `status=all` included. NEXUS-retired rows (`retired_reason` `superseded` / `shared_infra`, migration 0303, `lib/cluster-status.ts`) are never returned either — retirement keeps `status`, so BOTH statuses add `+c.retired_reason IS NULL` (unary `+`, same PK-range reason) — and `include_shared=1` does not bring them back: they are retained for audit/reversibility, not as low-evidence operations (inspect them via `/api/internal/nexus/cluster-retirement`). Each row is classified (`classifyOperation`, `handlers/observatoryLenses.ts`): `evidence_tier` `cert` (serial/SAN) → `ip` → `subnet` → `registrar` → `asn` → `residue` (cert/per-IP clusters with < 10 threats, and `app_store`/`dark_web`/`other` kinds); `shared_infra` = `asn` kind whose `asns[0]` is in `SHARED_INFRA_ASNS` (`lib/shared-infra-asns.ts`, e.g. Cloudflare/AWS/Google/Akamai; `AS13335 Cloudflare, Inc.` form normalised by `asnKey`, the same normaliser NEXUS uses); `hub` = `per_ip` with brand fan-out > 150 (`DEFAULT_HUB_FANOUT_THRESHOLD`); `ip_reputation` = `asn` kind whose `attack_types[0]` is `scanning`/`malicious_ip`. These flags are a request-time backstop for rows NEXUS has not re-evaluated yet: NEXUS retires the same populations (`retired_reason='shared_infra'`). By default rows with any of the three flags are excluded; the rest are ranked by evidence tier, then `threat_count` DESC, then `id`, and `limit` is applied AFTER filtering. `include_shared=1` returns that same top-`limit` PLUS the excluded rows (up to 50, `OPERATIONS_GEO_SHARED_CAP`, ranked by `threat_count` DESC then `id`) appended after it, identifiable by their own `shared_infra`/`hub`/`ip_reputation` flags, so the toggle only ever adds rows. `data.operations[]`: `id`, `name`, `component_id`, `kind` (cluster kind from `lib/cluster-components.ts`: `cert_serial`/`cert_san`/`per_ip`/`subnet`/`registrar`/`asn`/`app_store`/`dark_web`/`other`), `evidence_tier`, `brand_fanout` (length of `brand_ids`, 0 when unreadable), `shared_infra`, `hub`, `ip_reputation` (booleans), `status`, `confidence_score`, `threat_count`, `actor` (`{id,name}` via `threat_actors`, or `null`), `countries[]`, `asns[]`, `last_seen`, `last_movement_pivot_at`. `meta`: `generated_at`, `include_shared` (boolean), `excluded` `{shared_asn, hub_ip, ip_reputation}` (every excluded row in the scanned population counted once, first match in that order; identical with or without `include_shared`), `shared_returned` (how many excluded rows this response carries: 0 without `include_shared`, else `min(total excluded, 50)`), `scanned` (stable rows read for the status), `truncated` (`scanned` hit the 5,000-row safety cap). `data.components[]`: the returned operations grouped by `component_id` (members that are legacy rows are simply absent) — `component_id`, `operation_ids[]`, `countries[]` (union, ≤20), `edges[]` `{a,b,kind,shared_asns[]}`. Edges are a **star from the component's hub** (its representative bridge cluster when returned, else the first bridge-kind member, else the first member) — the component layer stores only the label, not the union-find edges; `kind` is the hub's bridge kind (`cert_serial`/`cert_san`/`per_ip`) when the hub is a bridge cluster, else the representative's — a `cluster_cert_` representative outside the returned set is resolved by one PK lookup of its `agent_notes.cluster_type` (serial vs SAN), and `kind` is `null` when it can't be resolved (never a guessed `cert_serial`); `shared_asns` the ASN intersection of the two endpoints. Cache key `cv:observatory_lens.operations_geo.v4:<status>:<limit>:s<0\|1>` (`.v4` retires `status=all` entries that still carried retired rows; `.v3` added the appended shared rows). TTL 15 min |
| GET | `/api/observatory/movements` | Staff | Infrastructure migration trails from `agent_events` `pivot_detected` rows in the snapped window, newest first (index `idx_agent_events_type_created`, migration 0298). Params: `period` (24h/7d/30d/90d, default 7d; else 400), `limit` (1–100, default 50). Per item: `id`, `kind` (`infra_movement` \| `dormancy`), `cluster_id`, `cluster_name` (payload, else `infrastructure_clusters`), `at` (event `created_at`), `from`/`to` `{asns[], countries[]}`, `counts` `{new_asns,new_ips,new_serials}` (0 for dormancy), `payload_v`. payload_v 2: infra_movement `from` = `prev_asn_list`, `to` = `new_asn_list`; dormancy `from` = `[prev_asn ?? asn]`, `to` = `[]` — for every payload version (v1 dormancy carries `asn`). payload_v 1 infra_movement rows: `from`/`to` empty. Countries resolved via `hosting_providers.asn` (IN lookups chunked ≤99 binds); an unmapped ASN contributes no country. TTL 15 min |
| GET | `/api/observatory/providers-geo` | Staff | Hosting providers by `active_threat_count` DESC (pre-computed columns only, index `idx_providers_active_threats`). Params: `limit` (1–200, default 100), `bulletproof` (`0` default = all, `1` = `is_bulletproof` only; else 400). Per item: `id`, `name`, `asn`, `country`, `active_threat_count`, `total_threat_count`, `trend_7d`, `trend_30d` (new-threat counts), `is_bulletproof` (bool), `reputation_score`, `takedown` — `{share, median_hours, n}` from `takedown_outcome_daily` (`dim='provider'`, last 90 UTC days), matched on `hosting_providers.id` = rollup key (the source threat's `hosting_provider_id`; never the free-text `takedown_requests.provider_name`); `null` when the provider has no submitted takedown in the window. `share`/`median_hours` as in `/takedowns-geo`, `n` = submitted. **`takedown` requires `manage_takedowns`** (super_admin, admin, analyst — same gate as `/takedowns-geo` and `/api/admin/takedowns/metrics`): every other staff role (sales, support, billing, auditor) gets `takedown: null` on every row. The provider list and the takedown rollup are cached under separate keys (`cv:observatory_lens.providers_geo_base:<limit>:bp<0\|1>` — no takedown field — and `cv:observatory_lens.providers_geo_takedown:90d`, read only for flag holders), merged per response. TTL 15 min |
| GET | `/api/observatory/overindex` | Staff | Our per-country threat share vs Cloudflare Radar's L7 attack-origin share. Params: `period` (`7d` default \| `30d`; `24h`/`90d`/other → 400). Per item: `country_code`, `our_count` (`threat_cube_geo` SUM over the snapped window via the `idx_cube_geo_hour` range — active, geolocated; `XX` excluded), `our_share` (fraction 0–1 of our non-`XX` total), `radar_share` (fraction 0–1 from the latest `radar_country_snapshots` `attack_origin` snapshot; `null` when the country is outside Radar's top list), `ratio` (`our_share / radar_share` when `radar_share > 0`, else `null`). Rows = every country we see ∪ every Radar country, `our_count` DESC. `meta.radar_snapshot_date` (`null` before the first Radar pull). TTL 30 min |
| GET | `/api/observatory/campaigns-geo` | Staff | Curated `geopolitical_campaigns` (≤200, `start_date` DESC). Per item: `id`, `name`, `slug`, `status`, `conflict`, `adversary_countries[]`, `target_countries[]`, `threat_actors[]`, `start_date`, `curated: true`. **`slug` = the row `id`**: the production table has no `slug` column (it predates the tracked migrations), and `/api/campaigns/geo/:slug` resolves by `id`. TTL 1 h |
| GET | `/api/observatory/timeline` | Staff | Severity time series. Params: `period` (default 7d; else 400), `source_feed` (Phase A canonicalisation), `country` (optional ISO-2, case-insensitive, with a known centroid in `lib/country-centroids.ts`; an unknown code or the `XX` sentinel → 400). `data` = `{ bucket, points[] }`, `points[]` = `{t (ISO 8601 bucket start), total, critical, high, medium, low}` — 24h → 24 × `1h`, 7d → 168 × `1h`, 30d → 120 × `6h`, 90d → 90 × `1d`. Buckets are aligned to UTC boundaries and the last bucket holds the current hour; missing buckets are zero-filled; `total` includes `unknown` severity. Without `country`: `threat_cube_status` `status='active'`; with `country`: `threat_cube_geo` (active + geolocated). With `brand`: `threat_cube_brand` without `country`, `threat_cube_arcs` with it. Cube filters `severity` / `threat_type` / `brand` (above) apply. **`data.trend`** (prior-period delta, used by the country drill drawer via `?country=XX&period=…`): `{ current, prior, delta_pct, current_start, prior_start }` — `current` = Σ `points[].total` over the window, `prior` = the same total over the immediately preceding equal-length window (`prior_start` → `current_start`), `delta_pct` = `(current − prior) / prior × 100` rounded to 1 decimal, **`null` when `prior` is 0**; same cube and filters as the series. The series read covers the current window only; `prior` is a separate `SUM` over `[prior_start, current_start)` with the same filters, cached in KV per prior window for one bucket width (1h for 24h/7d, 6h for 30d, 1d for 90d; key `cc:count.observatory_lens.timeline:<…response key…>.prior:<prior_start hour>`), so a response-cache miss within a bucket reads only the current window. Those hours change only when cube_healer rewrites them, so `prior` lags by at most one bucket. Cubes hold threats that are active now, bucketed by creation hour, so an older window has lost threats retired since, and the current window includes the partial current hour. `meta.source_feed`, `meta.country`. Optional `velocity` (`very_fast` \| `fast` \| `all`; else 400; empty = absent): the series comes from `threat_cube_velocity` instead (active threats whose weaponization flag is fast; `country` still applies) — each point adds `very_fast`, `fast`, and the severity fields stay in the shape as `0` (the cube has no severity dimension); the cube has no source dimension, so `velocity` + a `source_feed` other than `all` → 400, and `velocity` + any cube filter → 400; `data.trend` is present (fast-weaponized totals); `meta.velocity`. TTL 5 min (24h) / 15 min |
| GET | `/api/observatory/takedowns-geo` | Staff + `manage_takedowns` (super_admin, admin, analyst; sales/support/billing/auditor → 403) | Takedown outcomes by location. Params: `period` (`30d` default \| `90d`; else 400 — whole UTC days, today + previous N−1), `by` (`country` default \| `provider`; else 400). Source: `takedown_outcome_daily` (rebuilt daily by `cube_healer` at the UTC hour-0 tick from `takedown_requests`; cohort = `submitted_at` day; key from the source threat when `source_type='threat'`, else `unknown`). Rows (≤200, `submitted` DESC, `key`): `{key, label, country, lat, lng, submitted, taken_down, refused, expired, pending, share, median_hours}` — `key` ISO-2 \| `hosting_providers.id` \| `unknown`; `label` country code \| provider name (falls back to the id) \| `Unknown`; `country` the key (by=country) or the provider's country; `lat`/`lng` that country's centroid or `null`; `share` = `taken_down / (taken_down + refused + expired)` (success share, `null` when nothing resolved — volume share is `submitted / Σsubmitted`, client-side); `median_hours` = submit→taken-down median, taken_down-weighted median of the daily medians (approximate across days). `refused` counts only provider refusals (`resolution='refused'`); withdrawn / dispatch-failed rows count in `submitted` only. `meta.by`, `meta.window_start_day`. TTL 1 h |
| GET | `/api/observatory/velocity-nodes` | Staff | Fast-weaponization map nodes. Params: `period` (24h \| 7d default \| 30d \| 90d; else 400), `flag` (`very_fast` \| `fast` \| `all` default; else 400). Source: `threat_cube_velocity` over the Phase A snapped window. One node per country at its centroid, same shape as `/nodes` — `{lat, lng, threat_count, top_severity: null, critical: 0, high: 0, medium: 0, low: 0, country_code, top_threat_type: null}` (the cube has no severity / type dimension) plus `very_fast`, `fast`, `precision: 'country'`; `threat_count` DESC, `country_code`. `XX` / unknown-centroid counts are dropped and reported in `meta.dropped_no_centroid`; `meta.flag`. Velocity is metadata only (never gates triage). TTL 15 min |
| GET | `/api/observatory/actors` | Staff | Threat actors. Without `actor_id`: list (≤500) `[{id, name, cluster_count, infra_count}]`, `cluster_count` DESC. With `actor_id` (400 unless it matches `^[A-Za-z0-9_.:-]{1,128}$`, **404 when unknown**, never cached; detail cache key `cv:observatory_lens.actors:detail:<id>`, separate from the list key `actors:list`): `{ actor: {id, name, aliases[], affiliation, country_code, capability, attribution_confidence, status, description, first_seen, last_seen}, infrastructure: [{asn, country_code, hosting_provider, confidence, last_observed}] (≤200, newest first), clusters: [{id, countries[], asns[], confidence_score}] (≤100, by threat_count), attributions: {by_confidence, by_source} }` (counts from `threat_attributions` for the actor). TTL 15 min |

### Observatory event rail

Same `requireStaff` gate; handler `handlers/observatoryEvents.ts`. Feeds the Intel Feed redesign's headline bar + event rail: a typed, newest-first list of things that happened, each a plain sentence that leads with who is affected. Platform-health telemetry (agent run summaries, `agent_activity_log`, feed pulls) is never a source.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/observatory/events` | Staff (the `takedown` kind additionally needs `manage_takedowns` — dropped, not 403, for sales/support/billing/auditor) | **Params:** `period` (`1h` default \| `24h` \| `7d`; else 400), `kinds` (optional comma list of `critical`, `operation`, `fast`, `lookalike`, `takedown`, `actor`, `spike`; order and duplicates ignored; an unknown kind or an all-empty list → 400; absent/empty = every kind), `limit` (1–100, default 40, clamped). 400s mint no cache key and run no query. **Window:** `[top of the current UTC hour − N h, now]` (so `1h` = current partial hour + the previous full hour), shared by every source. **Response:** `{ success: true, data: Event[], counts_by_kind: {<kind>: number}, meta: { generated_at, period, window_start (ISO), kinds (served), limit, omitted_kinds, capped_kinds, failed_kinds } }`. `Event` = `{ id, kind, severity ('critical'\|'high'\|'medium'\|'low'\|'info'), title, entity: {type ('brand'\|'operation'\|'domain'\|'country'\|'actor'\|'provider'), id \| null, name}, place: {country_code, country_name, lat, lng} (all nullable), count (>1 when grouped), occurred_at (ISO 8601 UTC), source (producing agent: 'sentinel' \| 'nexus' \| 'lookalike_scanner' \| 'sparrow' \| 'attributor' \| 'manual' \| 'cloudflare_radar'), target: {lens, select?} }`. `id` is stable and unique: `<kind>:<source pk>` for a single record, `<kind>:brand:<brand id>` for a brand burst, `operation:<cluster id>:<infra_movement\|dormancy>`, `actor:<cluster id>:<actor id>`, `spike:<CC>`. `target.lens` is an Observatory lens id; `target.select` an `ObservatoryV3` `sel` value (`country:CC`, `move:<agent_events id>`, `provider:<hosting_providers id>`, `actor:<threat_actors id>`). Titles are ≤ 90 chars, cut only at a word boundary (with `…`), name countries in full (Intl region names, `lib/country-name.ts`) and never carry a cluster id or agent code. `counts_by_kind` = records per served kind in the window, before `limit` (a kind whose source read hit its row cap is listed in `meta.capped_kinds` and its count is a lower bound; a source that threw is in `meta.failed_kinds` with no count — the rest still render). **Sources:** `critical` — `threat_cube_brand` severity `critical` on `tier IN ('monitored','customer')` brands, one item per brand (`"Acme Bank targeted by 12 new phishing pages · mostly Netherlands"`), country split + point + newest `last_seen` from `threat_cube_arcs` (top-100 brands only; the capped cube read is ordered latest-hour first); `operation` — `agent_events` `pivot_detected` (both kinds) on LIVE clusters (`retired_reason IS NULL`; retired/missing clusters dropped), bursts per cluster grouped (`"Operation AS4837 · malware distribution moved to 6 new IPs"`, dormancy `"… went quiet · activity down over 80%"`), place = top of `country_counts`; `fast` — active `weaponization_flag='very_fast'` threats CREATED in the window (no stamp timestamp exists; `INDEXED BY idx_threats_velocity_fast_created`), `"northwind-login.co went live 3 hours after registration"`, ≥2 on one brand grouped; `lookalike` — `lookalike_domains` with `first_seen` (the confirmed registration date, `registration_evidence` `nrd`\|`observed`) in the window and `status != 'benign'` — NRD-dated rows carry the registry date, so they show on `24h`/`7d` (`"Fabrikam has a new lookalike registered: fabrikarn.com"`); `takedown` — `takedown_requests` `status='taken_down'` with `resolved_at` in the window (`INDEXED BY idx_takedown_taken_down_resolved`, migration 0307), hours from `submitted_at` (else `requested_at`/`created_at`), place/provider from the source threat (`"contoso-pay.net taken down after 11 hours"`); `actor` — first `threat_attributions` row (`occurred_at` = that first link's time) of a (cluster, actor) pair written by the cluster-level paths (`source` `nexus` = OTX inheritance, `manual` = admin attribute) in the window, cluster still live and still carrying that actor (`"Operation Invoice kit linked to TA4903"`); `spike` — `computeOverindex` (the `/overindex` logic): countries with `ratio ≥ 3` and `≥ 20` of our threats in the window (`"Netherlands at 4.2× its usual share of attack traffic"`), `1h`/`24h` from `threat_cube_geo` over the window, `7d` reuses the `/overindex?period=7d` lens and its cache; `occurred_at` = top of the current hour. **Caching:** `cachedValue`, TTL by period (`1h` 600 s — matches the Navigator warm interval so the warm serves first paints; `24h` 300 s; `7d` 900 s), key `cv:observatory_events.<period>:<all\|canonical kinds>:<any\|g-<permitted gated kinds>\|g-none>`. There is no `limit` in the key: every entry holds the top 100 items and each request is sliced to its own `limit` (`meta.limit` echoes it; `counts_by_kind` stays pre-limit). The role segment lists the permission-gated kinds (today `takedown`, `manage_takedowns`) the caller may read, and varies only when a gated kind was requested. A response with any failed source is cached for 15 s, not the full TTL. Navigator pre-warms `period=1h&limit=40` (Phase A) as a `manage_takedowns` holder (`g-takedown` key). |

## Search

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/search` | Staff | Unified type-ahead search across five groups — brands, threat_actors, hosting_providers, campaigns, and app_store (global scope — not org-filtered). `?q=` (min 2 chars; shorter returns empty groups), `?limit=` (default 8; hard-capped at 5 per group). Every match is a prefix lookup (`name`/`canonical_domain LIKE 'q%'`, backed by the additive name indexes from migration 0236) — never a leading wildcard, never scans the 691K-row `threats` table; brand counts come from the pre-computed `brands.threat_count` column. Returns `{ success: true, data: { brands, threat_actors, providers, campaigns, app_store } }`, each item shaped `{ type, id, label, sublabel }`. The `app_store` group (Tier-2, migration 0237) prefix-matches `app_store_listings.app_name` (a NOT NULL app title, backed by the NOCASE `idx_app_store_listings_app_name` index); `type='app_store'`, `label`=app name, `sublabel`=developer name (falls back to store), `id`=the **owning brand_id** (reserved for a future brand-apps deep-link) — there's no per-listing detail view and BrandDetail has no `apps` tab yet, so a palette hit currently routes to the `/apps` overview. The Tier-2 no-page entities `dark_web` (no clean prefix title — only opaque source identifiers / a JSON matched-terms blob) and `trademark` (brand-organized surface, no stable mark-text column) are intentionally excluded, as are `alerts` (events, not named entities). Whole grouped result cached ~90s in KV. Supersedes `/api/admin/brands/search` for palette/type-ahead use (see note below). |

## Brands

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/brands` | Staff | List all brands |
| GET | `/api/brands/top-targeted` | Staff | Top targeted brands (with trends) |
| GET | `/api/brands/monitored` | Staff | Monitored brands |
| GET | `/api/brands/stats` | Staff | Brand aggregate statistics. KV `brand_stats`, 1h TTL with refresh-ahead: Navigator's sequential 30-min Phase D warm (:25/:55, 20s phase budget + per-call timeout) recomputes it on every tick (live data ≤ ~30 min old). |
| GET | `/api/brands/movers` | Staff | 7-day movers (rising / falling by active threat delta). Cached via cachedValue `staleWhileRevalidate` (`cv:brand_movers:v5`): a live request serves an entry ≤5 min old as-is, an older one (≤1h) at once while the refill-lock holder refreshes it in the background; warmed by Navigator's sequential Phase D. |
| GET | `/api/brands/aggregate/composition` | Staff | Catalog composition aggregate (cachedValue, 2h TTL — data moves ~daily — refreshed ahead by Navigator's sequential Phase D every ~90 min; its 4 reads run one at a time) |
| GET | `/api/brands/aggregate/email-security` | Staff | Email-security posture aggregate across the catalog (derived from the shared 1h email-posture rollup; refreshed ahead by Navigator's sequential Phase D) |
| GET | `/api/brands/aggregate/posture` | Staff | Brand posture aggregate (cachedValue, 2h TTL — snapshots are written once a day — refreshed ahead by Navigator's sequential Phase D every ~90 min; its reads run one at a time) |
| GET | `/api/brands/aggregate/pressure` | Staff | Threat-pressure aggregate (cachedValue, 1h TTL, refreshed ahead by Navigator's sequential Phase D — ≤ ~30 min old; its reads run one at a time) |
| POST | `/api/brands/monitor` | Admin | Add brand to monitoring |
| DELETE | `/api/brands/monitor/:id` | Admin | Remove brand from monitoring |
| GET | `/api/brands/:id` | Staff | Get brand detail |
| GET | `/api/brands/:id/domains` | Staff | Domains associated with the brand |
| GET | `/api/brands/:id/firmographics` | Staff | Brand firmographic data (SEC/Wikidata enrichment) |
| GET | `/api/brands/:id/score-history` | Staff | Brand score snapshots over time (`brand_score_snapshots`) |
| GET | `/api/brands/:id/threats` | Staff | Brand's active threats |
| GET | `/api/brands/:id/threats/locations` | Staff | Threat geo locations |
| GET | `/api/brands/:id/threats/timeline` | Staff | Threat timeline |
| GET | `/api/brands/:id/providers` | Staff | Hosting providers for brand threats |
| GET | `/api/brands/:id/campaigns` | Staff | Campaigns targeting brand |
| GET | `/api/brands/:id/analysis` | Staff | Get AI brand analysis |
| POST | `/api/brands/:id/analysis` | Staff | Trigger AI brand analysis |
| POST | `/api/brands/:id/deep-scan` | Staff | Trigger deep scan |
| GET | `/api/brands/:id/report` | Staff | Generate brand report |
| POST | `/api/brands/:id/clean-false-positives` | Staff | Clean false positives |
| GET | `/api/brands/:id/safe-domains` | Staff | List safe/owned domains |
| POST | `/api/brands/:id/safe-domains` | `manage_takedowns` (super_admin, admin, analyst) | Add safe domain (`source='manual'`). A `manual`/`csv_upload` row is TRUSTED platform-wide by the lookalike official-domain rule (auto-dismisses lookalike alerts, parks the row benign, no takedown), so writes are a takedown-suppression decision. 404 for a nonexistent brand. Writes `audit_log` `safe_domain_add` (actor, brand_id, domain, source). sales/support/billing/auditor/client → 403. |
| POST | `/api/brands/:id/safe-domains/bulk` | `manage_takedowns` (super_admin, admin, analyst) | Bulk add safe domains (`source='csv_upload'`). A `manual`/`csv_upload` row is TRUSTED platform-wide by the lookalike official-domain rule (auto-dismisses lookalike alerts, parks the row benign, no takedown), so writes are a takedown-suppression decision. 404 for a nonexistent brand. Writes `audit_log` `safe_domain_bulk_add` (actor, brand_id, source, added count, up to 200 domains). sales/support/billing/auditor/client → 403. |
| DELETE | `/api/brands/:id/safe-domains/:domainId` | `manage_takedowns` (super_admin, admin, analyst) | Remove safe domain. 404 for a nonexistent brand. Writes `audit_log` `safe_domain_delete` (actor, brand_id, domain, source) when a row was removed. sales/support/billing/auditor/client → 403. |
| GET | `/api/brands/:id/social-config` | Staff | Get brand social-monitoring config |
| PATCH | `/api/brands/:id/social-config` | Staff | Update brand social-monitoring config |
| GET | `/api/brands/:id/social-profiles` | Staff | List discovered social profiles for the brand |
| PATCH | `/api/brands/:id/social-profiles/:profileId` | Staff | Classify / update a discovered social profile |
| POST | `/api/brands/:id/discover-social` | Staff | Trigger social-link discovery for the brand |
| POST | `/api/brands/:id/social-profiles/:profileId/assess` | Staff | Re-assess a social profile with the social AI assessor. Only a real AI assessment is written (`data.ai_applied: true`, `data.assessment`). A person's classification (`classified_by` holding a user id) is never overwritten (classification, confidence and reason are kept; the `ai_*` fields, signals and severity are written). When no AI assessment is available (`AI_MODE=rules_only` skip, failed call, invalid reply) nothing is written, the rule-based classification/score/signals stand, and the response is **409** `{ success: false, error: "No assessment available", reason: "ai_skipped" \| "ai_error" \| "ai_invalid" }` (G26). Both paths write an `audit_log` row (`social_profile_ai_reassess`, `details.ai_applied`; outcome `failure` on the 409). 503 when the assessor returned nothing at all. |
| POST | `/api/brands/:id/compute-score` | Staff | Recompute brand threat score |

## Brand Profiles (RETIRED 2026-05-07)

> The `/api/brand-profiles*` endpoints were retired on 2026-05-07. All seven
> paths (POST/GET `/api/brand-profiles`, GET/PATCH/DELETE `/api/brand-profiles/:id`,
> POST/GET `/api/brand-profiles/:id/handles`) remain registered as tombstones that
> return `410 Gone` with a pointer to `/api/orgs/:orgId/brands`.
> See `docs/v3/BRAND_PROFILES_DEPRECATION.md`.

## Social Monitoring

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/social/monitor` | Staff | Social monitoring overview (all brands) |
| GET | `/api/social/monitor/:brandId` | Staff | Brand-specific monitoring results |
| GET | `/api/social/alerts` | Staff | Active impersonation alerts |
| POST | `/api/social/scan/:brandId` | Staff | Trigger immediate social scan |

## Threats

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/threats` | Staff | List threats (filterable). `q` matches indicator (domain/url/ip/ioc, LIKE) **or** exact threat `id` — lets pivots deep-link a specific threat via `?q=<id>`. Page cached 5 min in KV (`threats_list:` key over every param). `total`: unfiltered = the shared `count.threats.total` counter (6h, approximate); filtered = an exact `COUNT(*)` cached 5 min per slice (`cachedCount` key `count.threats.list:<filters>:<scope>`), shared across pages and sorts. |
| GET | `/api/threats/recent` | Staff | Recent threats |
| GET | `/api/threats/correlations` | Staff | Threat correlations |
| GET | `/api/threats/heatmap` | Staff | Paginated, KV-cached threat heatmap data |
| GET | `/api/threats/aggregate` | Staff | Slice-aware catalog aggregate for the Threats Intel surface. Honors the same filters as the list endpoint; org-scope-gated so tenants get their own slice. Unfiltered + unscoped slice (cached 3h, single-flight): its headline counts and severity / type / status / top-country mixes come from one shared base scan of `threats` cached 8h in KV (`threats.aggregate_base.v1`, refreshed every 6h by cube_healer; with the 3h slice cache on top they can lag the live table by up to ~10h, longer only while refills keep failing) and `new_24h` from `threat_cube_status` (hour-snapped, covers ≤ 25h); no per-request whole-table GROUP BY. Fail-soft per section: a failed read returns that section empty/zero and lists it in `degraded_sections: string[]` (empty when healthy), but a degraded refill never replaces a complete cached result: while any complete copy is still in KV (fresh or expired; entries live 2× the slice TTL, i.e. up to 1h filtered / 6h unfiltered) that copy is returned and re-stamped fresh for 60s, so the next refill backs off instead of re-running every read during a D1 overload (its KV expiry stays 2× TTL after it was first computed). Only with no complete copy (cold key) is the degraded result cached, for ~60s. A filtered slice can therefore serve numbers up to 2× its TTL old while its refills keep degrading. Section error messages go to the Worker log (`threat_aggregate_sections_degraded`), never the response; 500 only when every section fails |
| GET | `/api/threats/inflow` | Staff | Stacked-area inflow series for the Threats page. Reads `threat_cube_status` (no raw threat COUNTs). Accepts `?window=24h\|7d` (anything else → 24h). Cached via cachedValue `staleWhileRevalidate` (`cv:threat_inflow:v3:<window>`): live requests serve an entry ≤5 min old as-is, an older one (≤20 min) at once while the refill-lock holder refreshes it in the background; both windows are warmed by Navigator Phase B. |
| GET | `/api/threats/:id` | Staff | Get threat detail. Also `infoblox_reference`: `null` unless the threat's domain (from `malicious_domain`, else the `malicious_url` host; exact, or a parent domain not under shared hosting) or `ip_address` is on a live Infoblox Threat Intel list (`infoblox_reference`, migration 0336), else `{ label_note, credit, licence_url, matches[] }` with each match `{ indicator, indicator_type, match: 'exact' \| 'parent_domain', infoblox_label, label_kind: 'actor' \| 'campaign', classification, detected_date, source_file, publication_url, updated_at }` (≤ 20). `infoblox_label` is Infoblox's published name, NOT an Averrow attribution; show `credit` with it (CC BY 4.0). Staff-only context: never shown to customers, never used by triage, scoring or attribution; best-effort, `null` on read error |
| PATCH | `/api/threats/:id` | Admin | Update threat status |
| POST | `/api/threats/enrich-geo` | Admin | Enrich threats with geo data |
| POST | `/api/threats/enrich-all` | Admin | Full enrichment run |

## Feeds

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/feeds` | User | List threat feeds |
| GET | `/api/feeds/stats` | User | Feed statistics |
| GET | `/api/feeds/jobs` | User | Recent feed jobs |
| GET | `/api/feeds/quota` | User | API quota status |
| GET | `/api/feeds/:id` | User | Get feed detail |
| PATCH | `/api/feeds/:id` | Admin | Update feed config |
| POST | `/api/feeds/:id/trigger` | Admin | Trigger single feed |
| POST | `/api/feeds/:id/reset` | Admin | Reset feed state |
| POST | `/api/feeds/:id/unpause` | Admin | Clear auto-pause: enabled=1, paused_reason=NULL, consecutive_failures=0, health_status='healthy' |
| POST | `/api/feeds/:id/pause` | Admin | Manually pause a feed |
| POST | `/api/feeds` | — | Stub — always returns `501` ("Feed creation via API deferred to v2 admin module") |
| DELETE | `/api/feeds/:id` | — | Stub — always returns `501` ("Feed deletion via API deferred to v2 admin module") |
| POST | `/api/feeds/trigger-all` | Admin | Trigger all feeds |
| POST | `/api/feeds/trigger-tier/:tier` | Admin | Trigger feeds by tier |
| GET | `/api/feeds/overview` | Staff | Aggregated feed-health overview (tier summary, last-run freshness). Each row carries `feed_type` (`ingest` \| `enrichment` \| `social`, `feed_configs.feed_type`, migration 0051) so the ops Agents Network view can place a feed by role. KV cache `feeds_overview:v2` (300s), busted by every feed mutation. |
| GET | `/api/feeds/aggregate-stats` | User | Aggregate statistics across all feeds |
| GET | `/api/feeds/:id/history` | User | Per-feed run / pull history |

## AI Agents

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/agents` | Staff | List all agents (one row per registered AgentModule). Navigator appears exactly once: its row folds the legacy `fast_tick` agent_id history into `navigator`. Each row carries `lifecycle` (`active` \| `paused` \| `shadow` \| `retired`) = the module's `AgentModule.status` (descriptive, not a dispatch gate; default `active`). KV cache `agents_list:v5` (900s), busted by toggle / reset-circuit / threshold. |
| GET | `/api/agents/timeline?window=1h\|24h` | Staff | Individual runs for the ops Agents Network view's run tape. `window` is `1h` (the default when omitted) or `24h`; any other value → 400 `window must be 1h or 24h`. Response `data`: `window` (echoes the value), `generated_at`, `window_start` (= now − 1h / 24h), `window_end` (= `generated_at`; all ISO UTC `Z`); `runs[]` `{ id, agent_id, source: 'agent_runs'\|'workflow', started_at, completed_at\|null, status: 'success'\|'partial'\|'failed'\|'running', open, clipped_start, duration_ms\|null, records_processed, error (≤200 chars)\|null }`; `pulls[]` `{ id, feed_name, started_at, completed_at, status, open, clipped_start, records_ingested, records_rejected, duration_ms, error }`; `events[]` `{ id, event_type: 'pivot_detected', source_agent, target_agent, created_at, status }`; `truncated { runs, pulls, events }`. A row is included when `[started_at, completed_at ?? now]` overlaps the window; `partial`/`running` with no `completed_at` is `status:'running', open:true`; `clipped_start` = started before `window_start`. Legacy `fast_tick` rows read as `navigator`. Sources: `agent_runs` (started since window_start − 30 min via `idx_agent_runs_started`, plus open runs started in the last 6h (1h) / 30h (24h) via `idx_agent_runs_open`), `feed_pull_history` (started since window_start − 15 min, `idx_feed_pulls_started`), NEXUS workflow lifecycle rows from `agent_activity_log` (since window_start − 4h, `idx_activity_agent`) folded into `source:'workflow'` runs with id `wf:<instance_id>` (records = clusters written; unclosed ≥3h → failed "no completion event"), and `agent_events` `pivot_detected` (`idx_agent_events_type_created`). Bounds — 1h: ≤60 runs per agent, ≤400 total, ≤300 pulls, ≤50 events; 24h: ≤400 runs per agent, ≤6000 total, ≤4000 pulls, ≤300 events (newest kept; each list oldest-first); a dropped row sets its `truncated` flag. At 24h `error` is returned only on `failed` / `partial` rows (null otherwise) to keep the payload small. Cached via `cachedValue`, stale-while-revalidate: `agents_timeline:v1:1h` (60s TTL, 30s fresh) and `agents_timeline:v1:24h` (300s TTL, 120s fresh); not Navigator-warmed. |
| GET | `/api/agents/stats` | User | Agent statistics |
| GET | `/api/agents/runs` | User | Recent agent runs |
| GET | `/api/agents/outputs` | User | Recent agent outputs |
| GET | `/api/agents/approvals` | User | Pending approvals |
| GET | `/api/agents/:name` | User | Get agent detail |
| GET | `/api/agents/:name/outputs` | User | Agent-specific outputs |
| GET | `/api/agents/:name/health` | User | Agent health status |
| POST | `/api/agents/trigger-all` | Admin | Trigger all agents |
| POST | `/api/agents/:name/trigger` | Admin | Trigger specific agent |
| POST | `/api/agents/approvals/:id/resolve` | Admin | Resolve approval |
| GET | `/api/admin/agents/api-usage` | Admin | AI API usage stats |
| GET | `/api/admin/agents/config` | Admin | Agent configuration |
| GET | `/api/admin/agents/attribution-backlog` | Admin | Infrastructure clusters with no attributed actor (dismissed and retired rows excluded), sorted by threat count. Both the list and the totals read only live clusters (`liveClusterStatusSql`: live statuses AND `retired_reason IS NULL`) through `INDEXED BY idx_clusters_live_status_threat_count` (migration 0306, partial `WHERE retired_reason IS NULL`). `?q=` searches name/ASNs/countries; `limit`/`offset` paginate; totals include a `dismissed` count. KV cached 60s (key `attribution-backlog:v3`). Each item carries `actor_hint` (boolean): true when the cluster's free text mentions a known `threat_actors` name/alias; hinted clusters are stably sorted to the top of the returned page (threat_count order kept within each group). Ordering hint only — nothing is attributed from it. Powers the Admin "Attribution Backlog" queue. |
| POST | `/api/admin/clusters/:id/attribution` | Admin | Manually attribute a cluster: `{ actor_id }` sets `infrastructure_clusters.actor_id` and fans `threat_attributions` rows (source=`manual`, confidence=`confirmed`) out to every threat in the cluster. A retired cluster (`retired_reason` set) is refused with 409. Audit-logged. |
| POST | `/api/admin/clusters/:id/attribution/dismiss` | Admin | Mark an unattributed cluster as humanly unattributable (`attribution_dismissed_at`) — it leaves the backlog queue; the cluster row is otherwise untouched. A retired cluster is refused with 409. Audit-logged. |
| GET | `/api/admin/agents/approvals/pending` | Super Admin | List pending agent deployment approvals (AGENT_STANDARD §12.1, Phase 5.4a) |
| GET | `/api/admin/agents/approvals/:id` | Super Admin | Get an approval record |
| GET | `/api/admin/agents/approvals/:id/review-bundle` | Super Admin | Full review bundle for an approval |
| POST | `/api/admin/agents/approvals/:id/approve` | Super Admin | Approve an agent deployment |
| POST | `/api/admin/agents/approvals/:id/reject` | Super Admin | Reject an agent deployment |
| POST | `/api/admin/agents/approvals/:id/request-changes` | Super Admin | Request changes on an agent deployment |
| GET | `/api/admin/agents/:id/module-metadata` | Super Admin | AgentModule declared fields (supervision, budget, reads/writes, outputs) + current-month budget-vs-spend rollup for the agent detail UI (Phase 5.5) |
| GET | `/api/agents/token-usage` | User | Agent token usage breakdown |
| POST | `/api/agents/:name/toggle` | Admin | Enable/disable agent |
| POST | `/api/agents/:name/reset-circuit` | Admin | Reset agent circuit breaker |
| PUT | `/api/agents/:name/threshold` | Admin | Set per-agent consecutive-failure threshold (circuit breaker) |

### Flight Control (v1)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/v1/agents/health` | Staff | Flight Control health snapshot (per-agent status + last run). `requireStaff` (was `requireAuth` until 2026-11-23, which admitted `client` users) |
| GET | `/api/v1/agents/outputs` | Staff | Agent outputs ticker feed |
| GET | `/api/v1/agents/activity` | Staff | Flight Control activity log (scaling decisions, circuit events) |

## Trustbot

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/trustbot/chat` | User | Chat with threat intelligence copilot |

## Briefings

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/briefings` | Staff | List briefings |
| GET | `/api/briefings/latest` | Staff | Most recent briefing |
| GET | `/api/briefings/history` | Staff | Briefing history |
| GET | `/api/briefings/:id` | Staff | Get briefing detail |
| POST | `/api/briefings/generate` | Admin | Generate new briefing ("Run Briefing Now") and email it. `requireAdmin` (admin + super_admin); analyst/sales/support/billing/auditor get 403. Rate-limited 5/min per user. |

## Campaigns

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/campaigns` | Staff | List campaign clusters. Optional `?status=`, `?limit=` (max 100), `?offset=`, and `?q=` (prefix-anchored campaign-name search, min 2 chars, `LIKE 'q%'` backed by NOCASE `idx_campaigns_name` — powers unified-search "view all"). |
| GET | `/api/campaigns/stats` | Staff | Campaign statistics |
| GET | `/api/campaigns/:id` | Staff | Get campaign detail |
| GET | `/api/campaigns/:id/threats` | Staff | Campaign threats |
| GET | `/api/campaigns/:id/infrastructure` | Staff | Campaign infrastructure |
| GET | `/api/campaigns/:id/brands` | Staff | Brands targeted by campaign |
| GET | `/api/campaigns/:id/timeline` | Staff | Campaign timeline |

## Operations (NEXUS Clusters)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/v1/operations` | Staff | List NEXUS operations/clusters. Retired rows (`retired_reason` set, `lib/cluster-status.ts`) are excluded with or without `?status=` |
| GET | `/api/v1/operations/stats` | Staff | Operations statistics. KV `operations_stats` 900s; `brands_targeted` (DISTINCT over `threat_cube_brand`) behind its own 1 h `cachedCount` (`count.operations.brands_targeted`) |
| GET | `/api/v1/operations/:id/timeline` | Staff | Operation event timeline |
| GET | `/api/v1/operations/:id/threats` | Staff | Threats in operation cluster |

## Geopolitical Campaigns

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/campaigns/geo` | Staff | List geopolitical campaigns (optional `?status=active`) |
| GET | `/api/campaigns/geo/:slug` | Staff | Get geopolitical campaign by slug |
| GET | `/api/campaigns/geo/:slug/stats` | Staff | Live aggregate stats (total threats, 24h, 7d, brands, IPs, domains) |
| GET | `/api/campaigns/geo/:slug/threats` | Staff | Threats from adversary countries/ASNs (paginated) |
| GET | `/api/campaigns/geo/:slug/timeline` | Staff | Daily attack timeline with type breakdown |
| GET | `/api/campaigns/geo/:slug/brands` | Staff | Targeted brands heat map data |
| GET | `/api/campaigns/geo/:slug/asns` | Staff | ASN cluster analysis (marks known adversary ASNs) |
| GET | `/api/campaigns/geo/:slug/attack-types` | Staff | Attack type breakdown with severity counts |
| POST | `/api/campaigns/geo/:slug/assessment` | Staff | Generate AI assessment for the campaign |

## Providers

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/providers` | Staff | List hosting providers |
| GET | `/api/providers/stats` | Staff | Provider statistics |
| GET | `/api/providers/:id` | Staff | Get provider detail. Includes `spamhaus_asn_drop`: `null` unless the provider's ASN (via `asnKey`) is currently listed on Spamhaus ASN-DROP (`spamhaus_asn_drop`, `removed_at IS NULL`), else `{ listed: true, asn, as_name, as_domain, country_code, first_seen, last_seen, attribution }` (`attribution` = the list's © text; show it, Spamhaus requires credit). Evidence metadata only; best-effort, `null` on read error |
| GET | `/api/providers/:id/threats` | Staff | Provider's threats |
| GET | `/api/providers/:id/brands` | Staff | Brands affected by provider |
| GET | `/api/providers/:id/timeline` | Staff | Provider timeline |
| GET | `/api/providers/:id/locations` | Staff | Provider locations |
| GET | `/api/providers/:id/clusters` | Staff | Infrastructure clusters on this provider (distinct from the cross-provider `/api/providers/clusters`): live clusters (`liveClusterStatusSql`) whose `asns` contains the provider's ASN, matched EXACTLY via `asnKey` / `asnKeySql` (`lib/shared-infra-asns.ts`; `AS4837`, `4837`, a JSON number and the `AS4837 Org` form all match; `AS48370` does not), by `threat_count` desc. A provider with no determinable ASN returns `[]`. |

### Provider Endpoints v2

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/providers/v2` | Staff | Providers list with pre-computed columns (replaces v1 JOIN-based query). Query: `limit` (≤100, default 50), `offset`, `q`, `country`, `status` (`active`\|`accelerating`\|`pivot`\|`quiet`), `cluster_id`, `sort` (`active_threats` default \| `trend_7d` \| `trend_30d` \| `cooling`; unknown values fall back to `active_threats`). `sort=cooling` returns only providers whose last-7d new-threat count (`trend_7d`) is below their 30-day weekly average (`trend_30d × 7/30`, requires `trend_30d > 0`), ordered by `cooling_delta_7d` ascending (biggest drop first). Every row carries `cooling_delta_7d` = `ROUND(trend_7d − trend_30d × 7/30, 1)`. `trend_7d` / `trend_30d` are always non-negative counts (single writer `lib/provider-trends.ts`, refreshed every 4h by NEXUS; providers with no threats in the 30d window are zeroed, so they drop out of Cooling). Response `{ success, data, meta: { total, limit, offset } }`; KV 5 min, key encodes every param incl. `sort`. Replaces the retired `/api/providers/movers` "falling" list. |
| GET | `/api/providers/intelligence` | Staff | Provider intelligence summary |
| GET | `/api/providers/clusters` | Staff | Provider infrastructure clusters: top `limit` (≤50, default 30) live operations by `threat_count`. Live = `status IN ('active','dormant','disrupted','accelerating','pivot') AND retired_reason IS NULL` (`liveClusterStatusSql`), so retired rows are excluded and the read seeks the partial live-rows index `idx_clusters_live_status_threat_count` (migration 0306) instead of walking ~76K retired rows (which keep status `active` / `dormant`). |

## Email Security

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/email-security/stats` | Staff | Email security statistics |
| GET | `/api/email-security/scan-all` | Admin | Scan all monitored brands |
| GET | `/api/email-security/:brandId` | Staff | Get brand email security posture (latest `email_security_scans` row, `SELECT *`; since migration 0328 also `dmarc_sp`, `dmarc_np`, `dmarc_t`, `dmarc_psd`, and since 0332 `spf_lookup_count`, `spf_void_lookups`, `spf_walk_status`, `spf_findings` (JSON string, NULL on older rows; rendered by the ops brand page's "SPF findings" card — finding codes now include `include_target_unregistered`, an RDAP-confirmed unregistered include target scored as SPF 0 under rubric 4, and the informational `include_target_unverified`; brand scans only, never the public check)) |
| GET | `/api/email-security/:brandId/history?limit=N` | Staff | Up to N most-recent scans with per-scan `protocols_passing` (0–4) for the brand-detail Surface tab posture sparkline; `spf_exists` is `null` for a scan that could not check SPF (not counted as passing) |
| POST | `/api/email-security/scan/:brandId` | Staff (mutation) | Trigger email security scan (result `dmarc` object has the same RFC 9989 additions as the public check, and `spf` the same SPF-walk fields); persists brand state (incl. `dmarc_sp/np/t/psd`) and may raise `bimi_removed` / `dmarc_downgraded` (each ≤1 per brand per 24h) and `vmc_expiring` (≤1 per brand per certificate expiry per 7 days) |

## DMARC Reports

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/dmarc-reports/overview` | Admin | Global summary, last 30 days: `totals`, `top_domains` (10), `recent_reports` (20) |
| GET | `/api/dmarc-reports/:brandId` | Staff | Brand DMARC reports (`?limit`, max 100, default 50) + `totals` |
| GET | `/api/dmarc-reports/:brandId/stats` | Staff | Brand DMARC statistics (30 daily rows from `dmarc_daily_stats` + totals); 404 unknown brand |
| GET | `/api/dmarc-reports/:brandId/sources` | Staff | Top source IPs (`?limit` max 50, default 20; `fail_only` default true). A message fails only when NEITHER the DKIM nor the SPF result is `pass` (was: any single failure, before 2026-11-14). Counts every non-passing source, including forwarders; use `/spoof-sources` for the classified view |
| GET | `/api/dmarc-reports/:brandId/setup` | Staff | Hosted-RUA onboarding state: `state` (`no_dmarc` / `rua_missing` / `awaiting_reports` / `receiving` / `stale`; `receiving` = a report in the last 7 days), `rua_address` + `rua_value` (what to publish), `rua_includes_averrow`, `rua_checked_via` (`scan` or `live_dns`), `authorization_required` / `authorization_record_ok` / `authorization_record_name` / `authorization_record_value` (RFC 7489 §7.1 record), `enrolled` (current validity: verified within `reverify_after_days`, not mere row existence), `eligible` (brand is tier monitored/customer AND passes the platform's trusted-brand rule (`TRUSTED_BRAND_CANONICAL_SQL`, `lib/safeDomains.ts`) AND is not shared hosting; when false no report is stored whatever the DNS says), `verified_via` (`scan` / `live_dns`), `verified_at`, `reverify_after_days` (30), `last_report_at`, `last_scan_at`. `rua_checked_via` is `live_dns_failed` when the resolver could not answer (reported as such, not as "no DMARC record"). Only the brand's canonical domain's own `_dmarc` record counts. Reads latest scan, `dmarc_enrollment`, `dmarc_reports`; live DNS lookups are KV-cached (this route never writes a negative result into the cache). 404 unknown brand |
| GET | `/api/dmarc-reports/:brandId/spoof-sources` | Staff | Classified non-passing sending sources from the `dmarc_source_daily` rollup (`?days` = `7` (default, also when empty) or `30`, else 400). Per source IP: `source_class` (`aligned_pass` / `forwarder_likely` / `unaligned_shared_esp` / `spoof_candidate`, most suspicious class seen), `source_rules`, `messages`, `fail_messages`, `asn`, `as_org`, `country_code`, `provider`, `cluster_id`, `asn_drop_listed`, `first_seen`, `last_seen`, `days_seen`, `verified_fail_messages` (failing volume that came from verified reports) and `unverified_only` (true when `verified_fail_messages` is 0: every report behind the source is forgeable evidence); plus `daily` series and `summary` (`sources`, `spoof_candidate_sources`, `unverified_only_sources`, `fail_messages`, `truncated` at 200 sources). Evidence only: `spoof_candidate` is a lead for an analyst, never a confirmed finding, and never raises an alert. KV-cached 5 min. 404 unknown brand |

## Lookalike Domains

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/lookalikes/:brandId` | Staff | List lookalike domains |
| POST | `/api/lookalikes/:brandId/generate` | Staff | Generate domain permutations. Then back-checks the newly inserted permutations against the last 8 days of the `NRD_ARCHIVE` R2 archive (`lib/nrd-archive-backcheck.ts`, inline, 10s soft cap, never fails the request) and stores any hit in `nrd_domains` with its archive date, so the hourly NRD matcher claims it. A hit already in `nrd_domains` (permutation shared with another brand) is re-surfaced (`created_at` → now) so this brand's row is claimed too. Response `data` adds `nrd_backcheck: {hits, stored, refreshed, store_errors, timed_out, skipped} \| null` (null when nothing new was inserted). |
| POST | `/api/lookalikes/:brandId/scan` | Staff | Scan lookalike domains |
| PATCH | `/api/lookalikes/:id` | Staff | Update lookalike status / threat_level. A `status` change clears `status_reason`; setting `monitoring` on a row the official-domain rule parked as benign (non-null `status_reason`, `check_due_at` NULL) also un-parks it. |

> **Response columns are an explicit allowlist, not `SELECT *`.** Both response
> paths that return a whole `lookalike_domains` row — the `GET` list and the
> `PATCH` echo — select the columns named in `LOOKALIKE_LIST_COLUMNS`
> (`handlers/lookalikeDomains.ts`). **A new column on the table does NOT appear
> in this payload until it is added there**, and `test/lookalike-list-columns.test.ts`
> fails until it is. That is deliberate: under the previous `SELECT *` every
> column reached every staff caller with no review step, which is how
> `page_evidence` (verbatim attacker page content) and `page_exfil_sink` (a live
> C2 host) became part of the payload without anyone choosing to publish them.
> Adding a column means editing the allowlist AND the expected set in that test;
> if the tenant surface must not see it, confirm it is also absent from the
> tenant SELECT in `handlers/tenantDomainModule.ts`.

> **`status_reason` (migration 0283, additive).** `GET /api/lookalikes/:brandId`
> rows also carry `status_reason`: why the row has its `status`, today set only
> when the row is another brand's trusted official domain (`status='benign'`,
> e.g. `auto: zoom.com is the official domain of Zoom`). `null` otherwise.
> Staff list only; not on the tenant SELECT.

> **Page-content analysis fields (S2.4 / D6, migration 0243, additive).** The
> `GET /api/lookalikes/:brandId` rows now also carry the
> deterministic page-phishing verdict written by the `lookalike_scanner` cron
> (`22 * * * *`): `page_fetched_at`, `page_http_status`, `page_phishing_score`
> (0–100), `page_signals` (JSON array of fired signal keys, e.g.
> `["credential_form","offdomain_form_exfil"]`), and `page_content_hash`
> (SHA-256 of the fetched HTML). All are `null` until the SSRF-safe fetcher
> (`lib/page-fetch.ts`) first analyzes the domain. No new endpoint; response is
> a superset of the prior shape. A credential-form-off-domain page escalates the
> row's `threat_level` (and the linked alert's severity) MEDIUM→HIGH/CRITICAL.

> **`baseline_established_at` (migration 0267, additive) IS the first-contact
> discriminator.** Records when the scanner FIRST established this row's
> registration/MX/web baseline, which is not the same fact as `first_seen` (when
> the domain was observed to *appear*). A seeded row starts `registered = 0` by
> INSERT default, so on first contact `registered 0 → 1` says only "it
> resolves", never "it was just registered". Both columns may legitimately be
> set on one row (a baselined squat that lapses and is re-registered produces a
> real transition), so `first_seen IS NULL AND baseline_established_at IS NOT
> NULL` is how to ask "registered before we were watching". Staff-visible via
> `LOOKALIKE_LIST_COLUMNS`; absent from the tenant SELECT (crawl coverage is
> pipeline detail, same product call as `page_last_outcome`).
>
> **This column, not `last_checked`, is what the checker reads.** 0267 as first
> written called it "a RECORD of the decision, never its input" and left
> `last_checked IS NULL` as the discriminator — which gave `last_checked` three
> simultaneous jobs (last success, dueness, first contact), so every scheduling
> write was also a reclassification. That is how this endpoint's rescan came to
> *forge* first contact, and why it needed a `CASE` to work around a column it
> was not trying to affect. The discriminator now lives on a column nothing but
> the single-write `CASE` in the per-check UPDATE can reach, so no scheduling
> operation can forge it. 0267 carries a one-time
> `UPDATE ... SET baseline_established_at = last_checked WHERE
> baseline_established_at IS NULL AND last_checked IS NOT NULL` so pre-existing
> rows are not all misread as first contact on the first tick after deploy.

> **`lookalike_domain_active` alerts: a HIGH/CRITICAL floor and FOUR producers.**
> No alert row is created below HIGH — everything else is still persisted
> (`threat_level`, `ai_assessment`, the page columns), so the row is unchanged
> and only the notification is withheld. This *removed* previously-created
> MEDIUM alerts on genuine `registered 0 → 1` transitions; the floor is defined
> once in `lib/lookalike-alert-policy.ts` and shared. **Four** files file this
> alert type, across **five** configured sources (this paragraph said "three"
> and the policy module said a fourth was "a contradiction in terms" while
> `phantom-matcher.ts` — already in the repo — was filing it):
> **(1)** the registration checker (`scanners/lookalike-domains.ts`);
> **(2)** the page-analysis pass (`scanners/lookalike-page-analysis.ts`), only
> for a registered row with NO linked alert whose page clears the phishing bar,
> bounded per run and carrying `details.discovered_by = 'page_analysis'`;
> **(3)** the claim-time backfill (`lib/alert-backfill.ts`, reached from brand
> claim / lead conversion), which also imports the floor, files only for
> `registered = 1` rows, derives its severity from the row's already-composited
> `threat_level` rather than a hardcoded `medium`, and marks its output
> `details.discovered_by = 'claim_backfill'` — there is no backfill exemption
> from the floor; and **(4)** the phantom-hit matcher
> (`lib/phantom-matcher.ts`), from two of its three `SOURCE_CONFIG` entries
> (`nrd` and `lookalike`; the `ct` entry files `ct_certificate_issued` through
> the same call). Producer 4 is the **one documented exemption** from the
> floor: it files at `low` via `PHANTOM_MATCH_ALERT_SEVERITY`, imported from
> the policy module rather than hardcoded. Its bound is why that is
> affordable — **at most one alert per `phantom_domains` row, ever** (the
> guarded `WHERE id = ? AND status = 'predicted'` claim runs *before*
> `createAlert`), over a population written only by the manual-trigger
> `phantom_enumerator`. Applying the floor would instead either delete the
> phantom lane's only output or force a `high` severity that contradicts what
> a phantom hit means (W2.3 spec §6.1/§6.2).

> **Confirmed new registrations: the SECOND documented floor exemption
> (owner decision 2026-10-05, migration 0282).** Producer (1) now files a
> `lookalike_domain_active` alert titled **"New lookalike domain registered:
> <domain>"** at **MEDIUM even below the HIGH floor** (the composed level when
> that is higher — `NEW_REGISTRATION_ALERT_SEVERITY` /
> `newRegistrationAlertSeverity` in `lib/lookalike-alert-policy.ts`) for a
> CONFIRMED registration only: `registration_evidence = 'observed'` (the
> checker saw `registered 0 → 1` on an already-baselined row) or `'nrd'` (the
> registries' newly-registered list, joined by
> `lib/lookalike-nrd-matcher.ts` on every `lookalike_scanner` run, dated it
> within the last 30 days and we had not already seen it registered before
> that date). A first-contact baseline is still NOT a registration and stays
> under the floor. Bound: at most one such alert per lookalike row per
> registration event — `lookalike_domains.registration_alerted_at` is claimed
> (`WHERE … IS NULL`) before `createAlert` and cleared only by an answered
> NXDOMAIN lapse (DoH `Status: 3` on a registered row — NODATA is not a lapse;
> `DomainCheckResult.nxdomain`), which also clears `registration_evidence`, so
> a lapsed row never re-reads as a pending NRD registration and the next
> registration is re-dated (`first_seen` = the day it is observed) and alerts
> once as a new event. Not alerted: rows with `status` `benign`/`taken_down`,
> and an NRD-dated row while DNS answers NXDOMAIN (held, retried while the NRD
> date is within 30 days). The NRD claim allows 2 days of slack (a baseline up
> to 2 days before the list date still counts as new), the matcher's first run
> starts at now − 30 days of ingest, and its retention hold is clamped to no
> earlier than now − 37 days (with 30-day retention that clamp binds when the
> matcher lags). A
> re-registration within NRD retention is caught only by the DNS path (the
> NRD table de-duplicates on domain). The alert goes through `createAlert` (tier gate, triage hook,
> `alert.created` webhook) and carries `details.new_registration = true`,
> `details.registration_evidence`, `details.registered_at`. A below-floor
> registration alert is NOT linked into `lookalike_domains.alert_id`, so the
> page pass and the mail+web path can still raise the operational HIGH alert
> later. An NRD hit stamps `first_seen` from `nrd_domains.registered_date`,
> sets `nrd_domains.brand_matched = 1`, and moves the row to the front of the
> checker's queue (`check_due_at` = epoch). No new endpoint; the matcher's
> keyset cursor (KV `lookalike_nrd_matcher:cursor`) also holds the 30-day
> `nrd_domains` retention purge (which never deletes a `brand_matched = 1` row; this hold binds only when the matcher is >30 days behind) (`nrd_retention.lookalike_cursor` /
> `held_by_lookalike_matcher` in `/api/internal/platform-diagnostics`).

> **`last_check_failed_at` (migration 0268, additive).** The DNS-check cooldown
> for an attempt that produced NO answer (resolver timeout / non-ok DoH
> response), as distinct from `last_checked`, which now means strictly "when a
> check last SUCCEEDED". `checkDomain` (`lib/domain-checker.ts`) returns a
> `resolved` flag for this, and an unresolved check writes no registration state
> at all — a transient failure can no longer flip `registered` 1 → 0 and make
> the next success read as a registration event. `last_checked` is deliberately
> NOT advanced on failure, because a failed attempt is not an observation. Since
> migration 0269 this column is a pure HISTORICAL RECORD: it is still written,
> but no selection predicate reads it — the backoff it used to express now lives
> in `check_due_at` / `check_attempts`, and
> `test/lookalike-sql-statements.test.ts` asserts that neither it nor
> `last_checked` appears in any cohort query's `WHERE`. Staff-visible via
> `LOOKALIKE_LIST_COLUMNS`; absent from the tenant SELECT.

> **Per-probe `answered` flags, and per-field writes (`lib/domain-checker.ts`).**
> `resolved` is scoped to `registered` **and nothing else** — a *seen* A record
> short-circuits it, so `resolved: true` is compatible with an MX probe that
> timed out, an A probe that timed out, and a web probe that was never
> attempted. `DomainCheckResult` therefore carries `aAnswered` / `mxAnswered` /
> `webAnswered` alongside it, and a caller that PERSISTS a field must not write
> one whose flag is false. The web probe had **no** flag at all: both HEAD
> attempts ended in a bare `catch {}`, so a 3 s timeout, a TCP reset, a TLS
> failure and a tarpit were indistinguishable from "serves nothing" and were
> written as `has_web = 0`. A 403/404/redirect **does** count as answered (the
> `fetch` resolved); only connection-level failure does not.
> `checkLookalikeBatch`'s per-check UPDATE now gates `resolves_to`, `has_mx`
> and `has_web` on their own flags via bound `CASE WHEN ? = 1 THEN ? ELSE
> <column> END` arms, so an unanswered probe keeps the last answering probe's
> value. This matters beyond data quality: both page-analysis cohorts require
> `has_web = 1 AND resolves_to IS NOT NULL`, and the page pass is the only
> producer that can still alert on a row whose `registered === 0` one-shot has
> already fired — so erasing either column on a blip removed the row's last
> path to an alert. `registered` itself is still written unconditionally,
> because that branch only runs when `resolved` is true.

> **`check_due_at` + `check_attempts` (migration 0269, additive) — the
> checker's own schedule.** `check_due_at` is when a row may next be selected;
> `check_attempts` is the consecutive failed-attempt count that drives the
> jittered backoff ladder in `lib/backoff.ts` (1 h / 4 h / 12 h / 24 h, capped
> at 48 h). Past 8 consecutive failures the row is **PARKED**: `check_due_at =
> NULL`, which drops it out of both partial cohort indexes entirely, so a
> permanently-unanswerable domain costs zero reads structurally instead of being
> re-admitted every 24 h forever. A parked row reads as `check_due_at = NULL`
> with a non-zero `check_attempts`, is counted by Flight Control's
> `backlog.lookalike_parked`, and has THREE ways back: the bounded un-park
> sweep described below, the rescan endpoint, and any successful check (which
> resets `check_attempts`). `check_attempts` is written as a BOUND value, not
> `check_attempts + 1` — the caller already derives it to pick the ladder step,
> and the two derivations diverged on every throw past the success path (which
> resets the column to 0), pinning the counter at a fixed point the ladder could
> never terminate on. Three stamps now coexist on this table and they are NOT
> interchangeable: `page_fetched_at` is the page pass's cooldown (written on
> both outcomes), `last_checked` means strictly "when a check last SUCCEEDED",
> and `check_due_at` is the DNS schedule. Migration 0269's header records why
> page analysis was deliberately left alone. Both columns are staff-visible via
> `LOOKALIKE_LIST_COLUMNS`; absent from the tenant SELECT.

> **The un-park sweep — a park is a long cadence, not a terminal state.** Four
> writers touch `check_due_at` and three of them require the row to have been
> SELECTED, which a parked row is not, so the only exit used to be the MANUAL
> per-brand rescan. A row parked before its first successful observation also
> still carries `registered = 0 / has_web = 0 / resolves_to NULL`, making it
> invisible to BOTH page-analysis cohorts as well. The checker's own tick now
> re-admits the OLDEST parked rows (bounded per run) before selecting, at
> `check_due_at = datetime('now')` — the latest possible due time, so they sort
> behind every genuinely overdue row and consume only slack capacity. The
> cadence self-throttles on `last_check_failed_at` (written only by the failure
> path, hence frozen on a parked row), and `check_attempts` is deliberately NOT
> reset: a still-dead row is probed ONCE and re-parks, rather than replaying the
> whole ladder every window. Bounds live in `lib/lookalike-budget.ts`.

> **`ai_claimed_at` (migration 0269, additive) — the Haiku lifetime gate's
> claim token.** The once-per-row-per-lifetime AI call was gated on a READ of
> the SELECT snapshot (`ai_assessment IS NULL`), so two concurrent runs over the
> same first-contact row — which repeated "Scan now" presses produce — could
> each read NULL and each spend. It is now a guarded claim (`UPDATE ... WHERE
> id = ? AND ai_assessment IS NULL AND (ai_claimed_at IS NULL OR ai_claimed_at
> <= datetime('now','-1 hour'))`), released whenever the pass produced no
> assessment. A DEDICATED column rather than a sentinel in `ai_assessment`,
> because a worker killed mid-call would leave that sentinel behind, the gate
> would never fire again, and both infrastructure boosts are MEDIUM-only — so a
> mail+web row would sit at LOW forever and never clear the HIGH alert floor.
> Staleness is keyed on this column precisely because nothing else writes it
> (`updated_at` is refreshed by the success path before the claim is attempted,
> so a stale claim keyed on it could never be detected as stale). Staff-visible
> via `LOOKALIKE_LIST_COLUMNS`; absent from the tenant SELECT.

> **`bimi_first_seen_at` (migration 0269, additive) — presence only, never
> absence.** Stamped when a BIMI record is OBSERVED on a lookalike domain, and
> never written to mean "there is none": `checkBIMIExists` catches its own
> errors and returns `false`, so absence and lookup-failure are the same value
> at the call site. The BEC lane is now **recurring** rather than
> first-contact-only — every due check of a `registered = 1 AND has_mx = 1` row
> whose `bimi_first_seen_at IS NULL` spends one DNS TXT lookup, bounded by a
> per-run cap — so a squat that publishes BIMI months after we baselined it is
> no longer invisible forever. **The cadence that buys is ~47 days post-seed,
> not 24 h**: `+24 hours` is what a row's next due time is set to after a
> success, while how often a row is REACHED is the population over the
> throughput — ~56,040 rows against 50 rows/tick x 24 ticks = 1,200 checks/day.
> Still a strict improvement on "once per row, ever". A standalone BEC SELECT
> would be faster but needs its OWN cooldown column first: `check_due_at` only
> advances when the DNS lane selects the row, and a BIMI pass that finds no
> record writes nothing, so a standalone query ordered by it would re-serve the
> same top rows every tick. The column doubles as the lane's idempotency
> token: the fixed-HIGH `typosquat_bimi` alert is filed only after a guarded
> `UPDATE ... WHERE id = ? AND bimi_first_seen_at IS NULL` reports one changed
> row, and the claim is RELEASED on every path that does not file — a thrown
> `createAlert` **and a missing brand row**, which originally took neither
> branch (`if (brand)` was simply skipped, nothing threw) and left the row
> permanently marked BIMI-recorded with no alert in existence. A release that
> itself fails is counted on the agent diagnostic, because it is the one
> remaining path to a silently and permanently lost finding. That alert's id is
> deliberately **not** written to `alert_id` — `raiseUnalertedPhishingPageAlert`
> keys on `alert_id IS NULL`, so one parked there would permanently suppress the
> row's phishing-page alert. Find it instead as
> `alerts.source_type = 'lookalike_scanner' AND source_id = <lookalike id> AND
> alert_type = 'typosquat_bimi'`.

> **Transitions the checker now detects.** The per-row SELECT used to carry only
> `registered`, so the sole detectable transition was `registered 0 → 1` — and
> since `registered` is monotone in practice, every capability in the checker
> (the alert, the Haiku call, the BIMI probe, the compositor) was reachable
> exactly ONCE per row. It now also reads `has_mx` / `has_web` / `threat_level`
> / `ai_assessment` / `alert_id` / `bimi_first_seen_at` / `takedown_id`, and
> dispatches on the observed transition. An MX or web APPEARANCE on an
> already-registered row re-opens the compositor and the BIMI lane but files no
> alert of its own — with one bounded exception: when the gain COMPLETES the
> mail+web pair the row is the same operational shape first contact alerts on,
> so an alert may be filed if the row carries none yet and the composed level
> clears the HIGH floor. An answered `registered 1 → 0` is persisted, never
> downgrades `threat_level` (`agents/sparrow.ts` reads it for takedown
> eligibility and priority), and stamps the linked takedown
> `verification_status = 'down'` + `last_verified_at` reusing Sparrow's Phase F
> contract. A `resolves_to` change is recorded and is never a trigger. A probe
> that did not ANSWER cannot mint any transition: the classifier is fed the
> stored value wherever the per-probe flag is false. Haiku runs only when
> mail+web is present AND `ai_assessment IS NULL`, so at most once per row per
> lifetime, under a per-run cap — a deliberate narrowing from "every observed
> 0 → 1", with the deterministic page pass covering the web lane instead. A
> capped or failed call leaves the row CLAIMABLE but is retried on the row's
> next TRANSITION rather than its next due pass: `compositeAndPersist` is
> reached only from first contact, a registration gain or an mx/web gain, so a
> stable baselined row yields `none` forever.
>
> **A `registration_gained` after a lapse re-alerts, by design.** That branch
> passes `allowAlert: true` unconditionally — unlike the mx/web path, which
> bounds itself on `alert_id IS NULL` — so a domain cycling registered → lapsed
> → re-registered files one alert per cycle and `alert_id` points at the most
> recent. A re-registration is typically a NEW registrant, which is the thing
> this platform exists to notice. "One alert per row per lifetime" is therefore
> true of the MX/WEB path, not of the row. `first_seen` is NOT re-stamped (its
> `AND first_seen IS NULL` guard is genuinely lifetime-scoped).
>
> **A BIMI-publishing squat is raised to HIGH regardless of a Haiku veto.** The
> BIMI boost used to be MEDIUM-only like the mail+web boost, which produced an
> incoherent row: a Haiku-vetoed LOW row that publishes BIMI kept
> `threat_level = 'LOW'` while a fixed-HIGH `typosquat_bimi` alert was filed
> about it — and `agents/sparrow.ts` gates takedown eligibility on
> `threat_level IN ('HIGH','CRITICAL')`, so the strongest email signal the
> scanner finds could never reach the takedown queue. Filing a HIGH alert IS the
> assertion that the row is HIGH, so the level follows the alert, monotonically
> (it never lowers a CRITICAL a page verdict established). The Haiku veto over
> the deterministic **mail+web** signal is unchanged.

> **`POST /api/lookalikes/:brandId/scan` is a priority ENQUEUE, brand-scoped,
> small-budgeted and ROW-BOUNDED.** It sets `check_due_at =
> '1970-01-01 00:00:00'` and `check_attempts = 0` on up to
> `LOOKALIKE_RESCAN_ENQUEUE_LIMIT` (100) of the brand's rows — parked rows
> first, then the most overdue — and clears `last_check_failed_at`. The epoch is
> earlier than any stamp the system can produce, so those rows sort ahead of
> everything in their cohort. **The bound is a safety property, not a
> performance one**: both cohort selectors are `ORDER BY check_due_at ASC` over
> a GLOBAL, cross-tenant queue drained 50 rows a tick, so the previous
> un-capped `WHERE brand_id = ?` let an org-scoped staff member scripting this
> endpoint pin an unbounded number of their own rows to the head of that queue
> and starve every other tenant's detection latency indefinitely. The statement
> additionally SKIPS rows already at the epoch, which is what makes the bound
> hold over time rather than per call: repeated presses re-stamp nothing until
> the previous batch has drained, so one brand can hold at most 100 rows at the
> queue head at any instant. A brand with more than 100 rows gets the rest on a
> later press. `domains_queued` is therefore the number actually enqueued, which
> may be fewer than the brand's row count. It touches `last_checked` not at all, so first contact
> is structurally unforgeable from here — which is what the previous two forms
> of this handler (`last_checked = NULL`, then a `CASE` writing
> `datetime('now','-25 hours')`) existed to work around. The inline run is now
> **brand-scoped and small-budgeted** (10 rows, 3 Haiku calls, 5 BIMI lookups,
> 2 page fetches) instead of awaiting the GLOBAL `checkLookalikeBatch`, which
> was up to 100 DoH queries, 50 HEAD probes, 50 Haiku calls and 10 page fetches
> per button press against rows belonging to brands the caller never asked
> about. The response adds `domains_checked_inline` alongside the unchanged
> `domains_queued`; the remainder drains on the next cron ticks from the front
> of the queue.

## App Store Impersonation Monitoring

iOS App Store impersonation scanner (Google Play + 3rd-party Android
stores planned). Findings are upserted into `app_store_listings` and
classified rule-based first; ambiguous rows are re-assessed by Haiku.
HIGH/CRITICAL impersonation findings create `alerts` rows of type
`app_store_impersonation` and fire an `alert.created` webhook.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/appstore/overview` | Staff | Cross-brand app-store dashboard: one row per monitored brand with severity-bucketed counts and schedule info. Every staff role (`isPlatformStaff`, PR-F) sees every monitored brand. |
| GET | `/api/appstore/monitor/:brandId` | Staff | List app-store listings + schedule for a brand. Filters: `store`, `classification`, `severity`, `status`, `limit`, `offset`. |
| POST | `/api/appstore/scan/:brandId` | Staff | **Queues** the brand for the next off-platform search run (the iTunes search no longer runs in the Worker — see below): sets its `appstore`/`ios` schedule `next_check` to now (seeding the row if missing), so the next GitHub Actions run (every 6h at :37, or a manual `workflow_dispatch`) searches it first. Returns **202** `{brand_id, brand_name, queued: true, search_runs: "off_platform", message}`; nothing is searched in the request. **409** when the brand is not on the `monitored_brands` watchlist or its app-store schedule is disabled. Audited as `app_store_scan_triggered` (`details.queued: true`). |
| PATCH | `/api/appstore/:id` | Staff | Update a listing's `classification` or `status` (manual override, wins over AI/system). |
| PATCH | `/api/brands/:brandId/official-apps` | Staff | Replace the brand's `official_apps` allowlist. Matching existing rows auto-flip to `classification='official'`. |

**Off-platform search (2026-11-30).** Apple rate-limits the iTunes Search
API per source IP and the Worker egresses from Cloudflare IPs shared with
many tenants (prod: 20/20 searches HTTP 429), so the search runs on GitHub
Actions (`.github/workflows/app-store-search.yml` → `scripts/app-store-search.mjs`,
every 6h at :37 + `workflow_dispatch`) and posts results to the two endpoints
below. The Worker keeps all classification / upsert / alert / schedule logic.
Both endpoints accept **only** a GitHub Actions OIDC token (no shared secret;
`AVERROW_INTERNAL_SECRET` is NOT accepted): RS256 from
`https://token.actions.githubusercontent.com` (JWKS KV-cached 1h), `aud`
`averrow-app-store-search`, repository `cleerox-svg/averrow` (+ pinned
`repository_id` / `repository_owner_id`), `ref` `refs/heads/master`,
`workflow_ref` / `job_workflow_ref` exactly
`cleerox-svg/averrow/.github/workflows/app-store-search.yml@refs/heads/master`,
`event_name` `schedule` or `workflow_dispatch` (`lib/github-oidc.ts`).
Missing / invalid token → 401, a valid token for another repo / ref /
workflow / event → 403, JWKS unreachable → 503. Every other path under
`/api/internal/app-store/` is 404.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/internal/app-store/due?limit=N` | GitHub OIDC (above) | Brands due for an app-store search: seeds missing `appstore`/`ios` schedule rows for watchlist brands (≤200/call), then returns monitored brands whose enabled schedule has `next_check` NULL or ≤ now (datetime-normalised), oldest first. `limit` 1–250, default 200 (400 otherwise). Response `{success, data: {generated_at, brands: [{brand_id, term}]}}` — `term` is the brand name; no other brand data. |
| POST | `/api/internal/app-store/ingest` | GitHub OIDC (above) | Body `{run_id, results: [{brand_id, term, status: 'ok'\|'failed', http_status?, error?, apps?}]}` — `apps` are raw iTunes `results` objects. Strict caps (rejected, never truncated): body ≤ 2 MB (413), ≤ 50 brands, ≤ 60 apps per brand, `run_id` ≤ 100 chars `[A-Za-z0-9._:-]`, `brand_id` ≤ 64, `term` ≤ 200, `error` ≤ 500, per-field caps on app strings (`ITUNES_RAW_STRING_CAPS`, `feeds/itunes.ts`; description ≤ 1500), no duplicate brands, a failed result carries no apps (400 on any violation). All-or-nothing **422** `{rejected: [{brand_id, reason}]}` when any brand is unknown, not on the watchlist, not due, or its `term` is not the brand name. Otherwise runs `executeAgent(app_store_monitor, {mode: "ingest", …}, "github_actions", "api")` (agent_runs / agent_outputs / agent_events as usual): ok → classify, upsert `app_store_listings`, alert HIGH/CRITICAL, advance the schedule; failed → the KV consecutive-failure backoff (next run → 24h → normal interval); then the AI review drain. Response `{success, data: {agent_run_id, status, mode: "ingest", runner_run_id, brands_processed, rows_upserted, alerts_created, searches_attempted, searches_failed, searches_empty, search_first_error, search_failure_status_counts, ai_*, outcomes: [{brand_id, outcome: scanned\|empty\|search_failed\|error, rows_upserted, alerts_created, consecutive_failures?, retry_hours?}]}}`; `status` is `partial` when every search in the batch failed. An empty `results` array is a heartbeat. 503 when the agent is paused (circuit open), 500 on an agent failure. Stamps KV `appstore:last_ingest_success_at` when ≥1 brand was scanned (or the batch was an empty heartbeat); the Worker's `13 */6 * * *` cron run of `app_store_monitor` is now a health check that finishes degraded (`partial`, high-severity output) when that marker is older than 13h or missing, and still drains the AI queue — it makes no iTunes calls. |

**Takedown integration:** App-store findings can be escalated by creating
a takedown with `target_type='mobile_app'` and `target_platform='ios_app_store'`
or `'google_play_store'`. When `source_type='app_store_listing'` and
`source_id` is a listing UUID, severity and evidence are auto-filled.

## Dark-Web Mention Monitoring

Paste-archive mention scanner (PSBDMP initially; Telegram, Flare and
DarkOwl land in future slices via the `source` column without schema
changes; the HIBP source was retired 2026-10-30 and will not be built). Per-brand scanner fans out watch terms (brand name, aliases,
domain, executive names from `brands.executive_names`) against the paste
archive, fetches candidate bodies, and classifies each. Threat-actor
aliases from the `threat_actors` table are cross-referenced as a
severity boost. HIGH/CRITICAL confirmed findings create `alerts` rows
of type `dark_web_mention` and fire an `alert.created` webhook.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/darkweb/overview` | Staff | Cross-brand dashboard: one row per monitored brand with severity-bucketed counts and schedule info. Every staff role (`isPlatformStaff`, PR-F) sees every monitored brand; a non-staff org caller would see its `org_brands` subset. |
| GET | `/api/darkweb/mentions` | Staff | Cross-brand mentions list (org-scope aware) |
| GET | `/api/darkweb/mentions/:brandId` | Staff | List mentions + schedule for a brand. Filters: `source`, `classification`, `severity`, `match_type`, `status`, `limit`, `offset`. |
| POST | `/api/darkweb/scan/:brandId` | Staff | Trigger an immediate scan + AI drain for this brand. |
| PATCH | `/api/darkweb/:id` | Staff | Update a mention's `classification` or `status` (manual override, wins over AI/system). |
| GET | `/api/trademarks/overview` | Staff | Cross-brand trademark rollup: per-brand active asset count + finding counts (total/confirmed/likely/unknown/high_critical) + cross-brand totals. Every staff role (`isPlatformStaff`, PR-F) sees all brands with trademark data; a non-staff org caller would see its `org_brands` subset. Default page KV-cached 120s. Data from the Phase 1 correlation scanner (`scanners/trademark-monitor.ts`). |

**Classification values:** `confirmed`, `suspicious`, `false_positive`, `resolved`, `unknown`.
**Status values:** `active`, `resolved`, `false_positive`, `investigating`.
**Match types:** `brand_name`, `domain`, `executive`, `actor_alias`, `mixed`.

## Certificate Transparency

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/ct/certificates/:brandId` | Staff | List CT certificates |
| GET | `/api/ct/certificates/:brandId/stats` | Staff | CT statistics |
| POST | `/api/ct/scan/:brandId` | Staff | Trigger CT scan |
| PATCH | `/api/ct/certificates/:id` | Staff | Update certificate status |

## Threat Narratives

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/narratives/:brandId` | Staff | List narratives for brand |
| GET | `/api/narratives/:brandId/:id` | Staff | Get narrative detail |
| POST | `/api/narratives/:brandId/generate` | Staff | Generate AI narrative |
| PATCH | `/api/narratives/:id` | Staff | Update narrative |

## Threat Assessment

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/brand/:brandId/threat-assessment` | Staff | Brand threat assessment |
| GET | `/api/brand/:brandId/threat-assessment/history` | Staff | Assessment history |
| GET | `/api/threat-feeds/stats` | Staff | Threat feed statistics |

## Alerts

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/alerts` | Staff | List alerts. **Platform-wide for staff** (PR-C): every staff role (incl. `auditor`) sees every alert — no per-user filter (`getOrgScope` is null for `isPlatformStaff`). Query: `status`, `severity`, `alert_type`, `brand_id`, `search`, `limit` (≤200, default 100), `offset` (`limit` clamped to [1, 200], 100 when absent / not a number; `offset` ≥ 0). Ordered by severity (`critical` → `high` → `medium` → `low` → other, case-insensitive) then `created_at DESC`. Returns `{success, data: Alert[], total}`; rows are `alerts.*` (incl. the staff-only `staff_assigned_to`, `staff_assigned_at`, `staff_notes` — migration 0275) plus `brand_name`, `brand_domain`, `assigned_to_name`/`assigned_to_email` (the CUSTOMER's own assignee), `staff_assigned_to_name`/`staff_assigned_to_email` (the Averrow staff assignee), `saas_technique_{id,name,phase,phase_label,severity}`. KV-cached 30s (cachedValue) under `alerts_list:v1:<generation>:<scopeCacheSegment>:<every effective param>` (empty filters = absent, `limit` as clamped). KV has no prefix delete, so every ops alert mutation (`PATCH /api/alerts/:id`, `bulk-acknowledge`, `bulk-takedown`) writes a new generation to `alerts_list_gen`, making every cached page unreachable at once (same KV location immediately, other locations within ~60s — KV write propagation); `POST /api/admin/alerts/backfill-triage` (when it dismisses) and `run-ai-judge` (when it judges or dismisses) do the same; other alert writers (tenant actions, auto-triage on create, fan-out) rely on the 30s freshness. |
| GET | `/api/alerts/stats` | Staff | Alert statistics, platform-wide for staff. `{total, new_count, acknowledged, resolved, dismissed, auto_dismissed, critical, high, medium, low, sla_breached, sla_breached_critical, sla_at_risk, sla_oldest_breach_minutes, open_total, open_critical, daily_new_7d, daily_auto_dismissed_7d}` (all numbers / number arrays, 0 when empty, never null). `dismissed` counts every `false_positive` row; `auto_dismissed` is the subset whose `resolution_notes` carry the `auto:` stamp (rule triage + AI judge). SLA fields cover the whole open queue (status `new`/`acknowledged`) and mirror the ops Alerts page `slaFor`: window by severity critical 15m · high 60m · medium 240m · other 1440m, age = now − `created_at`; `sla_breached` = age ≥ window, `sla_breached_critical` = the critical subset, `sla_at_risk` = 0.75·window ≤ age < window, `sla_oldest_breach_minutes` = max(age − window) in whole minutes over breached alerts (0 when none). Computed in the same single SELECT (no extra D1 reads); subject to the 60s cache below. `open_total` = alerts with status `new`/`acknowledged`; `open_critical` = the critical subset (same SELECT). `daily_new_7d` = exactly 7 integers, oldest → newest, alerts created per UTC day for the last 7 days including today (missing days 0); `daily_auto_dismissed_7d` = same shape, alerts *created* that day that are now `false_positive` with an `auto:` stamp (bucketed by created day, not dismissal day). Both series come from one extra `GROUP BY date(created_at)` query (range on `idx_alerts_created`) run in parallel with the main SELECT and cached in the same object. The former unbounded `by_brand[]` was removed (unused). KV-cached 60s per scope segment (`alerts_stats:global` for staff); dropped by ops alert mutations (`/api/alerts*`) only — tenant actions, auto-triage and fan-out don't invalidate, the 60s TTL bounds staleness there. |
| GET | `/api/alerts/triage-summary` | Staff | Bell-row triage counts, platform-wide for staff. Returns `{success, data: {new_count, critical_count, top}}` — `new_count` = `status='new'` alerts, `critical_count` = those with `severity='critical'` (same predicate as `/api/intel/critical-banner`'s `open_critical_alerts`), `top` = the most severe then newest `status='new'` alert as `{id, title, severity, brand_id, brand_name, alert_type, created_at}` or `null` when none. KV-cached 60s under `alerts_triage:<scopeCacheSegment>` (`alerts_triage:global` for staff); an ops alert mutation (PATCH / bulk on `/api/alerts*`) deletes it so counts drop immediately; other alert writers rely on the 60s TTL. |
| GET | `/api/alerts/:id` | Staff | Get alert detail (any alert, platform-wide for staff). Same columns and joins as the list rows (`assigned_to_name`/`_email`, `staff_assigned_to_name`/`_email`, `staff_notes`, `saas_technique_*`), so a deep-linked alert shows both owners. 404 when absent. |
| PATCH | `/api/alerts/:id` | `edit_alerts` (super_admin, admin, analyst, support) | Triage a signal. Body (at least one): `status` (`new`/`acknowledged`/`investigating`/`resolved`/`false_positive` — shared column, **visible to the customer**), `staff_assigned_to` (users.id of an ACTIVE platform-staff user, or `null` to release; stamps `staff_assigned_at`; 400 otherwise), `notes` (string ≤4000 or `null` → `staff_notes`, internal — never written to the customer-visible `resolution_notes`). `assigned_to` → 400: it is the customer's own assignee and staff never write it. The customer sees a staff claim as the assignee label "Averrow SOC" (see `/api/orgs/:orgId/alerts`). Acts on any alert (platform-wide). sales/billing/auditor/client → 403. Writes `audit_log` `alert_update` (actor `user_id`, `previous_status`/`new_status`, `staff_notes` truncated to 500, `previous_staff_assigned_to`/`staff_assigned_to`). |
| POST | `/api/alerts/bulk-acknowledge` | `edit_alerts` | Bulk acknowledge `status='new'` alerts, platform-wide. Body: `{alert_ids: string[]}` (≤90 distinct; more → 400 — D1's 100-bind limit) or `{brand_id}`. At most 90 alerts per call (most severe, newest first); brand calls return `remaining` (still-new alerts on the brand) — repeat until 0. Returns `{success, data: {updated, alert_ids, remaining}}` (`remaining` is 0 for the ids form). Writes `audit_log` `alert_bulk_acknowledge` with `requested_ids` + `affected_ids`. 403 for sales/billing/auditor/client. |
| POST | `/api/alerts/bulk-takedown` | `edit_alerts` + `manage_takedowns` (super_admin, admin, analyst) | Bulk create draft takedown requests from alerts and acknowledge them, platform-wide. Body: `{alert_ids}` (≤90; more → 400) or `{brand_id}`. Only alerts with status `new`/`acknowledged` and no existing takedown (`takedown_requests.source_type='alert'`, `source_id`=alert id) are eligible; at most 90 per call. Each takedown inherits the alert's `org_id` (NULL for brand-wide alerts). Inserts + acknowledge run in one atomic `env.DB.batch`. Returns `{success, data: {takedowns_created, alerts_acknowledged, alert_ids, remaining}}` (`remaining` for brand calls); 404 when no eligible alerts. Writes `audit_log` `alert_bulk_takedown` with `affected_ids`. Known issue: `target_type`/`target_platform` are hardcoded `social_profile`/`tiktok` and `target_value` is the alert title. Needs both flags because it creates `takedown_requests`: support (has `edit_alerts`, lacks `manage_takedowns`) → 403 `Forbidden: requires 'manage_takedowns' permission`; sales/billing/auditor/client → 403. |
| POST | `/api/admin/alerts/backfill-triage?limit=500&offset=0&threshold=0.5` | Admin | Auto-triage pass over `new` alerts. Dispatches by alert family: threat-sourced (VT/GSB/GreyNoise/SecLookup clean), social_impersonation (handle in official_handles or score < threshold), app_store_impersonation (developer in official_apps OR developer name normalizes to brand name OR score < threshold), executive_impersonation (handle in the executive's official_handles or score < threshold), lookalike_domain_active / typosquat_bimi (alerted domain is in the TRUSTED official-domain set — staff-entered safe domains, or the canonical domain of a customer / manual / curated / Tranco top-20,000 brand, never ai_attributed / public_assess / self_service — or a non-shared-hosting subdomain of one; never a new registration or a domain ≤30 days old; a dismissal also sets the brand's `lookalike_domains` row `status='benign'` + `status_reason` and parks it; an untrusted match stays `new` with an unverified possible-owner note in `staff_notes`). Returns `{scanned, dismissed, kept, no_threat, by_type}`. **Use `offset` to advance through the queue across calls** — without it, batches with 0 dismissals will re-scan the same alerts forever. |
| POST | `/api/admin/brand-links/cleanup?mode=dry_run&run_id=…&cursor=0&limit=500[&scope=all\|generic_brands[&brand=<id>,<id>…]][&confirm=…]` | Super Admin | One batch of the brand-link cleanup (`lib/brand-link-cleanup.ts`). Re-validates existing `threats.target_brand_id` links against the current matcher (`lib/brandDetect.ts`) → **keep** (stamps `brand_match_method` if NULL), **relink** (new matcher picks another brand) or **clear**. Scope: only links the pre-#1727 fuzzy matcher would itself have produced are changed; links from brand-scoped detectors (`typosquat_scanner`, `numbered_variant_scan`, `ct_logs`, `nrd_hagezi`, `spam_trap`, `abuse_mailbox`) and links the old matcher could not have made (Analyst AI inference) are kept and counted in `kept_protected`. Modes: `dry_run` (default, writes nothing); `apply` (requires `confirm=apply-brand-link-cleanup`; each relink/clear logs the original brand + method to `brand_link_cleanup_log` (migration 0271) in the same atomic batch as an UPDATE guarded on the old brand, only when that UPDATE applies); `undo` (requires `confirm=undo-brand-link-cleanup`; restores the `run_id`'s logged links only where the threat still holds the cleanup's value, stamps `undone_at`); `reconcile` (one brand-counter recompute — run once after apply/undo). `run_id` `[A-Za-z0-9_.:-]{1,64}` (default `manual`) groups a run; the actor (`user:<id>` here, `internal` on the internal route) is stored per log row and every apply/undo batch writes `audit_log` (`brand_links.cleanup.<mode>`). Rowid keyset: loop on `next_cursor` until `done` (driver: `scripts/brand-link-cleanup.sh`). `limit` 1–2000 (default 500). `scope` (`dry_run`/`apply` only; default `all`; unknown → 400): `generic_brands` is an explicit opt-in that re-validates ONLY links to generic-word brands (`isGenericBrandName` in `lib/brandDetect.ts` — e.g. "Mail" mail.ru, "Site" site.com, "Login" login.gov) and ignores the authoritative-feed and legacy-match protections: a link is kept only when the shared writer predicate (`genericBrandHostMatch` / `matchGenericBrand` — the same one the matcher, NRD, CT, Analyst, typosquat/lookalike seeders, spam trap and abuse mailbox credit with) accepts the host: the brand's canonical domain, a subdomain of it that is not a platform tenant or multi-tenant host (`x.my.site.com`, `cloud.mail.ru`, `sites.free.fr` are not kept), or a lookalike of the FULL canonical domain (`mail-ru.com`, `login-gov.us`, `mail.ru.<attacker>.com`, `mailru24.com`, `mailruwallet.com`, homoglyphs `mai1.ru` / `maiiru.com` / `mai1ru-login.com`); lure-gated brands (LINE line.me, Free free.fr) also by the bare word beside a credential lure (`line-login.com`, `linelogin.xyz`, `free-facture-login.com`); otherwise — for a vendor-product generic brand in `GENERIC_BRAND_OWNERS` (`lib/brandDetect.ts`: Live live.com, Office office.com, Cloud cloud.microsoft → `brand_microsoft_com`) whose host passes the SAME owner-credit rule the writers use (`genericBrandOwnerCredit`: the product word itself AND a real Microsoft token such as microsoft / outlook / o365 / hotmail / msn / onedrive / sharepoint — `office365-login.com`, `outlook-live-login.com`; never the generic word alone such as `live-login.com` / `cloud-login.com`, and never Microsoft's own domains such as `outlook.office365.com` or a shared multi-tenant host; the product word must be a whole token or glued only to lures / Microsoft tokens (`livelogin`, `office358`, `segoffice365` — never `delivery` / `olive`); the Microsoft NAME may be homoglyph-spelled (`office358.rricrosoft-offices.org`), and the labels checked include a platform host's attacker-chosen tenant labels (`x.outlookliveprotectionaccess.pages.dev`, `x--segoffice365.replit.app`) and subdomain labels of an unrelated domain (`office365--verify.example.co.uk`)) — relinked to the parent brand (method `token`, only if that brand exists; in this scope it beats a substring / levenshtein catalog re-match, since it needs the product word plus a real Microsoft token, but an exact canonical / whole-token catalog hit for another brand — `paypal-office365.com` → PayPal — still wins, as in the writers), else relinked to the brand the current matcher finds, else cleared (reason `generic_brand` / `non_hostname`). `scope` / `brand` with `mode=undo` or `mode=reconcile` → 400. Optional `brand` (generic_brands only, else 400): 1–20 comma-separated brand ids (`[A-Za-z0-9_.:-]{1,128}`), so the run can go brand by brand; one JSON bind. It scans a bounded rowid window (50,000 rowids) per call, so a page may return fewer than `limit` rows with `done=false`; keep looping on `next_cursor`. Same confirm token, log, undo (by `run_id` — give it its own) and audit as `all`. Returns `{mode, scope, run_id, scanned, keep, relink, clear, keep_by_method, kept_protected, by_reason, removed_by_brand, added_by_brand, removed_by_source, alerts_affected, changed, skipped, next_cursor, done, reconciled?}`. After apply/undo, rebuild cube history older than 30 days with `scripts/cube-backfill.sh`. |
| POST | `/api/admin/alerts/run-ai-judge?limit=50&offset=0` | Admin | Tier 3 — runs Haiku second-opinion on `new` alerts that haven't been AI-judged yet (`ai_assessment IS NULL`). Stamps verdict + reasoning into `ai_assessment`. Auto-dismisses only when verdict='likely_safe' AND confidence >= 90. Returns `{scanned, judged, dismissed, kept, failed, by_verdict}`. ~$0.001 per alert. Idempotent. |
| POST | `/api/admin/notifications/cleanup-dismissed?lookback_hours=168&window_minutes=15&limit=1000` | Admin | Sweeps `notifications` for unread rows correlating (by `brand_id` + ±`window_minutes` of `created_at`) to recently auto-dismissed alerts (`resolution_notes LIKE 'auto:%'`). Marks matched notifications as `read`. Heuristic by design — alerts and notifications are not FK-linked. Returns `{alerts_checked, notifications_cleared}`. Idempotent. |
| POST | `/api/admin/phantom-domains/match?limit=500&source=all&full=0` | Super Admin | W2.3 phantom-squat MATCHER post-pass (spec §7). Set-based join of `phantom_domains` (status='predicted') against `nrd_domains`/`ct_certificates`/`lookalike_domains`; on a hit flips the phantom predicted→registered (guarded `WHERE status='predicted'` — fires **at most once**) and raises **at most one** `low`-severity alert reusing `lookalike_domain_active` (nrd/lookalike) or `ct_certificate_issued` (ct). **Never inserts threats. Never runs inline in a feed pull.** Tolerates the NX2 tier gate (`createAlert`→null leaves the flip standing with `alert_id` NULL). Incremental per-source KV cursor (`phantom_matcher:{nrd,ct,lookalike}:cursor`); `full=1` ignores + does not advance the cursor (catch-up sweep). For the nrd source an untruncated incremental run (fewer join rows than `limit`) advances the cursor to `MAX(nrd_domains.created_at)` read before the join, even with no matches, so the cursor means "scanned up to" (it gates the nrd retention purge); a truncated run advances only to its newest matched row. Also for the nrd source, `full=1` only covers the retained D1 window: unmatched `nrd_domains` rows are purged after 30 days regardless of the nrd cursor, and since 2026-10-05 the feed stores only NRDs that equalled a lookalike/phantom domain AT INGEST — a phantom enumerated after its domain's NRD listing is recovered only by the enumerator's archive back-check (`lib/nrd-archive-backcheck.ts`, last 8 days of the `NRD_ARCHIVE` R2 archive, stored with `created_at` = now so an incremental run finds it); older listings are not (see `POST /api/internal/nrd-retention/run`). `source` ∈ `nrd`\|`ct`\|`lookalike`\|`all`. `limit` capped at 5000 (default 500), per source. Idempotent — safe to re-run. Returns `{full, limit, by_source: {nrd, ct, lookalike: {scanned, matched, alerted, cursor_before, cursor_after}}, total: {scanned, matched, alerted}}`. |
| POST | `/api/admin/phishing-signals/backfill?limit=500&offset=0&dry_run=1` | Admin | Deterministic (zero-AI) phase-1 campaign-polymorphism writer. Reads bounded `spam_trap_captures`, measures each via the pure core (`lib/phishing-pattern-signals.ts`), and upserts `phishing_pattern_signals` (`ON CONFLICT(capture_id) DO UPDATE`, idempotent). **`dry_run` defaults to on** — returns corpus stats only (candidate count, preview-length distribution, `threat_id→campaign_id` availability, members-per-group breakdown) and writes nothing; pass `dry_run=0` for a real write. Real run returns `{scanned, written, updated, skipped_below_floor, by_key_kind}`. `limit` capped at 1000. Never writes `ai_generated_probability` (stays NULL until the campaign-level judge exists). |
| POST | `/api/admin/phishing-signals/rollup?limit=500&offset=0&dry_run=1` | Admin | Phase-1 campaign-grain rollup (W1.6). Reads `phishing_pattern_signals` grouped by `campaign_key` (non-NULL only), joins `spam_trap_captures`/`brands` for `captured_at`/`from_domain`/`subject` (computes `subject_slot_hash` via the same Stage-A slotting as the per-capture writer), calls the pure `aggregateCampaign`, and upserts `campaign_pattern_stats` (`ON CONFLICT(campaign_key) DO UPDATE`, recompute-from-scratch idempotent). Also re-stamps the authoritative `template_detected` on every member of each processed group. Groups below `MIN_CAMPAIGN_MEMBERS` (5) produce **no row** (skipped, not a junk row). **`limit`/`offset` paginate over campaign GROUPS, not captures.** **`dry_run` defaults to on** — computes the would-be counts and writes nothing; pass `dry_run=0` for a real write. Returns `{dry_run, limit, offset, groups_scanned, stats_written, groups_skipped_below_floor, members_restamped, min_campaign_members, by_regime}`. `limit` capped at 1000. `campaign_pattern_stats` carries no `ai_generated_probability` column (spec §0.2 rule 1). |
| POST | `/api/admin/velocity/backfill?limit=500&offset=0&dry_run=1` | Admin | Deterministic (zero-AI) weaponization-velocity backfill (rec 5, v1). Reads a bounded page of `threats` rows carrying `domain_created_at`, runs the pure `decideWeaponizationVelocity` (`lib/velocity-signatures.ts`) per row — the whole-hours `first_seen − domain_created_at` delta bucketed into `weaponization_flag` (`very_fast` ≤24h / `fast` ≤72h / `normal` >72h / NULL when not computable) — and stamps `threats.weaponization_hours` + `threats.weaponization_flag` via single-row PK `UPDATE` (no `ON CONFLICT`; immutable inputs ⇒ byte-identical re-runs). Per-row arithmetic only — no JOIN, no GROUP BY over `threats`. **Metadata/evidence ONLY — never gates alert-triage / alert-ai-judge (doctrine §3.1).** **`dry_run` defaults to on** — returns `{total_threats, candidates_total, already_stamped, scanned, would_write, by_flag}` and writes nothing; pass `dry_run=0` for a real write, which returns `{scanned, written, by_flag}`. Not-computable rows (missing/garbage/pre-1985-sentinel/negative-delta) are left NULL (distinct from `normal`). Idempotent — advance `offset` across calls until `scanned < limit`. `limit` capped at 1000. **Operator note (VELOCITY_DARK_2026-09): there is NO cron — this endpoint is the only dispatcher, so the columns stay 100% NULL until someone sweeps.** To check whether a sweep is owed without an admin JWT, read `velocity.coverage` on `GET /api/internal/platform-diagnostics`: `stamped_pct_of_candidates === 0` means it has never run, and `unstamped_candidates` is the remaining work. `candidate_pct` is the ceiling — only rows carrying `domain_created_at` are computable, and the sole producer of that column is the `virustotal` feed (free tier, ~240 domains/day), so the computable set is a low-single-digit % of `threats`. Cost note: `domain_created_at` is unindexed, so each `offset` page walks the threats PK; a full sweep at `limit=1000` costs roughly (candidates ÷ 1000) × `COUNT(*) threats` rows read — budget it against `d1_budget_state.pct_of_daily_budget` before starting. |

#### `lookalike_domain_active` — `details` page evidence

When the lookalike scanner's inline page analysis ran and scored the
page, `alerts.details` (returned by `GET /api/alerts` and
`GET /api/alerts/:id`) additionally carries the page evidence that
produced the verdict (Lane 3 Phase 3, §9 step 16 — producer:
`scanners/lookalike-domains.ts` `buildPageEvidenceDetails`):

`page_signals` (`string[]`, fired scored-signal keys), `page_score`
(`number`, 0-100), `page_anti_bot_wall` (`string | null`),
`page_ai_signals` (`string[]`, fired **shadow** keys), `page_score_delta`
(`number`, shadow-only — **never added to `page_score`**).

**All five keys are absent** when page analysis did not run (domain has
no web server, inline per-tick budget exhausted) or failed (SSRF block,
non-HTML/oversize body, network error). Consumers must treat absence as
*not analyzed*, distinct from an analyzed-and-clean page (`page_score: 0`
with empty arrays).

Keys only, by design: `page_evidence` (matched literals), `page_exfil_sink`
and `page_exfil_sink_id` are **not** carried, because alert details reach
customer surfaces and email digests and those three are attacker-controlled
free text. They remain on `lookalike_domains` for staff
(`GET /api/lookalikes/:brandId`). Descriptive only — the alert's
`severity` is unchanged, and none of these fields is read by
`createAlert`'s auto-triage dispatch.

## Notifications

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/notifications` | User | List notifications. Query params: `state=inbox\|snoozed\|done\|all` (default `inbox` hides done + unexpired snoozed), `unread=true`, `type`, `severity`, `q`, `cursor`, `limit` |
| GET | `/api/notifications/unread-count` | User | Unread count |
| GET | `/api/notifications/preferences` | User | Notification preferences |
| PATCH | `/api/notifications/preferences` | User | Update preferences. Partial: only toggles present in the body are written; omitted toggles keep their stored values (a first write seeds the row with defaults). Quiet-hours fields (`quiet_hours_start/end/tz`, `critical_breakthrough`) likewise only when present, but they are the LEGACY window: delivery (`resolveQuietHours`, `lib/notifications.ts`) reads the v2 window whenever a v2 row exists and the v1 window only for users with no v2 row (migration 0281 copied existing v1 windows into v2). The settings UI writes quiet hours to `/preferences/v2` only; this endpoint carries the per-event toggles. 400 for a non-object body |
| POST | `/api/notifications/:id/read` | User | Mark as read |
| POST | `/api/notifications/read-all` | User | Mark all as read |
| POST | `/api/notifications/:id/snooze` | User | Snooze until ISO-8601 timestamp (body: `{until}`) |
| POST | `/api/notifications/:id/done` | User | Mark done (Linear-style fourth state) |
| GET | `/api/notifications/preferences/v2` | User | Per-channel severity floors + digest mode + super_admin opt-in (auto-seeds row if missing) |
| PUT | `/api/notifications/preferences/v2` | User | Patch any subset of v2 fields, including the quiet-hours window (`quiet_hours_start/end/timezone`, `critical_bypasses_quiet`) — the canonical quiet-hours store |
| GET | `/api/notifications/subscriptions` | User | List per-brand subscriptions joined with brand metadata. For `client` users, rows on brands no org they actively belong to owns are omitted |
| PUT | `/api/notifications/subscriptions/:brandId` | User + brand access | Set level (watching\|default\|ignored), optional `snoozed_until`. **Org-ownership required:** staff (any non-`client` role) may watch any brand; a `client` only a brand in `org_brands` for an org where they are an active `org_members` row — otherwise `403` (also `403`, not `404`, for an unknown id, so ids can't be enumerated). Tenant-audience fan-out applies the same rule to recipients (`lib/brand-subscription-access.ts`) |
| DELETE | `/api/notifications/subscriptions/:brandId` | User | Remove the caller's own subscription (no brand-access check — always allowed so stale rows can be cleaned up) |

### Web Push devices

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/notifications/config` | — | Push config bootstrap (VAPID public key). No auth — nothing user-specific |
| GET | `/api/notifications/devices` | User | Caller's push devices (`push_subscriptions`). Distinct from `/api/notifications/subscriptions` (per-brand watch levels) |
| POST | `/api/notifications/subscribe` | User | Register a PushManager subscription for the caller |
| DELETE | `/api/notifications/subscribe/:id` | User | Remove a push subscription by id |
| DELETE | `/api/notifications/unsubscribe` | User | Remove a push subscription by endpoint URL |
| POST | `/api/notifications/test` | User | Send a test push notification to the caller's devices |

## Trends

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/trends/volume` | Staff | Threat volume over time |
| GET | `/api/trends/types` | Staff | Threat type breakdown |
| GET | `/api/trends/brands` | Staff | Brand trend data |
| GET | `/api/trends/providers` | Staff | Provider trends |
| GET | `/api/trends/tlds` | Staff | TLD trends |
| GET | `/api/trends/compare` | Staff | Compare periods |
| GET | `/api/trends/intelligence` | Staff | Observer intelligence insights |
| GET | `/api/trends/threat-volume` | Staff | Threat volume by type over time window |
| GET | `/api/trends/brand-momentum` | Staff | Brand threat momentum (week-over-week) |
| GET | `/api/trends/provider-momentum` | Staff | Hosting provider momentum (7d/30d) |
| GET | `/api/trends/nexus-active` | Staff | Active accelerating Nexus clusters (live rows only). `created_at` in the response is the cluster's `first_detected` — prod's table has no `created_at` column. |

## Bot Traffic

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/bot-traffic` | Staff | Internet bot-vs-human HTTP traffic, layer-7 attack origin/target countries and per-country bot density from Cloudflare Radar (feed `cf_radar_bots`; tables `bot_traffic_snapshots`, migration 0290, and `radar_country_snapshots`, migration 0292). `?days=7\|30\|90` (default 30; any other value → 400). KV-cached 1h under `bot_traffic:v4:<days>` (the feed drops the keys after each write). Empty tables → `latest: null`, empty arrays, all `as_of` fields `null` (200) |

Response `data` (handler `handlers/botTraffic.ts`):

```
{
  source: 'cloudflare_radar',
  latest: { snapshot_date, bot_pct, human_pct, fetched_at } | null,   // newest bot_share date, regardless of `days`
  series: [{ date, bot_pct, human_pct }],                            // ascending, last `days` days
  top_locations: [{ code, name, pct, rank }],                        // newest snapshot_date with top_location rows
  top_asns: [{ asn, name, pct, rank }],                              // asn is a number
  categories: [{ category, pct }],                                   // verified-bot categories, pct desc
  attack_origins: [{ code, name, pct, rank }],                       // ≤10; pct = share of ALL layer-7 attacks, origin = client IP country (7d window)
  attack_targets: [{ code, name, pct, rank }],                       // ≤10; pct = share of ALL layer-7 attacks, target = attacked zone's billing country (7d window)
  bot_density: [{ code, name, bot_pct, traffic_pct, bound, rank }],  // FULL ranked list (≤100), bot_pct desc; consumers slice their own top-N
                                                                     // bound: null (exact) | 'lower' | 'upper' (bot_pct is a bound; traffic_pct a midpoint estimate)
  bot_density_global_pct: number | null,                            // global bot share (%) on as_of.bot_density's date; null if no density rows / no bot_share row that day
  last_fetch: { status, last_success_at, last_error },               // status = newest finished feed_pull_history row; others from feed_status
  as_of: {                                                           // snapshot_date (YYYY-MM-DD) each section was read from; null = no rows
    bot_share, top_locations, top_asns, categories,                  // bot_share = latest.snapshot_date
    attack_origins, attack_targets, bot_density
  }
}
```

`top_locations` / `top_asns` are shares of **likely-automated** traffic; `categories` are shares of **verified-bot** traffic. `bot_density[].bot_pct` is the % of that country's **own** HTTP traffic that is likely automated and `traffic_pct` is the country's share (%) of all HTTP traffic; derived daily from the 1d global bot share `b` and the top-100 bot (`B_c`) and human (`H_c`) location shares as `traffic_c = b·B_c + (1−b)·H_c`, `bot_pct_c = 100·b·B_c / traffic_c`, over the **union** of both lists with `traffic_pct ≥ 0.1` (≤100 rows, highest `bot_pct` kept). A country in both lists is exact (`bound: null`). A country in only one list, when the other list came back full (100 rows, i.e. truncated), gets a bound from that list's smallest value (`Hmin` / `Bmin`): bot-list-only → `bot_pct = 100·b·B_c / (b·B_c + (1−b)·Hmin)` is a **lower** bound (`bound: 'lower'`) with `traffic_pct = 100·(b·B_c + (1−b)·Hmin/2)`; human-list-only → `bot_pct = 100·b·Bmin / (b·Bmin + (1−b)·H_c)` is an **upper** bound (`bound: 'upper'`) with `traffic_pct = 100·((1−b)·H_c + b·Bmin/2)` (midpoint estimates — the missing share lies in `[0, min]`). When the other list was shorter than its limit, the missing share is treated as 0 and the row is exact. `bot_density_global_pct` is the global bot share for the same `snapshot_date` as `bot_density` (from `bot_traffic_snapshots`), so countries are compared against the day they were derived from rather than `latest`. `attack_*` cover a 7-day window, so their `as_of` is the window's end date. Each ranked section is read from its own metric's newest `snapshot_date`, so after a partial pull (an optional Radar endpoint failed, its previous rows kept) a section (including `attack_*` / `bot_density`) can be older than `bot_share` — compare `as_of.*` against `as_of.bot_share` to flag stale sections. Timestamps (`latest.fetched_at`, `last_fetch.last_success_at`) are ISO-8601 UTC, `YYYY-MM-DDTHH:MM:SSZ`; date fields (`snapshot_date`, `series[].date`, `as_of.*`) are `YYYY-MM-DD`. `last_fetch.last_error` is cleared by any successful pull; partial-pull detail is in that pull's `feed_pull_history.error_message` (status stays `success`).

## Signals

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/signals` | Staff | Create signal |

## Scans

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/brand-scan` | Staff | Brand exposure scan |
| GET | `/api/brand-scan/history` | Staff | Brand scan history |
| POST | `/api/snapshots/generate` | Admin | Generate threat snapshot |

## Investigations

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/tickets` | User | List investigation tickets |
| GET | `/api/tickets/:id` | User | Get ticket detail |
| POST | `/api/tickets` | User | Create ticket |
| PATCH | `/api/tickets/:id` | User | Update ticket |
| POST | `/api/tickets/:id/evidence` | User | Attach evidence |
| GET | `/api/erasures` | User | List erasure/takedown requests |
| POST | `/api/erasures` | User | Create erasure request |
| PATCH | `/api/erasures/:id` | User | Update erasure status |

## Threat Actors

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/threat-actors` | Staff | List threat actors (KV cached, read replicas, parallel count+list) |
| GET | `/api/threat-actors/stats` | Staff | Threat actor statistics (KV cached, read replicas, parallel 6-query aggregation) |
| GET | `/api/threat-actors/:id` | Staff | Get threat actor detail with infrastructure + targets. Also `reference`: the MISP Galaxy reference entry (`id`, `name`, `aliases[]`, `country_code`, `state_sponsor`, `description`, `source`, `source_version`, `updated_at`, `matched_on`, `credit`) when the actor's name or an alias resolves to exactly one live `actor_reference` row (migration 0334; an alias shared by several reference actors, or name/aliases that disagree, give `null`). Display only: never changes the actor's name or attribution |
| GET | `/api/threat-actors/by-brand/:brandId` | Staff | Threat actors targeting a specific brand |
| GET | `/api/threat-actors/:id/threats` | Staff | Threats linked to actor via `threat_attributions` (Phase B — OTX/NEXUS/news) **OR** known ASN infrastructure |

All five `/api/threat-actors*` routes are `requireStaff` (analyst+, including the read-only `auditor` seat); a tenant `client` gets 403. They are cross-tenant (`/:id/threats` spans all brands, `/by-brand/:brandId` accepts any brand id). Tenants use the org-scoped `/api/orgs/:orgId/modules/threat-actor` routes instead.

## Intel

_Retired in PR-D (2026-10), no client after the Home views were removed in #1756: `GET /api/intel/hotlist`, `GET /api/insights/latest`, `GET /api/providers/movers`, `GET /api/providers/worst`, `GET /api/providers/improving` (all now 404; the frozen legacy `public/app.js` still references three of them)._

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/intel/multi-feed-consensus` | Staff | IPs flagged by ≥4 distinct `source_feed` values among active threats (placeholder IPs `''`/`0.0.0.0` excluded), top 50 by `feed_count` then `threat_count`. Response `{ success, data: [{ ip_address, feed_count, feeds: string[] (sorted), threat_count, brand_count, last_seen }], total }`. `cachedValue` 6h TTL (key `intel.multi_feed_consensus.v1`) — the query is effectively a full `threats` scan, so ≤4 D1 executions/day. The one lane kept from the retired `/api/intel/hotlist`. |
| GET | `/api/intel/identity-threats?window=7d\|30d` | Staff | Identity Provider Impersonation summary across all brands (docs/IDP_IMPERSONATION_PLAN_2026-10.md). `window` = `7d` (default) or `30d` (last N UTC days incl. today); anything else 400. Response `{success, data: {window, generated_at, kpis: {detections, detections_prev, brands_targeted, idps_impersonated, live, taken_down, lookalikes_flagged}, trend: [{day, count}], by_vector: [{vector, label, count, prev}], by_idp: [{idp, label, count, brands, prev}], top_brands: [{brand_id, brand_name, count, idps: string[] (provider labels)}], recent: [{threat_id, domain, brand_id, brand_name, idp (provider label), vector, status, created_at (ISO)}], mitre: [{id, name, tactic, vectors, count}]}}`. Family = `threats.technique IN (idp_tenant_abuse, idp_lookalike, device_code_phishing, oauth_consent_phishing)`; `live` = `status='active'`, `taken_down` = `status IN ('down','remediated')`; `detections_prev` / `prev` cover the same elapsed span shifted back one window (`[since − N d, now − N d)`), so a partial today is compared like-for-like; `lookalikes_flagged` = REAL detections only — `lookalike_domains` rows with `idp_lure` set, `registered = 1`, `status != 'benign'`, `first_seen` in window (partial index `idx_lookalike_idp_lure_live`), never seeded candidates; MITRE `count` = detections whose vector is in the technique's `vectors`. Indexed range on `idx_threats_technique_created` (migration 0288) — no full `threats` scan. `cachedValue` 300s, key `idp.summary.<window>`, read replica. |
| GET | `/api/intel/identity-threats/detections?window=&idp=&vector=&brand_id=&mitre=&limit=&cursor=` | Staff | IdP impersonation drill-down list (`handlers/identityDetections.ts`). All filters optional, AND-combined: `window` `7d` (default) \| `30d` (same window as the summary); `idp` = provider id (`okta\|entra\|onelogin\|auth0\|ping\|duo\|google\|generic_sso`; `entra` also matches device-code rows with no stored idp, as the summary resolves them); `vector` = `idp_tenant\|idp_lookalike\|device_code`; `brand_id`; `mitre` = an `IDP_MITRE` id (e.g. `T1557`) → that technique's vectors (∩ `vector`); `limit` 1..100 (default 25); `cursor` = opaque `next_cursor`. Any invalid value → 400. Response `{success, data: {items: [{threat_id, domain, url, brand_id, brand_name, idp (provider id), idp_label, vector, vector_label, status, severity, source_feed, created_at (ISO)}], next_cursor: string \| null, total}}`. Keyset pagination on `(created_at DESC, id DESC)`; cursor = base64url of the raw pair. Indexed range on `idx_threats_technique_created` (technique ∩ selected vectors, `created_at >= since`); idp / brand (`+target_brand_id`, deliberately unindexed) / cursor are residual. Page uncached (per-cursor keys never hit); `total` = `cachedCount` 120s, key `count.idp.detections.<window>.<since-day>.<idp>.<vectors>.<brand>`. Read replica. |
| GET | `/api/intel/identity-threats/detections/:threatId` | Staff | One IdP detection: list-item fields plus `technique`, `matched_lure` (classifier `matched` recomputed from host/URL/brand tokens; null when no lure is observable), `ttps: [{id, name, tactic, url}]` (`IDP_MITRE` entries for the vector; `url` = `https://attack.mitre.org/techniques/T1566/002/`), `infrastructure {ip_address, country_code, asn, hosting_provider: {id, name} \| null, ssl_cert_issuer}`, `registration {domain_created_at, domain_age_days (computed at read time as whole days from `domain_created_at` to now, floored, never negative; falls back to the stored `threats.domain_age_days` when `domain_created_at` is null/unparseable), weaponization_hours, weaponization_flag}`, `reputation {vt_checked, vt_malicious, gsb_checked, gsb_flagged, gsb_threat_type, greynoise_checked, greynoise_classification, seclookup_checked, seclookup_risk_score, surbl_listed, dbl_listed}` (value fields null until their `*_checked`; `surbl_listed` / `dbl_listed` are `true` or `null` only — never `false`, since pre-2026-11-14 "not listed" rows came from refused lookups; same rule on the raw `surbl_listed` / `dbl_listed` fields of the ops threat and brand threat-detail reads and the tenant threat list/detail, `lib/dnsbl-verdict.ts`), `timeline {first_seen, last_seen, created_at, enriched_at}` (ISO), `takedown {id, status, updated_at} \| null` (latest `takedown_requests` row with `source_type='threat' AND source_id=:threatId`, partial index `idx_takedown_requests_threat_source`, migration 0289), `cluster {id, name} \| null` (`threats.cluster_id` → `infrastructure_clusters.cluster_name`), `captures: [{id, status ('queued'\|'capturing'\|'captured'\|'failed'\|'blocked'\|'expired'), queued_at, captured_at, expires_at, final_url, http_status, page_title, redirect_chain: string[], form_action_hosts: string[], anti_bot_wall (`offsite_redirect` \| `cf_challenge` \| `blank_page` \| null; `offsite_redirect` = the scanner was bounced to a known decoy front door — stored as `blocked`, never linked as takedown evidence), error, screenshot_desktop_url, screenshot_mobile_url, html_download_url, sha256: {desktop, mobile, html}, kit_matching: {ruleset_commit, evaluated_at, status ('complete'\|'truncated'\|'partial'\|null), matches: [{rule_id, title, tags: string[], approximate_fields: string[], subset_fields: string[], ruleset_commit, matched_at}], attribution}}]` (phishing page captures, docs/PHISH_PAGE_CAPTURE_SPEC_2026-10.md — newest first, max 5, `[]` when none; captures belong to the threat directly OR via `page_capture_targets` aliases — a threat the 7-day target dedup attached to another threat's capture shows that capture; aliases are purged after 14 days, after which only direct captures remain; the three URLs are staff API paths below, null unless that object is stored; timestamps ISO; indexes `idx_page_captures_threat_created` / `idx_page_capture_targets_threat`, migration 0290). `kit_matching` = phishing-kit rules from the vendored IOK ruleset that matched the capture's stored evidence (rendered HTML, title, final URL, redirect chain and, since migration 0335, the capture's network evidence; `lib/iok-engine.ts`, migration 0333, `page_capture_kit_matches`): `ruleset_commit` / `evaluated_at` / `status` null = never evaluated (older captures, off-site decoys, a failed evaluation). `status`: `complete` = every rule saw all the evidence, so `matches: []` means nothing matched; `truncated` = every rule ran but input was clipped (1M chars of HTML, 256K per regex, list caps), so an empty list is not conclusive; `partial` = the work budget ended the run and only some rules ran (matches found so far are listed). `approximate_fields` = the non-exact evidence fields the rule reads on THAT capture; `[]` = exact fields only. `subset_fields` (⊆ `approximate_fields`) = the fields that are incomplete evidence rather than over-matchable approximations: the match is real, but other rules may have been missed (`title` / `js` / `css` / `cookies`, and `html` / `headers` / `requests` when a cap, a lossy charset or a later JS navigation cut them); the rest of `approximate_fields` can over-match (older captures' `html` / `requests`); rows written before the column was added report `title` / `js` / `css` only (stored in `page_capture_kit_matches.subset_fields_json`, migration 0335). On a capture stored with network evidence (migration 0335, `page_captures.net_evidence_status` complete / partial) `html` is the main response as served, `headers` its headers and `requests` the browser's own request log, all exact unless a cap cut them; `cookies` (page origin only) is a subset. On an older capture, or one whose network evidence failed, `html` and `requests` are approximations that can over-match (`html` is the rendered DOM, `requests` is URLs the page's markup references) and `headers` / `cookies` have no data. `title` / `js` / `css` are always subsets. A rule that negates a field is evaluated only where that field is exact. The network evidence itself (header and cookie values, raw body, request log) is never returned by any API. ≤ 50 matches; rows are deleted when the capture expires; `attribution` is always `"Rules: IOK by phish.report (ODbL)"` and must be shown with the matches. CONTEXT ONLY — matches never raise alerts or change severity/triage, and this staff route is their only reader (no tenant or public API returns them; pinned by `test/iok-kit-matches-exposure.test.ts`). 404 when the threat is missing or its technique is not in the IdP family. Uncached; one PK read + one takedown lookup + one capture lookup in parallel, then one kit-match PK read (`capture_id IN (…)`, skipped when there are no captures; a failure there returns `matches: []`), read replica. |
| POST | `/api/intel/identity-threats/detections/:threatId/capture` | `edit_alerts` (super_admin, admin, analyst, support) | Manual "Capture now" for an IdP detection (`handlers/pageCaptures.ts`). Queues a headless-browser capture of the threat's `malicious_url` (else `https://<malicious_domain>/`) for the `*/10 * * * *` page_capture agent. 202 `{success, data: {id, status: 'queued'}}`; 404 when the threat is missing / not IdP-family (same contract as the detail route); 422 when it has no capturable URL; 409 when a capture for the threat is already `queued`/`capturing` (one open row per threat — partial unique index); 429 past 20 requests/hour/user (KV `rl:page_capture:<user>:<hour>`). Audited `page_capture_requested` (resource `threat`, details `capture_id`, `target_url`). |
| GET | `/api/intel/captures/:id/screenshot?variant=desktop\|mobile` | Staff | Streams a capture screenshot from the PRIVATE R2 bucket `averrow-phish-captures` (`variant` default `desktop`; anything else 400). `Content-Type: image/png`, `Cache-Control: private, max-age=3600`, `X-Content-Type-Options: nosniff`. 404 for an unknown/malformed id or a variant that was not stored (or expired — after 180 days the sweep nulls the keys plus `final_url` / `page_title` / redirect chain / form hosts, keeps the hashes, clears any `takedown_requests.screenshot_url` pointing at the capture, and tombstones its `takedown_evidence` rows — links nulled, `metadata_json = {"expired":true}`). `takedown_requests.screenshot_url` is a staff path and is always `null` in tenant takedown responses; 503 when the bucket binding is absent. |
| GET | `/api/intel/captures/:id/html` | Staff | Downloads the rendered page HTML (≤ 2 MB, attacker-controlled) as evidence — NEVER served as `text/html`: `Content-Type: application/octet-stream`, `Content-Disposition: attachment; filename="capture-<id>.html.txt"`, `Content-Security-Policy: sandbox` (kept by the security-header middleware), `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`. 404 / 503 as the screenshot route. The SHA-256 to verify it against is in the detail's `captures[].sha256.html` and the capture's `meta.json`. |
| GET | `/api/intel/critical-banner` | Staff | Prioritized "Critical Intelligence" events (provider surges, bursts, mass-impersonation IPs, new campaigns, falls back to open-critical alerts). Powers the red banner on Home — replaces the bare `alertStats.critical` count that conflated severity with operator concern. Cached via cachedValue `staleWhileRevalidate` (`cv:intel:critical-banner:v3`): live requests serve an entry ≤60s old as-is, an older one (≤20 min) at once while the refill-lock holder refreshes it in the background; warmed by Navigator Phase B. |
| GET | `/api/trust-scores` | Staff | Trust score history |
| GET | `/api/social-iocs` | Staff | Social IOCs |

## Spam Trap

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/spam-trap/stats` | Admin | Spam trap statistics |
| GET | `/api/spam-trap/captures` | Admin | Captured phishing emails |
| GET | `/api/spam-trap/captures/brand/:brandId` | User | Brand-specific captures |
| GET | `/api/spam-trap/captures/:id` | Admin | Single capture detail |
| GET | `/api/spam-trap/sources` | Admin | Spam sources |
| GET | `/api/spam-trap/campaigns` | Admin | Seed campaigns |
| POST | `/api/spam-trap/campaigns` | Admin | Create seed campaign |
| POST | `/api/spam-trap/campaigns/:id/execute` | Admin | Execute seed campaign |
| PUT | `/api/spam-trap/campaigns/:id` | Admin | Update seed campaign |
| GET | `/api/spam-trap/seeding-sources` | Admin | Seeding source inventory |
| GET | `/api/spam-trap/addresses` | Admin | Trap addresses |
| POST | `/api/spam-trap/seed/initial` | Admin | Initial trap seeding |
| POST | `/api/spam-trap/strategist/run` | Admin | Run seed strategist |
| POST | `/api/spam-trap/reparse-auth` | Admin | Re-parse DMARC / DKIM / SPF fields on existing captures |
| POST | `/api/spam-trap/seeds/:id/retire` | Admin | Soft-retire a dead seed address (Wave-1 PR-AB) |
| GET | `/api/spam-trap/insights` | Admin | Bundled trends / correlations / strategy datasets (Wave-4 PR-AE) |
| GET | `/api/admin/seed-domains` | Admin | List seed-domain config (Wave-2.1 PR-AF) |
| POST | `/api/admin/seed-domains` | Admin | Add seed domain to auto-seeder rotation |
| PATCH | `/api/admin/seed-domains/:domain` | Admin | Update status / pages / notes |
| DELETE | `/api/admin/seed-domains/:domain` | Super-admin | Hard delete (prefer status='retired') |
| GET | `/api/admin/abuse-mailbox` | Super-admin | Averrow self abuse-mailbox summary (PR-AA) |
| GET | `/api/admin/abuse-mailbox/messages` | Super-admin | Averrow self abuse-mailbox messages list |
| GET | `/api/admin/abuse-mailbox/messages/:id` | Super-admin | Per-message detail with raw body / headers / URL list / attachments (PR-AS) |
| POST | `/api/admin/abuse-mailbox/messages/:id/unthrottle` | Super-admin | Clear rate-limit flag on a message + queue for next classifier pass (PR-AT) |
| PATCH | `/api/admin/abuse-mailbox/messages/bulk-status` | Super-admin | Bulk triage: `{ ids: string[], status }` — one UPDATE over up to 200 message ids (scoped to the Averrow self-org). Returns `{ requested, updated, status }`; unknown ids are skipped |
| PATCH | `/api/admin/abuse-mailbox/messages/:id/status` | Super-admin | Update message status (new / investigating / resolved / dismissed) — PR-BD |
| GET | `/api/admin/abuse-mailbox/intel` | Super-admin | Aggregated intel summary from `deep_analysis` rows: active campaigns, recent takedown recommendations, top hosting providers, 7d/30d analyzed counts (PR-BD) |
| POST | `/api/admin/abuse-mailbox/run-classifier` | Admin | Drain the abuse-mailbox pile in cron order: deterministic rules pass (newest first), then the AI classifier (`?limit=&offset=`; offset applies to the AI pass). Idempotent on retry; parse-failure rows stay `pending`; emails only via the atomic determination claim. Response: AI-pass fields at top level plus `rules` and `ai` objects |

## Data Export

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/export/alerts` | Staff | Export `signal_alerts` as CSV (header-only when empty). The former fallback that exported high-risk `scans` rows was removed with the URL-scan retirement (2026-10-04). |
| GET | `/api/export/stix/:brandId` | Staff | STIX 2.1 bundle export for any brand (ops). Customers use `GET /api/orgs/:orgId/export/stix` |
| GET | `/api/export/stix/:brandId/indicators` | Staff | STIX indicators only (ops) |

## Admin

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/admin/stats` | Admin | Platform statistics |
| GET | `/api/admin/dashboard` | Admin | Tier 2a landing snapshot — ONE KV-cached composite (`cv:admin:dashboard_snapshot:v3:{sa,admin}`, cachedValue `staleWhileRevalidate`: live requests serve an entry ≤75s old as-is — the client polls every 75s — and an older one (≤1200s) at once while the refill-lock holder refreshes it in the background; `PATCH /api/admin/budget/config` deletes both keys) the `/admin` landing reads instead of fanning out to ~6 endpoints. Composes reused, already-cached slices (system-health, budget status+breakdown, feed at-risk, pipeline verdict, email-security). Each slice is independently nullable: a partial source failure degrades that slice to `null` (frontend treats null as "unknown", never "healthy"), never a 500. Additive — underlying endpoints unchanged. Warmed by Navigator Phase B as super_admin; a super_admin compute also writes the plain-admin key (same snapshot, `threat_health: null`), so both variants stay warm. |
| GET | `/api/admin/pipeline-status` | Admin | Pipeline backlog counts with trend direction, owning agent, last run time. Reads from pre-computed backlog_history + agent_runs — no COUNT queries on threats. 5-min KV cache. |
| GET | `/api/admin/pipeline-status/:id` | Admin | Per-pipeline drill-down detail |
| GET | `/api/admin/metrics/d1-budget` | Admin | `/admin` Cost & Budget tab — D1 read/write budget section |
| GET | `/api/admin/metrics/ai-spend` | Admin | `/admin` Cost & Budget tab — AI spend breakdown. Returns `windows` (24h/7d/30d totals), `by_agent_30d` (legacy top-20-by-cost rows), `by_agent` (per-agent rows for ALL three windows, each with `out_in_ratio` = output/input), `daily_30d` (all-agent daily series), and `cartographer_daily_30d` (cartographer-only daily series). Superset that absorbs the cost-optimization per-agent/out:in/cartographer view. 4 `budget_ledger` scans, 5-min KV cache. |
| GET | `/api/admin/metrics/geo-coverage` | Admin | `/admin` Geo Coverage tab |
| GET | `/api/admin/metrics/feed-failures` | Admin | `/admin` Feeds tab — feed failure rates |
| GET | `/api/admin/marketing-analytics` | Admin | Marketing page analytics + AI visibility. `?hours=` clamps to 1..168 (default 24). Returns `MarketingVisibility`: `windowHours`, `humanViews`, `aiCrawlerViews`, `otherBotViews`, `aiReferralSessions`, `ctaClicks`, `contactSubs`, `topPages[]` (`{page, views}`), `aiCrawlerBreakdown[]` (`{crawler_name, hits}`), `aiReferralBySource[]` (`{ai_source, sessions}`). Shares `fetchMarketingVisibility` with the daily briefing (Section 9). |
| GET | `/api/admin/health` | Admin | System health |
| GET | `/api/admin/budget/ledger-health` | Admin | Budget ledger fill diagnostic — surfaces per-call-site rows in the last 24h, flags any expected agentId that has not landed a row, and returns BudgetManager.getStatus() so operators can spot-check monthly_spend / throttle_level after the wrapper refactor. |
| GET | `/api/admin/metrics/ai-cost-optimization` | Admin | Measurement endpoint for the AI cost-reduction plan. Returns per-call efficiency metrics (calls, in/out tokens, cost) for the three focus agents (cartographer, analyst, sentinel) across 24h/7d/30d windows, plus cartographer's 30-day daily series + a static lever roster (id, title, target_agent, status, estimated_savings, indicator). No longer powers a UI panel — the standalone Cost Optimization tab was folded into AI Spend (`CostOptimization.tsx` deleted from `averrow-ops`); `/api/admin/metrics/ai-spend` now covers these metrics in-app (see that row above). Endpoint stays live to back the internal CLI route below. 5-min KV cache. |
| GET | `/api/internal/metrics/ai-cost-optimization` | AVERROW_INTERNAL_SECRET | Internal mirror of `/api/admin/metrics/ai-cost-optimization` for programmatic / CLI access (see `scripts/ai-cost-optimization.sh`). |
| GET | `/api/admin/platform-diagnostics` | Super Admin | Comprehensive platform diagnostics for programmatic consumption. Returns enrichment pipeline state (stuck pile, cartographer queue, enriched counts), per-feed failure rates with auto-pause risk, per-agent run counts, backlog trends, AI spend, cron health, stalled agents. Accepts `?hours=N` (default 6, floored at 1, max 168). `velocity.coverage` (endpoint_version 10) splits the NULL-derived `not_computable` bucket into `no_registration_date` (inherently not computable) vs `unstamped_candidates` (`POST /api/admin/velocity/backfill` hasn't swept them) — `stamped_pct_of_candidates === 0` means the backfill has never run. `page_analysis` (endpoint_version 11) adds the Lane 3 Phase 1 shadow-mode blocks `ai_build` (per-signal firing rates, `class_a_cap_hits`, `escalations_any` / `escalations_attributable`, `persisted_delta_drift`), `exfil` (sink-host mix + distinct bot/webhook ids — host and non-secret id only, never a full sink URL) and `generator` (weight-zero builder mix), plus `page_analysis.truncated` which flags that the single bounded pass over `lookalike_domains` hit its row cap and every count below it is a lower bound. `ai_health` is the "is AI actually working" block (distinct from `ai_spend_24h`, which is cost only): `last_ledger_row_at`, `hours_since_last_call`, `window_hours`, `per_agent[]` (`attempted` / `succeeded` / `skipped` / `last_run_at` / `first_failure_kind` / `first_error`, over the `?hours=` window, counter-instrumented agents only) and `agents_all_failing[]`. `agent_mesh.paused[]` (endpoint_version 14) lists every `agent_configs` row with `enabled = 0` (tripped breakers `paused_reason = 'auto:consecutive_failures'` and manual pauses) — `agent_id`, `paused_reason`, `paused_at`, `paused_after_n_failures`, `consecutive_failures`, `hours_paused`, `last_error` / `last_error_at` (newest non-null `agent_runs.error_message` among the agent's last 20 runs); `agent_mesh.summary.paused_count` is its length. If that read fails the endpoint still returns: `paused` is `[]`, `paused_count` is `null` and `agent_mesh.paused_error` carries the error message. A paused agent writes no `agent_runs` rows, so it never appears in `per_agent`. Per-job D1 attribution (endpoint_version 16): `d1_hourly[]` is per-UTC-hour account-wide `rows_read` / `rows_written` (unsampled `d1AnalyticsAdaptiveGroups`, summed across every D1 database, plus a `per_database[]` split), oldest hour first (additive, 2026-11: every `per_database[]` row in `d1_hourly`, `d1_billing_cycle` and `d1_recent_window` also carries `name` / `store` from the DB registry, `lib/db-registry.ts` `storeForDatabaseId` — both `null` for a database outside the registry), current partial hour included, window = `?hours=` capped at 48; `d1_hourly_error` is `null` or the fetch/setup error. `d1_attribution_hourly.hours[]` gives, for the same whole-hour buckets and with the same `YYYY-MM-DDTHH:00:00Z` hour labels (so the two blocks join on `hour`), the top 10 Analytics Engine endpoints with the per-job prefixes written by `lib/d1-meter.ts` — `agent:<agent_id>` (every `executeAgent` / `runSyncAgent` run) and `agent:<agent_id>:bg` (its `ctx.waitUntil` tail when it was dispatched with an execution context), `cron:<cron expression>` (non-agent work of a scheduled invocation up to `handleScheduled` returning) and `cron:<expr>:bg` (non-agent `ctx.waitUntil` work after that), `workflow:<name>` (one point per Workflow step; the GeoIP refresh Workflow is not metered) — each with `rows_read`, `rows_written`, `queries`, `points`. Meter layers are exclusive: an agent dispatched by a cron invocation, by Flight Control or by a Workflow is counted only in its own `agent:` row, so all per-job rows are disjoint and can be summed; that hour's `d1_hourly.rows_read` minus the sum is unmetered traffic (HTTP handlers, the GeoIP import). The `:bg` split is by time. `d1_attribution_24h` now weights every aggregate by AE `_sample_interval` and returns the top 40 endpoints (was 20). Overload safety (endpoint_version 17, after the 2026-11-08 `D1 DB is overloaded` failures): main-DB reads run one at a time, never as one parallel fan; the whole-table sections are KV-cached with single-flight refill — `enrichment_pipeline` headline counts 30 min (so `enriched_last_hour` can lag up to ~30 min), `platform_totals` and `alerts.by_tier` 1 h, `cartographer_exhausted_by_feed` 5 min; windowed `agent_runs` / `feed_pull_history` reads seek the `started_at` indexes from migration 0319. Every section fails soft: if a read fails, its section keeps an empty / zero / `null` fallback and a top-level `<section>_error` key (e.g. `agent_mesh_error`, `enrichment_pipeline_error`, `platform_totals_error`) carries the message, instead of the whole endpoint returning 500. No `*_error` key means that section read cleanly. **endpoint_version 19 (additive):** `databases` block — the `GET /api/internal/databases?window=24h` payload (null + `databases_error` if it failed outright). The D1 attribution AE points are now written one per (endpoint, store) (`lib/analytics.ts` point shape v2: blob2 = store, double4 = overloads, double5 = other D1 errors, double6 = record weight); row sums are unchanged, `request_count` / `points` now count records (double6-weighted), and `d1_attribution_hourly` also lists `feed:<feed_name>` rows (each feed pull is its own exclusive meter layer). |
| GET | `/api/internal/platform-diagnostics` | AVERROW_INTERNAL_SECRET | Same as above, accessible via `Authorization: Bearer $AVERROW_INTERNAL_SECRET` for programmatic/CLI access without JWT. |
| GET | `/api/admin/platform-status` | Super Admin | 30-day rolling uptime rollup across three categories (Feeds, Agents, Processing) plus a realtime (last-6h) state for the Home banner. Replaces the static "ALL SYSTEMS OPERATIONAL" lie that hid the 50cb1e4 ingest blackout. Cached 60s in KV; pass `?refresh=1` to bypass. Used by the Home banner and (Phase 3) public status page. |
| GET | `/api/internal/platform-status` | AVERROW_INTERNAL_SECRET | Same as above, accessible via `Authorization: Bearer $AVERROW_INTERNAL_SECRET` for the averrow-mcp server and the (Phase 3) public status page Worker. |
| GET | `/api/admin/notification-delivery-audit` | Super Admin | Per-channel delivery audit for platform_* notifications. Reads `notification_deliveries` (migration 0131) and reports which channels (in_app / push / email) succeeded, failed, or were skipped per notification, plus a `delivery_health` rollup and a `stale` flag for unread platform alerts older than 6h. Built after 50cb1e4 to verify platform alerts actually reach humans. Accepts `?days=N` (default 7, max 30). |
| GET | `/api/internal/notification-delivery-audit` | AVERROW_INTERNAL_SECRET | Same as above for programmatic / MCP access. |
| POST | `/api/admin/integrations/rewrap` | Super Admin | One-shot bulk re-encryption of `org_integrations.config_encrypted` with the current `INTEGRATION_CONFIG_KEY`. Idempotent: legacy plaintext rows are wrapped, already-v1 rows round-trip with a fresh nonce. Returns `{ total, rewrapped, already_v1, errors[] }`. Run once after deploying WS-B #4; safe to re-run. |
| GET | `/api/admin/incidents` | Super Admin | List incidents (migration 0132). `?status=open` filters to non-resolved. `?visibility=public\|internal` filters by exposure. Returns severity/status pivoted with parsed `affected_components`. Auto-created from critical platform_* notifications + manually creatable. |
| POST | `/api/admin/incidents` | Super Admin | Create a manual incident. Body: `{ title, description?, severity?, status?, affected_components? }`. |
| GET | `/api/admin/incidents/:id` | Super Admin | Incident detail + full update timeline (operator + system rows). |
| POST | `/api/admin/incidents/:id/updates` | Super Admin | Append an operator update. Body: `{ message, status?, visibility?, public_message? }`. If `visibility='public'`, `public_message` is required (returns 400 otherwise). If `status` is set, transitions the incident as part of the same write. |
| PATCH | `/api/admin/incidents/:id/updates/:updateId` | Super Admin | Edit an existing update's public copy. Works on operator AND auto-stored system rows so the auto-create trigger / recovery sweep messages can be promoted. Body: `{ public_message: string \| null, visibility? }`. Pass `public_message: null` to clear. Logs a system update for audit. |
| POST | `/api/admin/incidents/:id/transition` | Super Admin | Status-only transition without a message. Body: `{ status }`. Logs a system update for audit. |
| POST | `/api/admin/incidents/:id/promote` | Super Admin | Flip visibility internal↔public AND/OR edit `public_title` / `public_details`. Promoting to public requires a non-empty `public_title` (200/2000 char caps). |
| GET | `/api/admin/cartographer-health` | Super Admin | Focused Phase 0 enrichment diagnostic. Returns migration sanity (column + index for migration 0110), attempts histogram, queue / exhausted / stuck-pile counts, throughput (1h / 6h / 24h), recent runs, and ip-api yield per recent batch with computed avg_yield_pct. |
| GET | `/api/internal/cartographer-health` | AVERROW_INTERNAL_SECRET | Same as above, accessible via `Authorization: Bearer $AVERROW_INTERNAL_SECRET` for programmatic/CLI access (used by `scripts/cartographer-health.sh`). |
| GET | `/api/admin/d1-health` | Super Admin | Database-level D1 diagnostic (core DB, read replica). Returns DB size (page_count × page_size), per-table row counts (top N, default 20), index counts (incl. partial), schema version, FK enforcement state, applied migrations, sample query latency. Accepts `?check_fk=true` to run `PRAGMA foreign_key_check` (slow — gated). Accepts `?top_n=N` (max 50). **endpoint_version 2 (2026-11):** all reads are sequential; whole response KV-cached 10 min per `check_fk` value (`cv:d1_health.v2.fk{0,1}`, single-flight refill; `top_n` slices the cached list). A degraded snapshot — size PRAGMAs null or more than 3 failed reads — is cached 60 s, and one with an empty table list is not cached; additive top-level `read_errors` counts failed reads and `_meta.cache_ttl_seconds` reports the TTL actually applied (0 = not cached). Per-table `rows` is an ESTIMATE unless `rows_exact` is true: additive `rows_estimate` (rowid tables: the LARGER of the sqlite_stat1 leading number — only as fresh as the last ANALYZE — and `MAX(rowid)`, which overshoots after deletes; WITHOUT ROWID: stat1 only), `rows_exact`, `estimate_source` (`count`/`sqlite_stat1`/`max_rowid`/null), `stat_rows`, `max_rowid`, `estimate_divergent` (stat1 < `max_rowid` / 2 — stat1 likely stale). An exact `COUNT(*)` runs only when `MAX(rowid)` is < 100K (WITHOUT ROWID: stat1 < 10K), within a 1M-row budget per compute. `inventory.total_rows` mixes both; additive `inventory.estimated_table_count`. `query_latency` now times primary-key probes (`brands_pk_probe_ms`, `threats_pk_probe_ms`); `brands_count_ms` and `threats_recent_10_ms` are kept as always-`null` (deprecated). `_meta.cache_ttl_seconds` added. |
| GET | `/api/internal/d1-health` | AVERROW_INTERNAL_SECRET | Same as above for programmatic/CLI access (used by `scripts/d1-health.sh` and the `d1_health` MCP tool). |
| GET | `/api/databases?window=1h\|24h\|cycle` | Staff | Ops **Databases** page payload (`lib/db-health.ts`, `handlers/databases.ts`). `window` (default `24h`; anything else → 400) affects only `edges` and each database's `top_jobs`. Returns `{success, data: DatabasesPayload}`: `generated_at`, `window`, `summary` (`live` = registry stores bound in this environment, `proposed`, `total_bytes`, `largest_share_pct`, `cycle_rows_read`, `cycle_pct_of_plan` vs 25B — account-wide, `cycle` {`start`, `end`, `days_total`} — the current Cloudflare billing cycle (00:00 UTC on the 18th to the end of the 17th), used by the UI to compare each store's last 24 h with the cycle's daily average (additive; absent on a payload cached before it shipped), `overloads_24h` — null until the per-store meter has data, `overloads_scope: "metered_jobs"` — overload counts cover only meter-wrapped jobs (agent/cron/feed/workflow/job), not HTTP handlers, `thresholds` {`warn_size_fraction` 0.5, `critical_size_fraction` 0.8, `warn_days_to_cap` 180, `overloaded_min` 5} — the exact values the status rules use), `databases[]` per registry store (`store` core/audit/geo/dnsq/telemetry/archive, `name`, `binding`, `role`, `label`, `status` healthy/warning/overloaded/unknown + `status_reasons[]`, `size_bytes`/`cap_bytes`/`size_source` from `lib/db-sizes.ts`, `tables`, `growth_bytes_per_day` + `days_to_cap` from a least-squares fit over the newest ≤14 daily size samples — null with < 3, `size_history[]` ≤90 daily points, `reads_/writes_` `6h`/`24h`/`cycle` from CF GraphQL per database id — resolved only against this environment's ids, so staging/dev traffic on the same account is excluded, `hourly[]` last 24 h with per-store `overloads`, `overloads_24h`, `top_tables[]` (top 10 from the daily inventory), `top_jobs[]` (top 8 meter sources in the window), `note`; the telemetry card also carries `route` `core`|`telemetry` — which DB serves the telemetry tables now — and `route_source` (`kv`|`cached`|`cold_default`|`unset`, where that route came from), from `lib/db-route.ts` (KV `db_route:telemetry`, 60 s in-isolate cache, stamped after the 10-min base cache); while bound and routed to core its `note` is `Not yet in use — writes still go to core`), `proposed[]` (static list of planned databases; empty since telemetry + archive went live, and the page then renders no proposed section) and `edges[]` (`source`, `kind` agent/feed/cron/workflow/http, `store`, `rows_read`, `rows_written`, `queries`, `overloads`; `:bg` tails folded into their source). Status rules: `overloaded` = ≥5 overload rejections in 24 h; `warning` = size ≥ 50% of cap, `days_to_cap` < 180, 1–4 overloads, or zero writes this cycle on a store that should be written (core, dnsq — audit is append-only and rarely written, geo only on MaxMind releases; telemetry/archive once their writers exist); `unknown` = size not measured. Fail-soft: a failed section leaves its fields null/empty and adds a top-level `<section>_error` (`sizes`, `size_history`, `inventory`, `usage_6h`, `usage_24h`, `usage_cycle`, `hourly`, `overloads`, `edges`) whose value is a fixed category, never upstream text: `setup_required`, `timeout`, `cf_graphql_http_<status>`, `cf_graphql_error`, `ae_sql_http_<status>`, `ae_sql_error`, `internal_error` (the full error is logged). A 500 returns `databases payload unavailable`. A section failure caches the base for 60 s instead of 10 min. KV-cached 10 min with single-flight refill (`databases.base.v2` + `databases.edges.v1.<window>`). D1 reads: one `sqlite_master` table count per bound store per sizes-cache refill (the CF list reports `num_tables` 0), plus the PRAGMA size fallback when the CF API is unavailable. |
| GET | `/api/internal/databases?window=1h\|24h\|cycle` | AVERROW_INTERNAL_SECRET | Same as above for programmatic/CLI access. The 24h payload is also the `databases` block of `/api/internal/platform-diagnostics` (endpoint_version 19). |
| GET | `/api/internal/cf-zone-introspect?zone=<hostname>` | AVERROW_INTERNAL_SECRET | Read-only Cloudflare zone debug. Uses the worker's CF_API_TOKEN to enumerate DNS records, Workers Routes, Page Rules, and Custom WAF rules for the given zone, plus probes the public URL to capture edge-level response headers (deny-reason etc.). Each section fails independently with the CF error message when the token lacks the required scope. |
| POST | `/api/admin/leads/:id/qualified-report` | Super Admin | Generates the full prospect report for a `scan_leads.id` (`createQualifiedReport`, content `"full"`; `POST /api/leads` auto-delivery uses the same builder with content `"scan_only"`). Aggregates brand-scoped active threats (no feed/source names), hosting providers (name + count, no ASN), countries, campaigns, email security (from the lead's free scan when present), registered lookalike names (free scan ∪ `lookalike_domains.brand_id`; count and names both exclude `status='benign'`), a count-conditional summary + plan (qualified_report agent, deterministic fallback), "what Averrow would watch", and an illustrative analyst-time estimate (no breach-prevention figure). Email posture is re-scanned at build time when the cached `email_security_scans` row is older than 14 days (time-boxed, falls back to cached values). Returns `share_url` (token-gated, 30-day TTL), `risk_grade`, `expires_at`. |
| GET | `/qualified-report/:token` | (token only) | Public view of a generated qualified report. Token is a 32-byte URL-safe random id from the generate response; presence + non-expired = access. Returns server-rendered HTML with print-friendly styling. |
| POST | `/api/admin/leads/:id/outreach` | Super Admin | Sends a templated outreach email to the lead's email via Resend (from `sales@averrow.com`). Embeds the most recent qualified-report share URL + risk grade + top 3 key findings. **Domain check:** a full report is only emailed when the lead's email host is exactly the scanned domain (`emailMatchesScannedDomain`, the same rule as lead-form auto-delivery). For any other address the email carries a scan-only report — the lead's most recent active one, else a fresh one built on demand (`generated_by` = the staff user); if none can be built → 409, nothing sent. Full reports stay viewable by staff. Returns 400 if the address is verified and no active qualified report exists. Updates `scan_leads.outreach_sent_at` + `outreach_email_id`. Response adds `content` (`full`/`scan_only`) and `domain_verified`. |
| POST | `/api/admin/leads/:id/qualified-report/renew` | Super Admin | Renews the most recent qualified report for a `scan_leads.id`: rebuilds the payload with fresh data and re-stamps `expires_at` to 30 days out, **keeping the existing `share_token`** so a link already sent to the prospect stays alive through a long sales cycle. A scan-only report (auto-delivered `generated_by='auto:lead_capture'`, or staff-sent to an unverified address) stays scan-only when renewed; generate a new report for full content. Renewing an auto-delivered report also resets its `created_at`, so its 90-day retention runs from the new snapshot. Returns 404 if no report has ever been generated for the lead. Returns `{ report_id, share_url, share_token, expires_at, risk_grade, renewed: true }`. |
| POST | `/api/admin/leads/:id/report-and-outreach` | Super Admin | One-click: generates a fresh qualified report AND emails it to the prospect in a single call (composes the generate + outreach handlers). On generate failure, returns that error and does not send. Otherwise returns the outreach response (`sent_to`, `email_id`, `share_url`, `content`, `domain_verified`). The generated report is full (for the console); when the lead's email host is not exactly the scanned domain, the email carries a fresh scan-only report instead, never the full one. |
| POST | `/api/admin/leads/:id/convert-to-tenant` | Super Admin | Converts a qualified lead into a tenant organization. Creates `organizations` row + adds super_admin as owner-role `org_members` row + correlates/creates brand row + adds to `monitored_brands` for tenant scope. Updates `scan_leads.status='converted'`. Returns `{ org_id, slug, invite_code, brand_id, brand_was_created }`. |
| GET | `/api/internal/system-health` | AVERROW_INTERNAL_SECRET | Internal mirror of `/api/admin/system-health` for MCP server access. |
| GET | `/api/internal/pipeline-status` | AVERROW_INTERNAL_SECRET | Internal mirror of `/api/admin/pipeline-status` for MCP server access. |
| GET | `/api/internal/stats` | AVERROW_INTERNAL_SECRET | Internal mirror of `/api/admin/stats` for MCP server access. |
| GET | `/api/internal/budget/status` | AVERROW_INTERNAL_SECRET | Internal mirror of `/api/admin/budget/status` for MCP server access. |
| GET | `/api/internal/budget/ledger-health` | AVERROW_INTERNAL_SECRET | Internal mirror of `/api/admin/budget/ledger-health` for MCP server access. |
| GET | `/api/internal/agents/:name/health` | AVERROW_INTERNAL_SECRET | Internal mirror of `/api/agents/:name/health` for MCP server access. |
| GET | `/api/admin/users` | Admin | List users (`?q=` name/email search, `?role=`, `?status=`, `limit`/`offset`; `total` respects the active filters). Consumed by the Platform Users admin page (`/admin/platform-users`, Governance → Users tab) |
| PATCH | `/api/admin/users/:id` | Admin | Update user. 400 when changing a non-staff user to a staff role (anything but `client`) while they hold an active `org_members` row — no tenant-affiliated staff (PR-F); the lead-conversion placeholder owner row (`provisioned_by='lead_conversion'`) is ignored only while its user is staff, and status-only / same-role PATCHes never 400. 403 unless the caller is `super_admin` when the requested role OR the target's current role is `admin`/`super_admin` (covers status changes of those accounts too); self role change is 400. A staff → `client` change deactivates the user's active lead-conversion placeholder rows in the same D1 batch (audited `lead_conversion_placeholder_removed`). Any actual role change, and any non-active `status` (`suspended` / `deactivated`), sets `forced_logout:<id>` in KV, revoking the user's live tokens; every committed change also drops requireAuth's `auth_user:<id>` status cache (KV + that isolate's memo; other isolates' 15s memo entries lapse on their own). The stamp is a read-modify-write (`writeForcedLogout`) that keeps revoked session ids already listed. If that KV write fails the change still stands and the response is 200 with `revocation_pending: true` + `warning` (audited `user_role_change_revocation_failed`) — re-run force-logout. 409 when the user's role changed between the handler's read and its write (retry). A non-staff → staff change also re-checks the org-membership rule in the write itself: a membership added after the pre-check → 409 (audited `user_role_change_refused_org_member`). |
| GET | `/api/admin/sessions` | Admin | Active sessions |
| POST | `/api/admin/users/:id/force-logout` | Admin | Force logout user |
| GET | `/api/admin/invites` | `manage_invites` (sales, admin, super_admin) | List **staff** invites (`org_id IS NULL`; `?status=`, `limit`/`offset`). Org invites are listed per org via `GET /api/orgs/:orgId/invites`. |
| POST | `/api/admin/invites` | `manage_invites` (sales, admin, super_admin) | Create invite. Handler-level check: only super_admin may invite `admin` / `super_admin` roles. |
| DELETE | `/api/admin/invites/:id` | `manage_invites` (sales, admin, super_admin) | Revoke a **staff** invite (`org_id IS NULL`). An org invite id is 404 here: org invites are revoked via `DELETE /api/orgs/:orgId/invites/:inviteId`, which applies the owner-seat rule. |
| GET | `/api/admin/audit` | Staff, `view_audit` (admin, super_admin, analyst, auditor) | Audit log (filters: `outcome`, `action`, `resource_type`, `window`, `search`, `since`/`until`, `limit`/`offset`). Response includes `stats` (today / failures / denied / unique_actions) and `resource_types`, computed over the FULL filtered set — the UI stat cards and resource-type filter no longer derive from the visible page |
| GET | `/api/admin/audit/export` | Staff, `view_audit` (admin, super_admin, analyst, auditor) | Export audit log |
| GET | `/api/admin/brands` | Admin | List all brands (admin). `?q=` (name/domain substring), `?source=`, `?sort=threat_count` (default) \| `name` \| `created`, `?limit=` (≤200), `?offset=`. `threat_count` / `active_threats` read the pre-computed `brands.threat_count` / `brands.active_threat_count` columns (no `threats` join). The two refresh on different schedules, so `threat_count` is floored at the active count (`MAX(threat_count, active_threat_count)`) and never reads below `active_threats`; the default sort walks `idx_brands_threat_count` on the stored column. Unfiltered `total` comes from the shared `count.brands.total` counter (1h); the `sources` breakdown is cached 5 min (`cachedValue` key `admin.brands.sources`). Returns `{ success, data: [{ id, name, canonical_domain, sector, source, first_seen, threat_count, active_threats, is_monitored }], total, sources }`. |
| POST | `/api/admin/brands/bulk-monitor` | Admin | Bulk add brands |
| POST | `/api/admin/brands/bulk-delete` | Admin | Bulk delete brands |
| GET | `/api/admin/sales-leads` | Sales+ | List sales leads (filters: `status`, `pitch_angle`, `identified_by`, `min_score`, `max_score`, `sort`, `limit` (max 500), `offset`) |
| GET | `/api/admin/sales-leads/stats` | Sales+ | Lead statistics |
| GET | `/api/admin/sales-leads/:id` | Sales+ | Get lead detail |
| PATCH | `/api/admin/sales-leads/:id` | Sales+ | Update lead |
| POST | `/api/admin/sales-leads/:id/approve` | Sales+ | Approve lead |
| POST | `/api/admin/sales-leads/:id/send` | Sales+ | Send outreach |
| POST | `/api/admin/sales-leads/:id/respond` | Sales+ | Record response |
| POST | `/api/admin/sales-leads/:id/book` | Sales+ | Book demo |
| POST | `/api/admin/sales-leads/:id/convert` | Sales+ | Convert to customer |
| POST | `/api/admin/sales-leads/:id/decline` | Sales+ | Decline lead |
| DELETE | `/api/admin/sales-leads/:id` | Super Admin | Delete lead (irreversible — also deletes activity log) |
| GET | `/api/admin/sales-leads/:id/activity` | Sales+ | Lead activity log |
| POST | `/api/admin/sales-leads/:id/refresh-firmographics` | Sales+ | Re-run SEC/Wikidata enricher for this lead's brand and copy the refreshed firmographic + buying-signal data onto the lead snapshot. Cheap (no AI). |
| GET | `/api/admin/contact-submissions` | Sales+ | Marketing contact/demo form submissions (`POST /api/contact`), newest first. Query: `limit` (default 50, max 100), `offset`, `status` = `all` (default) / `open` / `handled`. Rows: `id, name, email, company, company_size, interest, domain, message, created_at, notified_at, notify_status, handled_at, handled_by` (no IP — never stored). Response adds `total`, `limit`, `offset`. G33. |
| PATCH | `/api/admin/contact-submissions/:id` | Sales+ | Mark a submission handled or reopen it. Body `{ handled: boolean }`. `true` stamps `handled_at`/`handled_by` (first marker kept), `false` clears both. 404 for an unknown id. Writes `audit_log` (`contact_submission_handled` / `contact_submission_reopened`) only when the state actually changes; re-marking a handled row or reopening an open one is a no-op (200, no audit row). Returns the row. |

"Sales+" = `requireSales` guard (sales, admin, super_admin). Permission-flag auth values (e.g. `manage_invites`, `read_customers`) mean the route is gated via `requirePermission(flag)` per the matrix in `lib/role-permissions.ts`; admin + super_admin always qualify.
| GET  | `/api/admin/notifications/stats` | SuperAdmin | NX5 Notification Center — fired-by-(type, audience, severity) breakdown over a window (default 24h, max 720h via `?hours=`). |
| GET  | `/api/admin/notifications/mutes` | SuperAdmin | NX5 — list active system-wide notification type mutes. |
| POST | `/api/admin/notifications/mute` | SuperAdmin | NX5 — system-wide mute for a notification type. Body: `{ type, hours, reason? }`. |
| DELETE | `/api/admin/notifications/mute/:type` | SuperAdmin | NX5 — clear a system-wide mute. |
| POST | `/api/admin/backfill-classifications` | SuperAdmin | Backfill threat classifications |
| POST | `/api/admin/backfill-saas-techniques` | Admin | Backfill SaaS attack technique classification (PushSecurity taxonomy) |
| POST | `/api/admin/backfill-geo` | SuperAdmin | Backfill geo enrichment |
| POST | `/api/admin/backfill-domain-geo` | Admin | Resolve malicious domains → IP → geo + hosting provider (Cloudflare DoH, 500/call) |
| POST | `/api/admin/backfills/idp-impersonation?limit=500` | Admin | IdP-impersonation tagging backfill (docs/IDP_IMPERSONATION_PLAN_2026-10.md). `limit` default 500, cap 1000. Walks `threats` (technique NULL or IdP-family) by rowid from KV cursor `backfill:idp:cursor`, classifies with `lib/idp-impersonation.ts`, and stamps `technique` + `impersonated_idp` (never overwrites a non-family technique); then walks `lookalike_domains` from `backfill:idp:lookalike_cursor` stamping `idp_lure`. Writes only changed rows, batched via `env.DB.batch`. Idempotent; re-run until `done`. Response `{success, data: {scanned, tagged, cursor, done, lookalikes: {scanned, tagged, cursor, done}}}` — top-level counters are the threats pass, `done` is true when both passes are caught up. Audit-first: writes `audit_log` `backfill_idp_impersonation_started` before any data write, then `backfill_idp_impersonation` (outcome `success`/`failure`). `?reset=1` clears both cursors instead of running (audited `backfill_idp_impersonation_reset`), response `{success, data: {reset: true, cursors_cleared}}`. |
| POST | `/api/admin/backfills/idp-lure-topup?brands=50` | Admin | IdP lure top-up for brands seeded before the lures existed (owner decision 2026-10-10; the seeder is one-shot per brand). `brands` default 50, cap 200. Walks `MONITORED_BRAND_PREDICATE_SQL` brands that ALREADY have `lookalike_domains` rows (un-seeded brands are left to the seeder) by `brands.rowid` from KV cursor `backfill:idp:lure_topup_cursor`, and stores only the ≤7 IdP lure permutations (`generateIdpLurePermutations`, type `keyword`) through the seeder's insert path (`storeLookalikePermutations`): trusted official domains benign + parked, others due now, `idp_lure` stamped, `INSERT OR IGNORE` on `(brand_id, domain)`. Idempotent. Response `{success, data: {brands_scanned, inserted, cursor, done}}`. Audit-first like the IdP backfill (`backfill_idp_lure_topup_started` → `backfill_idp_lure_topup`); `?reset=1` clears its cursor (audited `backfill_idp_lure_topup_reset`). Expect ≈7 × 1,867 ≈ 13K new candidate rows for the DNS checker over a full pass. |
| POST | `/api/admin/geoip-refresh` | Admin | Trigger the `geoip_refresh` agent. Polls MaxMind for a new GeoLite2-City release; auto-reimports only if the .sha256 differs from the last loaded version. Body `{ "forceReload": true }` bypasses the version guard. Auto-runs Sundays at 02:00 UTC. |
| GET  | `/api/admin/geoip-status` | Admin | Dedicated GeoIP DB status: row count, last refresh, last error. Used by the Pipeline Automation card. |
| POST | `/api/admin/geoip/import-from-r2` | Admin | Kick a GeoIP import workflow from a pre-staged R2 object (`?key=<r2-object-key>&sha256=<hash>`). Returns 202 with the workflow instance id; poll `/api/admin/geoip-status` for progress. |
| POST | `/api/admin/backfill-brand-match` | SuperAdmin | Backfill brand matching. Body `{ rounds?: 1..20 }` (default 1), 500 unlinked threats fuzzy-matched per round. Stops early after a round that links nothing, since the next round would re-read the same 500 rows. Returns `{ matched, checked, pending, pending_capped, rounds }`. `pending` (unlinked threats left after the last round) is exact up to 500. Above that it reads `500` with `pending_capped: true`, because the backlog is probed with a capped count, not a full `COUNT(*)` |
| POST | `/api/admin/backfill-brand-enrichment` | Admin | Populate brand logo_url, website_url, hq_lat/lng/country via Clearbit + DNS + ipinfo.io (50/call) |
| POST | `/api/admin/backfill-brand-sector` | Admin | Classify brand sector via Haiku + fetch RDAP registrant data (20/call) |
| POST | `/api/admin/backfill-safe-domains` | SuperAdmin | Backfill safe domains |
| POST | `/api/admin/backfill-social-config` | SuperAdmin | Backfill brand social-monitoring config |
| GET | `/api/admin/brand-candidates` | Admin | List brand candidates awaiting promotion |
| POST | `/api/admin/brand-candidates/aggregate` | Admin | Aggregate candidate brands from threat data |
| POST | `/api/admin/brand-candidates/:id/promote` | Admin | Promote a candidate into the brand catalog |
| POST | `/api/admin/brand-candidates/:id/reject` | Admin | Reject a brand candidate |
| POST | `/api/admin/brand-scores/recompute-all` | Admin | Recompute brand scores across the full catalog (same path as the daily `brand_scores` cron) |
| POST | `/api/admin/brand-firmographics/enrich` | Admin | Run the SEC/Wikidata firmographics enricher batch |
| POST | `/api/admin/import-tranco` | SuperAdmin | Import Tranco top sites |
| POST | `/api/admin/honeypot/generate` | SuperAdmin | Generate honeypot sites |
| POST | `/api/admin/cube-backfill` | Admin | Backfill the hourly OLAP cube tables (`threat_cube_geo` / `_provider` / `_brand` / `_status` / `_arcs`) via streaming NDJSON. Query params: `cube=geo\|provider\|brand\|status\|arcs\|both\|all` (required; `both` = geo + provider), `days=1..365` (default 30), `dry_run=true\|false`, `resume_from=<hour_bucket>`. Returns one NDJSON line per hour plus a summary line with `resume_from` if the 25s budget is hit. Internal-secret mirror: `POST /api/internal/cubes/backfill`. |
| GET | `/api/admin/system-health` | Super Admin | System health dashboard. KV-cached ~120s (whole payload); threat total/today/week counts via `cachedCount` (`count.threats.total` reuses the canonical key and the shared `THREATS_TOTAL_TTL_S` (6h, `lib/cached-count.ts`) used by every caller of that key; today/week at 300s), 14-day trend via `cachedValue` (300s), reads on a read replica. A `today<=week<=total` clamp is applied at assembly to guard against the independently-expiring counts drifting out of order. `infrastructure` is measured, not literal (2026-11, `lib/db-sizes.ts`, own KV block `cv:infra.db_sizes.v2`, 1h, single-flight; 5 min when a bound DB went unmeasured): Cloudflare's D1 list (`per_page=1000`) (`file_size` / `num_tables`, needs `CF_ACCOUNT_ID` + a token with Account › D1 › Read — `CF_OPS_API_TOKEN` first, then `CF_API_TOKEN`) first, else `PRAGMA page_count × page_size` + a `sqlite_master` table count per bound DB. `mainDb.sizeMb` / `.tables` / `.name` and `auditDb.sizeKb` / `.tables` / `.name` keep their keys but are `null` when unmeasurable (`region` is still the fixed `ENAM`). `kvNamespaces` lists the `KV_REGISTRY` bindings (`lib/db-registry.ts`, pinned to wrangler.toml `[[kv_namespaces]]`) present on `env`. Additive `databases[]`: one row per registry store — `{ store, name, sizeBytes, tables, source: 'cf_api'\|'pragma'\|null, capBytes }` (`capBytes` = D1's 10 GB per-DB cap). Additive `cf_api_status`: `ok` \| `no_credentials` \| `http_<status>` (e.g. `http_401`, `http_403`) \| `timeout` \| `network` \| `api_error` — status text only, never a token or response body; with both tokens set, `ok` if either worked, else the last attempt's failure. Route gate is `requireSuperAdmin` (strict — not satisfied by plain `admin`); the `/api/admin/dashboard` composite reuses this handler and gates its `threat_health` slice to super_admin accordingly (see that row above). |
| GET | `/api/admin/budget/status` | Admin | AI budget status and spend |
| GET | `/api/admin/budget/breakdown` | Admin | Budget breakdown by agent |
| PATCH | `/api/admin/budget/config` | Super Admin | Update AI budget config (monthly cap, throttle thresholds) |
| GET | `/api/admin/organizations` | `read_customers` (analyst, sales, support, auditor, admin, super_admin) | List all organizations, each row with `member_count` + `brand_count`. Response is the public org projection (`toPublicOrg`, `lib/org-public.ts`): `id, name, slug, plan, plan_id, status, billing_status, trial_ends_at, max_brands, max_members, sso_provider, created_at, updated_at` plus `has_webhook` (bool) and `webhook_url_redacted` (scheme + registrable domain only, e.g. `https://…slack.com/…`). Never returns `webhook_secret`, the full `webhook_url`, `sso_config_json`, `invite_code` or Stripe ids |
| POST | `/api/admin/organizations` | Super Admin | Create organization. Returns the public org projection (see list row) plus `invite` |
| GET | `/api/admin/organizations/:orgId` | `read_customers` (analyst, sales, support, auditor, admin, super_admin) | Get organization detail with `members` + `brands`. Response is the public org projection (`toPublicOrg`, `lib/org-public.ts`): `id, name, slug, plan, plan_id, status, billing_status, trial_ends_at, max_brands, max_members, sso_provider, created_at, updated_at` plus `has_webhook` (bool) and `webhook_url_redacted` (scheme + registrable domain only, e.g. `https://…slack.com/…`). Never returns `webhook_secret`, the full `webhook_url`, `sso_config_json`, `invite_code` or Stripe ids |
| PATCH | `/api/admin/organizations/:orgId` | Super Admin | Update organization. Returns the public org projection (see list row) |
| GET | `/api/admin/organizations/:orgId/abuse-branding` | `read_customers` (analyst, sales, support, admin, super_admin) | Tier 3: abuse-mailbox responder branding for the org — returns `{ stored, resolved, alias }` (stored row, defaults-merged/validated branding the responder would use, and the org's primary inbound alias) |
| PUT | `/api/admin/organizations/:orgId/abuse-branding` | Super Admin | Tier 3: upsert per-org responder branding (from_name / product_name / tagline / accent_color / header_bg_color / logo_url / logo_alt / subject_prefix / website_url / website_label / report_url / report_label / footer_note / enabled). Envelope From stays on Averrow's authenticated domain; only display name + look are branded. Invalid fields degrade to the Averrow default at render time |
| POST | `/api/admin/organizations/:orgId/abuse-alias` | Super Admin | Tier 3: provision (idempotent) the per-tenant `verify-<slug>@averrow.com` inbound abuse alias. Optional `{ slug }` override; reports a collision rather than hijacking an existing alias |
| GET | `/api/admin/brands/search` | Super Admin | Legacy single-entity admin picker for org assignment (`useBrandSearch` → CreateOrg/SuperAdminOrgs pickers). `?q=` substring `LIKE '%q%'` over `brands.name`/`canonical_domain`, `?limit=` (default 10, cap 50); `threat_count` reads the pre-computed `brands.threat_count` column (no `threats` JOIN/`GROUP BY`), on a read-replica session. Returns `{ success: true, data: [{ id, name, canonical_domain, sector, threat_count }] }`. General type-ahead/palette use goes through `/api/search` (see Search section above); this endpoint stays live for the org-assignment call sites. |
| GET | `/api/admin/leads` | Admin | List leads |
| GET | `/api/admin/leads/:id` | Admin | Single `scan_leads` row + live customer intel snapshot for the drill-down. Threats aggregated by `target_brand_id` (indexed); email security (SPF/DMARC/MX) from latest `email_security_scans` by domain; plus `platform_history` — "have we seen this domain before?" (known brand id/name/sector/first_seen/all-time threat count for linking to `/brands/:id`, and the most recent public `assessments` grade/score). All indexed/precomputed reads, no AI, no full-table scans. Returns `{ lead, intel }`; `intel` is best-effort and may be `null` (lead has no domain, or an aggregation hiccup) — the lead itself always returns when it exists. |
| PATCH | `/api/admin/leads/:id` | Admin | Update lead |
| GET | `/api/admin/takedowns` | `manage_takedowns` (analyst, admin, super_admin) | List takedowns across orgs (`tr.*` — includes the customer's `notes` and the internal `staff_notes`). **`?scope=`** splits the queue into two purpose-scoped Ops surfaces (S2.3): `authorized` (**default**) → `org_id IS NOT NULL` (opted-in customer takedowns, SOC execution view); `prospect` → `org_id IS NULL` (orgless Sparrow drafts, sales/pitch lane); `all` → both. Equality filters: `status`, `org_id`, `severity`, `target_type`, `brand_id` (S2.3 — server-side per-brand pitch view). Plus `search`, `sort` (`priority`\|`newest`\|`brand`), `limit`, `offset`. Response `status_counts` (`GROUP BY status`) is scoped to the active `scope` + any `brand_id` — the stat cards reflect the current surface, not authorized+prospect combined — and the active `scope` is echoed back in the response body. Orgless prospect data stays behind `manage_takedowns`; no tenant/public exposure. |
| GET | `/api/admin/takedowns/integrations` | `manage_takedowns` (analyst, admin, super_admin) | Per-submitter integration health (NetBeacon/GoDaddy/Web Risk/email): configured?, live status, submissions / success rate / last error over `?hours=` window (default 168, max 720). The Web Risk row also carries `monthly_quota` {`used`, `cap`}: Web Risk Submission API calls this UTC month (every call, any outcome; `used` null if the count failed) against the self-imposed cap that keeps it inside Google's free allowance (default 100, `WEB_RISK_MONTHLY_CAP`). At the cap a takedown whose only channel is Web Risk (the 'Google Safe Browsing' provider has no abuse email) WAITS, unclaimed, until the next UTC month: Sparrow Phase G leaves it out of its batch and `POST /api/admin/takedowns/:id/submit` answers 409 without changing the takedown. A provider that also has an abuse email falls through to email instead. Every item also carries an additive **`config`** object: `credential_secrets` (Worker secret **names** the channel reads, never values — `NETBEACON_API_KEY`; `GODADDY_API_KEY`+`GODADDY_API_SECRET`; `GOOGLE_SERVICE_ACCOUNT_JSON`; `RESEND_API_KEY` for `email_send`; `[]` for `email_draft` / `followup_email_draft`), `optional_vars` (non-secret vars: `NETBEACON_API_BASE`, `GODADDY_API_BASE`, `WEB_RISK_MONTHLY_CAP`; `[]` otherwise), `requires_live_mode` (true for `api_*` and `email_send`), `send_mode` (`live`\|`draft`, same as the report's), `provider` (the `takedown_providers` row matched on `abuse_api_type` — `id`, `provider_name`, `provider_type`, `abuse_email`, `abuse_url`, `abuse_api_url`, `abuse_api_type`, `auto_submit_enabled` (boolean); lowest `id` if several share a type; `null` for email kinds or when no row exists) and `credential_status` (`[{ name, set }]`, one entry per `credential_secrets` name, `set` = that env value is a non-empty string — presence only, never the value), `auto_submit_editable` (true only for an `api_*` kind with a provider row) and `auto_submit_scope` (`"provider"` for `api_*` kinds, `null` for email kinds): the switch is the provider row's `auto_submit_enabled` and controls **all** automated submission to that provider (Sparrow Phase G skips the row entirely while it is off): the API **and** its abuse-email fallback when the API is unavailable (e.g. GoDaddy's row also carries `abuse@godaddy.com`); it also gates NetBeacon's preferred domain-reporting routing. Hand-submit (`POST /api/admin/takedowns/:id/submit`) does not read it. |
| PATCH | `/api/admin/takedowns/integrations/:kind` | **Admin** (admin, super_admin) route gate; turning it **ON** is **super_admin only** (an admin sending `true` → **403** `Only a super admin can turn on auto-submit`); turning it **OFF** is open to admin and super_admin (kill switch). Analysts can view the integrations but not change them | Turn an API integration's provider-scoped auto-submit switch on/off (scope: see `auto_submit_scope` on the GET — all automated submission to that provider row, API and abuse-email fallback alike). Body exactly `{ "auto_submit_enabled": boolean }` (non-boolean, missing, extra field, non-object or invalid JSON → **400**). `:kind` must be `api_web_risk` \| `api_netbeacon` \| `api_godaddy`; another registered (email) kind → **400** `Auto-submit is only configurable for API integrations`; unknown kind → **404**. Reads the current value (lowest-`id` row of that `abuse_api_type`); no row → **409** `No provider row for this integration`. A same-value request is a **no-op**: no write, no audit row, **200** with `changed: false`. Otherwise runs `UPDATE takedown_providers SET auto_submit_enabled = ?, updated_at = now WHERE abuse_api_type = ? AND auto_submit_enabled IS <value read>` — pinned to the read, so a concurrent change (0 rows updated) → **409** `Auto-submit changed concurrently — reload and try again`. A change writes one `audit_log` row `takedown_integration_auto_submit` (resource `takedown_integration` / `:kind`, details `{ kind, abuse_api_type, from, to }`). Only the switch moves; real sends still need `TAKEDOWN_SEND_MODE=live` and the channel's credential. Returns `{ success: true, data: { kind, auto_submit_enabled, changed } }`; refetch the GET for the full item. |
| GET | `/api/admin/takedowns/metrics` | `manage_takedowns` (analyst, admin, super_admin) | **Ops-only** takedown-effectiveness metrics (S2.1). Returns `{ overall: { resolution_time (p50/p90/avg hours+days over requests with both `submitted_at` and `resolved_at`), success_rate (**true-removal**: `success_rate_pct` = `taken_down` / (`taken_down`+`refused`+`expired`) via `effective_denominator` — provider-adjudicated outcomes only, `withdrawn`+`other` excluded; `denominator` = all resolved terminals for volume; **includes SOC-initiated `org_id` NULL** takedowns; plus raw taken_down/refused/expired/withdrawn counts), dispatch (secondary — `takedown_submissions.outcome`, submitted+queued vs failed+rejected) }, monthly[] (submitted vs resolved per `%Y-%m`, last 12 months), by_provider[] }`. Read-replica session + `cachedValue` (300s, key `takedowns.metrics.overall`). **Not wired to public/marketing — customer-facing figures gated on owner sign-off (S1.5).** |
| PATCH | `/api/admin/takedowns/:id` | `manage_takedowns` (analyst, admin, super_admin) | Update a takedown: `status` (staff state machine, **default-deny** — every status has an explicit exit list and anything else is **400**: `draft`→`submitted`/`withdrawn`; `requested`→`submitted`/`withdrawn`/`draft`; `submitted`→`pending_response`/`taken_down`/`failed`; `pending_response`→`taken_down`/`failed`/`expired`; `failed`/`expired`→`draft` only; `taken_down` and `withdrawn` are terminal. Staff never move a row INTO `requested` — that is the customer-approval state, set only by the tenant PATCH. `requested`→`draft` is allowed only for a row with no customer approval (else **409**). Any →`draft` clears the approval stamp (`requested_at`; from `failed`/`expired` also `resolved_at`/`resolution`). Every status change is pinned to the status read — a concurrent change → **409**. →`submitted` enforces legal standing, TK1, plus — G21, owner decision 2026-10-05 — module entitlement via `isModuleEnabled` (**403**, audit `takedown_submit_refused_entitlement`) and the **customer's consent under their automation policy** (**409** `Waiting for the customer's approval under their automation policy (…)`, audit `takedown_submit_refused_policy`, outcome `denied`): `off` (Manual) → only customer-approved rows; `semi_auto` → rows the policy would auto-file (same `evaluateTakedownPolicy` Sparrow uses; provider resolved exactly like the hand-submit) or customer-approved rows; `auto` → any row. "Customer-approved" (`isCustomerApproved`, `lib/takedown-customer-approval.ts`, shared with Sparrow Phase G) = `status='requested'`, `requested_at` set, and `requested_by` an **active, non-staff member of the row's org** (`org_members.status='active'`, `users.status='active'`)), `severity` (one of `LOW`/`MEDIUM`/`HIGH`/`CRITICAL`, case-insensitive, stored upper-case — else **400**; recomputes `priority_score`; a CHANGE stamps `staff_severity_set_at` (migration 0284), after which the policy treats the severity as unknown, so a staff edit never by itself makes a takedown Semi-Auto-eligible — the customer must approve it; the audit row carries `previous_severity`/`new_severity`/`severity_changed`), `response_notes` (provider response — visible to the customer), `staff_notes` (internal Averrow note, migration 0276 — string ≤4000 or `null`/`""` to clear; non-string/oversize → 400; never returned to a customer). `notes` on this route is a **legacy alias for `staff_notes`** — it never writes the customer's `takedown_requests.notes`, which only the tenant routes own; when a body carries both, `staff_notes` wins. Writes `audit_log` `admin_takedown_update` (details carry `staff_notes_changed: true` when the note is set/cleared — never the note text); a status change emits `takedown.status_changed` with `updated_by: null`, `updated_by_name: "Averrow SOC"`. |
| POST | `/api/admin/takedowns/:id/submit` | `manage_takedowns` (analyst, admin, super_admin) | **TK2 (S2.2)** — analyst hand-submit. Single-takedown, human-triggered sibling of Sparrow Phase G's auto-submit: dispatches the takedown to its abuse provider via `dispatchSubmission`, inheriting `TAKEDOWN_SEND_MODE` (draft/`queued` under the default non-live mode — no new live-send surface). Re-runs the **full standing/consent gate set** and never bypasses it: owning org (orgless → **422**), org owns the target brand (**403**), `module_key` present (**422**), active signed authorization covering the module via `requireAuthorizationForModule` (**403**), signed monthly cap not spent via `isUnderMonthlyTakedownCap` (**409**). A takedown whose only channel is at its monthly provider cap (Google Web Risk free allowance, `isQuotaBlocked`) → **409** before the claim, takedown unchanged. Also requires module entitlement via `isModuleEnabled` (**403**, audit `takedown_submit_refused_entitlement`) and — G21, owner decision 2026-10-05 — the **customer's consent under their automation policy** (**409** `Waiting for the customer's approval under their automation policy (…)`, audit `takedown_submit_refused_policy`; same rules as the PATCH →`submitted` above, incl. the staff-set-severity rule; the resolved provider's `provider_type` feeds the semi-auto provider axis). Drops **only** the provider automation switch — does **not** require `takedown_providers.auto_submit_enabled=1`. The row claim is pinned to the judged status (a concurrent change → **409**, no dispatch). Idempotent: only `draft`/`requested` are submittable; already-submitted/terminal or an existing `submitted`/`queued` submission → **409**. Provider dispatch `failed`/`rejected` → **502** (status not advanced, retryable). Success flips `status→submitted`, stamps `submitted_by`, writes an `admin_takedown_submit` audit-log row (WHO), and emits `takedown.status_changed`. Returns `{ takedown_id, status, outcome, submitter_kind, submission_id, provider }`. |
| GET | `/api/admin/pricing/plans` | `view_billing` (sales, billing, admin, super_admin) | List pricing plans |
| GET | `/api/admin/pricing/modules` | `view_billing` (sales, billing, admin, super_admin) | List module prices |
| PATCH | `/api/admin/pricing/plans/:planId` | `edit_pricing` (sales, billing, admin, super_admin) | Update a pricing plan (display name, price, trial days, included modules, Stripe price id, active flag, sort order) |
| PATCH | `/api/admin/pricing/modules/:moduleKey` | `edit_pricing` (sales, billing, admin, super_admin) | Update a module price |
| GET | `/api/admin/customers/:orgId/pricing` | `view_billing` (sales, billing, admin, super_admin) | Customer pricing summary (plan, module prices, active overrides, Stripe linkage) |
| POST | `/api/admin/customers/:orgId/pricing-overrides` | `edit_pricing` (sales, billing, admin, super_admin) | Create a pricing override. Body: `{ override_type: tier_price \| module_price \| discount_percent, reason (required), plan_id?, module_key?, custom_price_cents?, discount_pct?, effective_until? }` |
| PATCH | `/api/admin/customers/:orgId/pricing-overrides/:id` | `edit_pricing` (sales, billing, admin, super_admin) | Revoke a pricing override |
| POST | `/api/admin/discover-social-batch` | Super Admin | Run social discovery batch |
| POST | `/api/admin/pathfinder-enrich` | Super Admin | Pathfinder AI enrichment batch |
| POST | `/api/admin/orgs/:orgId/modules` | Super Admin (handler-enforced) | Activate / suspend a module on an org. Body: `{ module_key, action: activate\|suspend, trial_ends_at?, config_json? }` |
| POST | `/api/admin/orgs/:orgId/sync-plan-modules` | Super Admin (handler-enforced) | "Sync now": align an org's `org_modules` rows with its current `plan_id` (for enterprise/custom-billed orgs that bypass the Stripe webhook path) |
| POST | `/api/admin/orgs/sync-all-plan-modules` | Super Admin (handler-enforced) | Bulk-sync every org with a `plan_id` (companion to the 0164 backfill). Idempotent |
| POST | `/api/admin/orgs/:orgId/takedown-authorization` | Super Admin (handler-enforced) | Record a signed takedown authorization on a tenant's behalf (support-style cases) |
| POST | `/api/admin/push/generate-vapid-keys` | Super Admin | Generate a VAPID key pair for the Web Push backend (bootstrap) |
| GET | `/api/admin/push/config` | Super Admin | Read Web Push config |
| PUT | `/api/admin/push/config` | Super Admin | Update Web Push config |
| POST | `/api/admin/push/test` | Super Admin | Send a test push to the caller; `data` is the dispatch result `{ sent, expired, failed, configured, subscriptions }` (`configured: false` = push disabled / VAPID incomplete; `subscriptions` = caller's device count) |

ARCHITECT is now a standard agent triggered via `POST /api/agents/architect/trigger` (Admin auth, see [Agents section](#agents)). The full audit pipeline (collect → analyze → synthesize) runs inline in one execute() call. The markdown report, computed scorecard, and per-section analyses are stored in the latest `agent_outputs.details` row for `agent_id='architect'`; read them via `GET /api/agents/architect/outputs?limit=5`.

## Sparrow (Takedown Automation)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/admin/sparrow/scan-capture/:id` | Admin | Run Sparrow analysis on a single capture |
| POST | `/api/admin/sparrow/scan-batch` | Admin | Batch scan captures |
| GET | `/api/admin/sparrow/results/:captureId` | Admin | Get scan results for a capture |
| GET | `/api/admin/sparrow/malicious` | Admin | List confirmed malicious scan results |
| GET | `/api/admin/sparrow/providers` | Admin | Hosting/registrar providers discovered by Sparrow |
| POST | `/api/admin/sparrow/assemble-evidence/:takedownId` | Admin | Assemble takedown evidence bundle |
| GET | `/api/admin/sparrow/evidence/:takedownId` | Admin | Get assembled evidence bundle |
| GET | `/api/admin/sparrow/resolve-provider/:domain` | Admin | Resolve hosting provider for a domain |
| POST | `/api/admin/sparrow/generate-draft/:takedownId` | Admin | Generate AI takedown notice draft |

## Organizations (Tenant-Scoped)

All endpoints under `/api/orgs/:orgId/...` require the caller to be a member of the organization. Roles within the org gate specific actions (e.g. invite management requires `admin` or `owner`).

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/orgs/:orgId` | Member | Get organization detail |
| GET | `/api/orgs/:orgId/members` | Member | List organization members. Each row carries `is_averrow`. For a non-staff caller, an Averrow staff seat (e.g. the lead-conversion placeholder owner) is masked: `user_id`/`email` null, `user_name` `"Averrow SOC"`, `is_averrow: true`. Staff callers (ops) see real ids. |
| POST | `/api/orgs/:orgId/invite` | Admin (org) | Invite a user to the organization. `org_role: 'owner'` is 403 unless the caller is a platform `super_admin` or an active owner of this org (checked against `org_members`, not the JWT claim). Staff may invite (org-admin flow by design); the invite email then names the inviter `"Averrow SOC"`, never the staff member. |
| DELETE | `/api/orgs/:orgId/members/:userId` | Admin (org) | Remove a member. Removing an owner is 403 unless the caller is a platform `super_admin` or an active owner of this org; removing the org's last active owner is 409 (transfer ownership first). 409 when the member's role changed after it was read (retry). |
| PATCH | `/api/orgs/:orgId/members/:userId` | Admin (org) | Update a member role. Setting or changing an `owner` seat follows the same 403 rule as invite/remove; demoting the last active owner is 409; 409 when the member's role changed after it was read (retry). Promoting a non-placeholder member to `owner` deactivates the org's active lead-conversion placeholder rows in the same batch (audited `lead_conversion_placeholder_removed`, also when the role write then 409s). Setting the lead-conversion placeholder row to any role but `owner` is 409 (it can only be replaced or removed). |
| POST | `/api/orgs/:orgId/transfer-ownership` | Owner (org) | Atomically promote the target member to `owner` and demote the transferring owner to `admin`. Caller must hold an active `owner` row in this org (read from `org_members`, not the JWT claim) or be `super_admin`; the transferring owner is the caller's own row, or for a `super_admin` without one, the oldest non-placeholder active owner (else the placeholder). 409 when the target or the transferring owner is no longer active/owner at write time (nothing changes). Transferring TO the lead-conversion placeholder row is 400. The org's active placeholder rows are deactivated in the same batch (audited `lead_conversion_placeholder_removed`, also when the transfer then 409s). Body: `{ new_owner_user_id }` |
| GET | `/api/orgs/:orgId/invites` | Admin (org) | List outstanding invites |
| DELETE | `/api/orgs/:orgId/invites/:inviteId` | Admin (org) | Revoke an invite. An `org_role: 'owner'` invite needs the owner-seat rule (platform `super_admin` or an active owner of this org), else 403. |
| POST | `/api/orgs/:orgId/invites/:inviteId/resend` | Admin (org) | Resend an outstanding invite email (rotates the token, extends expiry). An `org_role: 'owner'` invite needs the owner-seat rule, else 403. |
| GET | `/api/orgs/:orgId/brands` | Member | List brands assigned to the org |
| POST | `/api/orgs/:orgId/brands` | Admin (org) | Assign a brand to the org |
| DELETE | `/api/orgs/:orgId/brands/:brandId` | Admin (org) | Unassign a brand |
| GET | `/api/orgs/:orgId/api-keys` | Admin (org) | List API keys. For a non-staff caller `created_by` is masked when the creator is staff/deleted (`null` + `created_by_name` `"Averrow SOC"`/`"Former user"`); customer creators carry `created_by_name`. |
| POST | `/api/orgs/:orgId/api-keys` | Admin (org) | Create API key |
| DELETE | `/api/orgs/:orgId/api-keys/:keyId` | Admin (org) | Revoke API key |
| GET | `/api/orgs/:orgId/integrations` | Admin (org) | List integrations (SIEM, SOAR, webhook) |
| GET | `/api/orgs/:orgId/integrations/activity` | Admin (org) | Recent data-out deliveries + opened/closed compliance tickets (proof / audit trail) |
| POST | `/api/orgs/:orgId/integrations` | Admin (org) | Create integration |
| PATCH | `/api/orgs/:orgId/integrations/:integrationId` | Admin (org) | Update integration |
| DELETE | `/api/orgs/:orgId/integrations/:integrationId` | Admin (org) | Delete integration |
| POST | `/api/orgs/:orgId/integrations/:integrationId/test` | Admin (org) | Send a test event through an integration |
| GET | `/api/orgs/:orgId/webhook` | Admin (org) | Get webhook config — the only read that returns the full `webhook_url` (the org's own admins edit it). Returns `has_secret`, never the secret |
| PATCH | `/api/orgs/:orgId/webhook` | Admin (org) | Update webhook. On first set (no existing secret) returns the newly generated `webhook_secret` once. Audit-log `details.webhook_url` is redacted to scheme + registrable domain |
| POST | `/api/orgs/:orgId/webhook/regenerate-secret` | Owner (org) | Rotate webhook HMAC secret; returns the new `webhook_secret` once |
| POST | `/api/orgs/:orgId/webhook/test` | Admin (org) | Send a test webhook delivery |
| GET | `/api/orgs/:orgId/dashboard` | Member | Tenant-scoped dashboard. KV-cached 60s (cachedValue) under `tenant_dashboard:v1:<orgId>:<scopeCacheSegment(org's current org_brands set)>` — the payload does not vary by caller, and a brand added/removed changes the key. Social-profile counts are restricted to the org's brands. |
| GET | `/api/orgs/:orgId/alerts` | Member | Tenant alerts list. Staff-only columns (`staff_*`) are stripped; rows add `handled_by_averrow` (bool — Averrow staff hold the alert) and `assigned_to_name` = the org's own assignee, else "Averrow SOC" when staff hold it (staff are never named). A platform-staff user found in `assigned_to` (by stored `users.role`) is likewise shown as "Averrow SOC" with `assigned_to: null` and `handled_by_averrow: true`. An `assigned_to` that no longer resolves to a user row is returned as `assigned_to: null`, `assigned_to_name: "Former user"` (never the raw id). `user_id` (the fan-out owner / scanning user — can be staff or another org's member) is **not returned**. |
| POST | `/api/orgs/:orgId/alerts/bulk` | Analyst+ (customer org members only) | Bulk triage. Body: `alert_ids` (≤90 distinct after dedupe; more → 400 `Too many alerts (max 90 per call)` — D1's 100-bind limit, same cap as the ops bulk routes; the tenant app splits larger selections into sequential ≤90-id calls), plus `status` and/or `assigned_to` (+ optional `notes`). Applies to the org-owned subset only; returns `{ updated }`. Platform-staff callers (any `isPlatformStaff` role, incl. super_admin) → 403 `Staff must triage alerts from the Averrow console` — staff use `/api/alerts/*`. `assigned_to` must be an active, non-staff org member (staff, incl. the lead-conversion placeholder → 400 `Cannot assign to Averrow staff`). |
| PATCH | `/api/orgs/:orgId/alerts/:alertId` | Analyst+ (customer org members only) | Triage a tenant signal. Body: `status` (acknowledged/investigating/resolved/false_positive) and/or `assigned_to` (a member user id, or `null` to unassign), `notes`. At least one of status/assigned_to required. `assigned_to` validated as an active org member who is not Averrow staff (400 `Cannot assign to Averrow staff` — covers the lead-conversion placeholder super_admin). Platform-staff callers (any `isPlatformStaff` role, incl. super_admin) → 403 `Staff must triage alerts from the Averrow console`; staff triage via `PATCH /api/alerts/:id`, so no staff actor, note or webhook reaches the customer. |
| GET | `/api/orgs/:orgId/alerts/:alertId` | Member | Single-signal detail for the Intelligence Card (deep-linkable). Same columns + brand JOIN as the list, plus `assigned_to_name` and `handled_by_averrow` (same staff-field stripping, "Averrow SOC" / "Former user" labels, and `user_id` omission as the list). Org-scoped via `org_brands`; 404 when the signal isn't owned by the org. |
| GET | `/api/orgs/:orgId/audit-log` | Analyst+ | Org-scoped audit trail (who/what/when of automation + human actions). Reads `AUDIT_DB.audit_log` filtered by `json_extract(details,'$.org_id')`; resolves actor names from the main DB — a platform-staff actor is shown as "Averrow SOC" (never named), an actor with no user row as "Former user" (never the raw id), and for both `notes`/`resolution_notes`/`staff_notes` are dropped from that row's `details`. On every row, user-id-valued `details` keys (`assigned_to`, `staff_assigned_to`, `user_id`, `*_user_id`) that resolve to staff or to no user are nulled and a sibling `<key>_name` ("Averrow SOC" / "Former user") is added; customer members' ids pass through. A non-JSON-object `details` is returned as `null`; `ip_address`/`user_agent` not exposed. Params: `limit` (≤100), `offset`. Returns `{ data, total }`. |
| GET | `/api/orgs/:orgId/threats` | Member | Org-wide threat records across all org brands. Filters: `brand_id`, `status` (default `active`, or `all`), `severity`, `threat_type`, `q` (domain LIKE), `limit` (≤100), `offset`. Returns `{ data, total, severity_breakdown, type_breakdown }`. Default page is KV-cached 90s. |
| GET | `/api/orgs/:orgId/threats/:threatId` | Member | Single threat record — enrichment/infrastructure (DNS/WHOIS/certs + reputation) backing a threat-sourced signal's Intelligence Card. Same curated columns as the list. Org-scoped via `org_brands`; 404 when not owned/aged out. |
| GET | `/api/orgs/:orgId/export/stix` | Member (viewer+) | Customer STIX 2.1 export (G3) of the org's own brands' threats, built by the shared serializer (`lib/stix.ts`). One `identity` per org brand with results, plus `indicator` + `indicates` relationship per threat. Query: `brand_id` (must be an org brand, else 404), `since` (ISO-8601 date, on `created_at`), `severity` (critical/high/medium/low/info), `status` (active/down/remediated/all; default all), `limit` (default 1000, max 5000), `before` (opaque keyset cursor — pass back the previous response's `X-Averrow-Next-Before` unchanged; malformed → 400). Returns `application/stix+json` as an attachment (filename `[A-Za-z0-9_-]` only). `X-Averrow-Truncated: true` means more rows exist (the handler reads limit+1); `X-Averrow-Next-Before` (opaque, base64url) then pages on. Both headers are CORS-exposed. STIX ids are `type--<UUID>`: source ids that are not UUIDs map to a deterministic UUIDv5, so re-exports keep stable ids; timestamps are RFC 3339 UTC; pattern literals escape `\` and `'`. Scoped by `org_brands` join on `:orgId` (route `requireOrgMember` + handler `verifyOrgAccess`). No feed names, enrichment/vendor verdicts, internal `confidence_score` (STIX `confidence` is derived from severity only), cluster/campaign ids or `staff_*` fields. Rate limit 20/hour per org+user (429). Audited as `tenant_stix_export`. Not plan-gated. |
| GET | `/api/orgs/:orgId/investigations` | Member | List the org's investigations/cases. Optional `status` filter (open/monitoring/closed), `limit` (≤100), `offset`. Each row carries `item_count`, `note_count`, resolved `assigned_to_name`/`created_by_name`. Returns `{ data, total, status_breakdown }`. Staff users are masked: `created_by`/`assigned_to` null + `*_name` `"Averrow SOC"`; deleted users → null + `"Former user"`. |
| POST | `/api/orgs/:orgId/investigations` | Analyst+ (customer org members only) | Open a case. Body: `title` (required), `description`, `severity` (critical/high/medium/low), optional `items[]` (`{item_type, item_id, note?}`) to seed. Returns `{ id }`. Platform-staff callers (any `isPlatformStaff` role, incl. super_admin / the lead-conversion placeholder) → 403 `Staff must work from the Averrow console`. |
| GET | `/api/orgs/:orgId/investigations/:investigationId` | Member | Case detail: the investigation + resolved linked `items[]` (label/severity/item_status per alert/threat/takedown) + `notes[]` timeline (with author names). Org-scoped; 404 when not owned. Same staff/deleted-user masking as the list, incl. note `author_id` → null + `author_name` `"Averrow SOC"`/`"Former user"`. |
| PATCH | `/api/orgs/:orgId/investigations/:investigationId` | Analyst+ (customer org members only) | Update a case. Body (any of): `title`, `description`, `status` (open/monitoring/closed — sets/clears `closed_at`), `severity`, `assigned_to` (active, non-staff org member id, or `null`; staff incl. the lead-conversion placeholder → 400 `Cannot assign to Averrow staff`). Platform-staff callers (any `isPlatformStaff` role, incl. super_admin / the lead-conversion placeholder) → 403 `Staff must work from the Averrow console`. |
| POST | `/api/orgs/:orgId/investigations/:investigationId/items` | Analyst+ | Link an item to the case. Body: `item_type` (alert/threat/takedown), `item_id`, `note`. Item ownership verified against the org's brands; `INSERT OR IGNORE` (idempotent). Returns `{ added }`. Platform-staff callers (any `isPlatformStaff` role, incl. super_admin / the lead-conversion placeholder) → 403 `Staff must work from the Averrow console`. |
| DELETE | `/api/orgs/:orgId/investigations/:investigationId/items/:itemId` | Analyst+ | Unlink an item (the `:itemId` is the link-row id). Platform-staff callers (any `isPlatformStaff` role, incl. super_admin / the lead-conversion placeholder) → 403 `Staff must work from the Averrow console`. |
| POST | `/api/orgs/:orgId/investigations/:investigationId/notes` | Analyst+ | Append a note to the case timeline. Body: `body`. Returns `{ id }`. Platform-staff callers (any `isPlatformStaff` role, incl. super_admin / the lead-conversion placeholder) → 403 `Staff must work from the Averrow console`. |
| GET | `/api/orgs/:orgId/executives` | Member | Executive identity registry (EXEC_IMPERSONATION_2026-07 Stage 1) — list the org's registered executives. Optional `brand_id` filter. Each row carries parsed `official_handles` (platform→handle) + `watch_platforms` (array). Returns `{ data, total }`. |
| POST | `/api/orgs/:orgId/executives` | Admin (org) | Register an executive. Body: `brand_id` (required, must belong to the org), `full_name` (required), `title`, `official_handles` (object platform→handle), `watch_platforms` (array of the 6 social-monitor platform keys; defaults to all), `status` (active/paused). Returns `{ id }`. Staff crossover surface (owner decision 2026-10-04): staff that pass `requireOrgAdmin` (super_admin, incl. the lead-conversion placeholder owner) may manage executives on the customer's behalf; `auditor` → 403. Audited under the actor's id; the tenant audit log shows a staff actor as "Averrow SOC". |
| GET | `/api/orgs/:orgId/executives/:execId` | Member | Executive detail (parsed JSON columns). Org-scoped; 404 when not owned. |
| PATCH / PUT | `/api/orgs/:orgId/executives/:execId` | Admin (org) | Update an executive (partial). Body (any of): `brand_id` (re-validated against org ownership), `full_name`, `title`, `official_handles`, `watch_platforms`, `status`. Staff crossover surface (owner decision 2026-10-04): staff that pass `requireOrgAdmin` (super_admin, incl. the lead-conversion placeholder owner) may manage executives on the customer's behalf; `auditor` → 403. Audited under the actor's id; the tenant audit log shows a staff actor as "Averrow SOC". |
| DELETE | `/api/orgs/:orgId/executives/:execId` | Admin (org) | Hard-delete an executive (customer PII). Org-scoped; 404 when not owned. Staff crossover surface (owner decision 2026-10-04): staff that pass `requireOrgAdmin` (super_admin, incl. the lead-conversion placeholder owner) may manage executives on the customer's behalf; `auditor` → 403. Audited under the actor's id; the tenant audit log shows a staff actor as "Averrow SOC". |
| GET | `/api/orgs/:orgId/brands/:brandId/detail` | Member | Tenant brand detail |
| GET | `/api/orgs/:orgId/brands/:brandId/threats` | Member | Tenant brand threats |
| GET | `/api/orgs/:orgId/brands/:brandId/social-profiles` | Member | Tenant brand social profiles |
| GET | `/api/orgs/:orgId/brands/:brandId/monitoring-config` | Member | Get monitoring config |
| PATCH | `/api/orgs/:orgId/brands/:brandId/monitoring-config` | Analyst+ (org) | Update monitoring config. Staff crossover surface (owner decision 2026-10-04): staff that pass `canPerformHITL` (super_admin, incl. the lead-conversion placeholder owner) may edit rules on the customer's behalf; `auditor` → 403. The config JSON carries no actor; the audit row (`monitoring_config_update`) shows a staff actor as "Averrow SOC" in the tenant audit log. |
| POST | `/api/orgs/:orgId/takedowns` | Analyst+ (org) | Create takedown request (stamped with this org's `org_id`). Optional `notes` (the customer's note): string ≤4000 chars, `null`/`""` stores none; any other type or oversize → 400. Platform-staff callers (any `isPlatformStaff` role, incl. super_admin / the lead-conversion placeholder) → 403 `Staff must work from the Averrow console`. Staff create takedowns from the ops console. |
| GET | `/api/orgs/:orgId/takedowns` | Member | List takedown requests (`handleListTenantTakedowns`). Neither `notes` nor `staff_notes` is selected. Scoped to `takedown_requests.org_id = :orgId` — another org's takedowns and brand-wide (`org_id` NULL) SOC/prospect drafts are not listed. Optional `status`, `module`, `brandId`. Returns `{ takedowns, totals, ... }`. |
| GET | `/api/orgs/:orgId/takedowns/:id` | Member | Get takedown detail + submission audit trail (`handleGetTenantTakedownDetail`). `org_id = :orgId` only (super_admin reads any); otherwise 404. `requested_by`/`submitted_by` are masked for staff/deleted users (null + `*_name` `"Averrow SOC"`/`"Former user"`); `notes` (the customer's own note) is returned; every `staff_*` column (e.g. `staff_notes`, the internal Averrow note — migration 0276) is stripped (`toTenantTakedownView`); `response_notes` (provider response) is returned. |
| PATCH | `/api/orgs/:orgId/takedowns/:id` | Analyst+ (org) | Update takedown (`status` draft→requested/withdrawn, requested→withdrawn — `requested` stamps `requested_at`/`requested_by` (the customer's approval, G21); `withdrawn` clears both, so a withdrawal can't be honoured later; `notes` — the customer's note, never Averrow's `staff_notes` (a `staff_notes` key in the body is ignored); string ≤4000 chars or `null`/`""` to clear, any other type or oversize → 400; `evidence_summary`; `evidence_detail`). Matched via the org's `org_brands` AND `takedown_requests.org_id = :orgId` — a takedown owned by another org → 404, and a brand-wide (`org_id` NULL) SOC/prospect draft → 404 (refused, never claimed by the first tenant write). Platform-staff callers (any `isPlatformStaff` role, incl. super_admin / the lead-conversion placeholder) → 403 `Staff must work from the Averrow console`. Staff use `PATCH /api/admin/takedowns/:id`, whose `takedown.status_changed` webhook carries `updated_by: null`, `updated_by_name: "Averrow SOC"`; a customer status change emits the same shape with the member's `updated_by` id + display-name `updated_by_name`. |
| GET | `/api/orgs/:orgId/takedown-authorization` | Member | Read the org's active takedown authorization. `signed_by_user_id`/`revoked_by_user_id` are masked for staff/deleted users (null + `signed_by_name`/`revoked_by_name` `"Averrow SOC"`/`"Former user"`); when the signer is masked, `signed_ip` and `signed_user_agent` are also null (the KV-cached row stays raw; masking is per response). |
| POST | `/api/orgs/:orgId/takedown-authorization` | Admin (org) | Sign a takedown authorization (customer org admin/owner). Platform-staff callers (any `isPlatformStaff` role, incl. super_admin / the lead-conversion placeholder) → 403 `Staff must work from the Averrow console`. Staff record a signed agreement via `POST /api/admin/orgs/:orgId/takedown-authorization`. |
| DELETE | `/api/orgs/:orgId/takedown-authorization` | Admin (org) | Revoke the active takedown authorization (customer org admin/owner). Platform-staff callers (any `isPlatformStaff` role, incl. super_admin / the lead-conversion placeholder) → 403 `Staff must work from the Averrow console`. |

> **`alert.created` coverage (G4, 2026-10-05).** Every alert inserted by `createAlert` (`lib/alerts.ts`) — lookalike, CT, threat-feed, executive, email-security, campaign/actor fan-out, takedown re-check, dark-web, social, app-store, … — emits one `alert.created` per owning org through `emitOrgEvent` (org webhook + connected integrations). Org scope mirrors the tenant alert read path: an org-private alert (`alerts.org_id` set, e.g. `executive_impersonation`) goes only to that org, and only if it holds the brand; a brand-wide alert goes to every org with the brand in `org_brands` (ordered by org id, capped at 50 orgs; the cap is logged). Not emitted for `tier='tracked'` brands (no row), auto-triaged alerts (born `false_positive`), retro backfill (`lib/alert-backfill.ts`) or the anonymous public email-security check. Payload: `alert_id`, `alert_type`, `severity` (lowercase), `title`, `summary`, `brand_id`, `brand_name`, `brand_domain`, plus family fields (social: `platform`, `handle`, `impersonation_score`; app store: `store`, `app_id`, `app_url`, `impersonation_score`; dark web: `source`, `source_url`, `score`; executive: `platform`, `handle`). **Best-effort: at most one delivery attempt per alert per org, attempted within the invocation that created the alert** (request handlers hand it to `ctx.waitUntil`; an agent waits up to 20s for its OWN deliveries — per-run AsyncLocalStorage scope — before finalizing `agent_runs`; the Worker `scheduled`/`fetch` entrypoints hand a single-snapshot drain of anything still pending to `ctx.waitUntil` — `lib/alert-events.ts`). Completion is bounded by the runtime's `waitUntil` budget; no retry, no durable queue. Not covered: the legacy queue consumer, Workflows and Durable Objects (none create alerts today). Creation never waits on, or fails because of, delivery.


**Authorization `scope` shape** (`scope_json`, validated server-side, normalized on read/write):

```jsonc
{
  "modules": ["domain", "social", "app_store", "trademark", "abuse_mailbox", "threat_actor"],
  "max_takedowns_per_month": 500,            // or null = unlimited
  "escalation": "auto_resubmit_on_pivot",    // | "manual_only"
  "auto_followup_breached_sla_hours": 72,    // or null = off
  "high_risk_requires_per_takedown_approval": true,  // legacy; kept in sync with mode
  // ── automation level (Off / Semi-Auto / Auto) ──
  "mode": "semi_auto",                        // "off" | "semi_auto" | "auto"
  "semi_auto_rules": {                        // applied only when mode === "semi_auto"
    "auto_severities": ["LOW", "MEDIUM"],     // severities that auto-submit
    "auto_target_types": [],                  // [] = any (domain|social_profile|url|email|mobile_app)
    "auto_provider_types": []                 // [] = any (registrar|hosting|social_platform|cdn|email_provider|reporting)
  }
}
```

`mode` is the canonical posture (Sparrow Phase G + `lib/takedown-policy.ts`):
`off` never auto-submits, `auto` submits everything in scope, `semi_auto`
auto-submits only takedowns matching `semi_auto_rules` and holds the rest in
`draft` for human approval (which fires the `takedown_awaiting_approval`
notification). Legacy rows without `mode`/`semi_auto_rules` are backfilled on
read (`high_risk=true → semi_auto`, else `auto`).
| GET | `/api/orgs/:orgId/billing` | Member | Tenant billing summary — same shape as `/api/admin/customers/:orgId/pricing` but scoped to the caller's org |
| POST | `/api/orgs/:orgId/billing/checkout-session` | Org admin | Create a Stripe Checkout session for plan purchase (org-admin+; viewers cannot start a subscription change). Staff crossover surface (owner decision 2026-10-04): staff that pass `requireOrgAdmin` (super_admin, incl. the lead-conversion placeholder owner) may start checkout on the customer's behalf; `auditor` → 403 `Forbidden: read-only role`. When the org has no Stripe customer yet, `customer_email` is the caller's email for a customer caller, and for a staff caller the org's customer owner email (lowest-id active `owner` membership whose user is active and not staff). A staff caller on an org with no Stripe customer and no such owner → 409 `Invite the customer owner before starting checkout` (no Stripe call). The staff email is never sent to Stripe. Audited as `billing_checkout_session` (`details.org_id`, `plan_id`); the tenant audit log shows a staff actor as "Averrow SOC". |
| POST | `/api/orgs/:orgId/billing/portal-session` | Org admin | Create a Stripe customer-portal session (org-admin+; portal can cancel/change plan/view invoices, so it is not viewer-accessible; requires an existing Stripe customer). Staff crossover surface (as checkout above); `auditor` → 403. The Stripe request carries only the org's `customer` id + `return_url` — nothing identifying the caller. Audited as `billing_portal_session` (tenant audit log shows a staff actor as "Averrow SOC"). |

### Tenant Modules (v3 Phase A)

Module reads are member-gated and additionally check the module is active on the org.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/orgs/:orgId/modules` | Member | List the org's modules + per-module monthly usage |
| GET | `/api/orgs/:orgId/modules/domain` | Member | Domain module summary |
| GET | `/api/orgs/:orgId/modules/domain/brands/:brandId` | Member | Domain module per-brand detail — lookalike rows (incl. page-analysis evidence, see below), CT certs, malicious-domain threats |
| GET | `/api/orgs/:orgId/modules/social` | Member | Social module summary |
| GET | `/api/orgs/:orgId/modules/social/brands/:brandId` | Member | Social module per-brand detail |
| GET | `/api/orgs/:orgId/modules/app-store` | Member | App-store module summary |
| GET | `/api/orgs/:orgId/modules/app-store/brands/:brandId` | Member | App-store module per-brand detail |
| GET | `/api/orgs/:orgId/modules/dark-web` | Member | Dark-web module summary |
| GET | `/api/orgs/:orgId/modules/dark-web/mentions` | Member | Org-wide dark-web mentions list |
| GET | `/api/orgs/:orgId/modules/dark-web/brands/:brandId` | Member | Dark-web module per-brand findings |
| GET | `/api/orgs/:orgId/modules/abuse-mailbox` | Member | Abuse-mailbox module summary |
| GET | `/api/orgs/:orgId/modules/abuse-mailbox/messages` | Member | List the org's abuse-inbox messages |
| GET | `/api/orgs/:orgId/modules/abuse-mailbox/messages/:id` | Member | Abuse-inbox message detail |
| PATCH | `/api/orgs/:orgId/modules/abuse-mailbox/messages/:id/status` | Analyst+ (org) | Update message status (new / investigating / resolved / dismissed). Platform-staff callers (any `isPlatformStaff` role, incl. super_admin / the lead-conversion placeholder) → 403 `Staff must work from the Averrow console`. (refused at the route layer — the ops `/api/admin/abuse-mailbox/*` wrappers reuse the handler for the Averrow self-org). |
| GET | `/api/orgs/:orgId/modules/abuse-mailbox/intel` | Member | Aggregated abuse-mailbox intel summary for the org |
| GET | `/api/orgs/:orgId/modules/trademark` | Member | Trademark module summary |
| GET | `/api/orgs/:orgId/modules/trademark/brands/:brandId` | Member | Trademark module per-brand findings |
| POST | `/api/orgs/:orgId/modules/trademark/brands/:brandId/assets` | Org analyst+ | Upload a logo/wordmark image (JSON `{asset_type, asset_name?, content_type, data_base64, registration_*?}`, ≤2 MB). Stores bytes in R2, computes SHA-256, inserts a `trademark_assets` row (phash deferred to Phase 2). Staff crossover surface (owner decision 2026-10-04): staff that pass `canManageAssets` (super_admin, incl. the lead-conversion placeholder owner) may upload on the customer's behalf; `auditor` → 403. `created_by` stores the actor id but is never returned by any tenant read. Audited as `trademark_asset_upload` (tenant audit log shows a staff actor as "Averrow SOC"). |
| GET | `/api/orgs/:orgId/modules/trademark/assets/:assetId/image` | Member | Auth-gated image stream for an uploaded asset (verifies the asset's brand belongs to the org). |
| DELETE | `/api/orgs/:orgId/modules/trademark/assets/:assetId` | Org analyst+ | Retire an asset + delete its R2 object. Staff crossover surface (as upload above); `auditor` → 403. Audited as `trademark_asset_delete`. |
| GET | `/api/orgs/:orgId/modules/threat-actor` | Member | Threat-actor module summary |
| GET | `/api/orgs/:orgId/modules/threat-actor/actors/:actorId` | Member | Threat-actor module actor detail |

#### `GET /api/orgs/:orgId/modules/domain/brands/:brandId` — lookalike row shape

Each element of `data.lookalikes` carries the registration fields
(`id`, `brand_id`, `domain`, `permutation_type`, `registered`,
`resolves_to`, `has_mx`, `has_web`, `first_seen`, `last_checked`,
`threat_level`, `ai_assessment`, `status`, `created_at`) plus the
deterministic page-content analysis evidence below (Lane 3 Phase 3,
`docs/LANE3_AI_BUILD_ARTIFACTS_SPEC.md` §3.5 / §9 step 15). Producer:
`scanners/lookalike-page-analysis.ts` via `lib/page-phishing-scorer.ts`
— **zero AI**.

| Field | Type | Notes |
|---|---|---|
| `page_fetched_at` | `string \| null` | Last fetch attempt. **`null` = never scanned** — the renderer must distinguish this from *checked and clean* (score `0`, empty `page_signals`). |
| `page_http_status` | `number \| null` | Status of that fetch; set even when the fetch was blocked/non-HTML. |
| `page_phishing_score` | `number \| null` | 0-100 deterministic score. |
| `page_signals` | `string \| null` | JSON array of fired scored-signal keys (closed vocabulary — `SIGNAL_WEIGHTS`). |
| `page_anti_bot_wall` | `string \| null` | `turnstile` \| `recaptcha` \| `hcaptcha` \| `cf_challenge` \| `js_challenge`. |
| `page_ai_signals` | `string \| null` | JSON array of fired **shadow** signal keys (closed vocabulary — `ShadowSignalKey`). |
| `page_score_delta` | `number \| null` | Shadow-only would-be contribution. **Never added to `page_phishing_score`**; it moves no verdict, triage or escalation. |
| `page_generator` | `string \| null` | `<meta name="generator">` — grouping dimension, weight 0. |
| `page_exfil_sink` | `string \| null` | Covert credential-exfil sink host. **Attacker-controlled** — see the security note below. |
| `page_exfil_sink_id` | `string \| null` | Telegram bot id / Discord webhook id from that sink (pivot key). |

**Security — `page_exfil_sink` must be defanged at every render site.**
It is an attacker-controlled hostname (bounded to 253 chars at the
extractor). Render it defanged (e.g. `api[.]telegram[.]org`) and
**never as a clickable link or auto-linkified value**, in the SPA or in
any CSV/email export: a click issues a live request to attacker C2 from
the viewer's corporate network.

**`page_evidence` is deliberately NOT exposed on this endpoint.** It
stores a matched literal lifted verbatim from attacker-controlled page
content — the one page field with no closed vocabulary — so it stays
staff-only, present in the staff endpoint's column allowlist
(`LOOKALIKE_LIST_COLUMNS`) and absent from the tenant SELECT. A test
pins that asymmetry from both sides
(`test/lookalike-list-columns.test.ts`).

Phase 3 is **surfacing only**: it renders what Phase 1 already computes
and persists (migration `0264`) and promotes nothing. The shadow fields
remain excluded from scoring, alert triage and threat-level escalation.

## Internal Endpoints

All internal endpoints require `Authorization: Bearer $AVERROW_INTERNAL_SECRET`. They are used by the MCP server, CLI scripts, and platform diagnostics without a user JWT.

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/debug/run-enrichment` | Manually trigger the enrichment pipeline |
| POST | `/api/internal/agents/cartographer/run` | Trigger Cartographer agent inline |
| POST | `/api/internal/agents/nexus/run` | Trigger NEXUS agent inline |
| POST | `/api/internal/agents/executive_monitor/run` | Trigger the executive social-impersonation monitor (Doppelganger) inline — manual trigger / fallback for the `26 */6 * * *` cron |
| POST | `/api/internal/agents/page_capture/run` | Trigger the phishing page capture agent (`ctx.waitUntil`) — manual trigger / fallback for the `*/10 * * * *` cron. Reaps stuck rows, runs the UTC-hour-0 retention sweep (once/day), then claims and renders at most ONE queued capture (it runs inside `ctx.waitUntil`; the cron path does the ≤5 batch); a clean no-op when `BROWSER` / `PHISH_CAPTURES` are unbound. Response `{triggered: true, agent: 'page_capture'}` |
| POST | `/api/internal/agents/site_script_watch/run` | Run the Site Script Watch agent (AWAITED in-request — a render takes up to ~30 s plus writes, past what `ctx.waitUntil` allows after the response; `executeAgent` trigger type `manual` → short D1 retry; `AVERROW_INTERNAL_SECRET` bearer) — manual trigger / fallback for the scan that rides the `*/10 * * * *` cron after page capture. Reaps stuck `running` scans, runs the UTC-hour-0 retention sweep (once/day), then scans at most ONE due customer brand's home page and records `site_script_findings`; a clean no-op when `BROWSER` is unbound or no brand is due. Response `{triggered: true, agent: 'site_script_watch', data: ExecuteAgentResult}` (500 if the agent is not registered) |
| POST | `/api/internal/agents/phantom_enumerator/run` | Trigger the phantom-domain enumerator (Phantom) inline — enumerates each monitored brand's LLM-hallucination domain surface into `phantom_domains` at status='predicted' (no cron; manual/on-demand only). Never creates threats or alerts. |
| POST | `/api/internal/phantom-domains/match?limit=500&source=all&full=0` | Internal-secret variant of `POST /api/admin/phantom-domains/match` (W2.3 matcher post-pass) for MCP / cron dispatch. Same params + `{full, limit, by_source, total}` response shape. Idempotent set-based join; flips predicted→registered (at most once) and raises at most one `low` alert (`lookalike_domain_active`/`ct_certificate_issued`). Never inserts threats; never inline in a feed pull. |
| POST | `/api/internal/brand-links/cleanup?mode=dry_run&run_id=…&cursor=0&limit=500[&scope=all\|generic_brands[&brand=…]][&confirm=…]` | Internal-secret variant of `POST /api/admin/brand-links/cleanup` for `scripts/brand-link-cleanup.sh`. Same params (incl. the opt-in `scope=generic_brands` and its `brand` filter), modes (`dry_run`/`apply`/`undo`/`reconcile`) and response shape; actor recorded as `internal`. |
| POST | `/api/internal/agents/cartographer/backfill` | Run Cartographer backfill inline |
| POST | `/api/internal/agents/cartographer/backfill-workflow` | Dispatch Cartographer backfill as a durable Workflow |
| GET | `/api/internal/agents/cartographer/backfill-workflow/:instanceId` | Check backfill workflow status |
| POST | `/api/internal/agents/nexus/workflow` | Dispatch NEXUS as a durable Workflow |
| GET | `/api/internal/agents/nexus/workflow/:instanceId` | Check NEXUS workflow status |
| POST | `/api/internal/agents/cartographer/main-workflow` | Dispatch the Cartographer main run as a durable Workflow (PR-M manual validation hook) |
| POST | `/api/internal/agents/campaign_hunter/workflow` | Dispatch Campaign Hunter as a durable Workflow (agentic investigation loop). Body: `{ brandName, brandDomain, brandId? }`. Input is validated with `CampaignHunterInputSchema` (charset/length bounds); invalid input returns **400** `{ error: "invalid input", issues: ["path: message"] }`. Returns `{ triggered, runId, instanceId }`; poll the run via the status endpoint below. A deliberate AI skip (task off `AI_CLAUDE_TASKS`, spend throttle) finishes the run as `success` with an info diagnostic, not `failed`. |
| GET | `/api/internal/agents/campaign_hunter/status?run_id=...` | Poll a dispatched Campaign Hunter run — returns the `agent_runs` row (`status`, `completed_at`, `records_processed`, `error_message`). The investigation report lands in `agent_outputs` (type `insight`). |
| POST | `/api/internal/briefing/send` | Manually generate and email the daily briefing |
| POST | `/api/internal/cubes/brand-summaries/rebuild` | Out-of-band rebuild of the dark-web + app-store brand summary cubes (idempotent; use when you can't wait for cube_healer's 6-hour tick) |
| POST | `/api/internal/cubes/backfill?cube=all&days=90[&dry_run=true][&resume_from=YYYY-MM-DD HH:00:00]` | AVERROW_INTERNAL_SECRET. Internal mirror of `POST /api/admin/cube-backfill` — calls the same `handleCubeBackfill` (`handlers/admin/cubes.ts`), so the query contract and response are identical: `cube=geo\|provider\|brand\|status\|arcs\|both\|all` (required, else 400), `days` 1–365 (default 30), `dry_run=true` runs the per-hour COUNT version and writes nothing, `resume_from` skips every hour bucket ≤ it. Streams `application/x-ndjson`: one line per hour (`hour`, `geo_rows`, `provider_rows`, `brand_rows`, `status_rows`, `arcs_rows`, `ms`, `error`, `dry_run`) then a summary line (`done`, `total_hours`, `total_rows`, `resume_from`, `dry_run`, `cube`, `window_days`); after ~25s it stops and `resume_from` is non-null — POST again with it until `done`. The velocity cube is heal-only (cube_healer) and is not covered. Each authorized call writes one `audit_log` row (`action='cube_backfill.internal'`, `user_id` NULL, `resource_type='threat_cubes'`, `outcome` `failure` on a 400, otherwise `success` = params accepted — per-hour results are only in the stream; `details` = `actor: 'internal'`, `cube`, `days`, `dry_run`, `resume_from` as passed, each capped at 64 chars). `dry_run` must be the literal `true` — any other value (incl. `1`) WRITES. |
| POST | `/api/internal/digest/weekly-tenant/run` | Manual trigger for the tenant weekly digest (S4). Optional JSON body: `org_id` (restrict to one org), `force` (bypass KV week-stamp dedup), `ignore_mode` (bypass `TENANT_DIGEST_MODE` for a supervised test send) |
| GET | `/api/internal/geoip-status` | MCP-callable mirror of `/api/admin/geoip-status` (getGeoMmdbStatus: row count, shadow progress, recent attempts) |
| POST | `/api/internal/geoip-refresh` | MCP-callable mirror of `/api/admin/geoip-refresh`. Body `{ "forceReload": true }` bypasses the skip-if-current guard |
| GET | `/api/internal/taxii/discover` | TAXII server discovery helper (`?root_url=&auth_type=&api_key_env=&username=`). Walks api_roots → collections and returns a flat inventory. Used by `scripts/taxii-discover.sh` |
| POST | `/api/internal/notifications/sweep-stale-platform` | Mark `platform_*` notifications older than `?olderThanMinutes` (default 60) as done |
| POST | `/api/internal/auth/mint-service-jwt` | Mint a 90-day service-account JWT for averrow-mcp UI verification tools |
| POST | `/api/internal/auth/mint-ui-preview-jwt` | Mint a SHORT-LIVED, LOW-PRIVILEGE JWT for Claude Code UI inspection. Params: `surface=staff\|tenant` (required); staff role is locked to **`auditor`** (read-only global read; `role=` accepts only `auditor`, anything else is 400 — S1 Phase 1 PR-A; never a mutation-capable role); tenant `org_id=N` (optional, scopes to a real org); `ttl_minutes=N` (default 60, max 240). Returns `{ jwt, preview_url, expires_at, ttl_seconds, user_id, role, surface, org_id }`. Load `preview_url` (`…/ops/#token=…` or `…/tenant/#token=…`) in a browser to boot the SPA. Dedicated users `claude_ui_staff` / `claude_ui_tenant` (the `auditor` token is stored under a CHECK-valid `analyst` placeholder row; the JWT carries the real `auditor` role). **Kill switch:** `UPDATE users SET status='suspended' WHERE id IN ('claude_ui_staff','claude_ui_tenant');` — takes effect within about 75s (requireAuth caches each active user's status: KV `auth_user:<id>` trusted ≤60s plus a 15s per-isolate memo; a manual SQL change is not invalidated). For an immediate cut-off also force-logout the users (`POST /api/admin/users/:id/force-logout`). |
| POST | `/api/internal/nrd-retention/run` | AVERROW_INTERNAL_SECRET. On-demand `nrd_domains` retention purge (normally Navigator-dispatched daily at UTC hour 0). Tiered retention: deletes `brand_matched = 0` rows with `created_at` older than `min(now − 30 days, lookalike hold)`. `brand_matched = 1` rows are never deleted. Every new NRD since 2026-10-05 (stored in D1 or not — the feed now stores only lookalike/phantom-equal NRDs, so the table is small) is in the `NRD_ARCHIVE` R2 archive written by the feed; older rows were never archived. The phantom nrd cursor is clamped at the 30-day cutoff, so it never extends retention (`phantom_hold_clamped: true` = the cursor is missing or older, so the purged rows were never phantom-scanned; `held_by_matcher` is always false). The lookalike hold is clamped to no earlier than now − 37 days, and applies only when an unscanned `nrd_domains` row exists above that matcher's cursor (one indexed seek; a caught-up cursor on the now-sparse table holds nothing; a failed probe keeps the hold). A failed / unrecognised cursor read purges nothing (`skipped`). Seeks the partial index `idx_nrd_domains_unmatched_created` (migration 0283). Chunked (5,000 rows/DELETE) with a 10s soft cap; call again while `more_remaining` is true. Never throws. Returns `{success: true, data: {ran_at, deleted, cutoff, age_cutoff, cursor, held_by_matcher, phantom_hold_clamped, lookalike_cursor, held_by_lookalike_matcher, more_remaining, statements, duration_ms, skipped?, error?}}`; the same object is stored in KV `nrd_retention:last_result` and surfaced as `nrd_retention` in platform-diagnostics. |
| POST | `/api/internal/dns-queue/reap` | AVERROW_INTERNAL_SECRET. On-demand DNS-queue reaper (normally Navigator-dispatched daily at hour===0). Sweeps stale rows (threat flipped inactive) and attempt-capped/exhausted rows — marking their threats `dns_exhausted_at` and deleting the queue rows. Idempotent + soft-capped; safe to call repeatedly to drain a backlog. |
| POST | `/api/internal/telemetry/copy-config[?family=agents\|feeds\|budget][&mode=insert\|reconcile][&direction=to_telemetry\|to_core][&force=1][&dry_run=0]` | AVERROW_INTERNAL_SECRET. Telemetry cut-over, per family (Track B1c agents, B1d feeds + budget; `lib/telemetry-cutover.ts` `copyTelemetryConfig`). Copies the family's config / state tables between core and `TELEMETRY_DB`: `family=agents` (default) `agent_configs` + `agent_approvals` (key `agent_id`); `feeds` `feed_configs` + `feed_status` (key `feed_name`); `budget` `budget_config` (key `id`). **A dry run unless `dry_run=0`** (the dry run reports the per-row plan). `mode=insert` (default): rows missing on the target only, `ON CONFLICT(<key>) DO NOTHING`. `mode=reconcile`: also overwrites a target row whose content differs (full-column diff) when the source row is the same age or newer (age = `updated_at`; for `feed_status`, which has none, the newer of `last_successful_pull` / `last_failure`) — a newer target row is reported as `skip_target_newer`, and a row that would re-enable a paused agent or feed (`agent_configs` / `feed_configs`: `enabled` 0→1 or clearing `paused_reason`) as `skip_unpause_needs_force` — reconcile never lifts a pause on its own; `force=1` overwrites regardless (review the dry-run diff first). `direction=to_core` (reconcile only) is the reverse, before flipping back: config changes made while the route was `telemetry` live only there (after a flip back, config reads use core). **Runbook (per family):** (1) `copy-config?family=…&dry_run=0`; (2) `GET /api/internal/telemetry/preflight?family=…` → `ok: true`; (2b) `copy-config?family=…&mode=reconcile&dry_run=0` IMMEDIATELY before the flip (core keeps changing until then; preflight blocks on drift); (3) `POST /api/internal/telemetry/route?family=…&to=telemetry&dry_run=0`; (4) wait — every isolate serves the flag within ~2 min (KV propagation ~60 s + 60 s cache), then agents / budget drain in seconds (in-flight work started on core finalizes there), feeds ~12 min (the longest pull, `taxii_otx` 600 s, plus its finalize). Feeds caveat: a pull that started on core and fails / is reaped after the flip penalizes core's breaker and may auto-pause it there, so FC can emit a misleading `platform_feed_auto_paused` for a feed still enabled on telemetry — step 5 fixes the state. New feeds after the flip need a mirrored `migrations-telemetry/` seed of their `feed_configs` row (a pull for a feed configured only on core is seeded from core on its FK failure as a safety net); (5) `copy-config?family=…&mode=reconcile&dry_run=1`, review the diffs, then `dry_run=0`; (6) loop `backfill` per history table of the family. Credential columns (`feed_configs.api_key_encrypted`, `taxii_username`) are compared but their values are never echoed: a diff reports `"[redacted]"` for both sides (same in preflight `content_mismatch` and the route's `reverse_config`). Every non-dry-run call writes one `audit_log` row `telemetry_copy_config` (actor `internal`; details `family, mode, direction, force, dry_run` + per-table `inserted / updated / missing_on_target / differing / skipped_*`; outcome `failure` + `error` when it throws). Bad params → 400; `TELEMETRY_DB` unbound → 409. Returns `{success, data: {family, dry_run, mode, direction, force, tables: [{table, source_rows, target_rows_before, missing_on_target, differing, inserted, updated, skipped_target_newer, skipped_unpause_needs_force, diffs: [{key, agent_id (agents only), action: insert\|update\|skip_target_newer\|skip_unpause_needs_force, changed: {col: {target, source}}}] (≤200)}]}}`. |
| POST | `/api/internal/telemetry/backfill?table=agent_runs\|agent_events\|agent_activity_log\|agent_outputs\|feed_pull_history\|budget_ledger\|agent_budget_rollups[&family=…][&days=30][&dry_run=0]` | AVERROW_INTERNAL_SECRET. One bounded, resumable history-copy batch core → `TELEMETRY_DB` (`backfillTelemetryHistory`) so the union reads (`lib/telemetry-read.ts`) can later drop core. The family follows from `table` (`family=` optional; a mismatch → 400). ≤500 rows per call in chunks of 100 with a 250 ms pause between chunks; keyset on core rowid; KV cursor `telemetry_backfill:<table>`; each chunk is a rowid seek (`NOT INDEXED`, plan pinned by test with and without ANALYZE); `INSERT … ON CONFLICT(<pk>) DO NOTHING`. The window `[from, until)` on the table's time column (`started_at` for `agent_runs` / `feed_pull_history`, `created_at` for the rest — `agent_outputs` included; it is append-only, an agents-family table since wave 2) is fixed by the first applied call: `from` = now − `days` (1..90, default 30), `until` = now − 24 h (only finished rows are copied; later calls ignore `days` and report `window_fixed`). `agent_budget_rollups` (keyed counters, PK `agent_id, year_month`) is windowed in whole months on `year_month`: `until` = the month of (now − 24 h), clamped to the oldest month already on telemetry, so only CLOSED months telemetry never wrote are copied; a row that exists on telemetry with different counters stops the call (409, cursor not advanced past it) instead of being dropped. A `feed_pull_history` copy needs the family's `feed_configs` copied first (FK on telemetry): a chunk naming a feed missing there is refused with 409 (`copy-config?family=feeds` first) before any insert, cursor not advanced. The cursor is also what the union reads' split predicate excludes from core, so aggregates never count a copied row twice. **A dry run unless `dry_run=0`** (reads the next batch, writes nothing, cursor unchanged). Loop until `data.done`. Every non-dry-run call writes one `audit_log` row `telemetry_backfill` (actor `internal`; details `table, family, days, from, until, scanned, inserted, cursor_rowid, copied_total, done`; outcome `failure` + `error` when it throws). Bad params → 400; `TELEMETRY_DB` unbound, a rollup conflict or a missing feed config → 409. Returns `{success, data: {table, family, dry_run, from, until, scanned, inserted, cursor_rowid, copied_total, done, window_fixed?}}`. |
| GET | `/api/internal/telemetry/preflight[?family=agents\|feeds\|budget]` | AVERROW_INTERNAL_SECRET. The flip gate for one family (`telemetryPreflight`, default `agents`): `POST /api/internal/telemetry/route` flips only on `ok: true`. Blocking: `TELEMETRY_DB` unbound; any of the family's tables (agents: all 11 wave-1 tables, as in B1c, plus `agent_outputs` — wave 2, agents family) missing on telemetry or with columns differing from live core (`pragma_table_info`); a core index missing on telemetry (`sqlite_master`); any core config row of the family not yet copied; any copied row whose flip-relevant content differs from core (`agent_configs`: `enabled`, `paused_reason`, `consecutive_failures`, `consecutive_failure_threshold`, `circuit_trip_rule`; `agent_approvals`: `state`; `feed_configs`: `enabled`, `paused_reason`, `consecutive_failure_threshold`, `schedule_cron`, `source_url`, `feed_type`, `taxii_next_added_after`; `feed_status`: `consecutive_failures`, `next_retry_at`, `last_successful_pull`, `health_status` (core keeps changing these until the flip — run `copy-config?family=feeds&mode=reconcile` immediately before it); `budget_config`: `monthly_limit_usd`, `soft_pct`, `hard_pct`, `emergency_pct`) — fix with `copy-config?family=…&mode=reconcile`; budget only: the `budget_config` id=1 row missing on telemetry (the AI ceiling would silently fall back to a built-in default). Warnings (not blocking): index SQL differs, telemetry-only indexes. Reported, not blocking: telemetry-side `history` row counts for the family (agents: `agent_runs`, `agent_events`, `agent_activity_log`, `agent_outputs`) (no COUNT over core's history tables) and backfill cursors. Bad `family` → 400. Returns `{success, data: {family, ok, blocking[], warnings[], route: {route, requested, bound, source (`kv`\|`cached`\|`cold_default`\|`unset`)}, tables[]: {table, on_telemetry, columns_match, column_diff[], missing_indexes[], index_sql_differs[], extra_indexes[]}, config[]: {table, core_rows, telemetry_rows, missing_on_telemetry[] (≤50 keys), content_mismatch[] (≤50: {key, agent_id (agents only), changed})}, history[]: {table, telemetry_rows, backfill}}}`. Rollback: once a family's route has ever been `telemetry`, its durable KV marker (`db_route:telemetry_used`, `db_route:telemetry_used:feeds`, `db_route:telemetry_used:budget`) makes that family's history reads (and, for agents, the agent_events consumer) read both DBs even after a flip back to core. Never clear a marker while `TELEMETRY_DB` is bound — there is no copy-back tool for history rows (`direction=to_core` covers only the config tables). |
| GET | `/api/internal/telemetry/route` | AVERROW_INTERNAL_SECRET. Every family's route (`telemetryRoutes`): `{success, data: [{family: agents\|feeds\|budget, kv_key, flag: core\|telemetry\|null (as KV holds it; null = unset/invalid, or unknown when `flag_read_ok` is false), flag_read_ok (false = the KV read failed), route (what this isolate serves — ≤ 60 s behind the flag), source (`kv` \| `cached` \| `cold_default` \| `unset` — where this isolate's route came from), bound, used_at (the family's used marker, ISO, or null)}]}`. Flags: agents `db_route:telemetry`, feeds `db_route:telemetry:feeds`, budget `db_route:telemetry:budget`; unset = core. |
| POST | `/api/internal/telemetry/route?family=agents\|feeds\|budget&to=core\|telemetry[&expect_from=core\|telemetry\|unset][&force=1][&dry_run=0]` | AVERROW_INTERNAL_SECRET. The flip (`setTelemetryRoute`, owner-approved operator tool): one KV write of that family's flag only. **A dry run unless `dry_run=0`.** `expect_from` (optional compare-and-set guard): refused (409) unless the flag currently holds that value (`unset` = no flag). Every non-dry-run call — refused ones included — writes one `audit_log` row `telemetry_route.flip` (actor `internal`, user_id NULL; details `family, from, to, expect_from, force, dry_run, allowed, written, refused_reasons_count`; outcome `failure` when not written). `to=telemetry` is refused unless the family's preflight is `ok` (its result is returned as `preflight`). `to=core` (rollback) is refused while any telemetry config row of the family is missing on core or differs in its flip-relevant columns (returned as `reverse_config`) — run `copy-config?family=…&mode=reconcile&direction=to_core` first, or pass `force=1` to flip back anyway. `TELEMETRY_DB` unbound → refused. `family` and `to` are required (bad / missing / empty → 400; on copy-config / preflight / backfill an absent `family` means agents but an EMPTY one is a 400). Allowed → 200 `{success: true, data}`; refused → 409 `{success: false, error, data}`. `data`: `{family, dry_run, allowed, written, from (flag before), to, refused_reasons[], preflight?, reverse_config?, effective_within_ms: 120000, routes[] (as GET)}`. `effective_within_ms` is the upper bound for every isolate to serve the new flag: KV's eventual-consistency propagation (~60 s) plus the 60 s in-isolate flag cache. Follow the runbook under `copy-config` (wait, reconcile, backfill). Cold isolates (per family): an isolate with no cached flag that cannot read KV, or reads an invalid value, serves `FAMILY_COLD_DEFAULT_ROUTE[deployEnvOf(env)]` (`lib/db-route.ts`) — `telemetry` for all three families in production only since the 2026-11-23 cut-over; staging / dev / unknown `ENVIRONMENT` serve core, as does any env with `TELEMETRY_DB` unbound; an explicit `core` flag always wins and an unset flag is core. `from` is the flag KV holds before the flip; `from_read_ok: false` means that read failed (`from` is then null = unknown, never the isolate's route), and an `expect_from` guard that cannot be checked refuses the flip. |
| POST | `/api/internal/dns-queue/reconcile?pages=1[&from=YYYY-MM-DD HH:MM:SS]` | AVERROW_INTERNAL_SECRET. On-demand catch-up for the DNS-queue reconciler (normally one page per Navigator tick). Runs up to `pages` (1..20, default 1) keyset pages of ≤500 candidate threats each through the same code path as the tick (`stepDnsQueueReconciler`, `lib/dns-queue-reconciler.ts`) and stops early once a page is short (`caught_up`). Optional `from` (UTC, past) first re-seeds the KV cursor to the start of that second — recovery when the cursor was lost. Pass `from` on the FIRST call only; repeating it on later catch-up calls re-seeds and re-reads the same pages. Idempotent (`INSERT OR IGNORE`); a concurrent Navigator tick can at worst cause a re-read, never a skip. Bad params → 400. Returns `{success, data: {pages, scanned, enqueued, cursorBefore, cursorAfter, cursorLagMinutes, caughtUp, cursorStuck, batchesFailed, skipped, seeded}}`. Pace calls (each page ≈ 500 main-DB reads + ≤500 queue writes). |
| GET | `/api/internal/nexus/cluster-retirement` | AVERROW_INTERNAL_SECRET. Read-only dry-run report for retiring legacy NEXUS clusters (`legacyClusterReport`, `lib/cluster-retirement.ts`). Fields: `legacy_rows` holds rows whose id does not start `cluster_`, with `total`, `by_status` (their `status`, unchanged by retirement), `by_retired_reason` (`retired_reason`; `live` = NULL, i.e. not yet retired by migration 0303), `actor_linked` and `attributor_processed`. `legacy_threat_refs` holds `threats` and `distinct_cluster_ids` still pointing at legacy ids. `mapping` is computed over at most 2,000 referenced legacy ids (`truncated` says when more exist): per-outcome `clusters` and `threats` counts for `repoint` and each `release_<reason>`. `retired_stable_rows` covers stable-id rows whose `retired_reason` is `superseded` or `shared_infra` (`threats_referencing` is how many threats still point at them). All reads are bounded: the cluster PK range plus `(cluster_id, created_at)` index ranges on threats. |
| POST | `/api/internal/nexus/cluster-retirement?dry_run=0&max_clusters=50&max_threats=5000` | AVERROW_INTERNAL_SECRET. Runs ONE bounded batch that moves threats off retired cluster ids (`runClusterRetirementBatch`). **Dry run unless `dry_run=0` (or `false`) is passed.** Phase 1 handles threats on legacy (non-`cluster_`) ids; phase 2 handles threats on retired stable rows. A threat is re-pointed to the stable `cluster_asn_<asn>_<type>` id (built from the row's `asns[0]`, normalised, plus `attack_types[0]`) when that row exists and is operational. Otherwise it is released (`cluster_id = NULL`) so the next NEXUS run can let a specific lane claim it. Causes of release: shared-infra ASN, IP-reputation type, unparseable row, missing or retired target, or a `shared_infra` source row. `max_clusters` is 1..90 (default 50) source ids per phase. `max_threats` is 1..20000 (default 5000) threat rows moved per call. Each move is one atomic `db.batch`. It first records the threats about to move in `cluster_repoint_log` (migration 0305: `threat_id`, `old_cluster_id`, `new_cluster_id` (NULL for a release), `run_at`), as an index seek capped by the remaining budget. It then updates exactly those rows, guarded on the old `cluster_id` (written `+cluster_id` so the plan drives from the log index into the threats PRIMARY KEY). Cluster rows are never modified. Every row one call logs carries that call's `run_at`, which the call returns. **Undo one `run_at` at a time, newest first** (`SELECT DISTINCT run_at FROM cluster_repoint_log ORDER BY run_at DESC`, then for each): `UPDATE threats SET cluster_id = l.old_cluster_id FROM cluster_repoint_log l WHERE threats.id = l.threat_id AND l.run_at = ? AND threats.cluster_id IS l.new_cluster_id`. The order matters when a threat moved twice (U → X, then X → NULL): newest-first restores U, oldest-first would leave it on X. The `cluster_id IS l.new_cluster_id` guard is required: a log row can exist for a threat the guarded UPDATE skipped because another writer (a concurrent NEXUS stamp) got there first, and a released threat may since have been claimed by NEXUS. The guard leaves both alone. Each applied call (not dry runs) writes one `audit_log` row (`action='nexus_cluster_repoint'`, `user_id` NULL, `details` = `run_at`, the params and counts). Per-phase counters count only source ids handled this call; ids skipped because the threat budget ran out are not counted. Idempotent; call repeatedly until `data.done`. Returns `{success, data: {dry_run, legacy, retired_stable, plan_sample, done, run_at}}` (`run_at` is NULL for a dry run). `legacy` and `retired_stable` each carry `{cluster_ids, repoint, release, threats_repointed, threats_released}`. |
| POST | `/api/internal/dns-queue/prioritize-idp?days=14&limit=500` | AVERROW_INTERNAL_SECRET. One bounded pass that enqueues — or promotes — identity-provider-impersonation threats (`technique IN IDP_FAMILY_TECHNIQUES`) from the last `days` (1..30, default 14) that are still `active`, lack `ip_address` and are not `dns_exhausted_at`, into the `dns_queue` priority lane (`priority = 1`, DNS-queue migration 0002; `lib/dns-queue-priority.ts`), so the Navigator DNS drain resolves them before the normal backlog. Reads ≤`limit` (1..1000, default 500) threats rows newest-first via `idx_threats_technique_created`; ≤`limit` promote-only queue upserts (never demotes, never touches attempts/cooldown). Idempotent; no-op (`skipped: true, reason: "binding_unset"`) without `DNS_QUEUE_DB`. Bad params → 400. Returns `{success, data: {skipped, days, scanned, domains, enqueued}}`. New IdP threats reach the lane automatically (reconciler stamps priority at enqueue; CertStream enqueues directly) — this route is for the existing backlog and for threats tagged after insert. |
| POST | `/api/internal/backfills/idp-impersonation?limit=500[&reset=1]` | AVERROW_INTERNAL_SECRET. Internal mirror of `POST /api/admin/backfills/idp-impersonation` — same core (`runIdpImpersonationBackfill`, `handlers/admin/idpBackfill.ts`), params (`limit` default 500, cap 1000; `?reset=1`), KV cursors, response and audit actions. Audit rows carry `user_id` NULL + `details.actor = "internal"` (the admin route records `user_id` + `details.actor = "user:<id>"`). Re-run until `data.done`. GET → 404. |
| POST | `/api/internal/backfills/idp-reattribution?cursor=0&limit=500[&scope=vendor\|all_idp][&apply=1&confirm=apply-idp-reattribution][&run_id=…]` | AVERROW_INTERNAL_SECRET. One-off re-attribution of IdP-family threats (`technique` `idp_lookalike` / `idp_tenant_abuse`) credited to an IdP VENDOR brand (canonical domain in `IDP_VENDOR_CANONICAL_DOMAINS`, `lib/idp-impersonation.ts`) whose host contains the vendor name (`handlers/admin/idpReattribution.ts`). Per row: **keep** (current matcher still credits the vendor, e.g. vendor-only `okta-login-secure.com`; `typosquat_scanner`/`numbered_variant_scan` links; links the lure token did not make), **relink** to the targeted brand (`withpersona.okta-linksso.com` → Persona; a leftover label that matches no brand keeps the vendor), or **clear**. Never touches `technique` / `impersonated_idp`. `dry_run` unless `apply=1` + `confirm`; apply logs each change to `brand_link_cleanup_log` (reason `idp_lure_credit`) in the same atomic batch as a guarded UPDATE and writes `audit_log` `backfill_idp_reattribution`; undo with `POST /api/internal/brand-links/cleanup?mode=undo&run_id=<run_id>&confirm=undo-brand-link-cleanup`. Rowid keyset: loop on `next_cursor` until `done`. `limit` default 500, cap 1000. A row that would change but already has a live `brand_link_cleanup_log` entry (`undone_at IS NULL`) is left untouched and counted in `skipped_logged`, so every applied change stays undoable. `scope` (default `vendor`): `all_idp` drops the vendor-brand filter and recomputes EVERY `idp_lookalike` / `idp_tenant_abuse` row linked to any brand with the current matcher — relinks credits made under earlier leftover rules (a vendor product word such as Copilot / Edge / Viva, or a free-builder platform such as Jimdofree) to what the matcher now produces (the targeted brand, or the IdP vendor). Same safeguards; the host-credit scope also accepts the pre-#1727 fuzzy match; a vendor-credit result never moves a link that is already on a vendor brand; a `customer`-tier link moves only to a different specific brand and is kept (`kept_by_reason.customer_tier`) when the matcher falls back to the vendor or finds nothing while any rule still accepts it. Because `all_idp` reaches rows linked to any brand, it protects the full authoritative-feed set (`AUTHORITATIVE_FEEDS` in `lib/brand-link-cleanup.ts`: `typosquat_scanner`, `numbered_variant_scan`, `ct_logs`, `nrd_hagezi`, `spam_trap`, `abuse_mailbox` — the detector set the brand) where `vendor` protects only the first two. Run `all_idp` under its OWN `run_id` (undo is per `run_id`): the default `run_id` is `idp-reattribution` for `vendor` and `idp-reattribution-all` for `all_idp`. Unknown `scope` → 400. Returns `{success, data: {mode, scope, run_id, scanned, keep, relink, clear, kept_by_reason, removed_by_brand, added_by_brand, samples, changed, skipped_logged, next_cursor, done}}`. Brand counters are not bumped: the cube-healer reconciler corrects `brands.threat_count` drift, or run `brand-links/cleanup?mode=reconcile` once after apply. GET → 404. |
| POST | `/api/internal/backfills/idp-lure-topup?brands=50[&reset=1]` | AVERROW_INTERNAL_SECRET. Internal mirror of `POST /api/admin/backfills/idp-lure-topup` — same core (`runIdpLureTopupBackfill`), params (`brands` default 50, cap 200; `?reset=1`), cursor, response and audit actions; actor recorded as above. GET → 404. |
| POST | `/api/internal/captures/backfill?days=7&limit=200` | AVERROW_INTERNAL_SECRET. Enqueues page captures for IdP-family threats (`technique IN` the family) with a URL or domain created in the last `days` (1..30, default 7 — most phishing pages are dead after a week), newest first, up to `limit` (1..500, default 200). Indexed range on `idx_threats_technique_created`. Idempotent: a threat that has ever had a capture row is skipped, and so is a target (lowercased host + path, no query) already queued/captured in the last 7 days. Response `{success, data: {days, scanned, queued}}`; out-of-range params → 400. Audited `page_capture_backfill` (`user_id` NULL, `details.actor = "internal"`). |
| POST | `/api/internal/db/analyze?table=lookalike_domains\|threats` | AVERROW_INTERNAL_SECRET. Refreshes planner statistics for ONE hard-coded index per allowlisted table (`handlers/admin/dbAnalyze.ts` `ANALYZE_TARGETS`): `lookalike_domains` → `ANALYZE idx_lookalike_idp_lure_live`, `threats` → `ANALYZE idx_threats_technique_created` (both from migration 0288). Index-scoped on purpose: a table `ANALYZE threats` walks every index on the table and D1 bills each walked row (~1M reads, migration 0197); an index ANALYZE walks only that index. The SQL is a fixed string per key — `table` is a lookup key only, never interpolated. Any other / missing `table` → 400 without touching D1. Cooldown: at most one successful ANALYZE per table per hour (KV `analyze:cooldown:<table>`, TTL 3600s, set only on success); a call inside the window → 429 `{success: false, error: "cooldown", retry_after_s}` without touching D1 (not audited). Audited `db_analyze` (`user_id` NULL, `details.actor = "internal"`, outcome `success`/`failure`; the failure row carries the real error). Returns `{success, data: {table, index, statement, duration_ms, rows_read, rows_written}}`; on failure a generic 500 `{success: false, error: "An internal error occurred"}`. |
| GET | `/api/certstream/stats` | CertStream Durable Object stats |
| POST | `/api/certstream/reload-brands` | Reload brand watchlist in CertStream DO |

## WebSocket

No WebSocket routes are currently mounted.

`/ws/threats` was removed (2026-10 appsec fix): it upgraded into the
`ThreatPushHub` Durable Object with **no** auth check (this table wrongly
listed it as `User`), no client ever connected to it, and nothing ever
broadcast through the hub. It now returns the catch-all 404. The
`ThreatPushHub` class and `THREAT_PUSH_HUB` binding remain in
`wrangler.toml` (DO class removal needs a `deleted_classes` migration tag).
Any future `/ws/*` route must be mounted behind a staff guard — pinned by
`packages/averrow-worker/test/ws-threats-route.test.ts`.

## Corporate Site Pages

These are server-rendered HTML pages (not API endpoints):

| Path | Description |
|------|-------------|
| `/` | Landing page |
| `/platform` | Platform overview |
| `/about` | About page |
| `/pricing` | Pricing page |
| `/security` | Security page |
| `/blog` | Blog index |
| `/blog/email-security-posture-brand-defense` | Blog post |
| `/blog/cost-brand-impersonation-mid-market` | Blog post |
| `/blog/ai-powered-threat-narratives` | Blog post |
| `/blog/lookalike-domains-threat-hiding` | Blog post |
| `/changelog` | Changelog |
| `/contact` | Contact page |
| `/privacy` | Privacy policy |
| `/terms` | Terms of service |
| `/scan` | Free scan page — static Astro page (`packages/averrow-marketing`) served by ASSETS; the Worker route and `templates/scan.ts` were retired 2026-10-05. Reads `?id=` via `GET /api/brand-scan/public/:id`; calls `POST /api/brand-scan/public` + `POST /api/leads`. The `/scan/:id` URL-scan share page was retired 2026-10-04 and now 404s. |
| `/assess` | No-JS hero form (POST, form field `domain`). Runs the free scan on the registrable domain and **303** → `/scan/?id=<id>`; invalid domain or error (incl. the 8s email-scan timeout) → 302 `/`. Per-IP 10/hour. Turnstile-gated (form field `cf-turnstile-response`, action `scan`); blocked in `enforce` → 302 `/?error=verification_failed` |
| `/assess/:id/results` | **301** → `/scan/?id=:id` (old results links). |

## Response Format

All API endpoints return JSON in this format:

```json
{
  "success": true,
  "data": { ... }
}
```

Error responses:

```json
{
  "success": false,
  "error": "Error message"
}
```

## Rate Limiting

Public endpoints are rate-limited using KV-based counters:

| Endpoint Type | Limit |
|--------------|-------|
| Auth endpoints | 10 req/min |
| Public scans | 5 req/min |
| General API | 60 req/min |

Rate limit headers are included in responses: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`.
