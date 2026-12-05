# Phishing Page Capture — Build Spec (2026-10-12)

Owner decisions (2026-10-12): capture engine **Cloudflare Browser Rendering**
(Worker `[browser]` binding); retention **180 days**; build it. This approves
the `wrangler.toml` binding, the new R2 bucket and the dedicated cron below
(CLAUDE.md §9a items that normally need an explicit OK).

## Goal
Render suspected fake login pages in a real headless browser, save a
screenshot + the rendered HTML as tamper-evident evidence, and show it on the
Identity Threats detection detail (and attach it to takedowns).

## Scope (v1)
- **What gets captured:** threats in the IdP family
  (`IDP_FAMILY_TECHNIQUES`, `lib/idp-impersonation.ts`) that have a
  `malicious_url` or `malicious_domain`, newest first; plus manual
  "Capture now" from the detail panel. Lookalike-domain rows are a later slice.
  Since 2026-12-03 CertStream also enqueues its NON-IdP threats (brand
  typosquats on shared hosting or with a credential lure, then the rest)
  within per-tier daily quotas (IdP 250, tenant 100, lure 40, other 10) (`lib/ct-capture-priority.ts`,
  docs/THREAT_FEEDS.md). Those captures reach takedowns through evidence
  linking; the Identity Threats detail shows only IdP-family threats.
- **Never:** submit forms, type into inputs, click, download files, or follow
  `javascript:`/`data:` navigations. Navigation only, then capture.

## Pipeline
1. **Queue table** — migration `NNNN_page_captures.sql` (additive):
   `page_captures(id TEXT PK, threat_id TEXT, target_url TEXT NOT NULL,
   status TEXT CHECK IN ('queued','capturing','captured','failed','blocked','expired'),
   attempts INTEGER DEFAULT 0, requested_by TEXT NULL /* user id for manual */,
   final_url TEXT, http_status INTEGER, page_title TEXT,
   redirect_chain_json TEXT, form_action_hosts_json TEXT,
   desktop_key TEXT, mobile_key TEXT, html_key TEXT,
   desktop_sha256 TEXT, mobile_sha256 TEXT, html_sha256 TEXT,
   html_bytes INTEGER, error TEXT, anti_bot_wall TEXT,
   queued_at TEXT, captured_at TEXT, expires_at TEXT, created_at TEXT)`.
   Indexes: `(status, queued_at)`, `(threat_id, created_at)`, and a partial
   unique index so a threat has at most ONE `queued|capturing` row.
2. **Enqueue** (`lib/page-capture.ts` `enqueueCapture`): `INSERT … WHERE NOT EXISTS`
   open row. Called (a) when a threat is tagged into the IdP family
   (`lib/idp-tagging.ts` call sites — bounded, cheap), (b) by the manual POST.
   Backfill: a bounded internal route enqueues existing IdP-family threats from
   the last 7 days (most phishing pages are dead after that).
3. **Worker** — dedicated cron **`*/10 * * * *`** (own Worker budget; early-return
   on an exact `event.cron` match like `executive_monitor`). Runs as an
   `executeAgent` AgentModule `page_capture` so it writes `agent_runs` +
   `agent_events` (CLAUDE.md §6). Per run: claim up to `CAPTURE_BATCH` (8 since
   2026-12-03; was 5) rows
   (`queued` → `capturing`, attempts+1), capture sequentially with ONE browser
   session, per-page hard timeout 20 s, total run budget ~4 min. Reaper: rows
   stuck `capturing` > 15 min go back to `queued` (max 3 attempts → `failed`).
4. **Capture** (`@cloudflare/puppeteer`, binding `env.BROWSER`):
   - Pre-flight: reuse `assertResolvedHostSafe` (`lib/page-fetch.ts`) — refuse
     private/loopback targets. Static host rule
     (`url-guard.pageFetchHostStaticBlockReason`, 2026-12-03): IP literals in
     non-public ranges, localhost, `*.local`, `*.internal`, the platform's
     own custom domains (`PLATFORM_HOSTS`: averrow.com, averrow.ca,
     trustradar.ca, lrxradar.com and their subdomains — every wrangler.toml
     route incl. staging; also refused by the webhook guard) and our OWN
     Workers account subdomain only —
     `cleerox.workers.dev` and `*.cleerox.workers.dev`
     (`OWN_WORKERS_DEV_ACCOUNT_HOST`). Every other `*.workers.dev` host is
     allowed: attackers host phishing Workers there (CertStream finds many),
     and the blanket block refused every one of them
     (`refused target: static: Hostnames ending in .workers.dev …`). The same
     static rule serves the lookalike page fetcher, the BIMI logo and AASA
     fetches (all external hosts). The webhook / integration guard
     (`validateOutboundWebhookUrl`) still refuses all of `*.workers.dev`.
   - Request interception: abort downloads/media/fonts > limits; block
     non-http(s) schemes; record the redirect chain.
   - Desktop viewport 1366×900 screenshot (PNG, full viewport, not full page),
     then mobile viewport 390×844 + mobile UA screenshot.
   - `page.content()` → rendered HTML, capped at 2 MB.
   - Extract `<form action>` hosts and `<title>`; detect anti-bot walls via the
     existing `CHALLENGE_PHRASES` → status `blocked` (still store the screenshot).
5. **Storage** — new private R2 bucket **`averrow-phish-captures`**, binding
   `PHISH_CAPTURES`. Keys: `captures/{yyyy}/{mm}/{capture_id}/desktop.png`,
   `mobile.png`, `page.html`, `meta.json` (meta = target, final URL, chain,
   hashes, UA, timestamps, worker version). SHA-256 of every object stored in
   D1 and in `meta.json`. R2 `customMetadata` carries `threat_id`.
