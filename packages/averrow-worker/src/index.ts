// Averrow — Cloudflare Worker entry point
import { drainAlertEvents } from "./lib/alert-events";
import { runWithRequestContext } from "./lib/request-context";
import { Router } from "itty-router";
import { handleOptions } from "./lib/cors";
import { applySecurityHeaders } from "./middleware/security";
import { handleDmarcEmail } from "./dmarc-receiver";
import type { EmailMessage } from "./dmarc-receiver";
import { inboundMailRoute } from "./lib/inbound-mail-route";
import { handleSpamTrapEmail } from "./spam-trap";
import { serveHoneypotPage, serveHoneypotDomain, honeypotHtmlResponse, trapMailDomain } from "./honeypot";
import { serveLrxRadarPage } from "./templates/honeypot-lrx";
import { renderAdminPortalPage, renderInternalStaffPage, renderTeamDirectoryPage, renderStaffContactsPage } from "./templates/honeypot-pages";
import { logHoneypotVisit } from "./lib/honeypot-visit-logger";
import type { RosterEntry } from "./lib/auto-seeder-planter";
import type { Env } from "./types";
import { handleScheduled } from "./cron/orchestrator";
import { timingSafeBearerEq } from "./lib/internal-secret";
import { isPreviewMintAuthorized } from "./lib/preview-mint-auth";

// ─── Route modules ──────────────────────────────────────────────────
import { registerPublicRoutes } from "./routes/public";
import { registerAuthRoutes } from "./routes/auth";
import { registerScanRoutes } from "./routes/scan";
import { registerDashboardRoutes } from "./routes/dashboard";
import { registerBrandRoutes } from "./routes/brands";
import { registerThreatRoutes } from "./routes/threats";
import { registerInvestigationRoutes } from "./routes/investigations";
import { registerAdminRoutes } from "./routes/admin";
import { registerTenantRoutes } from "./routes/tenant";
import { registerStripeRoutes } from "./routes/stripe";
import { registerAgentRoutes } from "./routes/agents";
import { registerSpamTrapRoutes } from "./routes/spam-trap";
import { registerEmailSecurityRoutes } from "./routes/email-security";
import { registerFeedRoutes } from "./routes/feeds";
import { registerDatabaseRoutes } from "./routes/databases";
import { registerExportRoutes } from "./routes/export";
import { registerSparrowRoutes } from "./routes/sparrow";
import { registerThreatActorRoutes } from "./routes/threatActors";
import { registerSearchRoutes } from "./routes/search";
import { nexusOnDemandParams } from "./workflows/nexusRun";

export { ThreatPushHub } from "./durableObjects/ThreatPushHub";
export { CertStreamMonitor } from "./durableObjects/CertStreamMonitor";
export { CartographerBackfillWorkflow } from "./workflows/cartographerBackfill";
export { CartographerMainWorkflow } from "./workflows/cartographerMain";
export { NexusWorkflow } from "./workflows/nexusRun";
export { CampaignHunterWorkflow } from "./workflows/campaignHunter";
export { GeoipRefreshWorkflow } from "./workflows/geoipRefresh";
export { AbuseMailboxTriageWorkflow } from "./workflows/abuseMailboxTriage";

// Roster bait pages: path → renderer. Each reads its own auto-seeder
// seed location (`auto-seeder:<trap mail domain>:<path>`).
const ROSTER_PAGE_RENDERERS: ReadonlyMap<string, (roster: RosterEntry[], domain: string) => string> = new Map([
  ["/admin-portal", renderAdminPortalPage],
  ["/internal-staff", renderInternalStaffPage],
  ["/team-directory", renderTeamDirectoryPage],
  ["/staff-contacts", renderStaffContactsPage],
]);

// ─── Router setup ────────────────────────────────────────────────────
/** A /api/v1/agents/outputs ticker row (agent_outputs, telemetry ∪ core). */
type AgentOutputTickerRow = { id: string; agent_id: string; type: string; summary: string; severity: string; created_at: string };

const router = Router();

// CORS preflight
router.options("*", (request: Request, env: Env) => handleOptions(request, env));

// Register all route modules
registerAuthRoutes(router);
registerScanRoutes(router);
registerDashboardRoutes(router);
registerBrandRoutes(router);
registerThreatRoutes(router);
registerInvestigationRoutes(router);
registerFeedRoutes(router);
registerDatabaseRoutes(router);
registerExportRoutes(router);
registerAgentRoutes(router);
registerSpamTrapRoutes(router);
registerSparrowRoutes(router);
registerThreatActorRoutes(router);
registerSearchRoutes(router);
registerEmailSecurityRoutes(router);
registerTenantRoutes(router);
registerStripeRoutes(router);
registerAdminRoutes(router);
// Public routes + SPA fallback must be last
registerPublicRoutes(router);

// ─── Worker export ───────────────────────────────────────────────────
export default {
  // Both entrypoints drain tracked alert.created deliveries on the way out
  // (lib/alert-events.ts) so a scanner's webhook/integration pushes finish
  // within the invocation that created the alert.
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    try {
      await handleScheduled(event, env, ctx);
    } finally {
      ctx.waitUntil(drainAlertEvents());
    }
  },

  // Legacy queue consumer drain — kept until Cloudflare-side consumer
  // relationship is deregistered via CLI (see wrangler.toml comments).
  async queue(
    batch: MessageBatch<unknown>,
    _env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    for (const msg of batch.messages) {
      msg.ack();
    }
  },

  async email(message: { from: string; to: string; headers: Headers; raw: ReadableStream<Uint8Array>; rawSize: number; setReject(r: string): void; forward(to: string, headers?: Headers): Promise<void> }, env: Env, ctx: ExecutionContext): Promise<void> {
    // Accept ALL emails — never reject/bounce (Google/Microsoft stop sending on bounces)
    const to = message.to;

    // DMARC aggregate reports (lib/dmarc-rua.ts). Case-insensitive match
    // against DMARC_RUA_ADDRESSES — the primary is dmarc_rua@averrow.ca,
    // because averrow.com's MX is Google Workspace (550) and only Email
    // Routing zones reach this handler. Before this, the averrow.ca address
    // fell through to the spam trap. Every other local part routes exactly
    // as before.
    // Routing predicates live in lib/inbound-mail-route.ts (shared with the
    // cf_email_routing feed, which must not store rejected mail for the
    // non-trap recipients).
    const route = inboundMailRoute(to);
    if (route === "dmarc_rua") {
      ctx.waitUntil(handleDmarcEmail(message, env, ctx));
      return;
    }

    // Abuse Mailbox routing. Two surface flavours land here:
    //
    //   Tenant aliases — dashed local-parts like `verify-acme@`,
    //     `report-acme@`, or `abuse-acme@`. Resolved per-org via
    //     org_abuse_aliases.
    //
    //   Averrow self-mailboxes (PR-AA) — bare `abuse@`, `phishing@`,
    //     `report@`, `security@` on any of our production domains.
    //     These are advertised on averrow.com/report-abuse and bound
    //     to the synthetic `_averrow_platform` org in migration 0180.
    //     The handler's alias lookup is exact-string against
    //     org_abuse_aliases, so no special-case code is needed beyond
    //     getting the message into the handler.
    if (route === "abuse_mailbox") {
      const { handleAbuseMailboxEmail } = await import("./handlers/abuseMailboxEmail");
      ctx.waitUntil(handleAbuseMailboxEmail(message, env));
      return;
    }

    ctx.waitUntil(handleSpamTrapEmail(message as unknown as EmailMessage, env));
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      // Request-scoped ctx so deep helpers (requireAuth's last_active /
      // auth-cache writes) can use ctx.waitUntil — lib/request-context.ts.
      return await runWithRequestContext(ctx, () => handleFetch(request, env, ctx));
    } finally {
      ctx.waitUntil(drainAlertEvents());
    }
  },
};