6. **Retention (180 days)** — R2 lifecycle rule on prefix `captures/`
   (delete after 180 days, set when the bucket is created) + a daily sweep in
   the capture cron's first run after 00:00 UTC that marks D1 rows
   `expired` and nulls their keys once `expires_at < now`
   (`expires_at = captured_at + 180 days`).
7. **Evidence linking** — on success, if a `takedown_requests` row exists for
   the threat (`source_type='threat'`, `source_id`), insert a
   `takedown_evidence` row (`evidence_type='screenshot'`) and set
   `takedown_requests.screenshot_url` if NULL (value = the staff API path, not
   a public URL).

## API (all `requireStaff` unless noted; add to docs/API_REFERENCE.md)
- `GET /api/intel/captures/:id/screenshot?variant=desktop|mobile` → streams PNG
  from R2 (`image/png`, `Cache-Control: private, max-age=3600`,
  `X-Content-Type-Options: nosniff`).
- `GET /api/intel/captures/:id/html` → download only:
  `Content-Type: application/octet-stream`,
  `Content-Disposition: attachment; filename="capture-<id>.html.txt"`,
  `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff`.
  Never served as `text/html`.
- `POST /api/intel/identity-threats/detections/:threatId/capture` → enqueue a
  manual capture; `requirePermission('edit_alerts')`; audited
  (`page_capture_requested`); 409 if one is already open; per-user KV rate limit
  (20/hour). Returns `{ id, status: 'queued' }`.
- Detail endpoint (`/api/intel/identity-threats/detections/:threatId`) gains:
  ```ts
  captures: {
    id: string;
    status: 'queued'|'capturing'|'captured'|'failed'|'blocked'|'expired';
    queued_at: string; captured_at: string | null; expires_at: string | null;
    final_url: string | null; http_status: number | null; page_title: string | null;
    redirect_chain: string[]; form_action_hosts: string[];
    anti_bot_wall: string | null; error: string | null;
    screenshot_desktop_url: string | null;   // API path, null unless stored
    screenshot_mobile_url: string | null;
    html_download_url: string | null;
    sha256: { desktop: string | null; mobile: string | null; html: string | null };
    // migration 0342 — see "Page state and re-captures" below
    page_state: 'live_login'|'takedown'|'blocked'|'parked_or_empty'|'other'|'unreachable'|null;
    page_state_reason: string | null;
    has_password_field: boolean | null; credential_inputs: number | null;
    recapture_seq: number; next_recapture_at: string | null;
  }[]   // max 5: earliest live_login first (if any), then newest first
  primary_capture_id: string | null;  // the main evidence to show
  ```
- Internal (AVERROW_INTERNAL_SECRET): `POST /api/internal/captures/backfill?days=7&limit=200`
  and `POST /api/internal/agents/page_capture/run`.

## Precision fixes (2026-12-03, no migration; revised after review the same day)
The first 24 h after PR #2007 showed 10 of 13 identity-only `live_login`
captures were false (GoDaddy for-sale pages, an IT-support site, a
consultant portfolio, a newsletter box; the true-ish ones were legitimate
self-hosted logins — Vaultwarden, Palm ID). Live captures become primary
evidence and end the re-capture chain, so false positives there are costly.
Changes (`lib/page-capture-state.ts`; `page_state_reason` is free text):
- **Identity-only is not live:** an email / username box in a form, with no
  password field and no kit match, is `other` / `identity_field`. It never
  ends the chain and never upgrades a linked takedown screenshot. Rows stored
  before the change (`live_login` / `identity_field`) are read as `other`
  (`effectivePageState`, in the detail API and the primary selection); every
  "live" SQL predicate (detail live branch, evidence upgrade, catch-up order,
  chain end) is `strongLiveSql` = `live_login` AND reason `password_field` /
  `kit_match`.
- **Domain for sale is parked** (`domain_for_sale`, never takedown evidence),
  two paths:
  - **Marketplace host** (`isDomainMarketplaceUrl`, checked right after the
    off-site decoy rule, BEFORE the password-field rule — a marketplace's own
    login page is never the kit): the final host is on
    `DOMAIN_MARKETPLACE_HOSTS` (afternic.com, sedo.com, dan.com,
    hugedomains.com, atom.com, squadhelp.com, undeveloped.com, bodis.com,
    parkingcrew.net, sav.com, forsale.godaddy.com, or a subdomain of one), or
    godaddy.com / www.godaddy.com on a `/domainsearch`, `/domain-search` or
    `/forsale` path. Inputs on the page do not matter.
  - **Text** (after the wall rule), ONLY on a page with no password field (a
    kit match already won earlier):
    - with an identity input on the page (on-domain sale pages carry an
      email field in their offer form): only "<target or final host> is for
      sale" (host `www.`-stripped and word-bounded — `ample.com` does not
      match inside "example.com"). Generic phrases do not count there, so an
      email-first kit with a one-line "This domain may be for sale" stays
      `identity_field`;
    - with no input: also the domain-anchored phrases (`FOR_SALE_PHRASES`:
      "domain is for sale", "domain may be for sale", "buy this domain",
      "get a price in 24 hours"), and "make an offer" when "domain" or the
      word-bounded host appears within 80 characters of it
      (`OFFER_PROXIMITY_CHARS`), e.g. "make an offer on example.com".
    A shop clone's "Make an offer" with its host only in the footer is not
    parked; a short "example.com is for sale!" page is `domain_for_sale`, not
    `empty_page`. Phrase scans are bounded `indexOf` loops, no regex.
    Known limitation: an attacker can still write "<own host> is for sale" on
    an email-first kit page to make it non-evidence; re-captures continue
    (a `parked_or_empty` capture never ends the chain), so a later password
    step or kit match is still caught.
- **The vendor's own sign-in is not a fake** (`isOfficialIdpRedirect`, after
  the marketplace rule, before the password-field and kit rules) →
  `other` / `redirected_to_official_idp`, when ALL hold:
  - the final host is the vendor's OWN sign-in infrastructure
    (`isOfficialIdpSignInHost`): `isIdpVendorOfficialHost` (okta.com and its
    corp subdomains such as login.okta.com, pingone.*, duosecurity.com …)
    except that a Microsoft host counts only if it is in
    `MICROSOFT_SIGNIN_HOSTS` (login.microsoftonline.com / .us / .de,
    login.partner.microsoftonline.cn, login.chinacloudapi.cn,
    login.usgovcloudapi.net, login.windows.net, login.microsoft.com,
    login.live.com, account.live.com, account.microsoft.com); plus
    accounts.google.com. NEVER
    a tenant on an IdP platform (`*.okta.com`, `*.oktapreview.com`,
    `*.auth0.com` incl. regional, `*.onelogin.com`, `*.forgeblocks.com`) —
    free tenants carry custom attacker login pages — and never the rest of
    `*.microsoft.com`;
  - its registrable domain differs from the target's;
  - every http(s) form action on the page (resolved against the final URL;
    empty = the page itself; non-http(s) actions ignored) posts to the final
    host or the same vendor (same registrable domain, or both Microsoft);
  - the final URL is not an OAuth request (`client_id`) on a multi-tenant
    consent plane (`CONSENT_PLANE_HOSTS` = every `MICROSOFT_SIGNIN_HOSTS`
    entry + accounts.google.com, exact host match — always a subset of the
    official sign-in hosts).
  Such a capture is NOT evidence (like the off-site decoy: never linked,
  never fills or upgrades `takedown_requests.screenshot_url`, skipped by
  catch-up) and ranks last among rendered pages as primary; it does not end
  the chain and a kit match does not upgrade it. Consequence, accepted: a
  lookalike that redirects to a genuine customer TENANT
  (`diligent.cloudflaresso.com` → `diligent.okta.com` "Diligent Corporation -
  Sign In") is classified normally — with its password field it is
  `live_login` (it IS an Okta login reached from a lookalike). Known
  limitation: PingOne serves customer environments on shared vendor hosts
  with the environment in the PATH (auth.pingone.com/<env-id>/…), so a
  PingOne tenant reached from a lookalike reads `redirected_to_official_idp`
  (path tenants are not distinguished). An
  oauth_consent_phishing landing (Microsoft / Google + `client_id`) is never
  `redirected_to_official_idp`: an email-first consent page is `other` /
  `identity_field` and stays evidence-eligible; Microsoft login WITHOUT
  `client_id` reached from elsewhere stays the `offsite_redirect` decoy.
- **Main-capture rank** (`primaryRank` / SQL twin `primaryRankSql`, shared by
  the detail's `selectPrimaryCapture` and the takedown catch-up order so both
  pick the same capture): 0 strong `live_login` (earliest wins); 1 other usable
  `captured` page (unclassified, `iframe_content`, …); 2 `login_page`
  (2026-12-05, see "Impersonation evidence" below); 3 `identity_field`; 4
  `other` / `rendered`; 5 `redirected_to_official_idp`; 6 anything else
  (blocked, parked incl. `empty_page`, takedown, unreachable, `blocked`
  status). Newest wins within ranks 1-6. Catch-up only considers
  evidence-eligible rows, so rank 5 never reaches it.

## Page state and re-captures (2026-12-01, migration 0342)
Owner goal: the **initial fake login screen** is the primary evidence; a
takedown screen is fine as secondary proof but never displaces the live page.
Live data (14 days, 85 captures) showed each threat captured once, ~30 real
kits, 6 Cloudflare "Suspected Phishing" interstitials (HTTP 403) stored as
`captured`, NRD landers that may weaponise later, and a mobile `reload()`
that one-shot kits answered with a decoy.

- **Classification** (`lib/page-capture-state.ts`, pure, unit-tested;
  stored in `page_captures.page_state` + `page_state_reason` at finalize
  time; rows captured before 0342 stay NULL — there is no backfill). First
  match wins:
  1. off-site decoy redirect → `blocked`;
  2. NO credential input on the page AND Cloudflare's interstitial shape —
     the title phrase "suspected phishing" with a "| Cloudflare" title suffix
     or HTTP 403, or one of Cloudflare's body sentences ("suspected phishing
     site ahead", "this link has been flagged as phishing") → `takedown`
     (`cf_phishing_interstitial`). A lure titled "Suspected phishing attempt
     detected – verify your account" with a password box is the kit;
  3. no anti-bot wall AND a visible password field → `live_login`
     (`password_field`) at ANY HTTP status — kits serve the login with 403 /
     404 too;
  4. no wall, rendered OK (final 2xx/3xx, or no status) AND an IOK kit
     match → `live_login` (`kit_match`);
  5. registrar / host suspension notice (curated phrase list; short generic
     phrases such as "account suspended" count only in the title, because
     lures say it in body text) → `takedown` (`suspension_notice`);
  6. final HTTP 404 / 410 / 451 with no credential field → `takedown`
     with reason `http_404` / `http_410` / `http_451` — shown as a takedown,
     but NOT definitive (cloaking kits answer scanners with a 404), so it
     never ends the re-capture chain;
  7. anti-bot wall (`cf_challenge`, `blank_page`) → `blocked`. A text-less
     page with a visible iframe of at least 200×150 px is not `blank_page`;
  8. parking phrase or a `/lander`-style path → `parked_or_empty`
     (`parking_page` / `lander_path`) — this wins over an identity-only box
     (a sale lander's "make an offer" email field);
  9. rendered OK AND a visible email / username input whose OWN `<form>` has
     a submit control, or that sits beside a visible password field →
     `other` (`identity_field`) since 2026-12-03 (was `live_login`; see
     "Precision fixes" above, which also adds the marketplace-host and
     `redirected_to_official_idp` rules after rule 1 and the for-sale text
     rule before rule 8);
  10. near-empty text with no form, no input and no large iframe →
     `parked_or_empty` (`empty_page`);
  11. anything else → `other` (`iframe_content` when a large iframe is
     present, else `rendered`).
  A `takedown` capture is stored `captured` with `anti_bot_wall` NULL (never
  `blocked`). A `failed` capture is `unreachable` only for a dead target
  (DNS gone, connection reset / refused / closed, our DNS pre-check miss);
  timeouts, crashes and SSRF refusals stay NULL. Phrase checks are bounded
  `.includes` over lowercased text — no regex over page text. `page_state`
  is NOT written to the hashed `meta.json` (a later kit match can upgrade the
  D1 row; the evidence file holds only what the browser observed).
- **Credential fields:** the driver's in-page evaluation counts visible
  `input[type=password]` and email / username-like inputs (type `email`, or
  text/tel whose name / id / autocomplete / placeholder / aria-label matches
  our fixed hint pattern, over a 256-char slice) across at most 200 inputs,
  and visible iframes of at least 200×150 px (≤ 50 inspected). Form
  proximity is per input (its own `<form>` with a submit control, or a
  password step beside it) — a page-wide "any button exists" check would make
  every newsletter box a login. Stored as `has_password_field` (0/1) and
  `credential_inputs`; the iframe count is not stored. Inputs inside iframes
  / shadow roots are not counted — the IOK kit match covers those. Kit
  matching runs before evidence linking so a match can upgrade the capture
  to `live_login` (`page_state_reason = kit_match`).
- **Scheduled re-captures (automatic captures only):** a capture that does
  not end the chain — `blocked`, `parked_or_empty`, `other` (incl.
  `identity_field`), `unreachable`, an `http_<status>` takedown, or a final
  non-refusal failure (incl. rows the reaper fails: attempt cap after a
  killed worker, or the 7-day stale queue) — gets `next_recapture_at` = the
  first capture's `created_at` + 6 h, + 24 h, then + 72 h (`recapture_seq`
  1..3, then stop). Offsets already in the past are skipped (a first capture
  that finished late does not fire +6 h and +24 h back to back), and a due
  time is never sooner than 3 h after the capture finished
  (`RECAPTURE_MIN_GAP_HOURS`). At the start of every run a
  bounded sweep (`promoteDueRecaptures`, ≤ 5 rows,
  `idx_page_captures_recapture_due` partial index) turns each due row into a
  new `queued` row (`recapture_of`, `recapture_seq + 1`, `recapture_base_at`
  carried, `requested_by` NULL) and clears the marker in ONE batch — the
  insert re-checks the marker, so concurrent runs queue one row. The chain
  stops as soon as ANY capture of the threat (incl. a manual one) is a
  STRONG `live_login` (`password_field` / `kit_match` —
  `STRONG_LIVE_REASONS`) or a DEFINITIVE takedown (`cf_phishing_interstitial`
  / `suspension_notice` — `DEFINITIVE_TAKEDOWN_REASONS`); one predicate,
  `endsRecaptureChain`, with the SQL twin `chainTerminalSql` used by the
  schedule and due-sweep statements. An open manual capture in flight defers
  the re-capture to a later run. Manual captures never start a chain; SSRF
  refusals never re-capture; a failure whose finalize changed no row (reaped
  meanwhile) schedules nothing — the reaper owns it. The "never captured"
  auto-enqueue guard and the 7-day `target_key` dedup are unchanged — the
  sweep is the only new insert path and does not consult the dedup. Claim
  order (since 2026-12-05, see "Re-check capacity" below): manual, then up to
  3 of the 8 slots for re-captures (oldest first), then first captures
  (newest first), then any remaining re-captures. A dead target
  (`unreachable`) gets ONE re-check instead of three. Re-captures go through the same SSRF guard and stale-queue rule. Run
  stats / the `pages_captured` event carry `recaptures_queued`,
  `recaptures_claimed`, `recaptures_scheduled`, `page_states` and
  `reaped.recaptures_scheduled`.
- **Mobile screenshot without reload:** the mobile view is a fresh page —
  its own incognito context (`browser.createBrowserContext()`, time-boxed to
  1.5 s; else a plain new page with the cookie jar cleared) — that navigates
  to the target, hardened and guarded exactly like the desktop page. Desktop
  stays first; with < 4 s of the 20 s page budget left, or on any mobile
  error, the capture is stored desktop-only. Its requests are not evidence
  (the collector is frozen).
- **Evidence selection:** the detail returns the earliest STRONG `live_login`
  capture with a screenshot first, always included even when older than the
  newest five, and a top-level `primary_capture_id` (the best
  `primaryRank`, see "Precision fixes"). Never linked as takedown evidence
  (`isNonEvidence` / `evidenceEligibleSql`): `takedown` (any reason),
  `unreachable`, `parked_or_empty` with a parking / lander / for-sale reason,
  and `other` / `redirected_to_official_idp`. An
  `empty_page` capture is evidence-neutral (a kit whose login is in an iframe
  or renders late can read near-empty). When a `live_login` capture is
  stored, `takedown_requests.screenshot_url` is set when NULL OR when it
  points at another capture (its staff API path; PK lookup by the id in the
  path) that is not a STRONG `live_login` — a wall / other screenshot linked first is
  upgraded; a live screenshot is never displaced, and a non-capture URL is
  never touched. The catch-up probe picks the earliest `live_login` capture
  first, then the newest eligible one.
- **Unverified against the real service:** that Browser Rendering supports
  `createBrowserContext()` (fallback covered), the in-page field counts on
  real kits, and the real wording of current suspension pages beyond the
  curated list. An `http_<status>` takedown is still excluded from takedown
  evidence (its screenshot shows no kit) and does not affect
  `primary_capture_id`; only the chain treats it as non-definitive. After
  deploy, watch how often an `http_404` capture is followed by a
  `live_login` re-capture.

## Impersonation evidence and re-check capacity (2026-12-05, no migration)
Prod 72 h after the 2026-12-03 precision fixes: of ~20 `live_login` /
`password_field` captures, ~17 were genuine logins that CertStream's lure
words had found (self-hosted WireGuard / NetBird / Pritunl VPN portals,
Roundcube webmail, Zendesk tenant sign-ins, partner portals, a PureVPN
affiliate redirect), and 495 re-captures sat queued (+6 h re-checks ~2 days
late) because first captures always won the claim.

- **A password field alone is not a live fake.** A page with a visible
  password field (no anti-bot wall) is `live_login` / `password_field` only
  when it ALSO shows impersonation evidence (`pageShowsImpersonation`,
  `lib/page-capture-state.ts`, pure): it names one of the threat's
  impersonation targets in its title, its visible text (brand targets only —
  an IdP vendor named only in body text, e.g. a "Continue with Google"
  button on a genuine login, is not evidence), or the host of a form
  that posts OFF the page's own host (the target / final host never counts —
  it is how the threat was found), and the final host is not that target's
  own. Otherwise an IOK kit match still makes it `live_login` / `kit_match`;
  else it is `other` / `login_page` — evidence-eligible (it may still be the
  kit), main-capture rank 2 (just above `identity_field`), never ends the
  re-capture chain. Matching is letter/digit-bounded plain `indexOf`
  ("pure" is not in "PureVPN", "script" not in "JavaScript").