async function handleFetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);

      // www → non-www redirect for averrow.com
      if (url.hostname === "www.averrow.com" && !url.pathname.startsWith("/api/")) {
        return Response.redirect(`https://averrow.com${url.pathname}${url.search}`, 301);
      }
      // averrow.ca → averrow.com redirect
      if ((url.hostname === "averrow.ca" || url.hostname === "www.averrow.ca") && !url.pathname.startsWith("/api/")) {
        return Response.redirect(`https://averrow.com${url.pathname}${url.search}`, 301);
      }
      // Legacy trustradar.ca → averrow.com 301 redirect
      if ((url.hostname === "trustradar.ca" || url.hostname === "www.trustradar.ca") && !url.pathname.startsWith("/api/")) {
        return Response.redirect(`https://averrow.com${url.pathname}${url.search}`, 301);
      }
      // www.lrxradar.com → lrxradar.com redirect
      if (url.hostname === "www.lrxradar.com" && !url.pathname.startsWith("/api/")) {
        return Response.redirect(`https://lrxradar.com${url.pathname}${url.search}`, 301);
      }

      // Honeypot domain routing — serve KV-stored sites for throwaway domains
      const knownDomains = ["averrow.com", "www.averrow.com", "averrow.ca", "www.averrow.ca", "trustradar.ca", "www.trustradar.ca", "lrxradar.com", "www.lrxradar.com"];
      if (!knownDomains.includes(url.hostname)) {
        const honeypotDomains = await env.CACHE.get("honeypot:domains").then(
          v => v ? JSON.parse(v) as string[] : [],
        ).catch(() => [] as string[]);
        if (honeypotDomains.includes(url.hostname)) {
          return applySecurityHeaders(await serveHoneypotDomain(url, env));
        }
      }

      // lrxradar.com serves as a full honeypot site — except the four
      // rotating-roster bait pages, which fall through to the shared
      // handler below. Before this carve-out the catch-all swallowed them,
      // so the auto-seeder's lrxradar.com rosters were planted but never
      // published on the one domain that actually gets crawled.
      const ROSTER_BAIT_PAGES = ["/admin-portal", "/internal-staff", "/team-directory", "/staff-contacts"];
      if (url.hostname === "lrxradar.com" && !ROSTER_BAIT_PAGES.includes(url.pathname)) {
        ctx.waitUntil(logHoneypotVisit(env, request, `lrxradar:${url.pathname}`));
        return applySecurityHeaders(serveLrxRadarPage(url.pathname));
      }

      // Honeypot pages — extended in Wave 2 to all four production
      // domains and two new bait surfaces.
      //
      //   /team                     → neutral mailbox-directory trap page
      //                               (src/honeypot.ts; trap addresses use a
      //                               Worker-routed mail domain, not averrow.com)
      //   /careers                  → same handler, but on averrow.com the
      //                               marketing site's static /careers
      //                               redirect asset answers first, so this
      //                               branch is effectively unreachable there
      //   /admin-portal             → original Disallow-in-robots bait
      //   /internal-staff           → original Disallow-in-robots bait
      //   /team-directory   (PR-AC) → new bait surface, distinct content shape
      //   /staff-contacts   (PR-AC) → new bait surface, distinct content shape
      //   (the four roster pages list addresses only — no people, noindex;
      //    src/templates/honeypot-pages.ts)
      //
      // Wave-2 widened the hostname check from averrow.com only to the
      // full set of platform domains so harvesters that geolocate or
      // pivot between our domains find bait on each. The roster
      // location key still embeds the actual hostname so each
      // (hostname, page) pair maintains its own rotated address list.
      const HONEYPOT_HOSTNAMES = new Set([
        "averrow.com", "www.averrow.com",
        "averrow.ca", "www.averrow.ca",
        "trustradar.ca", "www.trustradar.ca",
        "lrxradar.com", "www.lrxradar.com",
      ]);
      if (HONEYPOT_HOSTNAMES.has(url.hostname)) {
        const serveDomain = url.hostname.replace(/^www\./, "");
        // honeypot_visits has no hostname column; lrxradar hits have always
        // been logged as `lrxradar:<path>`, so keep that for its bait pages
        // rather than merging them into the averrow.com counts.
        const visitKey = (p: string) => (serveDomain === "lrxradar.com" ? `lrxradar:${p}` : p);
        // Rosters are read from the trap MAIL domain's seed location: on
        // averrow.com that is averrow.ca (Recon plants it weekly; averrow.ca
        // itself 301s here, so it was never shown). averrow.com's own roster
        // is @averrow.com, whose Workspace MX never delivers to the trap.
        const rosterDomain = trapMailDomain(serveDomain);
        const honeypotPages = ["/team", "/careers"];
        if (honeypotPages.includes(url.pathname)) {
          ctx.waitUntil(logHoneypotVisit(env, request, url.pathname));
          return applySecurityHeaders(serveHoneypotPage(url.pathname.slice(1), serveDomain));
        }
        const rosterPage = ROSTER_PAGE_RENDERERS.get(url.pathname);
        if (rosterPage) {
          ctx.waitUntil(logHoneypotVisit(env, request, visitKey(url.pathname)));
          const { readRoster } = await import('./lib/auto-seeder-planter');
          const roster = await readRoster(env, `auto-seeder:${rosterDomain}:${url.pathname}`, 16);
          return applySecurityHeaders(honeypotHtmlResponse(rosterPage(roster, serveDomain)));
        }
      }

      // ─── Debug: manual enrichment/social runner trigger ────────────
      if (url.pathname === '/api/debug/run-enrichment' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }

        const { runAllEnrichmentFeeds, runAllSocialFeeds } = await import('./lib/feedRunner');
        const { enrichmentModules: eMods, socialModules: sMods } = await import('./feeds/index');

        // Check feed_configs state for diagnostics
        let feedConfigRows: { feed_name: string; feed_type: string; enabled: number }[] = [];
        try {
          const { familyStore } = await import('./lib/db-route');
          const fc = await (await familyStore(env, 'feeds')).prepare(
            "SELECT feed_name, feed_type, enabled FROM feed_configs WHERE feed_type IN ('enrichment', 'social')"
          ).all<{ feed_name: string; feed_type: string; enabled: number }>();
          feedConfigRows = fc.results;
        } catch (err) {
          feedConfigRows = [];
        }

        // The only other request path that starts enrichment / social pulls
        // (POST /api/feeds/:id/trigger is the per-feed one). Internal-secret
        // caller, so no user id; audited before the run like the feed
        // triggers. Disabled feeds (every manual: pause) are skipped by the
        // loops themselves.
        const { audit } = await import('./lib/audit');
        await audit(env, {
          action: 'feed_debug_run_enrichment', userId: null, resourceType: 'feed', resourceId: '*',
          details: { caller: 'internal_secret' }, request,
        });
        const enrichResult = await runAllEnrichmentFeeds(env, eMods);
        const socialResult = await runAllSocialFeeds(env, sMods);
        return Response.json({
          enrichment: enrichResult,
          social: socialResult,
          diagnostics: {
            enrichmentModulesRegistered: Object.keys(eMods),
            socialModulesRegistered: Object.keys(sMods),
            feedConfigRows,
          },
        });
      }

      // ─── Off-platform app-store search (GitHub Actions OIDC) ───────
      // GET  /api/internal/app-store/due     POST /api/internal/app-store/ingest
      // Authenticated ONLY by a GitHub Actions OIDC token minted for this
      // repo's app-store-search workflow on master (lib/github-oidc.ts) —
      // never by AVERROW_INTERNAL_SECRET. Routed ABOVE the blanket internal
      // POST / GET secret guards, and the whole /api/internal/app-store/
      // prefix is answered here (404 for anything else), so no other route
      // under it can be reached without OIDC.
      if (url.pathname.startsWith('/api/internal/app-store/')) {
        const { handleAppStoreDue, handleAppStoreIngest } = await import('./handlers/appStoreSearchIngest');
        if (url.pathname === '/api/internal/app-store/due' && request.method === 'GET') {
          return handleAppStoreDue(request, env);
        }
        if (url.pathname === '/api/internal/app-store/ingest' && request.method === 'POST') {
          return handleAppStoreIngest(request, env);
        }
        return Response.json({ success: false, error: 'Not found' }, { status: 404 });
      }

      // ─── Blanket internal POST guard (S3.2) ───────────────────────
      // Requires AVERROW_INTERNAL_SECRET for ALL POST /api/internal/*
      // requests, mirroring the GET guard further below. Placed ABOVE
      // every per-route internal POST handler so it runs first — a future
      // internal POST route that forgets its own inline check is still
      // gated by default. On success it falls through (no early return),
      // so route matching continues normally.
      //
      // EXCLUDES the two JWT-mint routes (mint-service-jwt /
      // mint-ui-preview-jwt): those authenticate on the deliberately
      // SEPARATE AVERROW_PREVIEW_SECRET grant via isPreviewMintAuthorized
      // (S1, Phase 1 PR-A). Gating them here with AVERROW_INTERNAL_SECRET
      // would re-couple the two secrets and defeat that split — they keep
      // their own fail-closed preview-secret check below.
      if (
        url.pathname.startsWith('/api/internal/') &&
        request.method === 'POST' &&
        url.pathname !== '/api/internal/auth/mint-service-jwt' &&
        url.pathname !== '/api/internal/auth/mint-ui-preview-jwt'
      ) {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
      }

      // ─── Internal agent trigger endpoints ─────────────────────────
      // POST /api/internal/digest/weekly-tenant/run — manual trigger for
      // the tenant weekly digest (S4). Body (all optional): { org_id?:
      // number, force?: boolean, ignore_mode?: boolean }. `org_id`
      // restricts to one org (supervised test send), `force` bypasses the
      // KV week stamp, `ignore_mode` bypasses TENANT_DIGEST_MODE for that
      // run. The Monday cron path never sets these.
      if (url.pathname === '/api/internal/digest/weekly-tenant/run' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const body = await request.json<{ org_id?: number; force?: boolean; ignore_mode?: boolean }>().catch(() => ({}) as { org_id?: number; force?: boolean; ignore_mode?: boolean });
        const { runWeeklyTenantDigest } = await import('./lib/tenant-digest');
        const result = await runWeeklyTenantDigest(env, {
          orgId:      typeof body.org_id === 'number' ? body.org_id : undefined,
          force:      body.force === true,
          ignoreMode: body.ignore_mode === true,
        });
        return Response.json({ success: true, data: result });
      }

      // ─── Internal cube/cache rebuild endpoints (POST) ─────────
      // Out-of-band rebuild for the dark-web + app-store brand summary
      // cubes. Cheap and idempotent — INSERT OR REPLACE keyed on
      // brand_id. Use when you don't want to wait for cube_healer's
      // next 6-hour tick (cron `47 */6 * * *`).
      if (url.pathname === '/api/internal/cubes/brand-summaries/rebuild' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { buildDarkWebBrandSummary, buildAppStoreBrandSummary } = await import('./lib/cube-builder');
        const [dw, as] = await Promise.all([
          buildDarkWebBrandSummary(env),
          buildAppStoreBrandSummary(env),
        ]);
        return Response.json({
          triggered: true,
          dark_web_brand_summary: dw,
          app_store_brand_summary: as,
        });
      }

      // POST /api/internal/cubes/backfill?cube=…&days=N[&dry_run=true][&resume_from=YYYY-MM-DD HH:00:00]
      // Internal-secret mirror of POST /api/admin/cube-backfill (requireAdmin):
      // same handler (handleCubeBackfill), same query contract, same NDJSON
      // stream with a 25s budget + `resume_from` in the summary line. One
      // audit_log row per authorized call (actor 'internal', user_id NULL),
      // outcome 'failure' when the handler rejects the params.
      if (url.pathname === '/api/internal/cubes/backfill' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { handleCubeBackfill } = await import('./handlers/admin/cubes');
        const res = await handleCubeBackfill(request, env);
        const { audit } = await import('./lib/audit');
        await audit(env, {
          action: 'cube_backfill.internal',
          userId: null,
          resourceType: 'threat_cubes',
          outcome: res.ok ? 'success' : 'failure',
          // outcome reflects whether the params were ACCEPTED (res.ok is
          // known before any hour runs); per-hour results are in the stream.
          // Raw param strings are capped so a caller can't bloat the row.
          details: {
            actor: 'internal',
            cube: url.searchParams.get('cube')?.slice(0, 64) ?? null,
            days: url.searchParams.get('days')?.slice(0, 64) ?? null,
            dry_run: url.searchParams.get('dry_run') === 'true',
            resume_from: url.searchParams.get('resume_from')?.slice(0, 64) ?? null,
          },
          request,
        });
        return res;
      }

      // POST /api/internal/phantom-domains/match
      // W2.3 phantom-squat MATCHER post-pass (spec §7) — internal-secret
      // variant of POST /api/admin/phantom-domains/match, for MCP / cron
      // dispatch. Idempotent, bounded. Detects when a predicted phantom
      // domain actually appears (NRD / CT / lookalike), flips it
      // predicted→registered, raises at most one 'low' alert. NEVER inline
      // in a feed pull. NEVER inserts threats.
      if (url.pathname === '/api/internal/phantom-domains/match' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { runPhantomMatch, clampMatchLimit } = await import('./lib/phantom-matcher');
        const { getDbContext, getReadSession } = await import('./lib/db');
        const sourceParam = url.searchParams.get('source');
        const source =
          sourceParam === 'nrd' || sourceParam === 'ct' || sourceParam === 'lookalike'
            ? sourceParam
            : 'all';
        const full = ['1', 'true', 'yes'].includes(
          (url.searchParams.get('full') ?? '').toLowerCase(),
        );
        const limit = clampMatchLimit(
          url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
        );
        const read = getReadSession(env, getDbContext(request));
        const data = await runPhantomMatch(env, read, { limit, source, full });
        return Response.json({ success: true, data });
      }

      // POST /api/internal/brand-links/cleanup?mode=dry_run|apply|undo|reconcile&run_id=…&cursor=N&limit=N[&confirm=…]
      // One batch of the brand-link cleanup (lib/brand-link-cleanup.ts):
      // re-validates existing threats.target_brand_id links against the
      // current matcher → keep / relink / clear. dry_run writes nothing;
      // apply/undo require a confirm token and log every change to
      // brand_link_cleanup_log (reversible). Loop on next_cursor until
      // done — scripts/brand-link-cleanup.sh.
      if (url.pathname === '/api/internal/brand-links/cleanup' && request.method === 'POST') {
        const { handleBrandLinkCleanup } = await import('./handlers/admin/brand-link-cleanup');
        return handleBrandLinkCleanup(url, env, 'internal');
      }

      // GET /api/internal/geoip-status
      // MCP-callable read of getGeoMmdbStatus(): row count, shadow
      // table progress, recent_attempts, oldest running refresh
      // age. Same shape as the admin endpoint but bypasses JWT —
      // operator-tooling triage from MCP.
      if (url.pathname === '/api/internal/geoip-status' && request.method === 'GET') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { getGeoMmdbStatus } = await import('./lib/geoip-mmdb');
        const status = await getGeoMmdbStatus(env);
        return Response.json({ success: true, data: status });
      }

      // POST /api/internal/geoip-refresh
      // MCP-callable refresh trigger. Same semantics as the admin
      // endpoint: optional `forceReload` body bypasses the
      // skip-if-current guard.
      if (url.pathname === '/api/internal/geoip-refresh' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        let forceReload = false;
        try {
          const body = await request.json().catch(() => null) as { forceReload?: boolean } | null;
          if (body && typeof body.forceReload === 'boolean') forceReload = body.forceReload;
        } catch { /* missing/invalid body is fine */ }
        const { agentModules } = await import('./agents/index');
        const { executeAgent } = await import('./lib/agentRunner');
        const mod = agentModules['geoip_refresh'];
        if (!mod) return new Response('geoip_refresh agent not registered', { status: 500 });
        const result = await executeAgent(
          env,
          mod,
          { trigger: 'mcp_internal', forceReload },
          'api',
          'event',
        );
        return Response.json({ success: true, data: result });
      }

      // POST /api/internal/dns-queue/reap
      // On-demand trigger for the DNS-queue reaper (normally Navigator-
      // dispatched daily at hour===0). Sweeps stale rows (threat flipped
      // inactive) AND attempt-capped/exhausted rows — marking their
      // threats dns_exhausted_at and removing the queue rows. Idempotent
      // and soft-capped; safe to call repeatedly to drain a large backlog
      // (e.g. the 29K exhausted rows from before migration 0209).
      if (url.pathname === '/api/internal/dns-queue/reap' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { reapDnsQueue } = await import('./lib/dns-queue-reaper');
        const result = await reapDnsQueue(env);
        return Response.json({ success: true, data: result });
      }

      // POST /api/internal/dns-queue/reconcile?pages=N[&from=YYYY-MM-DD HH:MM:SS]
      // On-demand catch-up for the DNS-queue reconciler (normally one
      // page per Navigator tick). Runs up to `pages` (1..20, default 1)
      // keyset pages of ≤500 threats rows each through the same code path
      // as the tick; stops early once caught up. Optional `from` re-seeds
      // the KV cursor to the start of that second first (recovery when
      // the cursor was lost/expired). Idempotent (INSERT OR IGNORE).
      if (url.pathname === '/api/internal/dns-queue/reconcile' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { parseReconcileStepParams, seedDnsQueueCursor, stepDnsQueueReconciler } =
          await import('./lib/dns-queue-reconciler');
        const params = parseReconcileStepParams(url.searchParams);
        if (!params.ok) {
          return Response.json({ success: false, error: params.error }, { status: 400 });
        }
        const seeded = params.from !== null ? await seedDnsQueueCursor(env, params.from) : null;
        const result = await stepDnsQueueReconciler(env, params.pages);
        return Response.json({ success: true, data: { ...result, seeded } });
      }

      // Telemetry cut-over, per family (Track B1c agents, B1d feeds + budget;
      // lib/telemetry-cutover.ts). family=agents|feeds|budget, default agents:
      //   POST /api/internal/telemetry/copy-config[?family=…][&mode=insert|reconcile][&direction=to_telemetry|to_core][&force=1][&dry_run=0]
      //        the family's config tables; DRY RUN unless dry_run=0.
      //   POST /api/internal/telemetry/backfill?table=<history table>&days=30[&dry_run=0]
      //        one bounded, resumable history-copy batch (≤500 rows); DRY RUN unless dry_run=0.
      //   POST /api/internal/telemetry/backfill?table=<history table>&scope=all[&dry_run=0]
      //        full-history copy: first call arms (copies nothing), later calls copy ≤500 rows each.
      //   GET  /api/internal/telemetry/backfill-status[?table=…|family=…][&verify=1] — per-table cursors / size estimate.
      //   GET  /api/internal/telemetry/preflight[?family=…] — the flip gate (ok + blocking reasons).
      //   GET  /api/internal/telemetry/route — every family's flag / route / used marker.
      //   POST /api/internal/telemetry/route?family=…&to=core|telemetry[&expect_from=core|telemetry|unset][&force=1][&dry_run=0]
      //        the flip (one KV write); refused unless preflight ok (to=telemetry)
      //        or core's config matches telemetry's (to=core, force=1 overrides); DRY RUN unless dry_run=0.
      if (
        (url.pathname === '/api/internal/telemetry/copy-config' && request.method === 'POST') ||
        (url.pathname === '/api/internal/telemetry/backfill' && request.method === 'POST') ||
        (url.pathname === '/api/internal/telemetry/preflight' && request.method === 'GET') ||
        (url.pathname === '/api/internal/telemetry/backfill-status' && request.method === 'GET') ||
        (url.pathname === '/api/internal/telemetry/route' && (request.method === 'GET' || request.method === 'POST'))
      ) {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        // Dispatch + one audit_log row per authorized non-dry-run mutation
        // (handlers/telemetryCutover.ts).
        const { handleTelemetryCutover } = await import('./handlers/telemetryCutover');
        return await handleTelemetryCutover(request, env, url);
      }

      // GET  /api/internal/nexus/cluster-retirement            — dry-run report
      // POST /api/internal/nexus/cluster-retirement?dry_run=0&max_clusters=N&max_threats=N
      // Legacy NEXUS cluster retirement (lib/cluster-retirement.ts). GET is
      // read-only: legacy (non-`cluster_`) row counts by status, actor-linked
      // / attributor-processed counts, threats still referencing legacy ids,
      // and re-point mapping coverage. POST runs ONE bounded batch that moves
      // threats off legacy / retired cluster ids — re-pointed to the stable
      // `cluster_asn_<asn>_<type>` row when it exists and is operational,
      // otherwise released (cluster_id = NULL) for the next NEXUS run. POST
      // is a DRY RUN unless dry_run=0. Idempotent; loop until data.done.
      if (url.pathname === '/api/internal/nexus/cluster-retirement' && (request.method === 'GET' || request.method === 'POST')) {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { legacyClusterReport, parseRetirementParams, runClusterRetirementBatch } =
          await import('./lib/cluster-retirement');
        if (request.method === 'GET') {
          return Response.json({ success: true, data: await legacyClusterReport(env.DB) });
        }
        const params = parseRetirementParams(url.searchParams);
        const result = await runClusterRetirementBatch(env.DB, params);
        if (!result.dry_run) {
          // One audit row per applied call. Every moved threat is also in
          // cluster_repoint_log (migration 0305) — the undo record, keyed by
          // this call's run_at (undo per run_at, newest first).
          const { audit } = await import('./lib/audit');
          await audit(env, {
            action: 'nexus_cluster_repoint',
            userId: null,
            resourceType: 'infrastructure_clusters',
            details: {
              actor: 'internal',
              run_at: result.run_at,
              max_clusters: params.maxClusters,
              max_threats: params.maxThreats,
              legacy: result.legacy,
              retired_stable: result.retired_stable,
              done: result.done,
            },
            request,
          });
        }
        return Response.json({ success: true, data: result });
      }

      // GET  /api/internal/app-store-classifier-v2/shadow-report
      // POST /api/internal/app-store-classifier-v2/shadow-backfill?limit=N[&cursor=<listingId>][&dry_run=0]
      // POST /api/internal/app-store-classifier-v2/alert-cleanup?step=relink|collapse|retriage|undo[&dry_run=0]
      //      (handlers/appStoreAlertCleanup.ts — undoable via app_store_alert_cleanup_log, migration 0343;
      //       retriage is 409 until v2 is promoted)
      // App-store classifier v2 SHADOW (handlers/appStoreV2Shadow.ts): the
      // report is read-only (v1 × v2 confusion, open alerts v2 would
      // dismiss by rule); the backfill writes only the *_v2 columns, is a
      // DRY RUN unless dry_run=0, and audits each applied call. Deliberately
      // NOT under /api/internal/app-store/ (GitHub-OIDC-only prefix above).
      if (url.pathname.startsWith('/api/internal/app-store-classifier-v2/')) {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { handleAppStoreV2Shadow } = await import('./handlers/appStoreV2Shadow');
        return await handleAppStoreV2Shadow(request, env, url);
      }

      // POST /api/internal/app-store-official-autofill?limit=1..200[&cursor=<brandId>][&dry_run=0]
      // Official-app auto-fill (lib/app-store-official-autofill.ts): the
      // strongest ownership candidates are merged into brands.official_apps
      // (never removing an entry), the rest are queued for staff review in
      // app_store_official_candidates. DRY RUN unless dry_run=0; one audit
      // row per applied call; loop on data.next_cursor until data.done.
      // Deliberately NOT under /api/internal/app-store/ (GitHub-OIDC only).
      if (url.pathname === '/api/internal/app-store-official-autofill') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { handleOfficialAutofill } = await import('./handlers/appStoreOfficialCandidates');
        return await handleOfficialAutofill(request, env, url);
      }

      // POST /api/internal/brand-logos/backfill?limit=N[&cursor=<brandId>][&force=1][&dry_run=0]
      // Walks ELIGIBLE brands (tier monitored/customer + trusted canonical
      // domain, not shared hosting) in id order after `cursor`, processing up
      // to `limit` (1..50, default 20) not checked in the last 30 days (skips
      // don't count; force=1 ignores the marker); ~25 s budget. Per brand:
      // BIMI lookup → SSRF-guarded SVG fetch → validation → KV store +
      // brands.logo_url (only when NULL or already ours). DRY RUN unless
      // dry_run=0 (lookups run, nothing is written). Loop on
      // data.next_cursor until data.done. lib/brand-logo-bimi.ts.
      if (url.pathname === '/api/internal/brand-logos/backfill' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { parseBrandLogoBackfillParams, runBrandLogoBatch } = await import('./lib/brand-logo-bimi');
        const parsed = parseBrandLogoBackfillParams(url.searchParams);
        if (!parsed.ok) {
          return Response.json({ success: false, error: parsed.error }, { status: 400 });
        }
        const result = await runBrandLogoBatch(env, parsed.params);
        if (!result.dry_run) {
          const { audit } = await import('./lib/audit');
          await audit(env, {
            action: 'brand_logo_backfill',
            userId: null,
            resourceType: 'brands',
            details: {
              actor: 'internal',
              cursor: result.cursor,
              next_cursor: result.next_cursor,
              limit: parsed.params.limit,
              force: parsed.params.force,
              processed: result.processed,
              counts: result.counts,
            },
            request,
          });
        }
        return Response.json({ success: true, data: result });
      }

      // POST /api/internal/dns-queue/prioritize-idp?days=14&limit=500
      // Enqueue / promote IdP-family threats (technique IN
      // IDP_FAMILY_TECHNIQUES) from the last `days` (1..30, default 14)
      // that still lack ip_address into the dns_queue priority lane
      // (lib/dns-queue-priority.ts), newest first, up to `limit` threats
      // rows (1..1000, default 500). Idempotent (promote-only upsert);
      // no-op without DNS_QUEUE_DB.
      if (url.pathname === '/api/internal/dns-queue/prioritize-idp' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { parsePrioritizeIdpParams, prioritizeIdpDns } = await import('./lib/dns-queue-priority');
        const params = parsePrioritizeIdpParams(url.searchParams);
        if (!params.ok) {
          return Response.json({ success: false, error: params.error }, { status: 400 });
        }
        const result = await prioritizeIdpDns(env, params.days, params.limit);
        return Response.json({ success: true, data: result });
      }

      // POST /api/internal/backfills/idp-impersonation?limit=N[&reset=1]
      // Internal-secret mirror of POST /api/admin/backfills/idp-impersonation
      // (requireAdmin). Same core (runIdpImpersonationBackfill), same KV
      // cursors and audit rows — actor recorded as user_id NULL +
      // details.actor='internal'. Bounded (limit cap 1000); re-run until
      // data.done.
      if (url.pathname === '/api/internal/backfills/idp-impersonation' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { runIdpImpersonationBackfill, INTERNAL_BACKFILL_ACTOR } = await import('./handlers/admin/idpBackfill');
        return runIdpImpersonationBackfill(request, env, INTERNAL_BACKFILL_ACTOR);
      }

      // POST /api/internal/backfills/idp-lure-topup?brands=N[&reset=1]
      // Internal-secret mirror of POST /api/admin/backfills/idp-lure-topup.
      // Same core (runIdpLureTopupBackfill); brands cap 200; re-run until
      // data.done.
      if (url.pathname === '/api/internal/backfills/idp-lure-topup' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { runIdpLureTopupBackfill, INTERNAL_BACKFILL_ACTOR } = await import('./handlers/admin/idpBackfill');
        return runIdpLureTopupBackfill(request, env, INTERNAL_BACKFILL_ACTOR);
      }

      // POST /api/internal/backfills/idp-reattribution?cursor=N&limit=N[&apply=1&confirm=…]
      // One-off: re-attribute IdP-family threats credited to an IdP VENDOR
      // brand to the targeted brand (handlers/admin/idpReattribution.ts).
      // dry_run unless apply=1 + confirm; logged to brand_link_cleanup_log
      // (undo via brand-links/cleanup mode=undo). Loop on next_cursor.
      if (url.pathname === '/api/internal/backfills/idp-reattribution' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { handleIdpReattribution } = await import('./handlers/admin/idpReattribution');
        return handleIdpReattribution(url, env);
      }

      // POST /api/internal/captures/backfill?days=7&limit=200
      // Enqueue page captures (lib/page-capture.ts) for IdP-family threats
      // from the last `days` (1..30, default 7), newest first, up to `limit`
      // (1..500, default 200). Idempotent — a threat that has ever had a
      // capture is skipped. Audited `page_capture_backfill` (actor internal).
      if (url.pathname === '/api/internal/captures/backfill' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { handleCaptureBackfill } = await import('./handlers/pageCaptures');
        return handleCaptureBackfill(request, env);
      }

      // POST /api/internal/db/analyze?table=lookalike_domains|threats
      // Refreshes planner stats for ONE hard-coded index per allowlisted
      // table (index-scoped ANALYZE — a table ANALYZE on threats walks every
      // index; see handlers/admin/dbAnalyze.ts). Anything else → 400.
      if (url.pathname === '/api/internal/db/analyze' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { handleInternalDbAnalyze } = await import('./handlers/admin/dbAnalyze');
        return handleInternalDbAnalyze(request, env);
      }

      // POST /api/internal/nrd-retention/run
      // On-demand trigger for the nrd_domains retention purge (normally
      // Navigator-dispatched daily at UTC hour 0). Deletes unmatched
      // (brand_matched = 0) rows older than 30 days on created_at; only a
      // stuck lookalike matcher cursor can hold that back (to ≤ 37 days) —
      // the phantom cursor is clamped at the 30-day cutoff. Rows inserted
      // since 2026-10-05 are also in the NRD_ARCHIVE R2 bucket. Chunked +
      // soft-capped; safe to call
      // repeatedly while `more_remaining` is true. Never throws.
      if (url.pathname === '/api/internal/nrd-retention/run' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { purgeNrdDomains } = await import('./lib/nrd-retention');
        const result = await purgeNrdDomains(env);
        return Response.json({ success: true, data: result });
      }

      // GET /api/internal/taxii/discover?root_url=<url>&auth_type=<type>&api_key_env=<env_var>&username=<u>
      // Operator helper for adding new TAXII collections without
      // guessing collection IDs (which bit us on the OTX seed —
      // see PR #1271). Auto-detects whether the URL is a discovery
      // resource or an api_root resource, then walks collections/
      // for each api_root and returns a flat inventory.
      //
      // Auth params are optional — most public TAXII feeds
      // (EclecticIQ, OTX user_AlienVault) accept anonymous
      // discovery. For private collections, pass auth_type=basic
      // or bearer + the env var name holding the secret.
      //
      // Used by scripts/taxii-discover.sh.
      if (url.pathname === '/api/internal/taxii/discover' && request.method === 'GET') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const rootUrl = url.searchParams.get('root_url');
        if (!rootUrl) {
          return Response.json({ success: false, error: 'root_url query param is required' }, { status: 400 });
        }
        const authType = url.searchParams.get('auth_type') ?? 'none';
        const username = url.searchParams.get('username') ?? '';
        const apiKeyEnv = url.searchParams.get('api_key_env');
        const apiKey = apiKeyEnv
          ? ((env as unknown as Record<string, string | undefined>)[apiKeyEnv] ?? '')
          : '';
        const taxiiAuth = authType === 'bearer'
          ? { type: 'bearer' as const, token: apiKey }
          : authType === 'basic'
            ? { type: 'basic' as const, username, password: apiKey }
            : { type: 'none' as const };
        const { discoverTaxiiServer } = await import('./lib/taxii-client');
        const report = await discoverTaxiiServer({ root_url: rootUrl, auth: taxiiAuth });
        return Response.json({ success: true, data: report });
      }

      // POST /api/internal/notifications/sweep-stale-platform
      // Marks platform_* notifications older than ?olderThanMinutes
      // as state='done'. Used to clear pre-fix stale alerts from
      // operator devices without waiting for them to age out.
      // Default cutoff: 60 minutes.
      if (url.pathname === '/api/internal/notifications/sweep-stale-platform' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const minutes = parseInt(url.searchParams.get('olderThanMinutes') ?? '60', 10);
        const result = await env.DB.prepare(
          `UPDATE notifications
              SET state = 'done',
                  done_at = datetime('now'),
                  updated_at = datetime('now')
            WHERE type LIKE 'platform_%'
              AND state != 'done'
              AND created_at < datetime('now', '-' || ? || ' minutes')`
        ).bind(minutes).run();
        // Diagnostic state breakdown so a swept=0 result is
        // explainable (e.g. rows already done vs no rows at all).
        const byState = await env.DB.prepare(
          `SELECT state, COUNT(*) AS n FROM notifications
            WHERE type LIKE 'platform_%' GROUP BY state`
        ).all<{ state: string; n: number }>();
        return Response.json({
          swept: result.meta.changes,
          older_than_minutes: minutes,
          state_breakdown: byState.results,
        });
      }

      // GET /api/internal/cf-zone-introspect?zone=<hostname>
      //
      // Read-only Cloudflare zone debug. Uses the worker's existing
      // CF_API_TOKEN to enumerate DNS records, Workers Routes, Page
      // Rules, and Custom WAF rules for the given zone, plus probes
      // the public URL to see exactly what the edge returns right
      // now (including any x-deny-reason header). Each CF section
      // fails independently with the CF error message so missing
      // scopes are diagnosable from the response.
      if (url.pathname === '/api/internal/cf-zone-introspect' && request.method === 'GET') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { handleCfZoneIntrospect } = await import('./handlers/cfZoneIntrospect');
        return handleCfZoneIntrospect(request, env);
      }

      if (url.pathname.startsWith('/api/internal/agents/') && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }

        if (url.pathname === '/api/internal/agents/cartographer/run') {
          const { agentModules } = await import('./agents/index');
          const { executeAgent } = await import('./lib/agentRunner');
          const mod = agentModules["cartographer"];
          if (mod) ctx.waitUntil(executeAgent(env, mod, { trigger: 'manual' }, "api", "event"));
          return Response.json({ triggered: true, agent: 'cartographer' });
        }

        if (url.pathname === '/api/internal/agents/nexus/run') {
          const { agentModules } = await import('./agents/index');
          const { executeAgent } = await import('./lib/agentRunner');
          const mod = agentModules["nexus"];
          if (mod) ctx.waitUntil(executeAgent(env, mod, {}, "api", "event"));
          return Response.json({ triggered: true, agent: 'nexus' });
        }

        // Executive-impersonation monitor — manual trigger / fallback for
        // the `26 */6 * * *` dedicated cron (EXEC_IMPERSONATION Stage 4).
        if (url.pathname === '/api/internal/agents/executive_monitor/run') {
          const { agentModules } = await import('./agents/index');
          const { executeAgent } = await import('./lib/agentRunner');
          const mod = agentModules["executive_monitor"];
          if (mod) ctx.waitUntil(executeAgent(env, mod, { trigger: 'manual' }, "api", "event"));
          return Response.json({ triggered: true, agent: 'executive_monitor' });
        }

        // Phishing page capture — manual trigger / fallback for the
        // `*/10 * * * *` dedicated cron (docs/PHISH_PAGE_CAPTURE_SPEC_2026-10.md).
        if (url.pathname === '/api/internal/agents/page_capture/run') {
          const { agentModules } = await import('./agents/index');
          const { executeAgent } = await import('./lib/agentRunner');
          const mod = agentModules["page_capture"];
          if (mod) ctx.waitUntil(executeAgent(env, mod, { trigger: 'manual' }, "api", "event"));
          return Response.json({ triggered: true, agent: 'page_capture' });
        }

        // Site Script Watch — manual trigger / fallback for the scan that
        // rides the `*/10 * * * *` cron after page_capture. Scans at most one
        // due customer brand (lib/site-script-scan.ts). AWAITED in-request: a
        // render takes up to ~30 s plus writes, past the ~30 s ctx.waitUntil
        // allows after the response (same pattern as
        // /api/internal/geoip-refresh). Trigger 'manual' → executeAgent's
        // short finalize retry and the scan's short D1 write retry.
        if (url.pathname === '/api/internal/agents/site_script_watch/run') {
          const { agentModules } = await import('./agents/index');
          const { executeAgent } = await import('./lib/agentRunner');
          const mod = agentModules["site_script_watch"];
          if (!mod) return new Response('site_script_watch agent not registered', { status: 500 });
          const result = await executeAgent(env, mod, { trigger: 'manual' }, "api", "manual");
          return Response.json({ triggered: true, agent: 'site_script_watch', data: result });
        }

        // Phantom-domain enumerator — manual / on-demand trigger (no cron
        // in this PR; spec §5). Predicts each monitored brand's LLM-
        // hallucination domain surface and writes phantom_domains rows at
        // status='predicted' only — never creates threats or alerts.
        if (url.pathname === '/api/internal/agents/phantom_enumerator/run') {
          const { agentModules } = await import('./agents/index');
          const { executeAgent } = await import('./lib/agentRunner');
          const mod = agentModules["phantom_enumerator"];
          if (mod) ctx.waitUntil(executeAgent(env, mod, { trigger: 'manual' }, "api", "event"));
          return Response.json({ triggered: true, agent: 'phantom_enumerator' });
        }

        if (url.pathname === '/api/internal/agents/cartographer/backfill') {
          const { agentModules } = await import('./agents/index');
          const { executeAgent } = await import('./lib/agentRunner');
          const mod = agentModules["cartographer"];
          if (mod) {
            const batches = 10;
            ctx.waitUntil((async () => {
              for (let i = 0; i < batches; i++) {
                await executeAgent(env, mod, { trigger: 'backfill', batch: i + 1 }, "api", "event");
                if (i < batches - 1) await new Promise(r => setTimeout(r, 2000));
              }
            })());
          }
          return Response.json({ triggered: true, agent: 'cartographer', batches: 10 });
        }

        // Durable backfill workflow — replaces fragile batch endpoint
        if (url.pathname === '/api/internal/agents/cartographer/backfill-workflow') {
          const instance = await env.CARTOGRAPHER_BACKFILL.create({
            params: { batchSize: 500, startOffset: 0 }
          });
          return Response.json({
            instanceId: instance.id,
            message: 'Backfill workflow started',
          });
        }

        // NEXUS durable workflow — on-demand correlation run. Starts at once
        // by default (`?immediate=0` = the cron-window HH:34 deferral).
        if (url.pathname === '/api/internal/agents/nexus/workflow') {
          const id = crypto.randomUUID();
          const params = nexusOnDemandParams(url);
          const instance = await env.NEXUS_RUN.create({ id, params });
          return Response.json({ triggered: true, instanceId: instance.id, immediate: params.immediate });
        }

        // Cartographer main workflow — on-demand cart run via the
        // durable workflow path. PR-M ships this as the manual
        // validation hook before PR-O flips the cron over. Identical
        // behavior to the cron path post-PR-O.
        if (url.pathname === '/api/internal/agents/cartographer/main-workflow') {
          const id = crypto.randomUUID();
          const instance = await env.CARTOGRAPHER_MAIN.create({ id, params: {} });
          return Response.json({ triggered: true, instanceId: instance.id });
        }

        // Campaign Hunter durable workflow — agentic investigation (Phase 2).
        // Dispatches the loop as a Workflow and returns a run_id to poll via
        // GET /api/internal/agents/campaign_hunter/status?run_id=...
        if (url.pathname === '/api/internal/agents/campaign_hunter/workflow') {
          let rawBody: unknown;
          try {
            rawBody = await request.json();
          } catch {
            return Response.json({ error: 'invalid JSON body' }, { status: 400 });
          }
          // Same input contract as the inline agent (charset/length bounds on
          // brandName / brandDomain / brandId) — these strings reach the
          // model prompt and the tools' SQL binds.
          const { CampaignHunterInputSchema } = await import('./agents/campaign-hunter');
          const parsedBody = CampaignHunterInputSchema.safeParse(rawBody);
          if (!parsedBody.success) {
            return Response.json({
              error: 'invalid input',
              issues: parsedBody.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
            }, { status: 400 });
          }
          const { brandName, brandDomain } = parsedBody.data;
          const body = parsedBody.data;
          const runId = crypto.randomUUID();
          const { dispatchWorkflow } = await import('./lib/workflow-dispatch');
          const { telemetryStore } = await import('./lib/db-route');
          const outcome = await dispatchWorkflow(env, {
            activityDb: await telemetryStore(env),
            workflow: env.CAMPAIGN_HUNTER,
            workflowName: 'campaign-hunter',
            agentId: 'campaign_hunter',
            params: { brandName, brandDomain, brandId: body.brandId, runId },
          });
          if (outcome.kind === 'dispatched') {
            return Response.json({ triggered: true, runId, instanceId: outcome.instance_id });
          }
          return Response.json({ triggered: false, runId, outcome }, { status: 503 });
        }
      }

      // ─── Internal GET endpoints (AVERROW_INTERNAL_SECRET auth, for MCP server) ──
      if (url.pathname.startsWith('/api/internal/') && request.method === 'GET') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }

        // Campaign Hunter run status — poll a dispatched investigation.
        if (url.pathname === '/api/internal/agents/campaign_hunter/status') {
          const runId = url.searchParams.get('run_id') ?? '';
          if (!runId) return Response.json({ error: 'run_id is required' }, { status: 400 });
          const { historyParts, unionFirst, preferFinalizedRun } = await import('./lib/telemetry-read');
          const row = await unionFirst<{ id: string; completed_at: string | null }>(await historyParts(env, 'agent_runs'), () => ({
            sql: `SELECT id, status, started_at, completed_at, duration_ms, records_processed, outputs_generated, error_message
               FROM agent_runs WHERE id = ? AND agent_id = 'campaign_hunter'`,
            binds: [runId],
          }), { key: (r) => r.id, prefer: preferFinalizedRun });
          if (!row) return Response.json({ error: 'run not found' }, { status: 404 });
          return Response.json({ run: row });
        }

        if (url.pathname === '/api/internal/platform-diagnostics') {
          const { handlePlatformDiagnostics } = await import('./handlers/diagnostics');
          return handlePlatformDiagnostics(request, env);
        }
        if (url.pathname === '/api/internal/platform-status') {
          const { handlePlatformStatus } = await import('./handlers/platform-status');
          return handlePlatformStatus(request, env);
        }
        if (url.pathname === '/api/internal/notification-delivery-audit') {
          const { handleNotificationDeliveryAudit } = await import('./handlers/notification-delivery-audit');
          return handleNotificationDeliveryAudit(request, env);
        }
        if (url.pathname === '/api/internal/cartographer-health') {
          const { handleCartographerHealth } = await import('./handlers/cartographer-health');
          return handleCartographerHealth(request, env);
        }
        if (url.pathname === '/api/internal/databases') {
          const { handleDatabases } = await import('./handlers/databases');
          return handleDatabases(request, env);
        }
        if (url.pathname === '/api/internal/d1-health') {
          const { handleD1Health } = await import('./handlers/d1-health');
          return handleD1Health(request, env);
        }
        if (url.pathname === '/api/internal/system-health') {
          const { handleSystemHealth } = await import('./handlers/admin');
          return handleSystemHealth(request, env);
        }
        if (url.pathname === '/api/internal/pipeline-status') {
          const { handlePipelineStatus } = await import('./handlers/admin');
          return handlePipelineStatus(request, env);
        }
        if (url.pathname === '/api/internal/stats') {
          const { handleAdminStats } = await import('./handlers/admin');
          return handleAdminStats(request, env);
        }
        if (url.pathname === '/api/internal/budget/status') {
          const { handleBudgetStatus } = await import('./handlers/budget');
          return handleBudgetStatus(request, env);
        }
        if (url.pathname === '/api/internal/budget/ledger-health') {
          const { handleBudgetLedgerHealth } = await import('./handlers/admin');
          return handleBudgetLedgerHealth(request, env);
        }
        // Sibling of /api/admin/metrics/ai-cost-optimization for
        // programmatic / CLI access. Powers the cost-optimization
        // diagnostics path so claude-from-CLI can measure the
        // effectiveness of the plan without a JWT.
        if (url.pathname === '/api/internal/metrics/ai-cost-optimization') {
          const { handleMetricsAiCostOptimization } = await import('./handlers/admin');
          return handleMetricsAiCostOptimization(request, env);
        }
        if (url.pathname.startsWith('/api/internal/agents/') && url.pathname.endsWith('/health')) {
          const agentName = url.pathname.replace('/api/internal/agents/', '').replace('/health', '');
          const { handleAgentHealth } = await import('./handlers/agents');
          return handleAgentHealth(request, env, agentName);
        }
      }

      // Mint a service-account JWT for averrow-mcp UI verification tools.
      // Authenticated by AVERROW_PREVIEW_SECRET — a SEPARATE grant from
      // AVERROW_INTERNAL_SECRET (S1, Phase 1 PR-A) so the JWT-minting
      // capability is split from the diagnostics/agent-trigger surface.
      // Fails CLOSED: timingSafeBearerEq returns false when the secret is
      // unset, so an unprovisioned AVERROW_PREVIEW_SECRET → 401 with NO
      // fallback to AVERROW_INTERNAL_SECRET. The response carries a
      // 30-day, read-only `auditor` user JWT for SERVICE_ACCOUNT_ID
      // (SECURITY_AUDIT O1). See handleMintServiceJwt for the rationale.
      if (url.pathname === '/api/internal/auth/mint-service-jwt' && request.method === 'POST') {
        if (!isPreviewMintAuthorized(request, env)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { handleMintServiceJwt } = await import('./handlers/auth');
        return handleMintServiceJwt(request, env);
      }

      // Mint a SHORT-LIVED, LOW-PRIVILEGE JWT for Claude Code UI inspection.
      // Authenticated by AVERROW_PREVIEW_SECRET (S1, Phase 1 PR-A — a
      // separate grant from AVERROW_INTERNAL_SECRET). Fails CLOSED: an
      // unset AVERROW_PREVIEW_SECRET → 401 with NO internal-secret
      // fallback. Role is hard-capped (staff → auditor read-only, tenant →
      // client) — never admin/super_admin. See handleMintUiPreviewJwt for
      // params + the kill-switch SQL.
      //   POST /api/internal/auth/mint-ui-preview-jwt?surface=staff[&ttl_minutes=N]
      //   POST /api/internal/auth/mint-ui-preview-jwt?surface=tenant[&org_id=N][&ttl_minutes=N]
      if (url.pathname === '/api/internal/auth/mint-ui-preview-jwt' && request.method === 'POST') {
        if (!isPreviewMintAuthorized(request, env)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { handleMintUiPreviewJwt } = await import('./handlers/auth');
        return handleMintUiPreviewJwt(request, env);
      }

      // Manual briefing email trigger
      if (url.pathname === '/api/internal/briefing/send' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const { generateAndEmailBriefing } = await import('./handlers/briefing');
        const result = await generateAndEmailBriefing(env, 'manual:admin');
        return Response.json(result);
      }

      // Get workflow status (GET, still requires auth)
      if (url.pathname.startsWith('/api/internal/agents/cartographer/backfill-workflow/')
          && request.method === 'GET') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const instanceId = url.pathname.split('/').pop()!;
        const instance = await env.CARTOGRAPHER_BACKFILL.get(instanceId);
        const status = await instance.status();
        return Response.json(status);
      }

      // NEXUS workflow status (GET, requires auth)
      if (url.pathname.startsWith('/api/internal/agents/nexus/workflow/')
          && request.method === 'GET') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const instanceId = url.pathname.split('/').pop()!;
        const instance = await env.NEXUS_RUN.get(instanceId);
        const status = await instance.status();
        return Response.json(status);
      }

      // ─── CertStream Durable Object endpoints ────────────────────
      if (url.pathname === '/api/certstream/stats' && request.method === 'GET') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const csId = env.CERTSTREAM_MONITOR.idFromName('certstream-primary');
        const csStub = env.CERTSTREAM_MONITOR.get(csId);
        return csStub.fetch(new Request('https://internal/stats'));
      }

      if (url.pathname === '/api/certstream/reload-brands' && request.method === 'POST') {
        const internalSecret = (env as unknown as Record<string, unknown>).AVERROW_INTERNAL_SECRET as string | undefined;
        const authHeader = request.headers.get('Authorization');
        if (!timingSafeBearerEq(authHeader, internalSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const csId = env.CERTSTREAM_MONITOR.idFromName('certstream-primary');
        const csStub = env.CERTSTREAM_MONITOR.get(csId);
        return csStub.fetch(new Request('https://internal/reload-brands'));
      }

      // Flight Control health snapshot endpoint
      if (url.pathname === '/api/v1/agents/health' && request.method === 'GET') {
        // Staff only: the snapshot is platform-wide agent / feed / backlog state.
        const { requireStaff: reqAuth, isAuthContext: isAuth } = await import('./middleware/auth');
        const authResult = await reqAuth(request, env);
        if (!isAuth(authResult)) return authResult;

        // agent_outputs spans telemetry ∪ core (Track B1 wave 2): the newest
        // FC diagnostic may be on either DB.
        const { historyParts, unionFirst, byDesc } = await import('./lib/telemetry-read');
        const snapshot = await unionFirst<{ details: string; created_at: string }>(await historyParts(env, 'agent_outputs'), () => ({ sql: `
          SELECT details, created_at
          FROM agent_outputs
          WHERE agent_id = 'flight_control' AND type = 'diagnostic'
          ORDER BY created_at DESC
          LIMIT 1
        `, binds: [] }), { sort: byDesc<{ details: string; created_at: string }>('created_at') });

        if (!snapshot) {
          return Response.json({ status: 'no_data', message: 'Flight Control has not run yet' });
        }

        const parsed = JSON.parse(snapshot.details) as Record<string, unknown>;
        return Response.json({
          ...parsed,
          snapshot_age_seconds: Math.round(
            (Date.now() - new Date(snapshot.created_at + 'Z').getTime()) / 1000
          ),
        });
      }

      // Agent outputs endpoint (ticker feed)
      if (url.pathname === '/api/v1/agents/outputs' && request.method === 'GET') {
        // Staff only: agent_outputs is platform-wide (other orgs' brand names,
        // Cloudflare Radar-derived summaries that are CC BY-NC).
        const { requireStaff: reqAuth2, isAuthContext: isAuth2 } = await import('./middleware/auth');
        const authResult2 = await reqAuth2(request, env);
        if (!isAuth2(authResult2)) return authResult2;
        const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get('limit') ?? '10') || 10));
        const severityParam = url.searchParams.get('severity');
        const allowed = ['critical', 'high', 'medium', 'low', 'info'];
        const severities = severityParam
          ? severityParam.split(',').map(s => s.trim()).filter(s => allowed.includes(s))
          : ['critical', 'high'];

        const placeholders = severities.map(() => '?').join(',');
        const { historyParts, unionRows, byDesc } = await import('./lib/telemetry-read');
        // telemetry ∪ core (Track B1 wave 2): deduped by id, re-sorted, re-limited.
        const rows = await unionRows<AgentOutputTickerRow>(await historyParts(env, 'agent_outputs'), (p) => ({ sql: `
          SELECT id, agent_id, type, summary, severity, created_at
          FROM agent_outputs
          WHERE severity IN (${placeholders})
            AND summary IS NOT NULL
            AND LENGTH(summary) > 10
            AND created_at >= datetime('now', '-24 hours')
          ORDER BY created_at DESC
          LIMIT ?
        `, binds: [...severities, p.limit] }), { key: (r) => r.id, sort: byDesc<AgentOutputTickerRow>('created_at', 'id'), limit, drop: ['id'] });

        return Response.json({ success: true, data: rows });
      }

      // Agent activity log endpoint
      if (url.pathname === '/api/v1/agents/activity' && request.method === 'GET') {
        const { requireStaff: reqAuth3, isAuthContext: isAuth3 } = await import('./middleware/auth');
        const authResult3 = await reqAuth3(request, env);
        if (!isAuth3(authResult3)) return authResult3;
        const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') ?? '50') || 50));
        const agentId = url.searchParams.get('agent_id');

        const query = agentId
          ? `SELECT * FROM agent_activity_log WHERE agent_id = ?
             ORDER BY created_at DESC LIMIT ?`
          : `SELECT * FROM agent_activity_log
             ORDER BY created_at DESC LIMIT ?`;

        const params = agentId ? [agentId, limit] : [limit];
        // Track B1c: agent_activity_log spans telemetry ∪ core during the cut-over.
        const { historyParts, unionRows, byDesc } = await import('./lib/telemetry-read');
        const rows = await unionRows<{ id: string; created_at: string | null }>(
          await historyParts(env, 'agent_activity_log'),
          () => ({ sql: query, binds: params }),
          { key: (r) => r.id, sort: byDesc<{ id: string; created_at: string | null }>('created_at'), limit },
        );
        return Response.json({ data: rows });
      }

      const response = await router.fetch(request, env, ctx);
      return applySecurityHeaders(response, url.pathname);
    } catch (e: unknown) {
      const err = e instanceof Error ? e : new Error(String(e));
      // Log internally but never expose details to client
      try {
        // agent_outputs is in the agents telemetry family (Track B1 wave 2).
        const { agentOutputsStore } = await import('./db/agent-outputs');
        await (await agentOutputsStore(env)).prepare(
          "INSERT INTO agent_outputs (id, agent_id, type, summary, created_at) VALUES (?, 'sentinel', 'diagnostic', ?, datetime('now'))"
        ).bind(
          'err-' + Date.now(),
          'WORKER ERROR: ' + err.message + ' | ' + (err.stack?.substring(0, 300) ?? '')
        ).run();
      } catch { /* DB write failed — don't mask the original error */ }
      return new Response('Internal Server Error', { status: 500 });
    }
}