- **Targets** (`lib/page-capture-impersonation.ts`, built at finalize time in
  `runPageCapture` from ONE indexed read: threats PK → brands PK →
  `idx_safe_domains_brand`, ≤ 20 rows; dynamically imported):
  - the threat's target brand (`threats.target_brand_id`): its canonical
    domain always; its name and canonical owner label when distinctive; a
    short name (≤ 4 letters/digits: DHL, BBC) only in the TITLE; a
    generic-word brand name (`isGenericBrandName`: Mail, Login, Line, Office
    …) only by its canonical domain. The NRD matcher's `GENERIC_KEYWORDS`
    (apple, amazon, dropbox, stripe, …) DO count by name: the threat is
    already attributed to the brand and matching is word-bounded, so "Apple
    ID" on a non-Apple host is evidence. Platform / product words common on
    ordinary logins (`TITLE_ONLY_BRAND_WORDS`: windows, apache, android,
    docker, unity, example) count only in the title. In body text a brand
    name right after a federated sign-in phrase (`FEDERATED_SIGNIN_PHRASES`:
    "sign in with", "log in with", "login with", "continue with", "sign up
    with", "connect with", …) does not count — "Sign in with Apple" is a
    button on a genuine page. A brand target that names the threat's own IdP
    vendor (brandDetect credits a vendor-only lure such as
    okta-login-secure.com to Okta) follows the IdP rule below: title or
    off-site form host only (`noBody`). Its own hosts: the
    canonical when trusted (`TRUSTED_BRAND_CANONICAL_SQL`) plus its trusted
    (`manual` / `csv_upload`) safe domains;
  - the IdP vendor of an IdP-family threat (technique in
    `IDP_FAMILY_TECHNIQUES`, `impersonated_idp` a named vendor — never
    `generic_sso`): Microsoft / Office 365 / Outlook / … for `entra`, Okta,
    OneLogin, Auth0, Ping / PingOne / ForgeRock, Duo (title only for bare
    "Duo"), Google / Gmail — counted only in the title or an off-site
    form-action host, never body text. Its own hosts: `isOfficialIdpSignInHost` /
    `isIdpVendorOfficialHost` (never a tenant such as acme.okta.com).
  No monitored-brand scan: the capture job has no cached brand set, so a
  threat with no target brand and no named vendor can only be live through a
  kit match. A failed read means "no targets" (counted in
  `impersonation_errors`), never a failed capture. The read is skipped for a
  page with no visible password field (a kit match alone is live without
  targets).
- **Zoho's account service** (`accounts.zoho.com`, `.eu`, `.in`, `.com.au`,
  `.jp`, `.com.cn`, `.sa`, `.uk`, `accounts.zohocloud.ca`) joins the
  vendor-own sign-in hosts for `redirected_to_official_idp` (a Zoho-hosted
  helpdesk bounced to it) AND the OAuth consent planes: a `client_id` URL
  there (any Zoho user can register an OAuth client) stays consent-phishing
  evidence and is classified normally.
- **Legacy rows** stay as stored: `live_login` / `password_field` rows
  classified before 2026-12-05 keep reading as strong live (no read-time
  remap — the stored row has no record of the threat's brand at the time).
- **Kit precedence unchanged.** The one prod `kit_match` to date
  (supportcrypto5.pages.dev, "Premium Domain For Sale") matched IOK rule
  `formspree-io` ("Exfiltration using formspree.io") — the for-sale page's
  offer form posts to Formspree. The kit match still wins over the for-sale
  text (rule order unchanged); a generic exfiltration-only rule making a
  page live is a known false-positive source to revisit.
- **Re-check capacity.** Every claim (`CLAIM_SQL`, one atomic `UPDATE …
  WHERE id IN (ranked SELECT)`, so concurrent runs never share a row) takes,
  in order: manual requests (newest first); up to
  `RECAPTURE_RESERVED_SLOTS` (3) of the `CAPTURE_BATCH` (8) re-captures,
  oldest-queued first (promotion is oldest-due first, so this is oldest-due
  first); first captures (newest first); then any remaining re-captures
  (oldest first). Unused reserved slots go to first captures and first
  captures' unused slots go to re-captures — no slot idles. A smaller limit
  reserves proportionally (`recaptureReservedSlots`: a non-cron run of 1
  reserves none). Capacity ≈ 3 × 144 runs = 432 re-captures/day.
- **Dead targets get one re-check.** A FIRST capture that failed as a dead
  target (`unreachable` / `dead_target`) is re-checked once, at the first
  capture + 24 h (`DEAD_TARGET_RECHECK_HOURS`), or 3 h after it finished
  when that is later (a late first capture still gets its one re-check); a
  re-capture that finds the target
  dead ends the chain. A first capture showing Cloudflare's phishing
  interstitial already ends the chain (definitive takedown).
- **Uncapturable CertStream hosts are never enqueued.** A CertStream name
  exactly one label under `workers.dev` is a Cloudflare account apex (from a
  `*.<account>.workers.dev` wildcard certificate) with no A record; the
  Worker's own name is not in the certificate, so no page can be rendered.
  The threat is still written; no capture is enqueued or charged to a CT
  tier quota (`isUncapturableCtHost`, `lib/ct-capture-priority.ts`;
  `/api/certstream/stats` `stats.capturesSkippedUncapturable`). Other
  shared-hosting suffixes checked against prod outcomes (pages.dev,
  square.site, wasmer.app) serve their apex and are unchanged.

## Network evidence (2026-11-15, migration 0335)
A capture also stores ONE compact JSON object, `captures/{yyyy}/{mm}/{id}/network.json`,
so the IOK rules read the real `html`, `headers`, `requests` and `cookies`
(`lib/page-capture-network.ts`, wired in `lib/page-capture-browser.ts`).

- **What the Browser Rendering puppeteer API gives us, and what we store.**
  Nothing is fetched: the collector reads what the browser already did.

  | Artifact | Source | Stored |
  |---|---|---|
  | Main response headers | `page.goto()`'s `HTTPResponse.headers()` (lower-cased names; repeated headers joined with `\n`) | `Canonical-Name: value`, one entry per value, sorted (the form IOK renders); ≤ 100 entries, value ≤ 4096 chars |
  | Main response body as served (pre-JS) | `HTTPResponse.buffer()` (CDP `Network.getResponseBody`: the whole decoded body as one base64 message), **only when its decoded size is known to be ≤ 2 MB** (see below) | text in the JSON object, decoded with the response's charset, cut at 2 MB (`NET_MAX_BODY_BYTES` = the stored HTML cap) |
  | Request log | the `request` event the driver already handles (every frame, redirects included): method, resource type, URL | ≤ 300 distinct entries, URL ≤ 2 KB; `b: 1` marks a request our interception aborted; later (mobile view) requests are ignored |
  | Cookies | `page.cookies()` at the end of the desktop capture (own origin: URL-scoped, then domain-checked) | ≤ 50, name ≤ 128, value ≤ 512, plus domain / path / secure / httpOnly; the jar is cleared at the start of each capture so a previous capture's cookies cannot appear |

  Not obtainable here, so not claimed: third-party cookies, WebSocket and
  service-worker traffic (not seen by request interception), external
  script / stylesheet bodies (not needed: `js` / `css` stay inline-only
  subsets), headers of earlier redirect hops (the final response's headers
  are what IOK's `headers` means).
- **Body size gate (the body can exhaust the isolate otherwise).**
  `Content-Length` is the compressed size and is absent for chunked / endless
  responses, so it cannot bound a decompression bomb. The driver therefore
  asks the browser for the body only when the decoded size is known:
  (1) CDP `Network.dataReceived` (decoded chunk length) summed per request id
  on the capture's own CDP session, once `Network.loadingFinished` arrived —
  a running total above 2 MB means `too_large` immediately, never read;
  (2) without those events, a `Content-Length` ≤ 2 MB with no
  `Content-Encoding` and no chunked transfer. Anything else is recorded as
  `unavailable` / `too_large` and never fetched (`bodyFetchVerdict`). A body
  that arrives after the 3 s read deadline is dropped, and its size was
  already bounded by the gate. `html` then stays the rendered-DOM
  approximation for that capture.
- **Other documents and encodings.** `matches_final` records whether the
  main response URL is the document the page ended on (fragment ignored); after
  a JS / meta-refresh navigation headers and body belong to an earlier
  document, so `html` and `headers` are a subset, never exact, and a rule that
  negates them does not run. The body is decoded with the response's charset;
  only clean UTF-8 or pure ASCII is "text exact" (IOK compares raw bytes), so
  a windows-1252 page with non-ASCII bytes, invalid UTF-8 or an unsupported
  label makes `html` a subset.
- **Cookie jar.** The browser context is shared inside a run, so each capture
  starts with `Network.clearBrowserCookies` on its own CDP session (opening
  the session and the clear each time-boxed to 1 s). If either fails or times
  out, this capture records NO cookies (`cookies: null`) rather than risk
  attributing a previous page's; an empty / unparseable page host also drops
  all cookies.
- **Request log freeze.** The log stops at the desktop settle point
  (`freeze()`): "complete" means up to then; a request issued afterwards is
  not in it.
- **Fidelity switch** (`IokEvidence.fidelity`, `lib/iok-engine.ts`): `html` is
  exact when the raw body was stored uncut; `headers` exact when the header
  list is complete; `requests` exact when the log is complete (no cap hit and
  no request our own interception aborted for the SSRF guard, the host cap or
  a non-http scheme — a blocked response cannot have requested what it would
  have; media / font aborts do not count); `cookies` is always a subset (page
  origin only). A cut artifact is a subset. Without network evidence (older
  captures, a failed collection, a failed R2 write) the old approximations
  apply. A match lists the fields that were not exact on that capture.
- **Negation:** a rule that negates a field is evaluated only when that field
  is exact on the capture; otherwise it is `not_applicable` (never matches,
  not a budget skip, `kit_eval_status` unchanged). An empty header list must
  not make `not nginxHeader` true.
- **Storage / privacy:** header and cookie values can carry tracking ids, so
  they exist only in the private R2 object (same bucket, 180-day lifecycle +
  daily sweep, the sweep deleting `network.json` for EVERY expired capture
  whatever its recorded status — a put that committed and then threw leaves an
  object with no status; the R2 lifecycle rule on the `captures/` prefix is the
  backstop and must exist in prod: **owner check** (see Deploy dependencies);
  SHA-256 in `page_captures.net_evidence_sha256` and in
  `meta.json` `objects.network`). D1 holds only `net_evidence_status`
  (`complete` | `partial` | `failed` | NULL = none / older capture) and the
  counters `net_requests`, `net_headers`, `net_cookies`. There is no staff or
  tenant route for the object, no value in logs, `agent_outputs` or
  `meta.json` (counters only) — pinned by `test/iok-kit-matches-exposure.test.ts`.
- **Failure isolation:** every collector call is bounded and never throws; a
  hung body / cookie read is cut after at most 3 s and runs while the
  screenshot is taken; a failure only sets the status flag, and the capture,
  the screenshots and the DOM-based matching are unaffected.
- **Unverified against the real service** (only a fake page was tested):
  (a) that `response.buffer()` on the main document returns the decoded body
  while request interception is on and the page is `waitUntil: load`; (b)
  that a second CDP session on the page receives `Network.dataReceived` /
  `loadingFinished` for the main document with the same request id as
  Puppeteer's `HTTPRequest.id` (typed `@internal`, present at runtime in
  1.4.0) — if not, only the strict `Content-Length` path applies and
  compressed pages keep the DOM approximation; (c) that `page.cookies()`
  returns JS-set cookies; (d) that `Network.clearBrowserCookies` /
  `Network.enable` are permitted in Browser Rendering (a refusal means no
  cookies and no size events, never a failed capture); (e) extra wall time /
  CPU per capture — the body and cookie reads overlap the desktop screenshot.
  **After the first deploy check:** the `net_evidence_status` distribution
  (complete / partial / failed / NULL), how often `html` is still the DOM
  approximation (`partial` with no body), the capture success rate against
  the previous week (`page_captures.status`, `agent_runs` of `page_capture`),
  and capture duration (`agent_runs` duration, `captured_at - claimed`);
  roll back by reverting the driver wiring if any regresses.

## Kit matching (IOK rules, 2026-11-15, migration 0333)
After a capture is stored, the agent matches it against the open IOK
phishing-kit ruleset (phish.report, ODbL; `docs/licences/iok.md`). No new
fetching: the evidence is what the capture already holds.

- **Ruleset:** vendored and compiled at dev time by
  `scripts/vendor-iok-rules.ts` (`pnpm vendor:iok --src <IOK checkout>`) into
  `src/data/iok/rules.json`, with `LICENSE` and `SOURCE.md` (origin, commit,
  counts, drop reasons, refresh steps). Commit `142f762a`: 266 rules, 262
  kept, 4 dropped (2 have a regex that is not on the allowlist, 2 carry a
  credential-shaped token in a match value — third-party tokens are not
  vendored). Before migration 0335 it was 258 kept / 8 dropped: the 3 rules
  using `headers` / `cookies` and the 1 negating `html` are now kept. About
  132 KB.
- **Evidence** (`buildIokEvidence`, `lib/iok-engine.ts`):

  | IOK field | What we evaluate | Fidelity |
  |---|---|---|
  | `dom` | rendered HTML (`page.html`) | exact |
  | `hostname` | host of `final_url` (else target) | exact |
  | `title` | `page_title` (final title only) | subset: can miss |
  | `js` / `css` | inline `<script>` / `<style>` bodies only | subset: can miss |
  | `html` | the main response as served (network evidence); else the rendered HTML | exact with network evidence; otherwise approximate: can miss and over-match (script-injected markup) |
  | `requests` | the browser's request log (network evidence); else redirect chain, final URL, and URLs the DOM's own start tags reference | exact with a complete log; otherwise approximate: can miss (fetch/XHR) and over-match (referenced, never requested) |
  | `headers` | the main response's headers (network evidence) | exact when complete; no data without network evidence |
  | `cookies` | the page origin's cookies (network evidence) | subset (IOK also reads third-party cookies); no data without network evidence |

  Under `not` only a field that can be exact is allowed (`dom`, `hostname`,
  `html`, `requests`, `headers`); a rule negating `title` / `js` / `css` /
  `cookies` is dropped, and a rule negating `html` / `requests` / `headers`
  runs only where that field is exact on the capture (see Network evidence).
  Positive use of an approximate field is kept: the over-match is bounded to "the
  kit's string is in the rendered page" or "the page's markup points at the
  kit's file", and each match lists the non-exact fields its rule reads
  (`approximate_fields`). `src=` inside script text, comments, `<noscript>`
  or page text is not a reference.
- **Semantics** follow the reference implementation (iok.go on sigma-go
  v0.6.4, case-sensitive; `*` in a `contains` value is a literal there too):
  checked against it on generated inputs with 0 differences.
- **Regexes:** a regex runs only if its exact source is on the hand-reviewed
  allowlist `lib/iok-regex-allowlist.ts` (rule id, reviewed commit, measured
  worst case), checked at vendor time and again at run time; a static screen
  (`assessRegexSafety`) is a second check. One pattern is allowed today
  (0.3 ms on adversarial 256K input); `class-attribute-obfuscation` was
  measured at 184 ms and refused.
- **Other limits:** HTML capped at 1M chars, regex input at 256K, lists at
  300 items, matches at 50; a work budget (characters scanned) ends an
  evaluation between comparisons. Workers freezes the clock during
  synchronous work, so the budget does not rely on time. No `eval`.
- **Cost:** about 4 ms for a 50 KB page, 7 ms for 200 KB, 33 ms at the 1M
  cap (Node 22); at most ~165 ms CPU per 5-capture tick.
- **Storage:** `page_capture_kit_matches` (capture_id, rule_id, rule_title,
  rule_tags_json, approx_fields_json, ruleset_commit, matched_at; PK capture
  + rule) and `page_captures.kit_ruleset_commit` / `kit_evaluated_at` /
  `kit_eval_status` (`complete`, `truncated` = input was clipped, `partial` =
  budget ran out; NULL = never evaluated). A re-evaluation deletes the
  capture's rows and inserts the new set in one batch. The 180-day expiry
  sweep deletes a capture's match rows with its evidence. Off-site decoy
  captures are skipped. A failure never fails the capture (`kit_errors`).
- **Context only:** matches never create alerts, change severity or triage,
  or enter takedown text. The only reader is the staff detection detail
  (`captures[].kit_matching`, with the attribution string). No tenant or
  public API returns them (`test/iok-kit-matches-exposure.test.ts`).
- **Not done:** captures stored before 0333 / 0335 are not backfilled (their
  kit matching keeps the approximations); no staff route serves `network.json`.

## UI (ops)
In the detection detail panel (`DetectionsSection.tsx`), a **Page capture**
group above Data points:
- Latest capture: mobile screenshot thumbnail (tap → full-screen viewer with
  desktop/mobile toggle), status badge, captured time, final URL, where the
  login form posts (form-action hosts — highlight if off-domain), redirect
  chain, "Download HTML (evidence)" link, SHA-256 (copyable), expiry date.
- States: queued/capturing ("Capturing… usually within 10 min"), blocked
  ("Page hid behind an anti-bot check" + screenshot), failed (error + retry),
  expired, none ("Capture now" button, permission-gated; disabled with
  reason when the user lacks `edit_alerts`).
- Images load through the authenticated API (fetch → blob URL), never a
  public URL.

## Deploy dependencies (owner)
1. Create R2 bucket `averrow-phish-captures` with a lifecycle rule: prefix
   `captures/`, delete objects after 180 days.
2. Browser Rendering available on the account (Workers Paid).
3. (Migration 0335) the lifecycle rule in (1) also covers `network.json` — it
   holds header and cookie values and is the last line of defence if a sweep
   is missed. Confirm it exists in prod.
Merge only after (1) exists — deploy fails on a missing bucket binding.

## Risks
- Browser Rendering cost/limits (concurrent sessions, browser-hours) — batch
  of 8 every 10 min ≈ 1,150/day max (5 ≈ 720/day until 2026-12-03); one
  session per run, pages sequential; a run starts a page only while ≥ 20 s
  of its 240 s budget is left (8 × 20 s = 160 s worst case), so it ends well
  before Site Script Watch's ≥ 50 s slot in the tick's 7-min window; tune
  `CAPTURE_BATCH` down if spend rises. CertStream's share is capped at 400
  enqueues/day (docs/THREAT_FEEDS.md).
- Captured pages contain brand logos and possibly victim emails pre-filled in
  URLs — staff-only, private bucket, 180-day expiry.
- Cloaked kits will often render a decoy/blank page — recorded as `blocked`.
  `anti_bot_wall` is `offsite_redirect` when the browser ended on a known
  decoy front door the target was not already on (`isDecoyRedirect`,
  `lib/page-capture.ts`; checked first, ahead of `cf_challenge` / `blank_page`).
  Matching is on the final host, in three tiers: content sites (any path),
  vendor marketing front doors (any path), and user-content platforms
  (homepage / locale path only); tenant and product subdomains are never
  decoys. Such captures are excluded from takedown evidence — at success time
  and in the catch-up probe, which falls back to an older real capture.
  The IdP backfill (`POST /api/admin/backfills/idp-impersonation`) enqueues
  captures only for live threats (`status='active'`, seen within the 7-day
  `CAPTURE_STALE_QUEUE_DAYS`).
