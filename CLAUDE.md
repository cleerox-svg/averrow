# CLAUDE.md — Averrow Platform: Claude Code Standing Instructions

This file is read at the start of every Claude Code session.
Follow all instructions here before writing any code. These are non-negotiable.

---

## 1. Read These First (Every Session)

Before writing any code, read:
1. `RESTRUCTURE_SPEC.md` — target architecture, component specs, migration sequence
2. `AVERROW_UI_STANDARD.md` — design system quick reference
3. `docs/API_REFERENCE.md` — all API routes (do not duplicate)

If the task touches agents or backend:
4. `docs/AI_AGENTS.md` — agent architecture and rules
5. `docs/PLATFORM_DATA_DEPENDENCIES.md` — cross-surface data flow (what reads from
   `agent_runs` vs `agent_activity_log`, how Status/Notifications/APIs/Agents
   depend on each other, the workflow-agent reconciliation rule)
6. `docs/AI_STRATEGY_2026-10.md` — AI provider + agentic direction (read before adding any AI call)

If the task touches login, profile, push, biometric, or PWA install:
5. `docs/SHARED_LOGIN_SPEC.md` — the canonical Averrow ↔ FarmTrack
   login spec. Both products must stay structurally identical; only
   the per-product deltas listed in §1 may differ.

```bash
# Always check for TODOs before starting
grep -rn "TODO\|FIXME\|HACK" packages/averrow-ops/src/ --include="*.tsx" | head -20
```

---

## 1A. Default Build Workflow — Orchestrate Through the Sub-Agent Roster

**This is the standing operating mode, not an option.** Every
non-trivial build runs through the Claude Code sub-agent roster
(`docs/CLAUDE_SUBAGENTS.md`, definitions in `.claude/agents/*.md`).
The main session is the **orchestrator**: it delegates scoped work to
the specialist whose charter fits and keeps the conclusion. Do not
hand-write a feature end-to-end in the main session when a roster agent
owns that surface.

**The default pipeline for any change that touches product source:**

1. **Plan** — `delivery-lead` decomposes the request into ordered,
   owner-assigned tasks and surfaces dependencies/risks. Skip only for
   a single obvious task.
2. **Build** — the matching engineer (`backend-engineer` /
   `frontend-engineer`), with `threat-intel-analyst` for detection
   logic, `content-strategist` for copy.
3. **Test** — `test-engineer` adds/updates coverage for the new logic.
   Not optional, not "when asked."
4. **Verify** — `qa-verifier` runs the full gate (`typecheck` +
   `check:resource-drift` + `test`) **and drives the change
   end-to-end**. This is the gate that has repeatedly caught the
   runtime failure class `tsc` waves through (dead `LIKE` indexes,
   broken tab routes, SQL/bind arity, stamp/SELECT divergence). Never
   ship a non-trivial change without it.
5. **Review** — `code-reviewer` on any non-trivial diff (correctness +
   reuse/simplification/efficiency); `appsec-reviewer` when the diff
   touches auth/RBAC/data-exposure; `design-reviewer` when it touches
   UI. The three lanes are independent — fan them out concurrently. The
   `/code-review` and `/security-review` skills are the mechanical
   layer beneath them. (For the platform's *standing* security posture —
   deps/supply-chain, infra/bindings, secret hygiene, exposed surface —
   use `platform-security` as an on-demand/periodic audit; it's separate
   from `appsec-reviewer`'s per-diff review, not part of this per-change
   gate.)
6. **Ship** — commit as logical units, push to the feature branch, open
   a draft PR. Then `content-strategist` (changelog + version for
   user-facing releases), `docs-maintainer` (any doc drift),
   `platform-sre` (confirm health) as applicable.
7. **Merge** — the orchestrator merges the PR itself once it meets the
   §9a merge criteria; the owner does not need to be asked. Subagents
   never merge. After merge: confirm the deploy, then branch fresh from
   `master` for any follow-up.

**When you may skip the pipeline:** trivial mechanical edits (a typo, a
one-line copy tweak, a comment), pure doc/changelog edits (still route
to `docs-maintainer` / `content-strategist`), and conversational/read-only
questions. When unsure whether a change is "trivial," it isn't — run the
pipeline.

**Parallelism:** independent audits, reviews, and disjoint-file builds
fan out concurrently (launch the agents in a single message). Work that
shares files or has a dependency chain runs as a pipeline. Reviewers and
`platform-sre` never ship feature code — they report and hand off; a
failing test/verification goes back to the owning engineer, never
papered over by editing product source to pass a check.

---

## 2. Repository Structure

```
/
├── packages/
│   ├── averrow-worker/            ← Cloudflare Worker (backend), deploy name `averrow`
│   │   ├── src/
│   │   │   ├── agents/           ← All agent files
│   │   │   ├── routes/           ← API route handlers
│   │   │   ├── handlers/         ← Route handler functions
│   │   │   ├── feeds/            ← Threat feed modules
│   │   │   ├── lib/              ← Shared utilities
│   │   │   └── index.ts          ← Worker entry point
│   │   └── wrangler.toml
│   ├── averrow-ops/              ← Staff back-office React SPA (rebadged from averrow-ui in v3 D2; serves /ops/*)
│   ├── averrow-tenant/           ← Customer-facing React SPA (serves /tenant/*)
│   │   ├── src/
│   │   │   ├── design-system/    ← [RESTRUCTURE TARGET] tokens + primitives
│   │   │   ├── features/         ← [RESTRUCTURE TARGET] domain-driven features
│   │   │   ├── pages/            ← Login.tsx, NotFound.tsx only (rest migrated to features/)
│   │   │   ├── components/       ← Migrating to features/ or design-system/
│   │   │   │   └── layout/       ← ShellV4.tsx (the only ops shell: sidebar, top bar, mobile nav), CommandPalette, ThemeCycleButton
│   │   │   ├── hooks/            ← TanStack Query hooks
│   │   │   └── lib/              ← api.ts, auth.tsx, time.ts, cn.ts
│   │   └── tailwind.config.ts
│   └── averrow-mcp/              ← MCP server exposing platform diagnostics to Claude Code
│       ├── src/index.ts          ← Wraps `/api/internal/*` with MCP tool schemas
│       └── wrangler.toml         ← Requires AVERROW_INTERNAL_SECRET + MCP_AUTH_TOKEN
├── docs/
│   ├── API_REFERENCE.md          ← All API routes — update when adding endpoints
│   ├── ARCHITECTURE.md           ← System architecture
│   ├── AI_AGENTS.md              ← Agent specifications
│   ├── archive/                  ← Superseded documents
│   └── ...
├── CLAUDE.md                     ← This file
├── RESTRUCTURE_SPEC.md           ← Architecture source of truth ← READ THIS
├── AVERROW_UI_STANDARD.md        ← Component quick reference
└── docs/IMPROVEMENT_PLAN_2026-07.md ← Active roadmap (see docs/PLATFORM_ASSESSMENT_2026-07.md; 2026-06 plan superseded; AI direction: docs/AI_STRATEGY_2026-10.md)
```

---

## 3. Current Platform State

**The React staff app at `/ops` IS the live platform** (moved from `/v2` on
2026-11-15 as a hard cut: `/v2` and `/v2/*` now return 404, no redirect, no
service-worker stub; installed PWAs must be reinstalled and push re-enabled).
- `averrow.com` (`/`) is the static Astro marketing home page. It is NOT
  session-aware server-side: the session cookie is path-scoped to `/api/auth`,
  so the worker cannot see it at `/`. Signed-in visitors are redirected by a
  tiny inline script on the home page only (`averrow-marketing`
  `src/scripts/home-redirect.js`): the apps keep a non-sensitive localStorage
  hint `averrow.app` = `ops` | `tenant` while a session is valid
  (`@averrow/shared/auth` `appHint.ts`, maintained in `AuthProvider.setUser`) and
  clear it when it is lost, and the script does `location.replace('/ops/')` or
  `/tenant/`. `/?home=1` never redirects (the logged-out guards clear the hint
  first and navigate there, so there is no loop; the app's own auth check is the
  real gate).
- Mount path: ops `src/lib/basePath.ts` (`OPS_BASE_PATH`) and worker
  `src/lib/app-paths.ts` (`OPS_BASE`); `sw.js`, `manifest.json`, `index.html`,
  `public/_headers` hard-code `/ops` and are pinned by tests
- `/ops` is the router basename (`<BrowserRouter basename="/ops">`), so in-app paths and notification links are basename-relative

The legacy pre-React SPA (`app.js`, `styles.css`, `dashboard.html`, the `/legacy`
homepage) was deleted on 2026-11-15 at the owner's request; screenshots of it are
kept in `docs/history/legacy-app/`.

**Restructure in progress:** Sessions R1–R10 per `RESTRUCTURE_SPEC.md`.
Check the spec to see which sessions are complete before starting work.

---

## 4. Code Standards (Zero Exceptions)

### TypeScript
- `npx tsc --noEmit` must pass before every commit
- No `any` types — use `unknown` + type guard
- No `// @ts-ignore` — fix the actual type issue

### React / UI

**The platform is undergoing a full restructure (R1–R10 per RESTRUCTURE_SPEC.md).**

**For sessions working on new/restructured files:**
- Import components from `@/design-system/components`
- Use CSS custom properties: `var(--primary)`, `var(--text-primary)`, `var(--sev-critical)` etc.
- Never use old tokens in new code: no `glass-card`, `bg-cockpit`, `text-parchment`, `text-contrail`

**For sessions NOT yet migrating a file:**
- Leave existing old tokens in place — do not mix systems in one file
- Old files stay old until their designated restructure session

**Components — always use shared components, never rebuild inline:**
During restructure, check `RESTRUCTURE_SPEC.md` for the current component locations.
After restructure: everything imports from `@/design-system/components`.

**Frozen components — never refactor these:**
- `PortfolioHealthCard.tsx` — SVG donut, untouchable

(`EventTicker.tsx` was retired and deleted on 2026-10-15 at the owner's explicit
request: it was replaced by the Observatory Headline bar and Event rail
(`features/observatory-v3/components/HeadlineBar.tsx`, `EventRail.tsx`).)

(`ThreatMap.tsx`, `ExposureGauge.tsx`, `Sparkline.tsx`, `ActivitySparkline.tsx`
were deleted as unused in UI consolidation Phase 1 PR3, 2026-10.)

### Backend / Worker
- All agents must write to `agent_runs` on start AND completion
- All agents must emit to `agent_events` after completion
- Never hardcode secrets — use `env.SECRET_NAME`
- D1 queries: always use prepared statements, never string interpolation
- New endpoints must be added to `docs/API_REFERENCE.md`

---

## 5. Design System Quick Reference

### Appearance: the default is indigo on graphite (facelift, live since v4.8.0)

One switch, `FACELIFT` in `packages/shared/src/theme/appearanceDefaults.ts`
(`true`), drives the whole appearance model: `DEFAULT_ACCENT` = `indigo`,
`DEFAULT_BASE` = `graphite`, `APPEARANCE_PICKER_ENABLED`, and both apps'
generated `index.html` (no-flash bootstrap defaults, theme-color, Geist
preloads, no Google Fonts — the `appearanceHtml()` Vite plugin,
`packages/shared/scripts/appearance-html.ts`). Reverting the facelift is
`FACELIFT = false` (the legacy amber look). There is no user-selectable legacy
look. Contract: `AVERROW_UI_STANDARD.md` "Appearance & theme model".

- `<html>` carries `data-theme` (`dark`|`light`), `data-accent`
  (`indigo`|`violet`|`mono`|`lime`) and `data-base` (`graphite`|`navy`, dark
  only). Users pick them in Settings → Appearance (mode stays in Profile); all
  three are saved to the account and follow the user to every device.
- **Primary = `--primary`** (indigo by default). In product code use the L2
  semantic tokens, never a raw accent hex and never `--amber` for a primary
  action: `--primary`, `--primary-hover`, `--primary-ink` (text on a primary
  fill), `--primary-text` (AA primary-coloured text), `--focus-ring`,
  `--primary-glow`, `--primary-tint`, `--primary-border`, plus the
  former-amber aliases `--primary-as-text`, `--primary-focus`,
  `--metric-accent`, `--primary-rim`.
- **`--amber` is a status colour only** (warning / medium severity). It is not
  a CTA, nav or active-state colour.
- Canvas / WebGL colours read tokens at runtime: `readTokenRgba` /
  `useTokenColors` (`@averrow/shared/theme`, `tokenReader.ts`).
- Type: Geist + Geist Mono (self-hosted, `theme/type.css`), `--type-*` scale /
  `text-type-*` utilities; mono only for facts. Motion: `theme/motion.css` +
  `@averrow/shared/ui` motion kit (120/160/200 ms, reduced-motion aware).

```css
/* Default dark (indigo on graphite) — appearance.css, generated by
   packages/shared/scripts/gen-appearance.mjs; never hand-edit */
--bg-page:        #0a0b0e
--bg-card:        #151619
--bg-sidebar:     #0e0f12
--primary:        #4c5cf8   /* CTAs, active states, nav */
--primary-hover:  #4350ec
--primary-ink:    #fbfcff   /* text on --primary */
--primary-text:   #96acff   /* primary-coloured text, AA */
--focus-ring:     #96acff
--text-primary:   #f6f7f7
--text-secondary: #c2c2c4
--text-tertiary:  #a1a1a3
--text-muted:     #8b8c8d
/* Light: --bg-page #f0f2f8, --bg-card #ffffff, --primary #3250f0,
   --primary-text #2a44d3 */

/* Shared, accent-independent */
--amber:        #E5A832    /* STATUS ONLY — warning / medium */
--red:          #C83C3C    /* alerts, critical, logo mark */
--blue:         #0A8AB5    /* info, infrastructure */
--green:        #3CB878    /* healthy, operational (Lime remaps --healthy) */

/* Severity */
--sev-critical:        #f87171
--sev-critical-bg:     rgba(239,68,68,0.10)
--sev-critical-border: rgba(239,68,68,0.30)
--sev-high:            #fb923c
--sev-high-bg:         rgba(249,115,22,0.08)
--sev-medium:          #fbbf24
--sev-medium-bg:       rgba(229,168,50,0.08)
--sev-low:             #60a5fa
--sev-low-bg:          rgba(59,130,246,0.07)

/* Severity badge TEXT — theme-aware. Dark values below; the
   [data-theme="light"] block overrides each to an AA-contrast
   darker variant. Badge/GradeBadge/SeverityPill/PlatformAlertBanner
   read these, NOT the raw hexes — see AVERROW_UI_STANDARD.md. */
--sev-critical-text:   #fca5a5
--sev-high-text:       #fdba74
--sev-medium-text:     #fcd34d
--sev-low-text:        #93c5fd
--sev-info-text:       #86efac
--cyan-text:           #7aeaff   /* NEXUS/STABLE tags — decoupled from reserved --thrust */

/* RESERVED — Observatory WebGL only */
--orbital-teal: #00d4ff
```

The unscoped legacy values in `theme/tokens.css` (`--bg-page: #060A14`,
`--primary: var(--amber)`, …) apply only with `FACELIFT = false`.

### Light Theme
`[data-theme="light"]` overrides all `--bg-*` and `--text-*` vars and the
accent's L2 tokens (darker AA variants); severity colours stay the same.
Set via `document.documentElement.setAttribute('data-theme', 'light')`.
Stored in `localStorage` via `useTheme()` hook.

### Component Usage (after R2+)

The shared kit at `@averrow/shared/ui` (`packages/shared/src/ui/`; see
`AVERROW_UI_STANDARD.md` "Shared kit") is the target for new components. Ops
`@/design-system/components` will re-export it in Phase 1 PR6.

```typescript
import {
  Card, Button, Badge, Avatar, StatTile, BreakdownCard,
  DataRow, FilterBar, Tabs, PageHeader, StatGrid,
  Input, Select, PageState, pageStateKind
} from '@/design-system/components';

// Card variants
<Card />                              // base glass
<Card variant="elevated" />           // modals, panels
<Card variant="active" />             // live data, primary glow
<Card variant="critical" />           // alerts, red glow
<Card variant="active" accent="#0A8AB5" />  // custom accent

// Button variants
<Button />                            // primary (--primary fill)
<Button variant="secondary" />        // glass dark
<Button variant="danger" />           // red gradient
<Button variant="ghost" />            // transparent

// Badge — unified severity + status
<Badge severity="critical" />
<Badge severity="high" />
<Badge status="active" pulse />

// Avatar (brand/entity — favicon + initial fallback, not for users)
<Avatar name="Acme Corp" color="var(--red)" />
<Avatar name="Google" faviconUrl="https://..." severity="critical" />
```

### User avatars — initials only, never Google profile picture

Source-of-truth helpers in `packages/averrow-ops/src/lib/avatar.ts`:

```typescript
import { parseInitials, colorForUserId, SELF_AVATAR_COLOR } from '@/lib/avatar';

parseInitials("Claude Leroux", null)        // "CL"
parseInitials("Claude Marc Leroux", null)   // "CL"  (first + last word, drops middle)
parseInitials("Claude", null)               // "C"
parseInitials(null, "you@example.com")      // "Y"
parseInitials(null, null)                   // "?"

colorForUserId("usr_abc123")                // deterministic palette pick
SELF_AVATAR_COLOR                           // var(--primary)
```

**Color rule:**
- Self-avatar (top bar, profile dropdown, profile identity card) → always `SELF_AVATAR_COLOR`, which follows `--primary` (the user's accent; indigo by default).
- Non-self avatars (admin user lists, attribution rows, comment authors) → `colorForUserId(user.id)` so the same user gets the same color across the app.

**Never render `user.avatar_url` / Google profile picture.** Drop the prop from any `<img>` or Avatar call site that previously rendered it. Initials only. See `docs/SHARED_LOGIN_SPEC.md` §3.

### Login + Account composition

**Login** — don't redesign it without checking `docs/SHARED_LOGIN_SPEC.md`
first. It is meant to stay structurally identical to FarmTrack, but that
parity is **suspended for the 2026-11 facelift by owner decision** (Averrow's
login takes the full facelift: logo R3, indigo/graphite, Geist, motion;
FarmTrack will be brought along later). Pre-facelift per-product deltas were
limited to:
- Brand tile letters (`AV` here, `FT` on FarmTrack)
- Tagline (`AI-FIRST THREAT INTELLIGENCE` here, `AN AVERROW PRODUCT` on FarmTrack)
- Footer pillars (`DETECT · ANALYZE · CORRELATE · RESPOND` here)
- OAuth `return_to` target

**Profile / account** — Averrow-canonical (owner decision 2026-10-04): this is
the reference other products copy, so there is no FarmTrack parity requirement
here. Spec: `docs/ACCOUNT_DESIGN_SPEC.md`; adoption guide:
`docs/SHARED_LOGIN_SPEC.md` §2. Pages live in `@averrow/shared/account`
(`packages/shared/src/account/`) on the shared kit (`@averrow/shared/ui`
`forms/`, `overlays/`, `settings/` — see `AVERROW_UI_STANDARD.md` "Account &
Settings"). Ops mounts them at `/settings/*`, tenant at `/tenant/account/*`;
legacy `/profile` and `/notifications/preferences` redirect. Edit the shared
pages, not the per-app mounts. The old `packages/shared/src/profile/`
(`ProfilePage`) was deleted on 2026-10-05.

### PWA install + biometric prompt

Two install affordances + one biometric auto-prompt:

| Component | Where | When |
|---|---|---|
| `<InstallAppBanner />` | Overview (`features/home/OverviewV4.tsx`), directly below the hero | Visible to non-installed users; dismissible per-device |
| Install card | Settings → Devices & App (`packages/shared/src/account/DevicesSettings.tsx`, ops `/settings/devices`; no longer on Profile; the old `InstallAppCard` was deleted) | Always visible; not dismissible. Tenant has no Devices & App (no service worker) |
| `<FirstSignInPasskeyPrompt />` | Mounted at `components/layout/ShellV4.tsx` root | Auto-fires when `passkey_count === 0` + WebAuthn supported |
| `<AppUpdateNotice shellUrl=… />` (`@averrow/shared/ui`) | Top of the content column in ops `ShellV4.tsx` (`/ops/`) and tenant `layout/Shell.tsx` (`/tenant/`) | "A new version of Averrow is available. Reload" banner. Probes the app's own shell (`?__update_check`) for a `/assets/*.js|css` file the page doesn't have (the commit sha is an index.html `<meta>`, not in the bundle, so backend-only deploys stay quiet) on focus / online / every 30 min while visible; a failed lazy chunk (`vite:preloadError`) also raises it; never auto-reloads. Tenant works without a service worker |

The banner and the passkey prompt self-gate internally. Don't add per-route logic to control them.

**Scope note (2026-06-10):** this PWA flow is fully wired in `averrow-ops` only
(hand-rolled SW at `/ops/sw.js`, scope `/ops/`, registered via `src/lib/pwa.ts`, push in
`src/lib/push.ts`). `averrow-tenant` ships a manifest but **no service worker**,
so install/push there is aspirational until improvement-plan session S12
(`docs/IMPROVEMENT_PLAN_2026-06.md`) lands a tenant SW.

---

## 6. Agent Architecture Rules

### Every agent must:
1. Log a row to `agent_runs` at start
2. Update `agent_runs` on completion with `completed_at` and `records_processed`
3. Emit to `agent_events` after completion
4. Handle errors — catch all exceptions, log to `agent_runs.error_message`

**Finalize vs. D1's overload window (2026-11-10).** D1 rejects every
statement for the rest of a rolling 10 s window once its resource budget is
spent ("D1 DB is overloaded"). `executeAgent` finalizes (success and failure)
through `withD1Retry` with `overloadBaseMs` (`D1_OVERLOAD_RETRY_BASE_MS`,
3 s / 6 s / 12 s, `lib/d1-retry.ts`) for `scheduled` and `event` triggers;
`api` and `manual` runs are awaited inside an HTTP request and keep the short
default (a cron call must pass its trigger explicitly — `executeAgent`
defaults to `manual`); the old
50/100/200 ms backoff retried inside the window and left finished runs
'partial' with `completed_at` NULL, later reaped as "worker terminated".
Handler-dispatched writers should pass a backoff of the same size to
`finalizeAgentRun`.

### Agent status field (`AgentModule.status`)

The `status` value on each AgentModule registration is **descriptive,
not enforced** — it controls how operators classify the agent and how
the `/ops/agents` UI surfaces it, but `executeAgent` / `runSyncAgent`
(`lib/agentRunner.ts:302,526`) do **not** gate dispatch on it. The
per-agent circuit-breaker (`agent_configs.enabled`) is the only
runtime kill-switch.

| Value | Meaning |
|---|---|
| `active` | Normal operation — dispatched per its trigger field |
| `paused` | Operator-flagged halt — dispatch is the caller's responsibility |
| `shadow` | Used by some agents to label A/B test variants — pure marker |
| `retired` | No real usage; **still callable** via existing manual/sync handlers |

**Retired-as-of 2026-05-14 (PR-P)**: audit of `agent_runs` showed 11
manual/api agents with zero traffic since 2026-04-30 (a one-time test
harness produced ~32 runs each, then nothing). Files and API routes
remain; only the status field was flipped:

```
admin_classify, brand_analysis, brand_deep_scan, brand_report,
geo_campaign_assessment, honeypot_generator, public_trust_check,
qualified_report, scan_report, social_ai_assessor
```

`url_scan` was the 11th and is now **removed** (2026-10-04, URL-scan
feature retired): its agent file, registry entry and the
`/api/scan`, `/api/scan/public`, `/api/scan/history` and `/scan/:id`
handlers are gone. They used the `scans` / `domain_cache` tables, which
never existed in prod. The `url_scan` takedown `source_type`
(`url_scan_results`, Sparrow) is a different feature and stays.

**Important caveat (WS-B truth-up):** these agents continue to be
called from live handlers. `public_trust_check` is wired into the
public homepage scan widget (`handlers/admin.ts`); `brand_deep_scan`
is dispatched by the brand-page "AI DEEP SCAN" button; etc. The
`/ops/agents` page shows them with their pretty subtitles but
`0 runs / 24h` because sync invocations don't always write to
`agent_runs`. To genuinely retire an agent: also remove the
manual/api handler that dispatches it. To pause runtime dispatch
without changing the status field: flip
`agent_configs.enabled = 0`.

To re-promote a retired agent to first-class status: flip its
status back to `"active"`. Operators expecting any of these to
"just work" via the agent mesh should be aware they're flagged
dormant — but if a CTA on a customer-facing page calls them, the
CTA still works.

Distinct from `pathfinder` — that agent was explicitly demoted to
`trigger: "manual"` in April after producing 1 run / 7 days under
cron. Pathfinder stays `active` so the existing manual endpoint
keeps working.

### Agent trigger chain:

The platform uses **cron + orchestrator** as the canonical control
flow. The `agent_events` table is mostly **telemetry** — a forensic
record of agent completions — with one event-driven dispatch
(`pivot_detected` → Observer) for low-latency operational alerting.

Events with `target_agent` set are dispatched by `processAgentEvents`
in the orchestrator. Events with `target_agent=NULL` are written for
operator traceability but no auto-dispatch happens (PR-L:1306).

```
Active edges (event-driven):
  Nexus → [pivot_detected]   → Observer    (target_agent='observer'; two triggers
                                             discriminated by payload_json.kind —
                                             'dormancy' (>80% activity drop, ASN lane,
                                             confidence >= 25 on the ASN-only 0-40 scale)
                                             and 'infra_movement' (bridge-kind cluster
                                             gains new IPs/ASNs/cert-serials vs its
                                             prior-run fingerprint, S2.4/D5b; member queries chunk at
                                             `MEMBER_QUERY_CHUNK` = 90 for D1's 100-bind
                                             cap, `lib/cluster-infra-movement.ts`). Same
                                             event_type + target_agent — no new
                                             dispatch wiring.
                                             processAgentEvents coalesces a tick's events
                                             to ONE run per target (`coalescedEvents: n`)
                                             and caps event-triggered runs per UTC day
                                             (observer 3, default 6; KV counter,
                                             `lib/agent-event-dispatch.ts`); every consumed
                                             event is marked done. The run gets EVERY folded
                                             payload as `input.events` (`coalescedEventInput`).
                                             NEXUS emits ~:36-:45 (cron runs start at HH:34,
                                             2026-12-02); the events stay pending for the next
                                             :07 consumer (~25-30 min later): Navigator's
                                             drain expires telemetry after 5 min but TARGETED
                                             events only after 3h (`TARGETED_EVENT_EXPIRY_HOURS`,
                                             cron/navigator.ts — before 2026-11-10 it expired
                                             them after 5 min and the edge never fired). The
                                             consumer reads 50 pending events per tick so a
                                             7-11 event burst is one run. Its final done/failed
                                             batch runs under `withD1Retry` (overload backoff);
                                             a claim a dead tick never finalized ('processing',
                                             created > 1h ago) is marked 'failed' at the start
                                             of the next tick (`STALE_PROCESSING_AGENT_EVENTS_SQL`
                                             — not re-queued: its run may already have
                                             happened). Observer's pivot run
                                             (`input.triggeredByEvent='pivot_detected'`) is a
                                             focused rule-based report from the payloads only
                                             (`lib/observer-pivot-report.ts`: per-cluster
                                             dormancy / new ASNs+IPs+serials, one `insight`
                                             row, severity high if any infra_movement else
                                             medium) — no AI call, no weekly report, no D1
                                             aggregate reads.)
                                             Separate from this edge, NEXUS (both the NEXUS_RUN
                                             workflow step `operation-movement-alerts` after
                                             `infra-movement`, and `agents/nexus.ts`) hands each
                                             emitted infra_movement to `createOperationMovementAlerts`
                                             (`lib/operation-movement-alerts.ts`) — customer
                                             `operation_movement` alerts, independent of the :07
                                             consumer. See §8 `alerts`.)

Telemetry only (target_agent=NULL):
  Sentinel        → [feed_pulled]         — operator sees "new items found"
  Cartographer    → [threats_enriched]    — operator sees enrichment progress
  Nexus           → [nexus_complete]      — operator sees workflow completion
  cube_healer     → [cubes_healed]        — operator sees the cube heal ran (scope,
                     rows written, degraded cubes, velocity stamped, takedown cells)
  daily_briefing  → [briefing_generated]  — operator sees the daily platform
                     ops briefing ran (handler-dispatched writer, not an
                     AgentModule — see below)

Cron-driven dispatch (no event needed):
  Cartographer  every hour via dedicated `9 * * * *` cron (PR-F)
                (FC scaleAgents no longer starts cartographer inside the :07 tick —
                 2026-11-09; it logs `scaling_deferred` and leaves it to :09)
  Nexus         every 4h via NEXUS_RUN workflow (PR-B/D)
  Analyst       every hour via orchestrator inline await
  Strategist    every 6h via orchestrator
  Sparrow       every 6h via orchestrator
  Observer      daily at 00:41 UTC via dedicated `41 0 * * *` cron (2026-11-10)
                + pivot_detected events via the :07 consumer (focused pivot report)

Not wired (historically declared but never implemented):
  Nexus    → [cluster_detected]  → Analyst + Observer  (never emitted)
  Analyst  → [scores_updated]    → Pathfinder          (Pathfinder demoted to manual 2026-04-29)
```

Industry guidance ([StartupHub.ai 2026](https://www.startuphub.ai/ai-news/artificial-intelligence/2026/multi-agent-orchestration-patterns))
calls hybrid models without explicit lanes the #1 cause of
multi-agent system failure. Averrow is explicitly orchestrator-
pattern with a single event-driven exception (pivot_detected, where
sub-hourly latency matters).

### AI usage rules:
- Before adding or changing an AI call, read `docs/AI_STRATEGY_2026-10.md` — it classifies every existing call (keep-on-Claude / move-to-Workers-AI / replace-with-rules / delete) and sets the provider direction.
- **Prod runs `AI_MODE = "enabled"` narrowed by `AI_CLAUDE_TASKS`** (2026-11, `wrangler.toml` `[vars]`; staging and dev stay `rules_only`). The allowlist is exact agentIds: `observer,narrator,abuse_mailbox_classifier,abuse_mailbox_deep_analyzer,campaign_hunter`. `isAiTaskAllowed(env, agentId)` (`lib/anthropic.ts`): `rules_only` → no task; a list → only those ids (entry `*` = explicit allow-all, never in prod); `AI_MODE="enabled"` + var unset/empty → NO task (fails closed); `AI_MODE` unset + no list → every task (legacy/tests). `evidence_assembler` (#23) is deliberately off: its draft overwrites `takedown_requests.evidence_detail`, which Sparrow auto-submits verbatim to abuse desks (prompt-injection risk) — re-add only behind a human-review gate. Any other agentId gets `AiDisabledError` → `failure_kind: 'throttled'`, the same quiet rule-based path as `rules_only` (analyst, strategist, watchdog, monitors, news-watcher, advisories etc. stay off; sentinel, cartographer, attributor, seed-strategist and the lookalike scanner have no AI path at all). Callers that pre-check use `isAiTaskAllowed` with their own agentId, not `isAiRulesOnly`. To add or remove a task, edit the var — a `wrangler.toml` platform-switch change, so §9a owner-OK. Credit source and limits: `docs/runbooks/anthropic-credit-budget.md`. Any new AI call must handle `AiDisabledError` / `failure_kind: 'throttled'` as a quiet fallback.
- **Spend is bounded centrally.** The `budget_config` throttle (`lib/ai-throttle.ts`, KV-cached 60s, fails open) is enforced inside `callAnthropic` for every caller, not just the `lib/haiku.ts` helpers: at the hard level (95%) non-critical calls throw `AiBudgetThrottledError` (`ai_budget_throttled:`, a deliberate skip). Migration 0316 lowers `monthly_limit_usd` to $80 (hard throttle at $76) to fit the owner's $100/month Max-plan API credit. Per-agent token caps (`lib/per-agent-budget.ts`; `NON_MODULE_AGENT_CAPS` covers the unregistered `abuse_mailbox_deep_analyzer`) put the allowlist's worst case at $52.50/month. Observer runs triggered by `pivot_detected` (`input.triggeredByEvent`) skip the AI call and the weekly report — the Claude budget is for the scheduled narrative. Narrator's tenant-visible alert uses template text only (AI prose stays in staff-only `threat_narratives`). Campaign Hunter has a 250K per-run token budget (`HUNTER_MAX_RUN_TOKENS`); a deliberate skip ends the run as skipped, not failed. The throttle does not cache a D1-error (fail-open) result.
- **One Workers AI exception (2026-10):** the abuse-mailbox second opinion runs on Cloudflare Workers AI (`[ai]` binding, prod only; `lib/workers-ai.ts`) when `ABUSE_AI_PROVIDER = "workers_ai"` — its own switch, independent of `AI_MODE`. Verdicts are clamped (`clampWorkersAiVerdict`): "likely" phishing/malware or review — never benign or spam, never promoted, no Sonnet deep analysis, only rows the rules already reviewed, fixed text in tenant-visible columns, daily call cap (KV, fails closed); stored as `classified_by='workers_ai'`. Remove the var to turn it off. Everything else stays on the AI_STRATEGY Phase 2 plan.
- **Haiku:** classification, scoring, short summaries — high volume
- **Sonnet:** threat actor narratives, cluster briefs — sparingly
- **NEVER** use AI for what SQL `GROUP BY` can do in 50ms
- All AI calls go through Cloudflare AI Gateway
- **Idempotency**: every call through `callAnthropic` (lib/anthropic.ts)
  carries a deterministic `anthropic-idempotency-key` header computed
  from (agentId + runId + model + system + messages + maxTokens). When
  a Workflow step retries (cart workflow's per-step retry policy, FC
  recovery, etc.), the second attempt sends the same key and Anthropic
  returns the cached response — no double-charge. Suppress per-call
  by passing `idempotencyKey: ''` when the prompt legitimately includes
  a timestamp or other non-stable input. See PR-N (#1309).

### AI-call health (silent-outage guard)

The platform once ran ~3 months with zero working AI (last `budget_ledger`
row 2026-07-10; every call `Anthropic HTTP 400 — credit balance too low`)
while every agent reported `success`. Rules that came out of it:

- **`AI_MODE` platform switch** (`wrangler.toml` `[vars]`, plus the
  `staging` and `dev` envs; type `Env.AI_MODE`). Values `rules_only` |
  `enabled`; **unset behaves as `enabled`**. Staging and dev are
  `rules_only`; prod is `enabled` + `AI_CLAUDE_TASKS` (2026-11, see
  "AI usage rules"). When `rules_only` (or a task is off the allowlist),
  `callAnthropic` (`lib/anthropic.ts`, `isAiRulesOnly()`) throws
  `AiDisabledError` before any network or D1 access, and the `lib/haiku.ts`
  helpers answer `failure_kind: 'throttled'` — a deliberate skip, not an
  outage. Agents run their rule-based paths; the counters record skips, not
  attempts, so Flight Control's `platform_ai_calls_failing` stays quiet. Flip
  to `enabled` only after Anthropic credit is restored (or Workers AI lands,
  Phase 2).
- **`failure_kind` on `lib/haiku.ts` results** (additive; `success`/`error`
  unchanged). `throttled` / `budget_cap` = WE chose to skip, no request
  left (`isDeliberateAiSkip()`; `AI_MODE=rules_only` maps to `throttled`). `api_error` / `network` / `parse_error` =
  AI is not working. An unrecognised throw defaults to `api_error`, never
  to a skip.
- **Strictly-API counters** — `newAiCallCounters()` / `recordAiCall()` in
  `lib/haiku.ts`, spread into `agent_outputs.details` as `aiCallsAttempted`,
  `aiCallsSucceeded`, `aiCallsSkipped`, `aiFirstFailureKind`, `aiFirstError`.
  Instrumented today: **analyst, observer, narrator, campaign_hunter** — sentinel and cartographer were
  moved to rules in AI_STRATEGY Phase 1 and no longer make AI calls or emit
  these keys. Call `recordAiCall` exactly once per real API call **at the
  site that initiates it, never per processed item** (per-item counting lets
  `succeeded` exceed `attempted` when one call serves several items).
  Flight Control and
  `ai_health` read these key names back via `json_extract`; renaming one
  means updating both queries.
  **Allowlist coverage (2026-11):** analyst is off the allowlist (0
  attempts), so the live signal comes from observer, narrator and
  campaign_hunter. Flight Control's floor is `>= AI_OUTAGE_MIN_ATTEMPTS` (3)
  attempts per agent in the window: narrator (up to 5 brands/run) can trip
  `platform_ai_calls_failing`, observer alone (≤1-2 calls/day) cannot — so
  watch `ai_health` (`agents_all_failing`, `hours_since_last_call`) as well.
  See `docs/runbooks/anthropic-credit-budget.md`.
- **Do NOT use the legacy counters for outage detection.** Analyst's
  `haikuSuccesses` / `haikuFailures` are left as-is for the summary string
  operators read, but they are not an "is AI alive" test — they only
  increment after its confidence gate. (The sentinel/cartographer legacy
  counters that once read healthy through the outage are gone with their AI
  paths.)
- **`AgentResult.degraded: { reason }`** — set when the agent completed but
  every call on its required AI path failed (`isAiAllFailing()`:
  `attempted > 0 && succeeded === 0`, no floor). `executeAgent`
  then finalizes `agent_runs.status = 'partial'` (not `failed` — the
  rule-based fallback did real work) and the agent's summary `agent_outputs`
  row goes out at `severity: 'high'`. **`partial` alone is ambiguous**:
  `executeAgent` also seeds every in-flight run as `partial` (handler-dispatched
  writers via `createAgentRun` seed `running` instead), and
  held-for-approval runs finish `partial`. The distinction is `completed_at` — `NULL` = still running (or
  orphaned), set = a finished run (degraded, incomplete or awaiting approval). Never read
  `status = 'partial'` without it. Navigator's reaper (`lib/agent-runs-reaper.ts`)
  reaps orphans with `status IN ('partial','running')` past the per-agent
  ceiling (default 90 min); its candidate SELECT is pinned `INDEXED BY
  idx_agent_runs_open` (partial index over open rows, migration 0320).
- **Alert:** Flight Control raises `platform_ai_calls_failing` (severity
  `high` — NOT `critical`, which would auto-create an incident that surfaces
  on the public status page) when `budget_ledger` has been silent >2h AND an
  agent logged `>= AI_OUTAGE_MIN_ATTEMPTS` (3) attempts with 0 successes in
  that 2h window. Deploy dependency: migration 0272 — see `docs/DEPLOYMENT.md`.
  Severity stays `high`, but the alert is escalated out-of-band:
  `emitPlatformNotification` (`lib/platform-templates.ts`,
  `EMAIL_ESCALATION_TYPES`) also emails `BRIEFING_RECIPIENT` via
  `sendPlatformEscalationEmail` (`lib/briefing-email.ts`) — at most one
  delivered email per UTC day (day-scoped `group_key`; a failed or stale
  `attempted` send does not block the retry), recorded in
  `notification_deliveries` (channel `email`). The push is sticky
  (`requireInteraction: true`) because the type is in `STICKY_PUSH_TYPES`
  (`lib/push.ts`); the service worker ORs that flag with its own
  `severity === 'critical'` rule.
- **Public uptime** (`lib/platform-status.ts`): finished `partial` runs count
  as successes and in-flight rows (`completed_at IS NULL`) are excluded from
  the denominator, so a degraded-AI run does not surface on `/status`.

### Cron schedule (wrangler.toml):
```
navigator:    */5 * * * *    (every 5 min — DNS resolution, cube refresh, KV cache warming of 31 page-load requests)
                              (03:45 UTC tick only — hour + minute of `scheduledTime`,
                               `isDnsDrainableRecountTick`; off page_capture's `*/10` grid, warm phase A2
                               only; was hour-only → 03:00 until 2026-12-08, which overloaded D1 under
                               page_capture: `runDnsDrainableRecount` as a waitUntil tail —
                               the once-a-day threats-side DNS candidate count,
                               `countDnsCandidatesInThreats`, `lib/dns-drainable.ts`; best-effort KV claim
                               `dns_drainable:recount_claim` (20 min), skipped if the cached entry is < 1h
                               old or D1 is over its soft-cap; seeds the `cachedCount` key with a 26h TTL;
                               one slot/day — a failed scan retries the next day)
                              (05:45, 09:45, 17:45, 21:45 UTC ticks only — hour + minute of `scheduledTime`,
                               `isVelocityDiagTick`; :45 is an A2-only warm tick, off page_capture's `*/10`
                               grid and clear of the :07–:19 orchestrator / enricher / cartographer /
                               greynoise window; hours 5/9/17/21 are hour % 4 = 1 (no NEXUS) and not
                               cube_healer's 0/6/12/18; was hour-only → the :00 tick until 2026-12-09:
                               `runVelocityDiagRecount` as a waitUntil tail — the diagnostics `velocity`
                               block, `lib/velocity-diag.ts`: the (weaponization_flag, has_reg) GROUP BY over
                               every threats row as a RESUMABLE walk: KV state `velocity_diag:walk` (rowid
                               snapshot `hi`, cursor, merged groups, `completedAt`; written after every chunk,
                               36h TTL, restarted when > 96h old) advanced ≤ 60 s per tick
                               (`VELOCITY_DIAG_TICK_BUDGET_MS`; a scheduled handler's waitUntil tail runs
                               inside the 15-min cron wall, not the 30 s fetch limit) in 100K-rowid chunks
                               2 s apart; a chunk rejected as D1-overloaded waits 10.5 s
                               (`D1_OVERLOAD_WINDOW_WAIT_MS`) and is retried in place through `withD1Retry`
                               (≤ 2, never past the tick budget), else the tick just stops. KV allows one
                               write per key per second: no write before a tick's first chunk, and every
                               put/delete of the walk key is spaced ≥ 1.1 s. The block is stored (72h) with
                               the walk's `completedAt` as its timestamp only when the walk reaches `hi` (~2
                               ticks — 05:45 + 09:45 or 17:45 + 21:45 — at ~3.3M rowids; normally at most
                               ~16h behind the table), then the walk state is deleted; a finished walk left
                               in KV is finalized later without re-reading D1 or a fresh timestamp. A KV
                               error reading the walk skips the tick. No new walk while the block is < 6h
                               old; per-tick KV claim `velocity_diag:recount_claim` (10 min); skipped over the
                               soft-cap. The old all-or-nothing walk (200K / 500 ms at :00, beside
                               page_capture + warm A/A2, no overload retry, in-memory counts, 20-min claim
                               → re-walk from 0 at :20/:40) never stored a block: 6.78M rows read
                               05:00–06:00 on 2026-12-09, flight_control and page_capture failed overloaded.
                               Diagnostics only reads it — the in-request ~3.3M-row GROUP BY tripped the
                               overload window)
                              (D1 meter: each warm TARGET is its own row, `agent:navigator:warm_<phase>:<slug>`
                               (`navigatorWarmMeterLabel` / `navigatorWarmTargetSlug`, e.g.
                               `warm_B:threats_inflow_7d`; + `:bg` for an abandoned sequential call's late
                               reads) — per phase 2026-11-23, per target since 2026-12-03; `agent:navigator`
                               holds only the non-warm stages)
                              (warm minute grid, minute mod 30 — `navigatorWarmPhases`: :00 A+A2, :05 B,
                               :10 A+C, :15 A2, :20 A+B, :25 D, repeating; no tick runs more than one of
                               A2/B/C/D, and neither B nor C runs at :00 — 2026-12-03, after B's parallel
                               :00 burst beside A/A2/C and page_capture overloaded D1. Not full isolation:
                               Phase A (recomputes observatory 7d nodes/stats every other tick) and
                               page_capture's */10 still share :10/:20/:40/:50 with C or B; B's :35 overlaps
                               NEXUS lanes (HH:34 on hour % 4 = 0) and :05 is 2 min before :07 — B relies on
                               being sequential. Minute gates on the */5 Navigator tick, not wrangler.toml crons)
                              (independent agent; FC monitors health but does not dispatch;
                               historical agent_runs rows use agent_id='fast_tick')
                              (UTC hour 0, hour-only gate: dns-queue reaper + nrd_domains tiered
                               retention — lib/nrd-retention.ts: 30 days hot (phantom cursor
                               clamped at 30d; only a stuck lookalike matcher holds to ≤37d),
                               brand_matched rows kept; nrd_domains stores only NRDs equal to a
                               lookalike/phantom domain (a handful/day); every new NRD since
                               2026-10-05 archived to R2 NRD_ARCHIVE by feeds/nrd_hagezi.ts
                               (binding required);
                               once/day, continued on later hour-0 ticks if capped)
                              (UTC hour 0 also: free-scan retention — lib/brand-scan-retention.ts deletes
                               brand_scans rows and auto-delivered qualified_reports
                               (generated_by='auto:lead_capture') older than 90 days in batches;
                               scan_leads untouched)
                              (UTC hour 0 also: lib/contact-rate.ts purges expired contact_rate
                               counter rows — the D1 per-IP and daily-email caps for /api/contact)
                              (every tick, no hour gate: lib/dmarc-retention.ts purgeExpiredDmarcData —
                               dmarc_report_records + dmarc_reports by received_at and dmarc_source_daily
                               by report date, both 180 days; dmarc_report_seen 63 days;
                               dmarc_rate_counters windows older than 2 days; bounded batches, one
                               indexed seek per phase when nothing is due, a backlog continues on the
                               next tick; dmarc_daily_stats / dmarc_enrollment never swept; raw_xml
                               is no longer stored)
                              (every tick, bounded: lib/dmarc-source-rollup.ts runDmarcRollupCatchUp —
                               resets a processed=2 row older than 15 min (dead worker) to 0, then rolls
                               up ≤3 stored reports (processed 0 or 1, rolled_up_at NULL, >5 min old;
                               partial idx_dmarc_reports_rollup_pending) from dmarc_report_records, no
                               ipinfo; per-report try/catch; every try bumps rollup_attempts and past 5
                               the report is stamped terminal with `rollup_abandoned` in process_error;
                               skipped over the soft cap)
                              (every tick, bounded, stage 2i: lib/alert-backfill.ts drainAlertBackfillQueue —
                               claim-time alert backfills are queued in KV (`alert_backfill:pending:<brandId>`,
                               7-day TTL) by org create, assign brand, lead conversion and invite acceptance
                               (the org's first active owner/admin/analyst only), never run inline. One KV
                               list per tick when idle; otherwise ONE brand per tick, ≤
                               `ALERT_BACKFILL_DRAIN_MAX_CREATES` (40) createAlert attempts and ≤ 10 s
                               (`ALERT_BACKFILL_DRAIN_MAX_MS`, clipped to the soft cap left); skipped over the
                               soft cap. The key is removed when a run completes, the org has no owner yet
                               (invite acceptance re-queues) or after `ALERT_BACKFILL_MAX_ATTEMPTS` (200)
                               drains; otherwise its attempt counter is bumped and the next tick continues)
orchestrator: 7 * * * *     (hourly at :07 — feeds, agent dispatch, Workflows)
enricher:     8 * * * *     (hourly at :08 — own invocation so it doesn't share CPU
                             with the orchestrator's analyst inline-await. Decoupled
                             from orchestrator after PR-E because inline placement
                             was dropping ~30-50% of ticks.)
cartographer: 9 * * * *     (hourly at :09 — guaranteed maintenance run with own
                             worker budget. Maintains rule-based provider scoring + email
                             security scans + provider stats. Its only scheduled path:
                             FC scaleAgents defers to it (2026-11-09) instead of
                             starting extra instances inside the :07 tick, which were
                             killed with the tick and starved feed ingestion.
                             One 8-min run budget (`CARTOGRAPHER_RUN_BUDGET_MS`) is checked
                             before each phase and inside the Phase 0 / RDAP / Phase 3
                             loops; once spent the rest is skipped and the run returns
                             `degraded` → `partial` WITH `completed_at` (2026-11-10: 23/44
                             runs had orphaned). RDAP is capped at 20 attempts / 10
                             successes per run. Phase 2's per-provider campaign counts are
                             KV-cached 24h (`carto:provider_campaigns:<id>`) with a 150K
                             estimated-row budget on misses per run; an uncached provider
                             over budget is deferred, not scored.
                             Phase 2 / Phase 5 D1 reads retry overload errors within the run
                             budget (`cartographerD1`, overload backoff); a phase that still
                             fails is recorded in `phase_failures` and the run returns
                             `degraded` (→ `partial`), never `failed` — three overload
                             failures auto-paused it for 39h on 2026-11-27. Phase 5's KV
                             stamp is written only when every period succeeded.
                             Dedicated cron added in PR-F after 24% failure rate
                             observed at the orchestrator's :07-:12 window.)
strategist:   12 */6 * * * (every 6h at :12 — `STRATEGIST_CRON`, cron/orchestrator.ts; was :10 until
                             2026-12-09, where it shared the minute with page_capture's */10 run and
                             Navigator's :10 warm phases A + C and on 2026-12-09 12:10 lost all 20
                             count-sweep clusters to D1 overload; :12 is off the */5 and */10 grids and
                             used by no other trigger. Relocated from orchestrator in PR-Q because
                             the hour%6===0 inline-await dispatch was routinely starved
                             by analyst's 113s ahead of it. 2026-12 overload hardening:
                             every run-level D1 statement goes through `withOverloadRetry`
                             (lib/d1-retry.ts, shared with cartographerD1; head reads bounded
                             by RUN_BUDGET_MS 210 s, tail by TAIL_DEADLINE_MS 270 s from run
                             start). The every-campaign count sweep (brand_count, provider_count
                             AND threat_count in one subquery) advances ONLY on the 06:12 and
                             18:12 runs (hour-only gate, `isFullCountRefreshHour` — never a NEXUS
                             hour%4===0 hour) unless a sweep completed < 20h ago: ONE rolling KV
                             cursor `strategist:campaign_counts_sweep` (JSON: cursor, sweep start,
                             lastCompletedAt, failure streak; not day-keyed — it wraps at the end),
                             keyset by campaigns.id in chunks of ≤ 20K linked threats (by
                             threat_count, which the sweep itself keeps current) and ≤ 90 ids,
                             1.5 s apart. A chunk failing 3 consecutive attempts is skipped and
                             reported (high diagnostic). A deadline stop is expected and does NOT
                             degrade; a failing chunk → degraded `campaign_counts_incomplete`,
                             counts > 36h old → `campaign_counts_stale` (partial WITH
                             completed_at). Dormant sweep, rename reads and touched refresh absorb
                             transient errors only. Was the 00:10 run's single
                             unbounded correlated UPDATE: failed 8/13 midnights, 96–853 s.)
sparrow:      11 */6 * * * (every 6h at :11 — same rationale as strategist)
cube-healer:  47 */6 * * *  (every 6 hours at :47 — moved from :12 on 2026-11-29 to de-stack it from
                             NEXUS (:07+, hour%4) / strategist (then :10, :12 since 2026-12-09) / sparrow :11; 2-day hot heal; the
                             00:47 UTC run is a 14-day cold heal, hour-0 gate in `pickHealScope`)
app_store:    13 */6 * * * (every 6h at :13 — dedicated cron PR-Q)
dark_web:     14 */6 * * * (every 6h at :14 — dedicated cron PR-Q)
social:       15 */6 * * * (every 6h at :15 — dispatches social_discovery + social_monitor
                             paired, discovery-first — dedicated cron PR-Q)
brand_scores: 16 0 * * *   (daily at 00:16 UTC — computeBrandScoresBatch over the
                             monitored + customer tier brands only
                             (`MONITORED_BRAND_PREDICATE_SQL`, ~1,867; deleted/merged
                             excluded; customer first, then by last snapshot day —
                             `MAX(brand_score_snapshots.snapshot_day)`, PK seek, never
                             snapshotted first — then id; NOT `brand_health_updated_at`,
                             which the analyst / scanners stamp without a snapshot); the
                             cron skips brands already snapshotted today, the manual
                             route does not; writes one brand_score_snapshots row per
                             brand. Tracked-tier brands are scored only by the
                             per-brand recompute callers. Concurrency 4
                             (`BRAND_SCORES_CONCURRENCY`), 10-min budget for starting a
                             wave, pause or retry (`BRAND_SCORES_BUDGET_MS`). A wave
                             with any D1 overload rejection pauses the WHOLE batch once
                             (`BRAND_SCORES_OVERLOAD_PAUSE_MS` 10.5 s, past D1's 10 s
                             window), then retries only its overloaded brands (≤ 2
                             retries each; one more pause before the next wave if they
                             ran out); a pause that would end past the budget is not
                             started — the batch stops `budget_hit`. Other errors are
                             counted once, never retried. 2026-12-01: the old
                             whole-catalog scope (~140K brands, concurrency 20, 12 min)
                             sent ~182K queries per run, drew 3,660 of the day's 4,380
                             core overload rejections, failed the 00:10 strategist run
                             and still left 718 monitored brands unscored.
                             Handler-dispatched writer (`handlers/brandScores.ts`
                             `runBrandScores`, also used by `POST
                             /api/admin/brand-scores/recompute-all` as trigger
                             'manual', recorded only in the event payload): `agent_runs`
                             agent_id 'brand_scores' (success;
                             `partial` with completed_at when the budget ran out or a
                             brand failed; `failed` only if the batch threw;
                             records_processed = brands scored; heartbeat every 25
                             waves; finalize in a `finally`, 3 s / 6 s / 12 s backoff)
                             + telemetry `agent_events` `brand_scores_computed`
                             (target_agent NULL, payload = summary incl. `overloads`).
                             The BIMI logo refresh in the same branch is unchanged.
                             Was gated on `hour === 0` inside the orchestrator but
                             starved by analyst inline-await, so brand_score_snapshots
                             sat at 0 rows. Dedicated cron PR-T — same pattern as PR-E/F/Q.)
daily_briefing: 43 13 * * * (once daily at 13:43 UTC — moved from 13:13 on 2026-12-06: it ran into
                             the :07 tick's tail and tripped D1's overload window, so ~20 sections fell
                             back every day 11-30..12-05 — generates the 12-section
                             Platform Operations Briefing (`fetchComprehensiveBriefing`
                             + `sendBriefingEmail`, pure SQL, no AI call) and writes
                             `threat_briefings`. Was previously gated at hour===13 inside
                             the hourly orchestrator tick, but the ~40 parallel queries
                             exhausted the tick's budget before the INSERT could land —
                             zero `cron:daily` rows for days. Dedicated cron gives it a
                             fresh budget; hour===13 inside the orchestrator now only runs
                             the lighter notification_narrator digest. Since 2026-11 its
                             ~30 section reads run one at a time (`runSequential`, each
                             with its own fallback) instead of one Promise.all burst, and
                             the threat total reads the shared `count.threats.total`
                             counter (can lag ≤6h) instead of a full COUNT(*). Since
                             2026-11-10 (after the 11-09 run lost its INSERT and every
                             finalize to a D1 overload window it caused itself with
                             4.67M rows read): every D1 read (sections, the
                             `count.threats.total` counter, the 9 marketing reads — run
                             one at a time here, unlike the admin route) is time-boxed
                             (20 s) under a 180 s read budget and falls back per section,
                             and the FIRST read timeout ends the read phase (the abandoned
                             statement still runs; more reads would queue behind it); the
                             all-time enrichment SUM walks threats in 100K hidden-rowid
                             chunks 750 ms apart (2026-12-06, was 200K / 300 ms); a read or
                             chunk rejected as D1-overloaded waits 10.5 s and retries (≤ 2
                             per read, no wait ending past the read budget; a chunk resumes
                             in place) — Nov 30–Dec 5 the walk + the :07 tick's tail tripped
                             the window and every core read after it failed fast (23
                             fallback sections/day); other errors still fail the section at
                             once; typosquat/certstream
                             totals read `threat_cube_status` (≤6% of the old reads; may
                             lag or slightly overcount the table). Writes: each attempt
                             15 s-capped, retried only on transient D1 errors or our own
                             timeout (`withD1Retry` `delaysMs` 1/3/6/12 s), no retry
                             starting after a 600 s run budget. The INSERT is
                             retry-safe (`generation_id` stamp + NOT EXISTS) — it does NOT
                             dedupe separate runs (the cron dedup SELECT does that). If
                             the INSERT never lands the email is still sent. Resend:
                             fetch aborts at 25 s, 30 s outer ceiling. Finalize in a
                             `finally`, 4 attempts × 15 s cap, 2/5/12 s backoff. The run
                             is `partial` (`completed_at` set, error_message lists the
                             fallback sections, then the first one's error text; the
                             `briefing_generated` payload carries `section_errors`, each
                             ≤160 chars)
                             when a section fell back (other than a missing table), the
                             row was not stored, or the email was not sent; `failed` only
                             if generation itself threw. Simulated worst case ≈ 8 min.
                             Knobs: `BRIEFING_TIMING`. Handler:
                             `handlers/briefing.ts` `generateAndEmailBriefing`, wrapped by
                             `withBriefingRun` — writes `agent_runs` (agent_id
                             'daily_briefing') + a telemetry `agent_events` row
                             (`briefing_generated`, target_agent=NULL). Handler-dispatched,
                             not a registered AgentModule.)
auto-seeder:  (no dedicated cron — gated inside the hourly orchestrator
               on Sundays at hour===5, runs at 05:07 UTC. CF rejects
               the 5-field cron `23 5 * * 0` with code 10100, so this
               is dispatched from the existing hourly cron path.)
greynoise:    19 */4 * * * (every 4h at :19 — dedicated enrichment-feed cron.
                             Was inline in runAllEnrichmentFeeds; its 8×30s
                             sequential sleeps blew the orchestrator worker's
                             wall-clock budget → worker killed → pull reaped
                             silently → breaker never advanced → feed sat
                             overdue 11h+ while still enabled. Own invocation
                             = fresh budget. Skipped inline via
                             DEDICATED_ENRICHMENT_FEEDS. Cadence matches the
                             45/day community cap (8/run × 6 = 48).)
seclookup:    21 * * * *   (hourly at :21 — dedicated enrichment-feed cron,
                             same rationale as greynoise; 100×1s sequential
                             lookups were the worst starvation victim. Hourly
                             cadence drains its enrichment backlog. Both feeds
                             also carry a per-run wall-clock budget guard so a
                             single run can't approach the 15-min reap window.)
executive_monitor: 26 */6 * * * (every 6h at :26 — EXEC_IMPERSONATION Stage 4
                             dedicated cron, own Worker budget — same S0.1/PR-Q
                             pattern as ct_monitor/lookalike_scanner/trademark_monitor.
                             `handleScheduled` (cron/orchestrator.ts) early-returns on
                             an exact `event.cron === '26 */6 * * *'` match — ABOVE the
                             hourly-mesh guard — and calls `executeAgent` on the
                             `executive_monitor` AgentModule, so it writes `agent_runs`
                             + `agent_events` like every other dispatch. Manual/fallback
                             trigger: `POST /api/internal/agents/executive_monitor/run`.)
page_capture: */10 * * * *  (every 10 min — phishing page evidence capture, spec
                             docs/PHISH_PAGE_CAPTURE_SPEC_2026-10.md. Own Worker budget
                             (Browser Rendering wall time never competes with the hourly
                             mesh). `handleScheduled` early-returns on an exact
                             `event.cron === '*/10 * * * *'` match — ABOVE the hourly-mesh
                             guard, same as executive_monitor; `*/5` (navigator) and `*/10`
                             fire as separate events at :00/:10/…, so neither double-runs.
                             Calls `executeAgent` on the `page_capture` AgentModule
                             (`agent_runs` + telemetry `agent_events` `pages_captured`).
                             Batch of 8 captures/tick (`CAPTURE_BATCH`, ~1,150/day); each claim reserves up to
                             3 of the 8 slots for queued re-captures, oldest first (`RECAPTURE_RESERVED_SLOTS`,
                             one atomic `CLAIM_SQL`; manual first; unused slots go either way). Hour-only gate (UTC
                             hour 0) runs the daily 180-day expiry sweep, deduped by a KV
                             day stamp (`page_capture:sweep:<date>`) — no minute gate. No AI.
                             Needs R2 `PHISH_CAPTURES` + `[browser]` `BROWSER` (prod only;
                             absent → clean no-op). Manual/fallback trigger:
                             `POST /api/internal/agents/page_capture/run`.
                             After each stored capture it matches the vendored IOK phishing-kit
                             rules (`lib/iok-engine.ts`, `src/data/iok/`) against the stored
                             evidence, no new fetching: context only, staff-only, never alerts
                             or triage; credit "Rules: IOK by phish.report (ODbL)" wherever
                             shown; a regex runs only if listed in `lib/iok-regex-allowlist.ts`.
                             Site Script Watch (`site_script_watch`, lib/site-script-scan.ts) rides the
                             same `*/10` invocation AFTER page_capture, with an absolute deadline
                             (scheduledTime + the tick's 7-min window) and only while ≥ 50 s of it is
                             left, else skipped (no run row): ≤ 1 due customer brand per run (trusted
                             canonical, not shared hosting; due = no scan in 6 h, or 1 h after a failed
                             scan), renders its home page through the page-capture browser plumbing + SSRF
                             guard (DOM read at ~3 s and ~10 s), writes the four site_* tables. A browser
                             that won't open claims nothing (run `partial`, brand stays due). Stored URLs
                             keep query param names, not values. Same hour-0 retention + KV stamp
                             (`site_script_watch:sweep:<date>`), no minute gate, no AI. Manual (awaited
                             in-request): `POST /api/internal/agents/site_script_watch/run`.)
daily_snapshots: 28 0,12 * * * (00:28 + 12:28 UTC — writes `daily_snapshots` brand +
                             provider rows; Flight Control's provider-escalation watcher
                             compares `hosting_providers.active_threat_count` to YESTERDAY's
                             provider snapshot. Was an `hour === 0 || no row today` block at
                             the tail of the orchestrator tick: starved like PR-E/F/Q/T, and
                             its any-row check could not see a missing TYPE — prod lacked
                             provider snapshots on 11 of ~23 days (2026-10-12: 10,137 brand
                             rows / 0 provider). Per-type and resumable: each type is written in
                             keyset chunks (cron: 250 entities, `DAILY_SNAPSHOTS_CHUNK_SIZE`,
                             500 ms apart; manual endpoint: 1000, `SNAPSHOT_CHUNK_SIZE`,
                             `lib/snapshots.ts`); chunk statements retry D1 overload errors
                             past the 10 s window, and finalize + the event write back off
                             3 s / 6 s / 12 s (2026-11-08..10 every run's writes after the
                             heavy chunks were rejected as overloaded and the row stayed
                             'running'), resuming after MAX(entity_id) for that
                             date+type, so a complete type is skipped and a partial one
                             continues. An 8-min budget (`DAILY_SNAPSHOTS_BUDGET_MS`) ends a
                             type `incomplete`; the run then finishes `partial` with
                             `completed_at` set and the 12:28 pass resumes it. 00:28 does the
                             work and 12:28 is the repair/resume pass. `handleScheduled` early-returns on
                             an exact `event.cron` match above the hourly-mesh guard; no
                             minute/hour gates. Handler: `handlers/dailySnapshots.ts`
                             `runDailySnapshotsCron` — handler-dispatched writer like
                             daily_briefing: `agent_runs` (agent_id 'daily_snapshots';
                             success / partial when one type failed or is incomplete / failed;
                             per-chunk `records_processed` heartbeat; finalized in try/finally
                             via `finalizeAgentRun`, `db/agent-runs.ts`, with retries — also
                             used by daily_briefing's `withBriefingRun`) + telemetry
                             `agent_events` (`snapshots_generated`, target_agent=NULL). The
                             provider-counter recount it used to run was dropped —
                             `lib/provider-counts.ts` (enrichment Stage 5, every 4h) owns
                             those columns. Manual force-regenerate: `POST /api/snapshots/generate`.)
nrd_hagezi:   29 */2 * * *  (every 2h at :29 — dedicated ingest-feed cron, owner decision
                             2026-11-10. Its daily diff (~51 MB list vs ~17 MB R2 snapshot,
                             ~23 large D1 batches) was reaped mid-run 5× on 2026-11-09 inside
                             the hourly `7 * * * *` pool. runAllFeeds skips it
                             (DEDICATED_INGEST_FEEDS, lib/feedRunner.ts); handleScheduled
                             early-returns on exact `event.cron === '29 */2 * * *'` ABOVE the
                             hourly-mesh guard → dispatchDedicatedIngestFeed (enabled + breaker
                             + its 420s per-pull timeout, normal runFeed bookkeeping; no
                             interval check — the cron is the schedule). No minute/hour gates.
                             Per-run 45s processing budget with resume_after rotation, see
                             feeds/nrd_hagezi.ts.)
observer:     41 0 * * *    (daily at 00:41 UTC — the scheduled Observer briefing, owner decision
                             2026-11-10. Was `hour === 0` inline-awaited at the TAIL of the :07
                             tick; on 2026-11-10 that tick died before reaching it and no observer
                             run was written. Own invocation, same once-a-day run, same AI call
                             (one daily Haiku narrative + the Sunday weekly report, gate
                             `hour < 7` still holds). :41 is off the */5 and */10 grids, used by
                             no other trigger, and after the 00:07-00:36 heavy window (mesh,
                             brand_scores, daily_snapshots + budget, nrd_hagezi); the
                             cube_healer cold heal follows it at 00:47 (moved from 00:12,
                             2026-11-29). `handleScheduled` early-returns on exact
                             `event.cron === OBSERVER_CRON` above the mesh guard →
                             `executeAgent` (agent_runs + agent_events). No minute/hour gates.
                             FC stall recovery is its catch-up path: every non-event run (cron, FC
                             catch-up or manual trigger, never a pivot_detected run;
                             a degraded run too) stamps KV
                             `observer:last_scheduled_success_at` when its briefing is built
                             (`lib/observer-schedule-marker.ts`), and FC measures Observer's stall
                             age from that marker (`AgentHealth.stall_reference_at`), not from the
                             newest agent_runs row — so a pivot run cannot mask a failed or missing
                             00:41 briefing. Stalled once the marker is > 25h old
                             (stallThresholdMinutes 1500) → one catch-up per tick, 2h→24h backoff
                             that only a newer scheduled success resets. No marker (first deploy) →
                             newest row, as before. The hour-6 "Observer
                             briefing" job is a different job — Tranco import + Seed Strategist —
                             and stays on the hourly tick.)
```

### Agent dispatch (inside orchestrator hourly tick):
All agents below are dispatched from `runThreatFeedScan()` inside the orchestrator.
Time gates use `event.scheduledTime` hour-only — **no minute gates** (see cron-audit rule below).

```
Always (every tick):  Flight Control, Incident recovery sweep, CertStream health, agent_events consumer
                      (Enricher moved to its own `8 * * * *` cron — see schedule above)
                      (Cartographer's baseline maintenance moved to its own `9 * * * *` cron in PR-F.
                       FC scaleAgents defers cartographer to that cron instead of starting it here.)
                      (CT monitor, lookalike check, and trademark scan moved OFF this hourly
                       tick to dedicated crons `18 * * * *` / `22 * * * *` / `23 * * * *` in
                       S0.1 — see schedule above. Each now runs via `executeAgent` so it
                       writes `agent_runs`; no more inline tail dispatch / bare `runJob`.)
Always (every tick):  Feed ingestion (except nrd_hagezi, own cron), brand match, email security, Analyst
                      (The former hourly Haiku "AI attribution" batch step is gone — removed in
                       AI_STRATEGY Phase 1 #27; rule-based brand match is the only attribution here.)
Sentinel:             after feed ingestion if totalNew > 0 (inline await)
Cartographer:         NOT dispatched on this hourly tick — dedicated `9 * * * *` cron only
                       (FC scaleAgents defers to it, 2026-11-09)
Analyst:              every tick (ctx.waitUntil)
NEXUS:                hour % 4 === 0 (dispatched as Workflow)
Attributor:           hour % 4 === 1 (executeAgent — one tick after NEXUS's hour % 4 === 0
                       cluster writes, giving new clusters a settling window.
                       No AI since Phase 1: stamps attribution_attempted_at on pending
                       clusters + OTX actor inheritance only, never names an actor from
                       free text; orchestrator.ts:1243)
News Watcher:         hour % 6 === 2 (executeAgent — jittered off NEXUS (%4===0) /
                       Attributor (%4===1) / Sparrow+Strategist (%6===0) so Haiku load
                       doesn't stack on one tick; orchestrator.ts:1264)
Strategist:           NOT dispatched on this hourly tick — relocated to dedicated
                       `12 */6 * * *` cron (`STRATEGIST_CRON`; `10 */6 * * *` from PR-Q
                       until 2026-12-09, see schedule above); the
                       hour % 6 === 0 inline-await gate no longer exists in
                       runThreatFeedScan (orchestrator.ts:346)
Sparrow:              NOT dispatched on this hourly tick — relocated to dedicated
                       `11 */6 * * *` cron in PR-Q (see schedule above), same
                       rationale as Strategist (orchestrator.ts:358)
Observer:             NOT dispatched on this hourly tick — moved to dedicated
                       `41 0 * * *` cron on 2026-11-10 (see schedule above).
                       pivot_detected runs still come from processAgentEvents.
Pathfinder:           NOT dispatched on this hourly tick — demoted to manual
                       trigger 2026-04-29 (orchestrator.ts:1303; prior daily
                       hour === 3 dispatch produced 1 run/24h, 0 records/7d).
                       Call `POST /api/agents/pathfinder/trigger`; the weekly
                       KV throttle on Phase 1 lead creation still lives inside
                       the handler regardless of trigger path.
GeoIP Refresh:        Sunday hour === 2 (ctx.waitUntil, polls MaxMind sha256 — no-op when current; FC supervises stuck workflows hourly per §15)
Observer briefing:    hour === 6 (inline await — Tranco import + Seed Strategist; despite the
                       name it does NOT run the observer agent)
Narrator:             hour === 6 (executeAgent, after Observer briefing)
Notification digest:  hour === 13 (executeAgent, agent 'notification_narrator' — per-user digest
                       envelopes; the daily platform-ops briefing itself moved OFF this hourly
                       gate to its own dedicated `43 13 * * *` cron, see schedule above, because
                       fetchComprehensiveBriefing's ~40 parallel queries exhausted the tick budget)
Social discovery:     NOT dispatched on this hourly tick — relocated (paired with
                       Social monitor) to dedicated `15 */6 * * *` cron in PR-Q
                       (see schedule above); the hour % 6 === 0 handleScheduled
                       gate no longer exists (orchestrator.ts:388)
Social monitor:       NOT dispatched on this hourly tick — see Social discovery above
Daily snapshots:      NOT dispatched on this hourly tick — moved to dedicated
                       `28 0,12 * * *` cron (see schedule above); the
                       `hour === 0 || no row today` tail block is gone
```

**Parity-checker:** Removed in Wave 6. No longer runs anywhere. Do not reference.

### Cron-audit rule (MANDATORY):
When changing cron schedules in `wrangler.toml`, you MUST audit every time gate
in the affected handler for minute-based assumptions. The cron fires at ONE
specific minute — any `minute === X` check that doesn't match that minute is
dead code. This rule exists because Wave 1A shifted the orchestrator from `:00`
to `:07` without updating minute gates, silently killing the entire agent mesh
for 22 hours. All orchestrator gates now use hour-only checks. If sub-hourly
scheduling is needed, use Navigator (`*/5`) or add a dedicated cron trigger.

**Duplicate deliveries (2026-11-29).** Cloudflare occasionally delivers the
same cron twice within milliseconds (seen 4× on 2026-11-27/28 for `7 * * * *`;
the doubled mesh overloaded D1). Every scheduled invocation therefore first
claims (`event.cron`, `event.scheduledTime`) in `cron_tick_claims`
(`lib/cron-tick-claim.ts`, migration 0339) with one
`INSERT … ON CONFLICT DO NOTHING`; a delivery whose insert changes 0 rows logs
`orchestrator_duplicate_tick_skipped` and returns. The claim fails open (any
error or a slow write → the tick runs) and is never retried (a lost response
would read as a duplicate). Rows older than 7 days are purged after each
`7 * * * *` claim. A new cron path needs no extra wiring — the claim sits at
the top of `runScheduled`, before every branch.

### Execution patterns:
- **Workflow dispatch:** NEXUS runs as a Cloudflare Workflow (`NEXUS_RUN`), dispatched from the orchestrator cron at `hour % 4 === 0` via `dispatchWorkflow()` in `lib/workflow-dispatch.ts` (KV cooldown on platform errors, FC supervisor watches the last-dispatch stamp). The agent module (`agents/nexus.ts`) stays available as the manual trigger fallback at `/api/internal/agents/nexus/run`. Cartographer runs as the agent module from its dedicated `9 * * * *` cron; FC `scaleAgents` no longer starts it inside the `:07` tick (2026-11-09 — it logs `scaling_deferred`). The workflow path exists but is manual / enrichment-only — see `docs/runbooks/workflow-dispatch.md`. Both NEXUS paths finish with a connected-components post-pass (`lib/cluster-components.ts`, S2.4/D5a) that groups the six lanes' per-key `infrastructure_clusters` rows into `component_id`s via specific-evidence bridges only — additive, doesn't touch `threats.cluster_id` or attribution. The six threats-table lanes are ONE implementation in `lib/nexus-threat-lanes.ts`, called by both paths, with parity pinned by `test/nexus-lane-parity.test.ts`. Never re-inline lane SQL into either file.
  - **NEXUS D1 overload pacing (2026-12-02).** A cron-dispatched `NEXUS_RUN` instance (created at UTC hour % 4 === 0 before HH:34) first `step.sleepUntil`s HH:34 (`NEXUS_CRON_START_MINUTE`, from `event.timestamp`), off the :07–:23 burst; normally done ~:38, but under sustained overload it can overlap the 00:41 observer / :47 cube_healer on 00/12. The on-demand `POST /api/internal/agents/nexus/workflow` passes `params.immediate: true` by default and starts at once (`?immediate=0` = deferral). FC is unaffected (dispatch stamp + `workflow_dispatched` row at create time; 360-min stall clock; 12 h silence alert) — `batch_complete` lands ~30 min after `workflow_dispatched`. A 12 s `step.sleep` (`NEXUS_PACE`) follows each lane, the retire pass and component grouping; lane / tail steps retry at 15 s then 30 s (`NEXUS_STEP_CONFIG`). Lane writes (both paths, `applyLaneWrites`) go in `db.batch()` groups of ≤ 24 statements and ≤ 8 stamps (`[upsert, ...stamps]` per row, never split; a row with more stamps gets its own batch) under `withD1Retry` with the overload backoff (3/6/12 s, 4-min retry budget per lane); a batch that still fails replays row by row. `writeErrors` counts only writes lost after retries; `batch_complete` carries per-lane `write_errors` / `write_retries` (+ `_total`), at `warning` severity when any write was lost.
  - **Cluster-quality rules (2026-10-14):**
    - `lib/shared-infra-asns.ts` holds two disjoint lists. `MULTI_TENANT_ASNS` (27) are networks where one IP serves many tenants (CDN, site builders, parking, free hosts, Google's front-end AS15169 and Amazon's primary AS16509, which carries CloudFront/S3-website/Amplify). `SINGLE_TENANT_IAAS_ASNS` (14) are hyperscalers and VPS providers, where an IP is one customer (EC2 AS14618/AS8987; Google Cloud AS396982, whose LB IPs are per customer project). `SHARED_INFRA_ASNS` is their union (41). The ASN and /24 lanes skip the union. The per-IP lane skips only multi-tenant ASNs. The same file holds the only ASN normaliser (`asnKey` + SQL twin `asnKeySql`), shared with the Observatory operations-geo classifier. Don't add a second one.
    - The ASN lane groups only active threats and skips the IP-reputation types `scanning` and `malicious_ip`, as well as empty types. It does not emit a group that spans more than 150 brands. It normalises ASN strings to `AS<digits>` and caps confidence at 40. Confidence rises with campaign overlap (the main lift), volume and low brand fan-out, never with brand breadth or country.
    - The ASN lane reads `idx_threats_asn_lane` as one range seek per gap between the sorted `SHARED_INFRA_ASNS` keys (`ASN_LANE_KEY_RANGES` / `ASN_LANE_RANGE_SQL`, 42 statements) and merges the per-range top 100 (`mergeAsnLaneRanges`: threats DESC, ties by asn then threat_type — the statement's own ORDER BY, so every LIMIT cut is deterministic), so the shared-infra ASNs' entries are never read (2026-11-23; the single walk read ~1.22M rows per run). On the first `INDEXED BY` hint error the ranges are abandoned and the single statement runs once unhinted (`readAsnLaneRows`), never 42 unhinted walks. `ASN_LANE_SQL` stays the single-statement reference for the parity tests. A change to the shared lists changes the ranges automatically.
    - The per-IP lane excludes hub IPs (more than 150 brands), threats on multi-tenant ASNs, and bogon IPs in reserved / private ranges (`NOT_BOGON_IP_SQL`, tested on `trim(ip_address)` so it agrees with the retire pass). It ranks by threat volume. The /24 lane also excludes bogons.
    - Names describe the evidence: `AS4837 · malware distribution`, not `CA AS13335 …`.
    - `country_counts` (migration 0302) holds per-country counts for the top 20 countries.
    - Rows that are not operations carry `infrastructure_clusters.retired_reason` (migration 0303; NULL = live): `superseded` (legacy random-UUID duplicates, set by 0303, plus `cluster_asn_*` rows keyed on a malformed ASN) or `shared_infra`. **Retirement never touches `status`** — prod's CHECK allows only `active`/`dormant`/`disrupted` (see §8), so a retired row keeps its status and a bare `status = 'active'` filter INCLUDES ~70K retired rows. The NEXUS retire pass mirrors each lane's filter for ASN, per-IP and subnet rows and sets `retired_reason`; a per-IP / subnet upsert clears `shared_infra` when the row qualifies again and keeps `superseded`; the ASN lane's upsert clears `retired_reason` unconditionally (it only writes canonical `cluster_asn_*` ids, which no legacy UUID row can collide with, and rewrites the asns / attack_types that got the row superseded, so the retire pass that follows leaves it alone). The attribute / dismiss-by-id admin routes return 409 for a retired cluster. Every reader excludes retired rows through `notRetiredClusterSql()` (`retired_reason IS NULL`, `lib/cluster-status.ts`), status filter or not (`test/cluster-retirement.test.ts` audits this statically). A top-N read ordered by `threat_count` uses `liveClusterStatusSql()` (positive status list — `LIVE_CLUSTER_STATUSES`, which includes `disrupted`: a taken-down operation is still an operation — AND `retired_reason IS NULL`) with `ORDER BY +threat_count`, which seeks the partial live-rows index `idx_clusters_live_status_threat_count` (0306); the Attribution Backlog pins it with `INDEXED BY`. Both indexes that mention `retired_reason` (0304 `idx_clusters_actor_live` (actor_id, retired_reason), 0306) are partial `WHERE retired_reason IS NULL`, so any plan the planner picks reads live rows only; a bound `?status=` filter is written `+ic.status` so it can't fall back to `idx_clusters_status`. On a read whose plan is pinned to another access path, pass `{ unindexed: true }` (unary `+retired_reason`). Operations-geo does this for both statuses, and its `include_shared` never returns retired rows. Migration 0136's `CREATE TABLE IF NOT EXISTS` (a no-op in prod) reproduces every prod column no later migration adds (incl. `last_updated`, `nexus_brief`; there is no `created_at` — use `first_detected`), so a fresh migration run has exactly prod's column set (`test/infrastructure-clusters-prod-schema.test.ts`); never add those columns with `ADD COLUMN` — it fails in prod as a duplicate.
    - Threats still pointing at retired ids move via `POST /api/internal/nexus/cluster-retirement`. It is a bounded batch and runs as a dry run unless `dry_run=0` is passed. Each moved threat is first recorded in `cluster_repoint_log` (migration 0305), so a re-point can be undone per `run_at`, newest first (the POST result and the `audit_log` row both carry `run_at`). Each applied call writes one `audit_log` row.
- **ctx.waitUntil:** Analyst runs in parallel without blocking the cron mesh (Strategist and
  Sparrow no longer share this mesh — both moved to dedicated `*/6` crons, see Agent
  dispatch table above)
- **Inline await:** Observer no longer runs on this mesh (dedicated `41 0 * * *` cron). Pathfinder is
  no longer dispatched from this mesh — demoted to manual trigger, see Agent dispatch table above.

### Feed circuit breaker (`lib/feedRunner.ts:computeFeedRetryAt`)

Each feed has a per-feed circuit breaker via `feed_status.next_retry_at`.
On failure, the column is stamped with an exponential-backoff timestamp
(+ ±25% jitter) so the next `runAllFeeds` tick skips the feed until
the window expires. On any successful pull, the column is cleared
(half-open → closed transition). Cleared independently of the auto-pause
threshold below, which still owns hard pauses after N consecutive failures.

**Worker-killed pulls also advance the breaker.** When a pull row is
reaped (worker terminated mid-run → `runFeed`'s catch never executes),
`lib/feed-pull-reaper.ts` now calls `feedRunner.applyReapPenalty` for
each reaped feed: it increments `consecutive_failures`, stamps the same
exponential-backoff `next_retry_at`, and auto-pauses at threshold. Before
this, reaped pulls left the breaker blind, so a feed whose pulls were
always killed (e.g. greynoise/seclookup starved in the inline enrichment
chain) death-looped silently — enabled, "due" every tick, dying every
time, never backing off, never auto-pausing, never alerting. Heavy
enrichment feeds were additionally moved to dedicated crons (greynoise
`19 */4`, seclookup `21`) so they get a fresh per-invocation budget; both
also carry a per-run wall-clock budget guard.

**Hung pulls time out (2026-11-09).** All three hourly feed loops cap every pull via `runFeedWithTimeout` (`lib/feedRunner.ts`): `FEED_RUN_TIMEOUT_MS` = 120 s, with per-feed overrides in `FEED_RUN_TIMEOUT_OVERRIDES_MS` sized from 14 days of successful pull durations (ingest: `taxii_otx` 600 s, `sslbl` 480 s, `typosquat_scanner` 270 s, `c2_intel_feeds` 240 s, `ct_logs` / `otx_alienvault` 180 s; enrichment: `surbl` 300 s, `virustotal` 270 s, `google_safe_browsing` 150 s; social feeds stay on the default — 14-day max github 69 s). On timeout the pull is abandoned (it keeps running in the background; feed modules take no abort signal), its `feed_pull_history` row is finalized `failed` with `timed out after Ns — pull abandoned` by an upsert guarded on the row still being `partial`, and `penalizeFeedFailure` applies the same breaker penalty as a thrown failure (creating the `feed_status` row first if the feed never succeeded, as `applyReapPenalty` does, and sending the usual "Feed degraded" notification for that first failure). Each loop also has a hard budget: the ingest pool (`runAllFeeds`) 10 min (`FEED_POOL_BUDGET_MS`, longest-timeout feeds first); the sequential enrichment loop (`runAllEnrichmentFeeds`, after the pool in the same `:07` invocation) 6 min (`ENRICHMENT_LOOP_BUDGET_MS`); the sequential social loop (`runAllSocialFeeds`, after enrichment) 3 min (`SOCIAL_LOOP_BUDGET_MS`); enrichment and social never run past `scheduledTime + 12 min` (`ENRICHMENT_TICK_DEADLINE_MS`, passed by the orchestrator via `enrichmentDeadlineForTick`) — so with the 15-min invocation wall a slow ingest defers enrichment and social, not the rest of the tick. In all three, a timeout is clipped to the budget left and a feed is not started with < 30 s left (`feedsDeferred`; stays due), so every loop always returns and Sentinel and the rest of the tick always get a chance to run. A shortfall of ≤ 5 s (`FEED_TIMEOUT_CLIP_TOLERANCE_MS`) is not a clip (keeps `taxii_otx`, whose override equals the pool budget, unclipped on an advancing clock). A clipped timeout finalizes the row but does NOT penalize, unless its allowance was meaningful (≥ `hangEvidenceMinMs` = min(the feed's own timeout, 120 s)) AND the feed's previous pull also timed out with such an allowance (read back from its `timed out after Ns` error text). An override feed (own timeout > 125 s) clipped on every tick that hangs every time therefore still backs off and auto-pauses (a default-cap feed's clipped allowance is always below the 120 s floor, so only its unclipped timeouts penalize), while a short squeeze (e.g. `surbl` left ~60 s by the tick deadline after a slow ingest) never penalizes, however often it repeats. The orchestrator logs `feedsTimedOut` / `feedsDeferred` for all three loops. `runFeed`'s finalizes are guarded (`status <> 'failed'` on success, `status = 'partial'` on failure): a late outcome of an abandoned or reaped pull never overwrites the row, resets `feed_status`, or penalizes twice. The dedicated-cron enrichment feeds (greynoise, seclookup, pulsedive — `DEDICATED_ENRICHMENT_FEEDS`) skip this loop and keep their own per-run budget guards.

**Disabled feeds (2026-11-14, migration 0326).** `spamhaus_dbl` and `dshield` are `enabled = 0` with a `manual:` `paused_reason`; Flight Control reports the enrichment backlog of any `manual:`-disabled feed as 0 and skips its stall tracking (`loadManuallyDisabledFeeds`, `agents/flightControl.ts`), while auto-paused feeds are still measured. `surbl` is also `enabled = 0` (`manual:blind_resolver …`, migration 0326): Cloudflare's public resolver answers it SERVFAIL, so it was retired instead of being left to fail and auto-pause. DNSBL feeds (SURBL, DBL) never read a refused or failed lookup as clean: errors are classed run-level refusal / transient per-row / per-row, names are validated, the run self-tests on the list's test point and fails the pull when blind, and transient names get 6h KV retry markers (`lib/dnsbl-doh.ts`). Rows stamped clean before the fix are not rewritten, so API readers surface `surbl_listed` / `dbl_listed` as listed or null, never false/0 (`lib/dnsbl-verdict.ts`). Email-security scoring is versioned (`EMAIL_SCORE_RUBRIC_VERSION`, `email-security.ts`; stored as `email_security_scans.score_rubric_version`): grade-change alerts and Cartographer's notification skip a scan whose previous scan was graded under another/NULL version, so any change to the scoring MUST bump the constant. See `docs/THREAT_FEEDS.md`. `POST /api/feeds/:id/unpause` and `PATCH /api/feeds/:id` refuse to re-enable a `manual:`-paused feed without `?force=1` (disabling keeps an existing `manual:<reason>`) and write `audit_log` for every enable/disable and refusal (`feed_unpause` / `feed_unpause_refused` / `feed_update_enable` / `feed_update_disable` / `feed_update_refused`) — on 2026-11-29 an unaudited unpause re-enabled `spamhaus_dbl` on the live telemetry store and the auto-recovery loop kept it running (re-paused by `migrations-telemetry/0003`). `urlscanio` was deleted 2026-12-01 (migrations 0341 + telemetry 0004, `manual:removed`) and restored 2026-12-10 with a verdict-free query — public-submitter tags `task.tags:(phishing OR malicious) AND date:>now-3h`, never a plan-restricted `verdicts.*` field; rows at medium / confidence 60; a 401/403 on the search fails the pull naming the plan restriction (migrations 0350 + telemetry 0007 re-enable it). The threat is the submitted `task.url`, sanitized before storage (userinfo and fragment dropped; only identifier-shaped, non-token query parameter names kept, with empty values; path segments holding an `@` or a long token become `[redacted]`; host lowercased without trailing dots): `page.ip/asn/country` are kept only when the landing host equals it (ignoring case, `www.` and trailing dots), and a different landing domain is context only (`ioc_value.landing_domain`). Poisoning guard (`dropBrandOwnedHosts`): a submission is skipped when its host matches an OWNED row — a trusted official domain (`TRUSTED_*`, `lib/safeDomains.ts`) or a CLAIMED brand (`org_brands` row, or a `monitored_brands` row with `removed_at` NULL whose `added_by` is a staff user — the public monitor's `self_service` rows never claim) whatever its source / tier; nothing else counts (unclaimed analyst / public-assess / NULL-source brands and Tranco typosquats never suppress). An exact (www-insensitive) match is skipped even on shared hosting; a subdomain match is skipped unless the host is under `SHARED_HOSTING_DOMAINS`; a path-hosted content host (`PATH_HOSTED_USER_CONTENT_APEXES` — dropbox.com, box.com, bit.ly, typeform.com, jotform.com, canva.com … — and `PATH_HOSTED_SHARED_HOSTS` — drive.google.com, forms.gle, 1drv.ms, onedrive.live.com … — `isPathHostedContentHost`) is kept whenever the URL is off the root (any path other than "/" or any query string), even on an exact trusted match. The lookup retries twice with the D1 overload backoff and fails CLOSED (the pull fails, nothing is inserted). `resolveOfficialDomain` never treats a user-content host as an official subdomain, so lookalike triage no longer auto-dismisses a page on `sites.google.com`. The 5-page cap is expected to bind and warns only when page 5's oldest result is < 70 min old. urlscanio threats are never auto-enqueued for page capture (`NO_AUTO_CAPTURE_FEEDS`, `lib/page-capture.ts`, enforced inside `enqueueAutoCaptureStmt`). Enrichment Stage 2 (geo/ASN/provider inside `runEnrichmentPipeline`, a full threats scan 6×/day) was removed 2026-12-10 — Cartographer owns that work: Phase 1 for rows without coordinates; Phase 1b (`lib/provider-fill.ts`) for rows with coordinates but no provider, newest first over `idx_threats_ip_no_provider`, last 7 days only, ≤ 10 ipinfo lookups per run. It keeps up with only a fraction of fresh rows (~6.4K/day); the ~372K-row backlog needs an ASN → provider database (follow-up).

Backoff schedule (base, before jitter):

| Consecutive failures | Backoff |
|---|---|
| 1 | 5 min |
| 2 | 15 min |
| 3 | 45 min |
| 4+ | 120 min (cap) |

Jitter (±25%) is critical: without it, multiple feeds failing on the
same upstream at the same time would all retry at the exact same
minute. Industry guidance: [Fastio retry patterns 2026](https://fast.io/resources/ai-agent-retry-patterns/),
[Google Vertex AI retry docs](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/retry-strategy).


---

## 7. API Conventions

- User endpoints: `/api/...` (JWT Bearer auth)
- Admin endpoints: `/api/admin/...` (JWT + admin role)
- Internal agent triggers: `/api/internal/agents/:name/run` (AVERROW_INTERNAL_SECRET header)
- **Every new endpoint must be added to `docs/API_REFERENCE.md`**
- Never duplicate an existing endpoint — check the reference first

### RBAC — global vs org roles

Two independent role systems coexist:

**Global roles** (`users.role`, type `UserRole` in `src/types.ts`):

```
super_admin  level 5  — full platform access
admin        level 4  — most platform admin actions
analyst      level 3  — Averrow SOC: handles alerts/takedowns/incidents
sales        level 3  — read customer data + edit pricing + send invites
support      level 3  — read customer data + alerts (no edits)
billing      level 3  — Stripe + pricing only
auditor      level 3  — READ-ONLY global seat (AUTH_AUDIT_2026-06): sees
                        ALL backend + tenant data (getOrgScope returns null,
                        like every staff role; and, with super_admin, it is
                        one of the two roles that bypass the tenant-route
                        backstop), mutates nothing, never reaches an
                        admin-only gate. Minted-only — see note below.
client       level 1  — customer (lives at /tenant; never reaches /ops)
```

**Staff are global; tenant isolation lives in the tenant app (PR-F,
owner decision 2026-10-03).** A customer's people are always `client`
users in the tenant app (`/tenant`, `/api/orgs/:orgId/*`), already
org-scoped. Every staff role (`super_admin`, `admin`, `analyst`,
`sales`, `support`, `billing`, `auditor`) is Averrow staff and sees ALL
platform data on the ops surface; there are no tenant-affiliated staff.
- `isPlatformStaff(role)` (`middleware/auth.ts`) is the single "global"
  predicate for ops reads — exactly the set `requireStaff` admits
  (shared `STAFF_TIER_ROLES`, so they can't drift). `getOrgScope` /
  `loadOrgScopeForToken` return null for it, role check first, so a
  staff JWT that still embeds an `org_scope` is global. `client` is
  unchanged (embedded scope / first active org's brands).
- `hasGlobalReadScope(role)` (`super_admin`, `auditor`) is NOT widened:
  it is the TENANT-route exemption only (`requireOrgMember`,
  `verifyOrgAccess` on `/api/orgs/:orgId/*`). An `admin`/`analyst`/etc.
  is still 403 on another org's tenant route.
- Ops monitor READ paths (dark web, app store, trademark, social, CT,
  lookalikes) use `isPlatformStaff`; their MUTATION gates are unchanged
  (admin/super_admin, super_admin, or `hasGlobalReadScope` respectively).
- **Ops alerts are platform-wide for staff (PR-C).** `/api/alerts*`
  (`handlers/alerts.ts`) no longer filters on `a.user_id` (alerts carry the
  tenant org member's user_id from the alert writers); the only filter
  is the org-scope brand filter, null for every staff role, so every staff
  role sees every alert in list/get/stats/triage-summary (reads stay
  `requireStaff`). Mutations — `PATCH /api/alerts/:id`, `bulk-acknowledge`,
  `bulk-takedown` — gate on `requirePermission('edit_alerts')`
  (super_admin, admin, analyst, support); sales/billing/auditor get 403.
  `bulk-takedown` creates `takedown_requests`, so it ALSO requires
  `manage_takedowns` (route-level `roleHasPermission` check) — support
  holds `edit_alerts` but not `manage_takedowns` and gets 403 there.
  Each mutation writes `audit_log` (`alert_update` / `alert_bulk_*`, actor
  = `ctx.userId`) and drops the `alerts_triage:` / `alerts_stats:` KV keys
  (only ops `/api/alerts*` mutations invalidate; other alert writers rely on
  the 60s TTL). Bulk calls take ≤90 ids (D1 100-bind limit) and process ≤90
  alerts per call, returning `remaining` for brand-wide calls.
  **Staff actions are visible to customers, branded as Averrow (owner
  decision 2026-10-04).** Status changes write the shared columns. Staff
  never write the customer's `assigned_to` / `resolution_notes`: a staff
  claim goes to `alerts.staff_assigned_to` (must be an active
  `isPlatformStaff` user) and staff notes to `alerts.staff_notes`
  (migration 0275); the PATCH rejects `assigned_to` with 400. Tenant alert
  reads (`toTenantAlertView`, `handlers/tenantData.ts`) strip every
  `staff_*` key and show the assignee as "Averrow SOC" (+
  `handled_by_averrow`) when staff hold an alert the customer hasn't
  assigned — a staff member is never named to a customer. The tenant alert
  WRITE routes (`PATCH /api/orgs/:orgId/alerts/:id`, `POST .../alerts/bulk`)
  refuse every `isPlatformStaff` caller (403, incl. super_admin) so no staff
  actor/notes reach the customer's audit log or webhooks; customers can't
  assign to staff (400, incl. the lead-conversion placeholder); a staff user
  in `assigned_to` and a staff actor in the tenant audit log both read as
  "Averrow SOC" (`resolveTenantUserLabels`). Tenant alert responses omit
  `user_id`; tenant audit-log `details` mask staff/deleted user ids
  (`maskAuditDetails`); unresolvable users read "Former user". Tenant
  takedown list and PATCH are scoped to `org_id = :orgId` — brand-wide
  (`org_id` NULL) SOC/prospect drafts are 404 on the tenant PATCH (refused,
  never claimed by the first tenant write). The tenant takedown GET-by-id is
  `org_id = :orgId` for every role EXCEPT `super_admin`, which reads any
  takedown by id (`handleGetTenantTakedownDetail`, `tenantTakedowns.ts`) —
  the response is still staff-masked.
- **The same rule covers every tenant customer-data WRITE (2026-10-04).**
  `refuseStaffTenantWrite` (`lib/tenant-staff-guard.ts`) returns 403 `Staff
  must work from the Averrow console` to any `isPlatformStaff` caller on:
  investigations (create/update/items/notes), takedown create/PATCH,
  abuse-mailbox status (at the ROUTE layer — `adminAbuseMailbox.ts` reuses
  the handler for the self-org), takedown-authorization sign/revoke (the
  four crossover surfaces below are the only exception). Org
  administration (invite, members, brands, api-keys, integrations, webhook,
  ownership transfer) stays staff-reachable by design, but what the customer
  sees is masked: invite emails name the inviter "Averrow SOC"; the members
  and api-keys lists mask staff for non-staff callers. Tenant reads that
  render a user (investigation creator/assignee/note author, takedown
  `requested_by`/`submitted_by`, authorization signer/revoker) go through
  `maskTenantUserRefs` (`handlers/tenantUserMasking.ts`): staff → null id +
  "Averrow SOC", deleted → null id + "Former user"; a masked authorization
  signer also loses `signed_ip`/`signed_user_agent`. Customer assignees go
  through `validateTenantAssignee` (rejects staff + the placeholder). Ops
  takedown webhooks carry `updated_by: null, updated_by_name: "Averrow SOC"`;
  tenant ones carry the member's id + display name (same shape).
  **Takedown notes are split like alerts (migration 0276).**
  `takedown_requests.notes` is the CUSTOMER's note — written only by the
  tenant POST/PATCH (`/api/orgs/:orgId/takedowns*`) and returned by the
  tenant detail. `takedown_requests.staff_notes` is the internal Averrow
  note — written only by the ops `PATCH /api/admin/takedowns/:id`
  (`staff_notes`, or legacy alias `notes`, ≤4000 chars, null/"" clears),
  which never writes the customer's `notes`. The tenant detail strips every
  `staff_*` key (`toTenantTakedownView`, `handlers/tenantTakedowns.ts`); the
  tenant list selects an explicit column list with neither note. The ops
  list (`tr.*`) returns both. The old unrouted `handleListTakedowns` /
  `handleGetTakedown` (`handlers/takedowns.ts`, `tr.*`) were deleted — tenant
  takedown reads live only in `handlers/tenantTakedowns.ts`.
- **Staff crossover allowance — the ONLY customer-data exception (owner
  decision 2026-10-04).** Staff may manage four tenant surfaces on the
  customer's behalf, so these do NOT call `refuseStaffTenantWrite`:
  executives (create/PATCH/PUT/DELETE), monitoring-config PATCH, trademark
  asset upload/delete, billing checkout-session/portal-session. Org access is
  not widened — staff still pass each handler's own gate (`requireOrgAdmin` /
  `canPerformHITL` / `canManageAssets`): in practice `super_admin` (incl. the
  lead-conversion placeholder owner) or a staff user holding a qualifying
  legacy org seat; `auditor` gets an explicit 403 on every crossover write
  (`refuseReadOnlyGlobalWrite`, `lib/tenant-staff-guard.ts`). Staff are still
  never identified: audit rows render "Averrow SOC" (`handleTenantAuditLog`;
  billing sessions are audited as `billing_checkout_session` /
  `billing_portal_session`), `trademark_assets.created_by` is never selected
  by a tenant read, and a staff checkout sends the org's CUSTOMER owner email
  (lowest-id active `owner` membership whose user is active and non-staff) as
  Stripe `customer_email`, never the staff email. With no Stripe customer and
  no such owner, a staff checkout is refused 409 `Invite the customer owner
  before starting checkout` — otherwise Stripe would prompt the staff member
  for an email that becomes the customer's (`customerEmailForCheckout`,
  `handlers/tenantBilling.ts`).
- Account handling enforces "no tenant staff": the admin role PATCH
  (`/api/admin/users/:id`) refuses an actual non-staff → staff role change
  for a user with an active `org_members` row (400; status-only PATCHes and
  re-sending the current role pass), and invite acceptance refuses an org
  invite when ANY existing account matching the Google sub or the email
  (case-insensitive) is staff (instead of demoting it to `client`), and a
  staff invite for an existing active org member. An invite also never
  CHANGES an existing staff account's role (any matching staff row whose
  role differs from the invite's → refused, audited
  `invite_accept_refused_staff_role_change`; same-role acceptance works):
  staff role changes go through the admin PATCH only. A non-staff → staff
  change via invite stamps `forced_logout` (one second in the past, so the
  session the acceptance issues survives). Role writes (admin PATCH, invite
  acceptance, org member PATCH/remove) are pinned to the role the handler
  read (`AND role = ?`); a concurrent change → 409 / refused, retry.
  The no-tenant-staff rule is also enforced IN SQL on both sides of the
  race: a staff-role write (admin PATCH non-staff → staff, staff-invite
  acceptance) carries `AND NOT USER_HAS_CUSTOMER_MEMBERSHIP_SQL`
  (`lib/lead-conversion-placeholder.ts`), and invite acceptance's
  `org_members` insert is `INSERT … SELECT … WHERE NOT EXISTS (user is
  staff)`; either matching 0 rows → refused + audited, invite left pending.
  Any actual role change
  via that PATCH sets `forced_logout:<user_id>` in KV, revoking live tokens;
  if that KV write fails the role change stands and the PATCH returns 200
  with `revocation_pending: true` + `warning` (audited
  `user_role_change_revocation_failed`) — re-run force-logout.
- Only `super_admin` may PATCH a user when the requested role OR the
  target's CURRENT role is `admin`/`super_admin` (403 otherwise; also
  covers status changes of those accounts) — an `admin` cannot demote a
  super_admin or another admin.
- Org owner seats (`/api/orgs/:orgId/*`): inviting, promoting to, demoting
  or removing an `owner`, and resending or revoking an owner invite,
  requires a platform `super_admin` or an active owner of that org (read
  from `org_members`, not the JWT claim) — a customer org `admin` cannot
  self-escalate. (A global `admin` never reaches these: the handlers admit
  only `super_admin` or members of the org, and staff are never members.)
  Removing/demoting the org's last active owner is 409. Transfer-ownership
  demotes the CALLER's own owner row (orgs can hold several owners); its
  promote/demote are state-guarded and chained in one batch, so a
  concurrently removed target → 409 with nothing changed.
- Org brands (`POST /api/orgs/:orgId/brands`, `DELETE …/brands/:brandId`):
  super_admin only — owner decision 2026-11-30 (`org_brands` has no brand_id
  uniqueness, so an org admin could otherwise claim any brand and read its
  data); everyone else is 403. The primary toggle (`PATCH …/brands/:brandId`)
  only reorders and stays `requireOrgAdmin`.
- **Org suspension (owner request 2026-11-30).** `PATCH
  /api/admin/organizations/:orgId` (`handleUpdateOrg`, super_admin) accepts
  `status` ∈ `active` | `suspended` only (else 400); `lib/org-status.ts` is the
  single `isOrgActive` implementation. Suspension disables TENANT access and
  customer-facing outbound; the platform keeps monitoring (org_members,
  org_brands, tier, modules, alert creation, ops alerts untouched).
  - Access: sign-in / refresh / switch-org never resolve a non-active org
    (`ACTIVE_ORG_SQL`, `lib/active-org-sql.ts`); a client whose only seats are
    suspended is refused `org_suspended` (login redirect `?error=org_suspended`,
    JSON 403 for passkey; refresh also revokes the session). `requireOrgMember`
    403s every `/api/orgs/:orgId/*` route `code: "org_suspended"` except
    `hasGlobalReadScope` (super_admin, auditor). Suspending revokes the
    non-staff members' sessions (`forced_logout` stamp, or only this org's
    sessions if they have another active org). Invites to the org can't be
    created/resent/accepted but stay pending and work again on reactivation.
  - Outbound stops: webhooks/integrations (`lib/org-events.ts`), digests and
    org-tagged notifications to clients, Sparrow Phase G (auto-submit) / H
    (follow-up), abuse-mailbox acks and determinations. Ingest and
    classification continue; takedown drafts keep org ownership. Staff
    hand-submit (`POST /api/admin/takedowns/:id/submit`) is deliberately NOT gated.
  - Status cache: KV `org_status:<id>`, 60 s trust window, overwritten
    write-through by the PATCH (residual ≤60 s stale race). Tenant guard falls
    back to D1 and answers 503 if both fail; delivery paths use
    `isOrgActiveForDelivery` (fails closed = no send).
  - Audit actions: `org_suspended`, `org_reactivated`,
    `org_suspension_revocation_retry` / `_failed`, `login_refused_org_suspended`,
    `refresh_refused_org_suspended`, `invite_refused_org_suspended`,
    `invite_accept_refused_org_suspended`. Detail: `docs/API_REFERENCE.md`.
- `DELETE /api/admin/invites/:id` (and the `GET` list) cover STAFF invites
  only (`org_id IS NULL`); an org invite is 404 there and is revoked via
  the tenant route, which applies the owner-seat rule.
- **The one allowed staff membership: the lead-conversion placeholder.**
  `handlers/leadConversion.ts` seats the converting `super_admin` as a
  TEMPORARY org `owner` (`org_members.provisioned_by='lead_conversion'`) so
  the new org has an owner before the customer arrives. Both staff guards
  above ignore that row **only while its user is still staff**
  (`PLACEHOLDER_EXEMPT_SQL`, `lib/lead-conversion-placeholder.ts`); a
  client's placeholder is a real membership. It is deactivated
  (`status='removed'`, `deprovisioned_at`, audited as
  `lead_conversion_placeholder_removed`) when: the first customer (`client`)
  accepts an `org_role='owner'` invite for that org (that org only);
  ownership is transferred, or a member PATCH grants `owner`, to a
  non-placeholder member (that org only, same batch); or its user's role is changed staff → `client` (all of that
  user's placeholders, same batch as the role write — otherwise the next
  refresh would embed the org as `org_id`/`org_role=owner`). The
  placeholder is owner-or-gone: a member PATCH to any other role is 409 and
  transfer-ownership TO it is 400.

**`auditor` is minted-only.** It's a real `UserRole` with a read-only
permission set + global org scope, but it is NOT assignable to a stored
user: the prod `users.role` / `invitations.role` CHECK constraints permit
only `super_admin/admin/analyst/client`, and relaxing them requires a
`users` table rebuild that is UNSAFE to auto-apply (D1 enforces FKs —
`PRAGMA foreign_keys=1` — so `DROP TABLE users` cascades into
sessions/passkeys/notifications). So `auditor` is issued only via
`/api/internal/auth/mint-ui-preview-jwt`, where the preview row is stored
under a CHECK-valid `analyst` placeholder while the minted JWT carries the
real `auditor` role (preview tokens are standalone — no refresh — so the DB
role is never read back to re-mint). To make `auditor` human-assignable,
relax both CHECKs in a maintenance-window rebuild first, then add it to
`VALID_ROLES` in `handlers/invites.ts`.

The four sub-roles (analyst / sales / support / billing) all sit
at level 3 because hierarchy can't capture their differentiated
permission sets. Use `roleHasPermission(role, permission)` from
`lib/role-permissions.ts` when access decisions depend on WHAT
the user can DO, not just whether they're staff.

**Permission flags** (`StaffPermission`):
`read_customers`, `edit_pricing`, `edit_alerts`, `manage_takedowns`,
`manage_invites`, `view_billing`, `view_audit`. The matrix lives
in `lib/role-permissions.ts` and is the single source of truth.

**Middleware guards** (`src/middleware/auth.ts`):
- `requireAuth` — any authenticated user
- `requireStaff` — any non-client (analyst, sales, support, billing,
  admin, super_admin)
- `requireAdmin` — admin or super_admin
- `requireSuperAdmin` — super_admin only
- `requirePermission(flag)` — gates on a `StaffPermission` flag via
  `roleHasPermission`; preferred when the access decision maps to a
  documented permission, especially when multiple sub-roles share an
  endpoint (e.g. pricing routes gate on `edit_pricing`, held by both
  sales and billing). Wired (M4, 2026-06-10 audit) onto: org reads
  (`read_customers`), pricing reads (`view_billing`), pricing
  mutations (`edit_pricing`), staff invites (`manage_invites`), and
  the admin takedown queue (`manage_takedowns`), and the ops alert
  mutations (`edit_alerts`, PR-C; `bulk-takedown` also checks
  `manage_takedowns`).
- `requireSales` / `requireSupport` / `requireBilling` — specialty
  sub-role guards (super_admin + admin always satisfy any sub-role
  guard since they grant everything). `requireSales` is wired onto
  the `/api/admin/sales-leads/*` lifecycle (prospect data has no
  permission flag; lead DELETE stays super_admin).
  `requireSupport` / `requireBilling` currently have no call sites:
  support's job (customer reads + alerts) is covered by
  `read_customers` + the `requireStaff`-gated `/api/alerts/*` reads
  and `edit_alerts`-gated alert mutations, and billing's by `view_billing` / `edit_pricing`.
- `requireOrgMember` — route-layer org-isolation backstop, wired onto
  all ~77 `/api/orgs/:orgId/*` tenant routes (`routes/tenant.ts`).
  Runs `requireAuth`, then confirms the caller's JWT-derived
  `ctx.orgId` session scope matches the route's `:orgId` param before
  the handler runs; global-read roles (`super_admin`, `auditor` —
  `hasGlobalReadScope`) bypass by design. This is the enforced outer
  net — per-handler `verifyOrgAccess` / `requireOrgAdmin` checks stay
  in place as the inner net (same `ctx.orgId !== orgId` comparison),
  so a handler that forgets its own check can't leak cross-org data.
  As of S3.1, handlers' own `verifyOrgAccess` shares the same
  `hasGlobalReadScope` exemption as this outer guard, so an `auditor`
  that passes `requireOrgMember` also passes the inner net on READS —
  the two layers agree, consistent with auditor's global read-only
  scope described above. WRITES still fail: `auditor` holds no org
  role, so every mutation is blocked by its handler's stricter
  org-role gate (`canPerformHITL` / `canManageAssets` /
  `canMutateAuthorization` / `requireOrgAdmin`), and the two
  abuse-mailbox status writers whose only org gate is
  `verifyOrgAccess` carry an explicit `isReadOnlyGlobalRole` 403
  block. The outer guard remains no looser than the inner check for
  real (non-global) members.
  `requireOrgAdmin` (`handlers/organizations.ts`) is the org-admin+
  variant used by mutation endpoints (e.g. billing checkout/portal).

**Org-level roles** (`org_members.role`) are a SEPARATE namespace:
`viewer < analyst < admin < owner`. The string `analyst` exists in
both — a global `analyst` is an Averrow SOC analyst, an org
`analyst` is a customer's internal investigator. The codebase
disambiguates by which table the role is read from. When grepping,
context is the column name, not the value.

**Adding a new global role**:
1. Add to `UserRole` in `src/types.ts`
2. Set its hierarchy level in `middleware/auth.ts ROLE_HIERARCHY`
3. Add a row to `ROLE_PERMISSIONS` in `lib/role-permissions.ts`
4. Add the literal to `VALID_ROLES` in `handlers/invites.ts`
5. Update this section + `docs/API_REFERENCE.md` if any new
   endpoints gate on the role

### Standard response format:
```typescript
// Success
{ success: true, data: T, total?: number }

// Error
{ success: false, error: string }
```

---

## 8. Database Rules

**D1/R2/Analytics-Engine resource names below intentionally retain the
pre-rebrand `trust-radar` string** — renaming a live D1 database, R2 bucket,
or Analytics Engine dataset requires a data migration, not a rename, so this
was deferred out of the 2026-07-17 rebrand (see `docs/IMPROVEMENT_PLAN_2026-07.md`
and `docs/TERMINOLOGY_LEXICON_2026-07.md` for the decision record). The
Worker deploy name and package folder (`packages/averrow-worker`, deployed
as `averrow`) did rename — see §2.

- Primary DB: `trust-radar-v2` (D1, SQLite) — internal name kept intentionally
- Audit DB: `trust-radar-v2-audit`
- GeoIP DB: `geoip-db` (D1, optional binding `GEOIP_DB`) — dedicated reference DB for the third-tier MaxMind GeoLite2 lookup. Migrations live in `migrations-geoip/`. Cartographer Phase 0.5 queries it; the `geoip_refresh` agent loads it. Isolated to keep range-scan reads off the main DB's budget — see `lib/geoip-mmdb.ts`.
- DNS queue DB: `trust-radar-dns-queue` (D1, optional binding `DNS_QUEUE_DB`) — side DB holding the "needs DNS resolution" working set. After the PR-1 → PR-4 split (May 17–18), `dns_queue` is the **source of truth** for the cooldown + attempts state previously kept on `threats.attempted_resolve_at` + `threats.enrichment_attempts`. Navigator's dns-backfill drains it; `lib/dns-queue-reconciler.ts` enqueues new candidates from threats every tick using a **cursor-paginated** read (KV key `reconciler:dns_queue:cursor`, reads only rows added since the last cursor — PR-BI 2026-05-19). The cursor is a tie-safe `(created_at, rowid)` keyset (2026-10-12: a bare `created_at` cursor froze for ~6 days because bulk `db.batch()` inserts give ≥500 rows the same second); a no-progress page self-heals and flags `cursor_stuck` → FC `platform_dns_queue_stalled`. Manual catch-up: `POST /api/internal/dns-queue/reconcile?pages=1..20[&from=…]`. The companion `lib/dns-queue-reaper.ts` sweeps stale rows once per day at hour===0 (rows whose threats flipped to inactive after enqueue). Threats table still owns the `ip_address` deliverable but no longer carries the per-attempt state. Threats-side dns indexes (`idx_threats_dns_pending_strict`, `idx_threats_dns_backfill`, `idx_threats_dns_backfill_select`) were dropped in migration 0200. FC backlog (`backlog.domain_geo` / `domain_geo_drainable`), diagnostics (`enrichment_pipeline.domain_geo_drainable`, `dns_queue_parity.drainable_in_threats`), and the admin backfill endpoint all read from `dns_queue` now. The threats-side candidate count (`countDnsCandidatesInThreats`, a 1.5–2.7M-row scan) runs once a day in Navigator on the 03:45 UTC tick (`runDnsDrainableRecount`, see §6 Navigator entry), no longer in Flight Control, which only peeks the cached value; diagnostics `dns_queue_parity` reports it with `drainable_computed_at` / `drainable_age_hours`. Health monitored by FC via `platform_dns_queue_drift` (acts only on a count ≤ 90 min old), `platform_dns_queue_stalled` (stays hourly; classified `cursor_stuck` / `falling_behind` — the latter needs a full reconciler page with enqueued > 0), and `platform_dns_queue_reaper_stalled` notifications. Read-budget: cursor + reaper architecture ≈ 94K reads/day on main DB (down from 15M/day pre-PR-BI, 99.4% reduction). See `lib/dns-backfill.ts` + `lib/dns-queue-reconciler.ts` + `lib/dns-queue-reaper.ts`.
- Telemetry DB: `averrow-telemetry` (D1, optional binding `TELEMETRY_DB`, prod + staging; dev falls back to core) — Track B1 home of the self-contained bookkeeping cluster (`agent_runs`, `agent_configs`, `agent_events`, `agent_activity_log`, `agent_approvals`, `feed_configs`, `feed_status`, `feed_pull_history`, `budget_ledger`, `budget_config`, `agent_budget_rollups`; `agent_outputs` joined the agents family in wave 2) so run / pull finalizes never wait on core's overload window. **Three families, each on its OWN route flag (B1d), all converted: agents (`agent_runs`, `agent_configs`, `agent_events`, `agent_activity_log`, `agent_approvals` — KV `db_route:telemetry`, B1c; plus `agent_outputs`, wave 2, same flag and `used` marker, `migrations-telemetry/0002`), feeds (`feed_configs`, `feed_status`, `feed_pull_history` — `db_route:telemetry:feeds`) and budget (`budget_ledger`, `budget_config`, `agent_budget_rollups` — `db_route:telemetry:budget`). Each flag defaults to `core` and has its own `used` marker (`db_route:telemetry_used` for agents, `db_route:telemetry_used:feeds` / `:budget`), so a deploy never moves a family by itself and a family is cut over (or rolled back) without touching the others.** Writes go FORWARD: a unit of work resolves its family ONCE and every later write of that unit goes to the same DB, so a flip mid-unit never strands a row — a run / event claim / workflow (`resolveTelemetry`, `db/agent-runs.ts` `AgentRunHandle`, Campaign Hunter's init step) — including the run's `agent_outputs` rows (`executeAgent` persists `result.agentOutputs` on the run's DB and passes `AgentContext.telemetryRoute` to agents that write outputs themselves, `db/agent-outputs.ts` `agentOutputsDbForRun`; a standalone write such as a feed diagnostic resolves once at the call site with `agentOutputsStore`); a feed pull (`resolveFamily(env, "feeds")` in `runFeed` / `runFeedWithTimeout` / the dedicated-cron dispatchers, carried to the pull row, finalize, timeout upsert, breaker penalty / reset and auto-pause; feed modules use `FeedContext.feedsDb` via `feedStoreOf`, never `ctx.env.DB`, for feeds tables); an AI call (`BudgetManager.forEnv(env)`: the ledger + rollup batch on one DB, `budget_config` on the routed store). `agent_budget_rollups` is a keyed counter (PK `agent_id, year_month`): after a flip a month's row exists on BOTH DBs, so every rollup read SUMs per key across the union (the throttle and per-agent caps see the whole month), and its backfill copies only closed months telemetry never wrote (a conflicting row stops it). `system_config` (feed failure threshold, last throttle level) stays on core. AI spend gates never widen fail-open because of the union: if a rollup union read fails, `BudgetManager` retries on the routed DB alone (a lower-bound spend, `lastReadPartial`); if that fails too, `ai-throttle` / `per-agent-budget` return their last good decision (KV `ai:throttle_last_good`, `agent_budget_last_good:<agent>`, 6 h) and fail open only without one. A partial read's throttle / rejection is trusted, its "allow" is not (a last good throttle still wins), and a partial decision is never cached. Last good can be up to 6 h stale (a month boundary or a cap / ceiling change in that span) — but it is only used while BOTH DBs fail. The cut-over endpoints (`handlers/telemetryCutover.ts`) write one `audit_log` row per non-dry-run call (`telemetry_route.flip` incl. refusals, `telemetry_copy_config`, `telemetry_backfill`), and never echo credential columns (`api_key_encrypted`, `taxii_username` → `[redacted]`). History reads (`agent_outputs` included — every reader, read-before-write dedupes such as Observer's weekly check and the CISA KEV / EPSS digest guards too) use `lib/telemetry-read.ts` (`historyParts` + `unionRows` / `unionFirst` / `unionGrouped` / `unionAggregateFirst`): route `core` = one core part, exactly the old read; route `telemetry` = telemetry then core, rows deduped by id, and the core part carries a SPLIT (`/*split*/` marker in the SQL literal) that excludes rows the backfill already copied, so aggregates never count a row twice. An aggregate with a threshold (`HAVING`) or an `AVG` is never merged naively: the parts return mergeable partials (SUM / COUNT / MAX, an AVG with its `COUNT(col)` weight) and the threshold is applied in code to the merged totals (Flight Control's AI-outage check, `readAiFailingAgents`). `agent_outputs` is never JOINed to a core table (`campaigns`, `brands`) in SQL. Config / state tables (`agent_configs`, `agent_approvals`, `feed_configs`, `feed_status`, `budget_config`) read the routed store only (`familyStore`, or `familyReadDb` to keep a core read session while on core); a history ⋈ config JOIN of the SAME family runs per part (`historyParts(..., { routedFirst: true })`). Sweepers (agent-runs orphan reaper, agent_events stale sweep/drain, feed-pull reaper — which penalizes on the reaped row's DB) act on every bound DB (`telemetryFamilyDbs`). A D1 batch never mixes two families, or a family with a core table (`test/telemetry-batch-isolation.test.ts`); never JOIN a family table to another family's or a core table. Cut-over tools (`lib/telemetry-cutover.ts`), each taking `family=agents|feeds|budget` (default agents): `POST /api/internal/telemetry/copy-config` (`mode=insert|reconcile`, `direction=to_telemetry|to_core`; reconcile never un-pauses an agent or feed without `force=1`; `feed_status` age = newer of `last_successful_pull` / `last_failure`), `POST /api/internal/telemetry/backfill?table=…` (family from the table), `GET /api/internal/telemetry/preflight` (blocks on pause / breaker / approval / spend-ceiling content differing from core, and for budget on a missing `budget_config` id=1), `GET|POST /api/internal/telemetry/route` (the flip: one KV write of that family's flag, refused unless its preflight is ok; a flip back is refused while core's config is stale unless `force=1`; dry run unless `dry_run=0`). Runbook, per family: copy-config → `copy-config?mode=reconcile` IMMEDIATELY before the flip (feeds: `feed_status.last_successful_pull` / `health_status` / breaker fields keep changing on core, and preflight blocks on any drift — a stale `last_successful_pull` would make every non-hourly feed look due) → preflight ok → `route?…&to=telemetry&dry_run=0` → wait (every isolate serves the new flag within ~2 min: KV propagation ~60 s + the 60 s in-isolate cache; agents / budget then drain in seconds; feeds ~12 min: the longest pull plus its finalize) → `copy-config?mode=reconcile` → backfill each history table (`feed_pull_history` needs feeds' copy-config first — the backfill refuses with 409 otherwise). **Full-history backfill (step 2a, before dropping core reads / deleting core's copies):** `POST /api/internal/telemetry/backfill?table=…&scope=all[&dry_run=0]` (`backfillTelemetryHistoryAll`; KV cursor `telemetry_backfill_all:<table>`, separate from the windowed one, which must be done first) copies EVERY remaining core row. The first applied call only ARMS it: it fixes the region (core `rowid <= core_max_rowid AND COALESCE(time,'') <= tc_max`, `tc_max` = core's newest time value; refused while that is < 24 h old) and telemetry's MAX(rowid), and no row is copied before `copy_not_before` (+3 min: KV propagation + the 60 s cursor cache + margin). Arming is also refused when core's MAX(time) is not a timestamp (a garbage row would sort above live rows and hide them) or sorts at/after now − 24 h in either stored format (`assertTcMaxSafe`); while a full backfill is armed / copying the WINDOWED backfill of that table is refused (409) — its copies would be hidden on both sides; a `done` cursor is sticky (never overwritten by a slower call or a re-arm). Then ≤500 rows per call by rowid keyset, `ON CONFLICT DO NOTHING`; a row already on telemetry must be identical or the call stops (409, cursor not advanced). The union split is by OWNERSHIP, not progress: while copying, the telemetry part hides the rows the copy inserted (`rowid > telemetry_max_rowid AND time <= tc_max`) and core serves them; once done, the core part excludes the region (`coreSplitPredicate` / `telemetrySplitPredicate`, `lib/telemetry-read.ts`) — exactly-once at every moment, for stale readers too. `agent_budget_rollups` copies only closed months before `overlap_from` (the windowed backfill's `until`); the cut-over month stays on both DBs as a per-key SUM (never merge-written) and is reported as `rollup_overlap` for step 3. `GET /api/internal/telemetry/backfill-status[?table=…|family=…][&verify=1]` reports per table the cursors, `state` (`not_started`/`armed`/`copying`/`done`), remaining rowid span, a size estimate (`est_bytes_remaining`, ×2 for indexes; `telemetry_db_bytes` from D1 `size_after`, against the 10 GB limit) and, with `verify=1` (full scans), the exact rows each union part contributes (`core_rows_in_union` = 0 once done; rollups: the overlap rows). It also reports `core_rows_outside_region` (`above_max_rowid`, `after_tc_max`) — core rows written after arming, which the copy never takes and the done split never hides — and `all_done` is false while any exist: check it before deleting core's copies (step 3). **Step 2b (no KV on history reads, 2026-12):** a history table listed in `STEP2B_CORE_HISTORY` (`lib/telemetry-read.ts`, a per-deploy-env CODE constant like `FAMILY_COLD_DEFAULT_ROUTE`) is read on EVERY union path — route `telemetry` and route `core` + `used` marker (rollback) — as telemetry (no split) + core rows with `rowid > coreRowidAbove`, the done full-backfill cursor's frozen `core_max_rowid`. `historyParts` first probes core with a pure rowid range seek (`step2bCoreHasRows`, `SELECT 1 … WHERE rowid > ? LIMIT 1`, ≤ 1 row read, never cached; a probe error keeps the core part) and drops the core part when nothing is above the bound, so the normal case is ONE telemetry part — `rowid > ?` inside a caller's query is not always a seek (prod: an `agent_id` equality walked the index, 62,910 rows for 0). `agent_budget_rollups` keeps its core part always: `rowid > 66 OR year_month >= from` (`from` = `2026-11`, its cut-over month on both DBs, a per-key SUM until step 3 merges it). No KV cursor is read, so every isolate (cold, warm, or still serving a stale flag mid-rollback) sees the same exact set: the copied region is never double-counted and a row written on core after the copy (e.g. during a rollback) has a higher rowid and is found by the next probe. Prod lists all seven history tables; staging / dev / unknown `ENVIRONMENT` list none and keep the KV-split union (and its cold-isolate gap: a cold isolate that cannot read KV double-counts the copied region until its next cursor read, ≤ 60 s cache). Add a table only when `backfill-status?verify=1` shows it `done` with `core_rows_outside_region` 0, and set `coreRowidAbove` to that cursor's `full.core_max_rowid` (rollups: `from` = the cursor's `overlap_from`, which must be > `tc_max`); backfill-status' `step2b` (`matches_cursor`, `core_rows_hidden`, `problem`) re-checks it and `telemetryPreflight` blocks a flip to telemetry while `problem` is set (a done full-backfill cursor is sticky — the tools cannot re-copy rows, so fix or remove the constant). The bounds rely on core rowids above them being only NEW rows and those at or below being the copied ones: nothing DELETEs from core's history tables today; step 3 (deleting core's copies) must remove the table from `STEP2B_CORE_HISTORY` first or keep core's max-rowid row (SQLite reuses rowids once the highest are gone), and a VACUUM of core — which may renumber rowids of tables without an INTEGER PRIMARY KEY, as all seven are — invalidates every bound. A single part can be TELEMETRY: a caller that takes a core-only shortcut must test `isSingleCoreRead(parts)`, never `parts.length === 1`. Feeds caveat: a pull that STARTED on core before the flip and fails or is reaped afterwards penalizes core's `feed_status` breaker, and if that crosses the threshold the auto-pause lands on core and FC may emit a misleading `platform_feed_auto_paused` for a feed still enabled on telemetry; the post-flip reconcile fixes the state (review any `skip_*` rows). New feeds after the feeds cut-over: a core migration that seeds a `feed_configs` row MUST ship a mirrored `migrations-telemetry/` seed (`test/telemetry-migration-guard.test.ts`); as a safety net `runFeed` seeds a feed's `feed_configs` (+ `feed_status`) row from core when its pull_history insert on telemetry fails the FK (`seedFeedRowsFromCore`), but the mirrored seed is the rule. `family=` passed EMPTY is a 400 on every cut-over tool (absent = agents, except the route POST, which requires it). Cold isolates: an isolate with no cached flag that cannot read KV (or reads an invalid value) serves its environment's in-code default `FAMILY_COLD_DEFAULT_ROUTE[deployEnvOf(env)]` (`lib/db-route.ts`): `telemetry` for all three families in **production only** since the 2026-11-23 prod cut-over; staging (which binds `TELEMETRY_DB` but was never cut over), dev and an unknown `ENVIRONMENT` serve core; core whenever `TELEMETRY_DB` is unbound. An explicit KV `core` always wins (rollback) and an UNSET flag is core everywhere. A permanent rollback of a family also flips its prod entry back to `core`. The route state carries `source` (`kv` / `cached` / `cold_default` / `unset`), surfaced by preflight (`route.source`), db-health (`route_source`) and the route GET, so a cold default is never mistaken for a real flag. Rollback: the first time a family's route resolves to `telemetry` its durable `used` marker is written; while it exists and `TELEMETRY_DB` is bound, that family's history reads (and the agent_events consumer) read both DBs whatever the route, so a flip back to core hides nothing. Never clear a marker while `TELEMETRY_DB` is bound — there is no copy-back tool for history rows. Config tables follow the route (core after a flip back) — run `copy-config?family=…&mode=reconcile&direction=to_core` before flipping back. On telemetry, `executeAgent` seeds a missing `agent_configs` / `agent_approvals` row from core's row, so a mis-ordered flip can't reset a manual pause. The switch is `lib/db-route.ts` (`familyStore` / `resolveFamily` / `familyRouteState`; the agents API `telemetryStore` / `resolveTelemetry` / `telemetryRouteState` is unchanged): per-family flag ∈ `core`|`telemetry`, default `core`, 60 s in-isolate cache (no in-flight sharing across callers: a cancelled request's read must never hang others), a KV read failure keeps the last known route. Never read `env.TELEMETRY_DB` outside `lib/db-registry.ts` / `lib/db-route.ts`, and keep `env.DB` references from rising (`test/db-access-ratchet.test.ts`). **`migrations-telemetry/` must mirror core migrations for the telemetry tables (wave 1 + `agent_outputs`)** — a core migration touching one of them ships with a matching `migrations-telemetry/NNNN_*.sql` (`test/telemetry-schema-parity.test.ts`; the only allowed differences are the dropped FKs out of the cluster: `feed_configs.updated_by → users` and `agent_outputs.related_campaign_id → campaigns`). **Data migrations too, and after the cut-over:** a NEW core migration (number above 0337) that INSERTs / UPDATEs / DELETEs / ALTERs / indexes a telemetry table (`agent_outputs` included) ships with a `migrations-telemetry/NNNN_*.sql` applying the same change and carrying a `-- mirrors migrations/<core file>` line — otherwise, once the route is `telemetry`, a seed row (e.g. a new agent's `agent_approvals` grandfather row) lands only on core and the live copy never sees it (`test/telemetry-migration-guard.test.ts`).
- Archive DB: `averrow-archive` (D1, optional binding `ARCHIVE_DB`, prod + staging, no fallback) — `threat_archive_index` for threats archived to the R2 bucket `THREAT_ARCHIVE` (`averrow-threat-archive` / `-staging`). Bound and schema-stamped only; nothing reads or writes either yet. Callers must handle both being absent.
- **Never DROP or ALTER existing columns** without explicit instruction
- New columns: `ALTER TABLE ... ADD COLUMN` only
- New migrations: `migrations/NNNN_description.sql`
- Always use prepared statements — never string interpolation
- Use `ON CONFLICT DO NOTHING` or `ON CONFLICT DO UPDATE` — never SELECT then INSERT

### D1 Sessions API (Read Replicas)
- Read-heavy handlers use `getDbContext(request)` from `src/lib/db.ts` to route to read replicas
- Cron/agent contexts use `getReadSession(env, ctx)` for read-only sessions
- **Write operations always use `env.DB` directly** — never write through a read session
- Attach bookmarks to responses via `attachBookmark(response, session)` for session continuity

### OLAP Cubes — query cubes, not raw threats
- **threat_cube_geo** — geographic aggregates by hour (country, threat_type, severity, source_feed)
- **threat_cube_provider** — provider aggregates by hour (hosting_provider_id, threat_type, severity, source_feed)
- **threat_cube_brand** — brand aggregates by hour (target_brand_id, threat_type, severity, source_feed)
- **threat_cube_status** — status aggregates by hour (threat_type, severity, source_feed, status)
- **threat_cube_arcs** — country × brand arc corridors by hour (country_code, target_brand_id, threat_type, severity, source_feed) with source_lat/source_lng centroid + first_seen/last_seen aggregates. Powers `/api/observatory/arcs` + `/api/observatory/brand-arcs`. Added in PR-Z.
- **threat_cube_velocity** — fast-weaponization aggregates by hour (country_code, flag `very_fast`|`fast`) over ACTIVE threats' `weaponization_flag` (migration 0300). Powers `/api/observatory/velocity-nodes` + `/timeline?velocity=`. **Heal-only** — NOT rebuilt by Navigator: the flag is stamped after ingest (cube_healer's ≤500-row incremental page, `runVelocityStampPage`, KV keyset cursor over the partial index `idx_threats_velocity_unstamped`; plus the admin backfill), so the live hours carry no flags. cube_healer heals it 2 days hot / **90 days** cold, reading only flagged rows through the partial covering index `idx_threats_velocity_fast_created` (the source predicate `status = 'active' AND weaponization_flag IN ('very_fast', 'fast')` is defined once as `VELOCITY_SOURCE_FILTER` in `lib/cube-builder.ts` and interpolated into both the heal upsert and the stale sweep — change it there only, and keep it equal to the index's partial WHERE or the planner falls back to `idx_threats_status_created`). There is no per-hour builder function for this cube; cube_healer is its only writer. Metadata only — never gates triage.
- For aggregate counts (by country, provider, brand, severity, type) **always query cubes instead of raw threats table**
- Cubes are rebuilt every 5 min (current + prev hour) by Navigator, and healed by cube-healer every 6 hours (2-day window; 14 days on the 00:47 UTC run), one atomic `[stale sweep, upsert]` batch per DAY per cube (`healCube` / `healDayChunks`) so a D1 limit rolls back one day, not the whole window
- Each rebuild (the `build*CubeForHour` builders and cube-healer) is one atomic `db.batch()` of a stale-row sweep (`cubeStaleSweepSQL`, `lib/cube-builder.ts`) plus the guarded upsert, so groups that vanished from the source (threats went inactive or moved group) are deleted instead of keeping their last count. The cube-healer window is hour-snapped (`healWindow`, `agents/cube-healer.ts`): `[top of hour − N days, top of current hour)`.
- Cube builder: `src/lib/cube-builder.ts` — `buildGeoCubeForHour()`, `buildProviderCubeForHour()`, `buildBrandCubeForHour()`, `buildStatusCubeForHour()`, `buildArcsCubeForHour()` (velocity has none — heal-only, see above)
- cube-healer finishes a run **degraded** (`AgentResult.degraded` → `agent_runs.status='partial'`, `completed_at` set) when more than half of any cube's day chunks failed; every geo day failing still throws (→ `failed`)
- **takedown_outcome_daily** (migration 0299) — not an hour cube but a daily rollup: per submission day × `dim` (`country`|`provider`) × key, submitted / taken_down / refused / expired / pending + `median_hours`, rolling 90 days from `takedown_requests` (key from the source threat when `source_type='threat'`, else `unknown`). Rebuilt by cube_healer on its UTC hour-0 tick only (`lib/takedown-outcome-rollup.ts`, hour-only gate) with a guarded upsert + stale sweep. Read by `/api/observatory/takedowns-geo` and the providers-geo `takedown` field — query it instead of grouping `takedown_requests` at request time

### Pre-computed columns — use them, don't re-derive
- `brands.threat_count`, `brands.last_threat_seen` — use instead of `COUNT(*) FROM threats WHERE target_brand_id = ?`
- `brands.active_threat_count` (migration 0233) — use instead of `COUNT(*) FROM threats WHERE target_brand_id = ? AND status='active'`. Maintained by the change-guarded whole-table sync in `lib/brand-active-counts.ts`; read by `handlers/tenantData.ts` (tenant dashboard) and `handlers/emailSecurity.ts` (worst-protected brands).
- `hosting_providers.active_threat_count`, `hosting_providers.total_threat_count` — use instead of JOIN to threats (maintained by `lib/provider-counts.ts`: one grouped pass over idx_threats_provider + a NOT EXISTS zero sweep in one batch, change-guarded, since 2026-11-23)
- `hosting_providers.trend_7d`, `hosting_providers.trend_30d` — use instead of 14-day window GROUP BY. They are 7d/30d new-threat COUNTS (never deltas); single writer `lib/provider-trends.ts`, which zeroes providers absent from the 30d `threat_cube_provider` window.

Phase 2 of the D1 spend-reduction track migrated the providers list
(`handleListProviders`, `handleWorstProviders`, `handleImprovingProviders`)
and the dashboard `top-brands` query to read from these pre-computed
columns + cubes. Direct `GROUP BY hosting_provider_id` or `GROUP BY
target_brand_id` over the threats table is a code-review red flag —
swap to the pre-computed column or the matching cube.

### Alert auto-triage (`lib/alert-triage.ts`)

`createAlert` dispatches to one of five decision rules based on
the new alert's source/type:

1. **Threat-sourced** (`source_type='threat'`, Tier 1) —
   `decideThreatAutoTriage` reads the underlying threat's
   enrichment snapshot. Dismisses when VT was consulted with zero
   malicious detections, GSB consulted with no flag, GreyNoise
   either benign or not consulted, and SecLookup risk score either
   null or below 30. A threat whose `technique` is in
   `IDP_FAMILY_TECHNIQUES` (`lib/idp-impersonation.ts`) is never
   dismissed (`idp_impersonation_reputation_not_applicable`): an abused
   IdP tenant rides the vendor's clean reputation, so clean enrichment
   is not evidence of safety.

2. **Social impersonation** (`alert_type='social_impersonation'`,
   Tier 1.5) — `decideSocialImpersonationTriage` checks two
   independent gates. Dismisses when the alerted handle matches
   the brand's `official_handles` for the same platform (rule B,
   always-safe), OR when `details.score < 0.5` (rule A,
   low-confidence noise). Either gate is sufficient. Rule B's match
   is platform-aware via `normalizeHandleForPlatform`
   (`lib/handle-normalize.ts`): dots are preserved on
   instagram/tiktok/youtube handles and stripped on
   twitter/github/linkedin, so a dotted handle like `jane.doe`
   matches its own official Instagram handle but doesn't
   spuriously match an undotted impostor, and correctly collapses
   on platforms where dots aren't legal (#22).

3. **App-store impersonation** (`alert_type='app_store_impersonation'`,
   Tier 1.5) — `decideAppStoreImpersonationTriage` mirrors social
   for the app-store world. Dismisses when bundle_id, app_id,
   developer_id, or developer_name matches the brand's
   `official_apps` for the store (rule B), OR when
   `details.impersonation_score < 0.5` (rule A). Rule B matches on
   store identifiers/developer name, not a social handle, so the
   platform-aware handle normalization above doesn't apply here.

4. **Executive impersonation** (`alert_type='executive_impersonation'`,
   Tier 1.5) — `decideExecutiveImpersonationTriage` is a structural
   mirror of the social-impersonation decider, but matches against
   the impersonated executive's own `official_handles`
   (`org_executives`) rather than the brand's. Same two gates,
   same platform-aware rule B via `normalizeHandleForPlatform`.

5. **Lookalike domain** (`alert_type='lookalike_domain_active'` from
   every producer, plus `typosquat_bimi`) —
   `decideLookalikeRegistrationTriage` dismisses ONLY when the alerted
   domain (`details.lookalike_domain`, or `details.domain` for the
   phantom-matcher/BIMI shape; lowercased, no trailing dot, `www.`
   ignored) is in the **trusted** official-domain set — a heuristic,
   defined once as SQL in `lib/safeDomains.ts`:
   `brand_safe_domains.source IN ('manual','csv_upload')` (staff-entered;
   the ~10K `auto_detected` rows are canonical-domain copies with no trust
   of their own), or the `canonical_domain` of a brand whose `source` is
   NOT `ai_attributed`/`public_assess`/`self_service` AND
   (`tier='customer'` OR `source IN ('manual','curated')` OR
   `tranco_rank <= 20000`). Those three sources are never trusted:
   analyst brands' canonical_domain IS the phishing domain, and the
   unauthenticated public monitor/assess endpoints accept any domain; the
   rank cut excludes Tranco catalog typosquats (cloudfare.com, goole.com).
   A subdomain (or `*.x` wildcard) match counts only for a trusted key that
   is not, and does not sit under, a shared-hosting domain
   (`SHARED_HOSTING_DOMAINS`). **Never dismissed**: `details.new_registration`,
   a lookalike row with `registration_evidence`, or a known age ≤
   `NRD_MAX_AGE_DAYS` — an established brand's domain can't be newly
   registered. An untrusted match keeps the alert and writes
   `possible official domain of X (domain) — unverified` to
   `alerts.staff_notes` (only if empty). On dismissal the brand's
   `lookalike_domains` row goes `status='benign'` + `status_reason`
   (migration 0283) and is parked (`check_due_at`/`last_check_failed_at`
   NULL), only if it was `monitoring` — Sparrow skips benign, so no
   takedown is drafted. The seeder (`generateAndStoreLookalikes`) stores
   trusted-match permutations the same way (benign, parked) instead of
   dropping them; untrusted matches seed normally; fail-open on lookup
   error. Lookup: one indexed statement per alert
   (`loadOfficialDomainMatches`, ≤99 binds/statement), plus one
   `registration_evidence` read only when it would dismiss. A staff
   `PATCH /api/lookalikes/:id` status change clears `status_reason`, and
   reverting an auto-benign row to `monitoring` un-parks it. "Newly
   registered" also covers a phantom-matcher alert with
   `details.matched_source='nrd'`, and `registration_evidence` on ANY
   brand's row for the domain (it is a property of the domain). A confirmed
   registration event (NRD claim or DNS-observed) on an AUTO-benign row
   (`status_reason LIKE 'auto:%'`) reverts it to `monitoring` so the
   new-registration alert files; human-set benign stays. "Scan now" skips
   benign rows, and Flight Control's `backlog.lookalike_parked` counts only
   ladder parks (`last_check_failed_at IS NOT NULL`). Because a
   `manual`/`csv_upload` safe domain is trusted platform-wide, the
   safe-domain write routes gate on `requirePermission('manage_takedowns')`
   and write `audit_log` (`safe_domain_add`/`_bulk_add`/`_delete`). The
   trust of `tier='customer'` assumes no runtime writer sets that tier from
   a tenant-supplied domain (only migration 0156 does). Tranco import
   treats 20,000 as a rank-bucket boundary so crossing the trust cutoff
   rewrites the stored rank. Reason:
   `auto: <domain> is the official domain of <brand>`.

The `0.5` threshold is the platform default — tunable per call via
the `impersonationThreshold` parameter on `runAlertTriageBackfill`.
All decision functions are pure and unit-tested under
`test/alert-triage.test.ts`.

Operators run `POST /api/admin/alerts/backfill-triage?limit=500` to
sweep existing 'new' alerts; the endpoint is idempotent and can be
called repeatedly until `scanned < limit`. Each response includes
a `by_type` breakdown showing dismissed/kept counts per
alert_type. Every dismissal stamps the rule reason into
`resolution_notes` so the action is auditable and reversible.

To add a new alert family's rule, write a new `decide…Triage`
function alongside the existing five, add a case to
`runAlertTriageBackfill`'s dispatch switch and to `createAlert`'s
real-time hook. Don't add a second classifier elsewhere; the
rules should stay in one place.

### Alert AI judge (`lib/alert-ai-judge.ts`) — Tier 3

For alerts that survive rule-based triage (the residual queue
after Tier 1 + 1.5 + 1.6), `runAlertJudgeBackfill` calls Haiku
once per alert with the alert + brand context. The model returns
`{ verdict: 'active_threat' | 'likely_safe' | 'needs_human',
confidence: 0-100, reasoning: string }` which gets stamped into
`alerts.ai_assessment`.

Auto-dismiss only fires on `verdict='likely_safe' AND
confidence >= AUTO_DISMISS_CONFIDENCE_FLOOR` (currently 90).
Lower-confidence likely_safes and any other verdict leave the
alert in 'new' for human review with the AI note attached.

Operators run `POST /api/admin/alerts/run-ai-judge?limit=50` to
process residual alerts in batches. Bounded at 200/call. Cost
is ~$0.001/alert via Haiku. Idempotent — alerts with
`ai_assessment` already set are skipped.

The judge does NOT run automatically on alert creation. It's
explicitly a backfill / on-demand tool because rule-based
triage is the cheap path and AI cost is real. If demand grows,
wire `judgeAlertWithAI` into `createAlert`'s post-rule path
behind a feature flag.

### KV Cache on page-load endpoints
- Check `env.CACHE.get(cacheKey)` before querying D1 on any page-load GET endpoint
- Store results with `env.CACHE.put(cacheKey, JSON.stringify(data), { expirationTtl: 300 })` — 5-min TTL standard
- Navigator pre-warms 31 page-load requests across 5 minute-gated phases (`navigatorWarmPhases`; minute mod 30: :00 A+A2, :05 B, :10 A+C, :15 A2, :20 A+B, :25 D, repeating — no tick runs more than one of A2/B/C/D). The
  list is `NAVIGATOR_WARM_TARGETS` in `cron/navigator.ts` (each entry names its
  consumer; pinned by `test/navigator-warm-targets.test.ts`):
  - **A** (every 10 min): Observatory 7d nodes/arcs/stats + side-panel live (`limit=8`) + active operations (`limit=4&offset=0&status=active`) + the Intel Feed events (`/api/observatory/events?period=1h&limit=40`, the headline bar + event rail default; 600s TTL = the Phase A interval, key has no `limit`)
  - **A2** (every 15 min, :00/:15/:30/:45): Observatory 24h/30d nodes/arcs/stats + 7d heatmap
  - **B** (every 15 min at :05/:20/:35/:50 — moved off :00/:15/:30/:45 on 2026-12-03; SEQUENTIAL, like D): Dashboard overview (MCP probe), Agents, Campaigns operations list (`limit=12&offset=0`) + stats, Feeds aggregate-stats, admin dashboard snapshot (one super_admin warm writes both role keys), Threats inflow (`window=24h` and `window=7d`), critical banner. Bounded by its own entry in `NAVIGATOR_SEQUENTIAL_PHASE_LIMITS`: 45s phase budget (`NAVIGATOR_PHASE_B_BUDGET_MS`), 12s per call, ≥5s left to start a target, first timeout ends the phase. Walk order (`sequentialWarmOrder` / `navigatorPhaseWalk`): the four `refreshAhead` targets (admin dashboard, inflow 24h / 7d, critical banner — recomputed every warm, servable 1200s vs the 900s interval) FIRST, forward on even 15-min slots and reversed on odd ones, so one hanging target can't make the same one miss two consecutive warms, and the budget can never skip one ((4−1)×12s + 5s ≤ 45s); then the five fill-on-miss targets rotating per slot. The walk ends by ~80s (25s soft cap + Phase A + 45s), but a timed-out call keeps running in the background (waitUntil) and parallel Phase A has no per-call bound. Was parallel at :00 beside A/A2/C: when several long-TTL inner counters (`count.threats.total` / `.active`, ~1.75M rows each) and the admin-dashboard composite lapsed together, warm_B read up to ~8M rows/hour and page_capture failed "D1 DB is overloaded" (2026-12-03 03:00 UTC). A skipped target waits for the next B tick; its consumer gets the last servable entry or computes on its own miss
  - **C** (every 30 min at :10/:40 — moved off :00/:30 on 2026-12-03): side-panel Top Targeted Brands (`/api/brands?view=top&limit=8&offset=0&range=7d`), Threat Actors (`status=active`) + stats
  - **D** (every 30 min at :25/:55 — moved off :05/:35 on 2026-11-09, away from the :07 orchestrator tick; SEQUENTIAL — one target at a time, `NAVIGATOR_SEQUENTIAL_PHASES`): brand stats, brand movers, `/api/brands/aggregate/{email-security,pressure,composition,posture}` (heavy catalog scans). Bounded (its `NAVIGATOR_SEQUENTIAL_PHASE_LIMITS` entry): 20s phase budget (`NAVIGATOR_SEQUENTIAL_BUDGET_MS`), a target starts only with ≥5s of it left (`NAVIGATOR_WARM_MIN_REMAINING_MS`), each call capped at min(12s `NAVIGATOR_WARM_CALL_TIMEOUT_MS`, budget left), and the first timeout ends the phase so Navigator never starts a scan beside an abandoned one; skips log `navigator_warm_phase_budget_exhausted` (`reason: budget | call_timeout`). The start target rotates per 30-min slot (`sequentialWarmStartIndex`) so a slow head can't starve the tail. Refresh cadence (2026-11-23): stats / movers every D warm (1h TTL; stats' sector mix has its own 6h cachedValue `brand_stats.sector_mix`), pressure every 5th (`BRAND_AGGREGATE_TTL_S` 3h — its social / app-store / dark-web sources are 6-hourly crons; may lag ~3h), composition / posture / the email-security rollup every 11th (6h; may lag ~6h).
  - A2/B/C/D are skipped when the D1 read budget is over the soft-cap
  - Short-freshness page-load caches use `cachedValue`'s `staleWhileRevalidate` option (TTL ≥ warm interval, live `freshSeconds`, background refill only by the `cvlock:` holder).
  - The brands-list and dashboard-overview warms write the `global` scope key, which every staff role reads (`getOrgScope` returns null for `isPlatformStaff`, PR-F); only `client` callers (which never reach these `requireStaff` routes) would read org-scoped keys.
- **A warm must hit the exact KV key the live client request produces.** Warm
  the client's literal query string, and normalise "no filter" spellings in the
  handler (e.g. observatory `source_feed` absent / `''` / `all` → one `all` key
  segment via `sourceFeedCacheSegment`; any value outside `feeds`/`spam_trap` is a 400 that mints no key). A warm on a key nothing reads is pure D1 spend.
- **Observatory warms refresh keys near expiry, not just fill misses.** Navigator marks each synthetic request with `markCacheRefresh` (`lib/cache-refresh.ts`); observatory handlers read via `readRefreshableCache` and recompute once an entry's remaining TTL drops below `refreshMarginSeconds(ttl)` = `min(1800s, ttl/2)` — relative, so a fresh short key is never recomputed on every warm — rewriting it with `writeRefreshableCache` (stamps `cachedAt` in KV metadata). Navigator marks warms only while the D1 read budget is under the soft-cap; over it Phase A runs unmarked (fill-on-miss). The marker is a module-private `WeakSet` on the Request object — not a header or query param — so an HTTP caller can't force a recompute.
- Cache keys must encode all query parameters for correctness
- **Org-scoped keys must use `scopeCacheSegment(scope)`** (`lib/scope-cache-key.ts`) for the scope segment — `global` for a null scope, else `org:<org_id>:<digest of the full sorted brand set>`. Never key on a slice/prefix of `scope.brand_ids` (the old `slice(0, 3)` key leaked cached data across orgs sharing their first 3 brands).
- Default page loads (no search/filter, page 1) use reduced-dimension cache keys for higher hit rate
- Use read replicas (`getReadSession`) for all read-heavy list/stats handlers
- Parallelize list + stats queries in the same handler via `Promise.all()`

### Counter cache for COUNT(*) queries — use `cachedCount`, never raw SELECT
Bare `SELECT COUNT(*) FROM threats` (and similar single-integer aggregates)
must go through `lib/cached-count.ts` instead of hitting D1 directly.
Each cache hit shaves a full-table scan off the threats table without
consuming a D1 read.

```typescript
import { cachedCount } from '@/lib/cached-count';

const total = await cachedCount(env, 'count.threats.total', 60,
  () => env.DB.prepare('SELECT COUNT(*) AS n FROM threats')
    .first<{ n: number }>().then(r => r?.n ?? 0));
```

Rules:
- Key namespace: prefix with `count.` so the kill-switch convention is
  uniform (`count.threats.*`, `count.alerts.*`, etc.).
- TTL: 60-300s for fast-changing tables (threats, alerts), up to 3600s
  for slow-changing references (brands, providers, feed_configs).
- Pass `0` as TTL to bypass cache entirely — useful kill-switch without
  a code change. The helper still calls `compute()` and emits a
  `bypass` stat so we can audit the override after the fact.
- Hit/miss rate is surfaced under `cached_count` in
  `/api/internal/platform-diagnostics`. After deploy, hit_rate >70% is
  the steady-state expectation; under that, TTLs are too short.
- Direct `SELECT COUNT(*) FROM threats` is a code-review red flag in
  any path called >1× per TTL window. Sites called *less often than
  their natural TTL* (e.g. hourly-or-less inside the orchestrator
  cron) skip cachedCount intentionally — the cache would never hit,
  and the wrapper adds a KV read on top of the same D1 read. For
  high-frequency callers (Navigator's 5-min tick, page-load handlers,
  diagnostics, FC's per-tick reads): wrap. For once-per-hour or
  once-per-day cron paths: bare is fine.
  Either swap to `cachedCount` or use a cube/pre-computed column when
  the dimension exists (see "OLAP Cubes" and "Pre-computed columns"
  above).
- The legacy `getOrComputeMetric` helper in `lib/system-metrics.ts`
  used a D1-backed cache (`system_metrics` table) — every cache lookup
  spent a D1 read on the freshness check. New code should use
  `cachedCount` instead; it stores in KV so cache lookups are free.

For structured results (arrays of rows, multi-column aggregates,
nested objects), use `cachedValue<T>` from `lib/cached-value.ts` —
same TTL/fallthrough/observability semantics as `cachedCount` but
the cached value can be any JSON-serializable shape:

```typescript
import { cachedValue } from '@/lib/cached-value';

const series = await cachedValue<Array<{ day: string; count: number }>>(
  env, 'agents.daily_runs', 300,
  async () => {
    const r = await env.DB.prepare('...').all<{ day: string; count: number }>();
    return r.results;
  });
```

Hit/miss for both helpers feeds the same `cached_count.hit_rate` ring
in `/api/internal/platform-diagnostics`.

### Brand scope — `brands.tier`, and why `monitoring_status` is a trap

**Read this before writing any query that decides "which brands does the
platform care about".** Audited 2026-09-30; the intuitive answer is wrong
and has already been gotten wrong twice.

**`brands.tier` is the scope column.** Values: `tracked` (passive
catalog, ~112K rows — `createAlert` returns `null` for these by design so
the alerts table doesn't grow with the catalog), `monitored` (~1,864),
`customer` (3, org-claimed). Tier was assigned mechanically by migration
0156 — `UPDATE brands SET tier='monitored' WHERE tier='tracked' AND
threat_count > 0` — so every monitored-tier brand is threat-bearing by
construction.

**`brands.monitoring_status` is VESTIGIAL. Do not filter on it.**

- **Nothing in the repository ever writes `'inactive'`.** The only
  occurrences beside a read are two schema `DEFAULT` clauses (migrations
  0036, 0042). Every other reference is a `WHERE monitoring_status =
  'active'` read. The value therefore *cannot* express an operator
  decision to stop watching a brand — no code path can set it.
  `updateBrandField` (`db/brands.ts`) lists the column in its allowlist
  and has zero call sites.
- **It cross-cuts tier rather than refining it**: 631 `tracked` brands
  are `active`, 1,505 `monitored` brands are `inactive`, and `'paused'`
  (the third value migration 0036 documents) has never existed in a
  single row across 114,251 brands.
- **`handleAddMonitoredBrand`** (`handlers/brands.ts`) — the handler for
  an operator *explicitly* adding a brand to monitoring — omits
  `monitoring_status` from its INSERT, so a brand someone asked to
  monitor is born `inactive`. This is why 2 of the 3 `customer`-tier
  brands are `inactive`.
- **678 distinct `monitored` + `inactive` brands hold an *enabled*
  `brand_monitor_schedule` row.** The platform actively schedules
  monitors for brands this column calls inactive.
- The real watchlist is the **`monitored_brands`** table, which has the
  columns a decision needs (`added_by`, `added_at`, `removed_at`).
  `monitoring_status='active'` is a denormalized copy of it from one
  March 2026 seed run: 815 of 991 `active` rows are in it, and **0 of
  113,258** `inactive` non-customer rows are.

**Absence of `'active'` is not the presence of a decision to stop.** If
you need "did a human choose this brand", read `monitored_brands` or
`org_brands`. If you need "does the platform cover this brand", read
`tier`. Four OSINT feeds (`mastodon`/`reddit`/`github`/`telegram`)
and `brand-scoring.ts` still filter on `monitoring_status='active'` and
are consequently narrower than intended — a latent bug, not a policy.

**Standing product stipulation (user decision, 2026-09-30):** *every*
brand the platform monitors gets typosquat coverage — `tier IN
('monitored','customer')`, all 1,867 — regardless of tenant assignment or
`monitoring_status`. Typosquat data is threat-ACTOR evidence (§13:
patterns are the product), not a per-customer entitlement. Do **not**
re-narrow this to `org_brands` membership or re-introduce a
`monitoring_status` filter; both have been tried and reverted. The single
definition is `MONITORED_BRAND_PREDICATE_SQL` in `lib/monitored-brands.ts`
— shared by the seeder and the page-analysis pass so they cannot drift.
That file carries the full audit and the throughput preconditions.

### Key tables:
```
brands                    ← Brand registry (9,652+ brands)
brand_profiles            ← User-created brand profiles
threats                   ← Core threat intelligence (113K+ rows)
threat_cube_geo           ← OLAP cube: hourly geo aggregates
threat_cube_provider      ← OLAP cube: hourly provider aggregates
threat_cube_brand         ← OLAP cube: hourly brand aggregates
threat_cube_arcs          ← OLAP cube: hourly country × brand arc corridors (PR-Z)
threat_cube_velocity      ← OLAP cube: hourly country × weaponization flag (very_fast|fast), heal-only (migration 0300)
takedown_outcome_daily    ← Daily takedown outcome rollup by country / provider, rolling 90d, cube_healer hour-0 (migration 0299)
cron_tick_claims          ← One row per (scheduled_time, cron) delivery claim (migration 0339); a duplicate cron
                            delivery's INSERT changes 0 rows and the invocation returns. Purged at 7 days.
                            Only writer: lib/cron-tick-claim.ts
spamhaus_asn_drop         ← Spamhaus ASN-DROP reference rows (migration 0327), one per ASN (`AS<digits>`), `removed_at` NULL = listed; written only by the `spamhaus_asn_drop`
                            feed (daily; never threats, itemsNew=0); read by `GET /api/providers/:id`. Credit The Spamhaus Project in-product
infoblox_reference        ← Infoblox Threat Intel published domains / IPs + `infoblox_reference_files` (Infoblox's actor / campaign label per file, ETag / sha change guard) (migration 0336, feed `infoblox_reference`, CC BY 4.0, credit `INFOBLOX_CREDIT`); staff-only context (`infoblox_reference` on `GET /api/threats/:id`), never threats / alerts / triage / attribution, labels never shown to customers
actor_reference           ← MISP Galaxy threat-actor REFERENCE list + `actor_reference_aliases` (migration 0334, feed `actor_reference`, CC0); staff display only (`reference` on `GET /api/threat-actors/:id`), never renames or attributes an actor
hosting_providers         ← Provider registry with pre-computed threat counts
provider_threat_stats     ← Per-period (today/7d/30d/all) provider rollups written by Cartographer
lookalike_domains         ← Typosquat scanner results
page_captures             ← Phishing-page capture queue + evidence index (migration 0290); R2 keys +
                            SHA-256 per object, 180-day expiry; written by the page_capture agent.
                            `kit_ruleset_commit` / `kit_evaluated_at` / `kit_eval_status` (0333; complete |
                            truncated | partial, NULL = not checked) record the IOK kit-rule evaluation; `net_evidence_*` / `net_requests` / `net_headers` / `net_cookies` (0335) are counters + a status flag for the private `network.json` evidence object (no reader route).
                            0342: `page_state` (live_login | takedown | blocked | parked_or_empty | other |
                            unreachable, NULL = unclassified; lib/page-capture-state.ts, decided at finalize) +
                            `page_state_reason`, `has_password_field`, `credential_inputs`; automatic re-captures
                            `recapture_seq` (0 first, 1..3) / `recapture_of` / `recapture_base_at` /
                            `next_recapture_at` (+6h/+24h/+72h from the first capture, past offsets skipped, ≥3h gap,
                            reaper failures included, until a STRONG live_login — password_field / kit_match;
                            identity_field does not count — or a DEFINITIVE takedown — cf_phishing_interstitial /
                            suspension_notice; an http_404/410/451 takedown never ends the chain (cloaking kits 404
                            scanners); partial idx_page_captures_recapture_due, promoted ≤5/run at run start).
                            takedown / unreachable / parking-lander captures are never takedown evidence (empty_page
                            is neutral); a live_login capture upgrades a non-live takedown_requests.screenshot_url.
                            page_state is not in the hashed meta.json.
                            "Live" means password_field / kit_match only: an identity-only page is
                            `other` / `identity_field` (legacy `live_login` / `identity_field` rows are read as
                            `other`); for-sale / marketplace pages are `parked_or_empty` / `domain_for_sale`; a
                            redirect to the vendor's OWN sign-in host (never an Okta/Auth0/OneLogin/ForgeRock
                            tenant; not an OAuth `client_id` consent URL; forms must post to the vendor) is
                            `other` / `redirected_to_official_idp` and is NOT evidence. The capture fetch guard
                            blocks only our own `cleerox.workers.dev` account plus the Worker's custom domains
                            (averrow.com/.ca, trustradar.ca, lrxradar.com), not all of workers.dev (the webhook
                            guard still does). CertStream capture enqueues use per-tier daily quotas (idp 250,
                            tenant 100, lure 40, other 10; non-IdP tiers paced over the UTC day;
                            lib/ct-capture-priority.ts); bare `<account>.workers.dev` apexes (wildcard certs,
                            no A record) are never enqueued. A password field is `live_login` / `password_field`
                            only if the page names the threat's target brand or IdP vendor off that target's own
                            hosts (`lib/page-capture-impersonation.ts`), or a kit rule matched; otherwise
                            `other` / `login_page` (evidence-eligible, keeps the chain). A dead first capture
                            gets one re-check at max(+24h, finish+3h); a dead re-capture ends the chain. IdP
                            vendor names count only in the title or an off-site form host. Body-text brand
                            matches ignore federated sign-in buttons ("continue with X"); a brand that is the
                            threat's own IdP vendor follows the IdP rule; windows / apache / android / docker /
                            unity / example count only in the title. Vendor-own sign-in
                            hosts include accounts.zoho.* (also an OAuth consent plane: a `client_id` URL there
                            stays evidence). CertStream's IdP-family tag
                            (`ctIdpTag`): "vpn" alone is not an IdP lure
page_capture_kit_matches  ← IOK phishing-kit rule matches per capture (migration 0333; PK capture_id + rule_id),
                            replaced on re-evaluation, deleted when the capture expires. Staff-only context:
                            read only by `GET /api/intel/identity-threats/detections/:threatId`, never a
                            tenant/public API, never alerts. Rules: IOK by phish.report (ODbL), `docs/licences/iok.md`
site_scans                ← Site Script Watch scan history per brand (migration 0337): running | complete | skipped | failed
                            (skipped = implausibly small; IOC matches still recorded).
                            The baseline decision reads it (no earlier complete scan), never the inventory; the sweep
                            keeps each brand's latest complete scan. Only writer: lib/site-script-scan.ts
site_script_inventory     ← Per-brand scripts seen on its own site, one row per (brand, script_host, path_norm); inline
                            scripts keyed '(inline)' + 'sha256:<hex>'; last/prev sha256, SRI integrity (migration 0337)
site_contacted_hosts      ← Per-brand hosts its site contacted, with the FIRST initiating script kept (migration 0337)
site_script_findings      ← new_host / new_script / body_changed / sri_removed / new_contacted_host / ioc_match
                            (migration 0337); one OPEN row per (brand_id, dedupe_key) — insert ON CONFLICT … WHERE
                            status = 'open' DO NOTHING. Status open | closed | expired (open > 180 d → expired, deleted
                            next sweep). No reader / alert yet
bot_traffic_snapshots     ← Cloudflare Radar internet bot-vs-human share, top bot countries/ASNs, verified-bot
                            categories (migration 0290). Platform context, NOT threats; written only by the
                            `cf_radar_bots` feed (daily via its feed_configs interval, `itemsNew=0` so it never
                            wakes Sentinel). Token: read-only `CF_RADAR_API_TOKEN` secret preferred, falls back
                            to `CF_API_TOKEN`. Served by `GET /api/bot-traffic`; see docs/THREAT_FEEDS.md
radar_country_snapshots   ← Radar per-country daily metrics (migration 0292): `attack_origin`, `attack_target`
                            (7d L7 attack shares) and derived `bot_density`. Not threats; written only by
                            `cf_radar_bots`; read by `GET /api/bot-traffic` (Observatory BOT DENSITY view)
dmarc_enrollment          ← Brands whose CANONICAL domain's own `_dmarc` rua= names Averrow (migration 0329), re-verified after 30 days; a DMARC aggregate report is stored only for an enrolled, eligible brand (tier monitored/customer AND `TRUSTED_BRAND_CANONICAL_SQL`, `lib/safeDomains.ts` AND not shared hosting)
dmarc_report_seen         ← DMARC report de-dup key (domain, reporter_org, report_id) + `claim_id` (migration 0329); swept at 63 days
dmarc_rate_counters       ← DMARC ingest rate caps, one row per (bucket, period) (migration 0329; `lib/dmarc-enrollment.ts`); rows older than 2 days swept every Navigator tick
dmarc_reports             ← since 0329 also `sender_domain`, `sender_auth`, `verified` (exact known reporter address + trusted topmost Authentication-Results, `lib/dmarc-provenance.ts`; always 0 while `TRUSTED_AUTHSERV_IDS` is empty), `claim_id`, `rolled_up_at`, `processing_at`, `rollup_attempts`; `processed` 2 = writing / 1 = complete / 0 = incomplete (a resend recovers it); `raw_xml` no longer stored
dmarc_source_daily        ← Brand x day x source-IP rollup of non-passing DMARC sources with class (aligned_pass / forwarder_likely / unaligned_shared_esp / spoof_candidate) and `verified_fail_messages` (failing volume from verified reports only); metadata only, never alerts (migration 0329; `lib/dmarc-source-rollup.ts`)
org_executives            ← Org-scoped executive identity registry (migration 0244); watched
                            by the executive_monitor agent (Doppelganger) for name→handle
                            impersonation, raising executive_impersonation alerts
alerts                    ← Platform alerts. `operation_movement` (migration 0347 rebuilt the table for the
                            alert_type CHECK): org-private (`org_id` set), raised by NEXUS's
                            `lib/operation-movement-alerts.ts`, medium severity, source_type
                            'infrastructure_cluster' / source_id = cluster id. Strict gate: new IP or new ASN
                            (serial-only never), cluster brand fan-out ≤ 25, no `MULTI_TENANT_ASNS` ASN in the
                            current/new set, cluster not retired, org holds `threat_actor`, ≥ 3 active threats
                            on the org's brand in the cluster and ≥ 1 of THAT brand's threats on the new
                            infrastructure. 168h dedupe per (org, brand, cluster) inside createAlert's atomic
                            insert (`dedupeBySource.withinHours` + `matchOrgAndBrand`, `lib/alerts.ts`).
                            `details` = brand-scoped counts/ASNs only (never cluster id/name, IPs, serials).
                            Non-fatal; a failure deliberately under-emits (the movement is not re-emitted).
                            `campaign_impacts_brand` (Strategist, `lib/alert-fanout.ts`): ORG-PRIVATE since
                            2026-12-04, one per (org, brand, campaign) forever — dedupeBySource with
                            `matchOrgAndBrand` + `alsoMatchBrandWide`, so a legacy brand-wide (org_id NULL)
                            row for the brand + campaign blocks it too. Only for orgs entitled to
                            campaign alerts (suspended orgs still get rows — outbound delivery is gated): Enterprise (`COALESCE(NULLIF(plan_id,''), plan) = 'enterprise'`)
                            or `organizations.campaign_alerts_override = 1` (migration 0348, set by the
                            super_admin `PATCH /api/admin/organizations/:orgId`), AND billing entitled —
                            the syncOrgModulesToPlan policy, `isBillingEntitled` / `billingEntitledSql`
                            (`lib/entitlements.ts`): trialing / active, or hand-provisioned 'unbilled' (no
                            stripe_subscription_id); past_due, cancelled and an incomplete checkout are not,
                            override included. The org reads add `campaign_alerts_billing_ok` (false = the
                            billing state, see `billing_status`, is why). The single definition is
                            `lib/campaign-alert-entitlement.ts`. Every tenant alert read (tenantData list /
                            count / detail / PATCH / bulk / dashboard / brand detail, investigations,
                            takedown source, brand-admin dashboard, tenant-open-alerts, tenant digest)
                            appends `campaignAlertVisibleForOrgSql`, hiding legacy and left-over campaign
                            alerts from a non-entitled org; ops `/api/alerts*` is unchanged. New campaigns fan
                            out after their threats are linked (the fan-out resolves brands via campaign_id);
                            so does the escalation path. The fan-out's deadline is min(60 s, Strategist head
                            deadline). The PATCH audits `org_plan_changed` and the override only on an actual
                            change, and drops the org's tenant dashboard + open-alert-count KV keys when the
                            entitlement flips.
                            `threat_actor_targeting_brand` (`lib/threat-actor-alerts.ts`, run at the end of
                            the attributor, hour % 4 === 1): a KV keyset sweep (`threat_actor_alerts:cursor`,
                            (observed_at, id), one seek per source on idx_attribution_source, rows < 2 min old
                            left for the next run, first run looks back 7 days) over NEW `threat_attributions`
                            rows from every writer (OTX feed, news, staff, OTX inheritance). Org-private, orgs
                            holding `threat_actor` (suspended included — delivery is gated), the actor must exist, ≥ 1 ACTIVE threat of the brand
                            linked to the actor; 720h dedupe per (org, brand, actor); severity high for
                            confirmed/high confidence, low for low, else medium. The actor is NAMED only when
                            known (canonicalActorName registry or a curated `threat_actors.source='manual'`
                            row, then strict charset [A-Za-z0-9 .-_()'] ≤ 80) — else "an actor reported in
                            community threat intelligence" with details.actor_name null. Inherited rows
                            (tat_otxinherit_ / metadata.inherit_origin='otx') read as OTX community reporting
                            extended by Averrow correlation (`attribution_source: 'otx_inherited'`).
                            threat_count is exact up to 1000 ("1000+"), counted from the smaller side (actor
                            links vs the brand's active threats). Candidates run in row order; the cursor
                            keeps the finished prefix on a budget / retry-deadline stop.
                            `details` = actor_id, actor_name, attribution_source,
                            confidence, threat_count, first_observed_at — never pulse ids / names / tags.
                            The old `threat_actor_targets` writer (never called) was deleted.
agent_runs                ← Agent execution log
agent_events              ← Inter-agent event queue
agent_outputs             ← AI-generated insights
campaigns                 ← Threat campaign groupings
infrastructure_clusters   ← NEXUS operation clusters. retired_reason 'superseded' / 'shared_infra' = retired, NOT
                            an operation (migration 0303; lib/cluster-status.ts) — every list/count/attribution
                            read filters them with notRetiredClusterSql() (retired_reason IS NULL), even when it
                            also filters status. PROD TABLE PREDATES MIGRATIONS and carries
                            CHECK (status IN ('active','dormant','disrupted')): NEVER write or add another
                            status value (the first 0303 did and failed the deploy); widening the CHECK needs a
                            table rebuild (unsafe under D1's enforced FKs). 0136 reproduces the CHECK so
                            fresh DBs and every migration-derived test schema reject a bad status.
                            country_counts = top-20 {CC: n} (migration 0302)
organizations             ← Multi-tenant org layer
org_members               ← Org membership + roles
investigations            ← Tenant case object (groups signals/threats/takedowns)
investigation_items       ← Polymorphic case membership (alert|threat|takedown)
investigation_notes       ← Per-case notes timeline
```

### Side-DB tables:
```
DNS_QUEUE_DB (trust-radar-dns-queue):
  dns_queue               ← Drainable "needs DNS resolution" set (~17K rows).
                            Populated by lib/dns-queue-reconciler.ts (PR-BI
                            cursor-paginated incremental enqueue, KV cursor at
                            `reconciler:dns_queue:cursor`). Drained by
                            lib/dns-backfill.ts in the Navigator cron. Stale
                            rows (threat flipped inactive after enqueue) are
                            swept once per day at hour===0 by
                            lib/dns-queue-reaper.ts. Reads come from this DB;
                            ip_address writes go back to threats.

GEOIP_DB (geoip-db):
  geo_ip_ranges           ← MaxMind GeoLite2-City ranges (~3.76M rows). Queried by
                            Cartographer Phase 0.5. Loaded by the GeoipRefresh
                            workflow as an in-place DIFF (writes only changed/new/
                            deleted rows, matched via geo_ip_ranges.row_hash) on the
                            weekly refresh, with a ~quarterly full shadow rebuild for
                            GC (geo_ip_refresh_log.mode = 'diff' | 'full' | 'no-op').
                            Diff replaced the per-release full 3.76M-row rebuild that
                            was 61% of all account D1 writes — see lib/geoip-import.ts
                            (runGeoipDiffImport) + workflows/geoipRefresh.ts.
  geo_ip_refresh_log      ← Per-import audit + workflow self-heal log (FC reads
                            for stuck-workflow detection). `mode` records which
                            strategy each refresh used; `rows_deleted` tracks diff
                            deletions.

TELEMETRY_DB (averrow-telemetry), migrations-telemetry/:
  agent_runs, agent_configs, agent_events, agent_activity_log, agent_approvals,
  agent_outputs, feed_configs, feed_status, feed_pull_history, budget_ledger,
  budget_config, agent_budget_rollups
                          ← Copy of the core wave-1 tables (Track B1), in three
                            families on their own flags: agent-runs (first six —
                            agent_outputs joined in wave 2 —
                            `db_route:telemetry`, B1c), feeds (feed_*,
                            `db_route:telemetry:feeds`) and budget (budget_* +
                            agent_budget_rollups, `db_route:telemetry:budget`), B1d.
                            A family is written here once its flag = 'telemetry'
                            and read as a telemetry ∪ core union
                            (lib/telemetry-read.ts). migrations-telemetry/
                            must mirror core migrations for wave-1 tables
                            (test/telemetry-schema-parity.test.ts) — data
                            migrations included (test/telemetry-migration-guard.test.ts).

ARCHIVE_DB (averrow-archive), migrations-archive/:
  threat_archive_index    ← One row per threat archived to R2 THREAT_ARCHIVE
                            (id, shard_key, archived_at, last_status, created_at,
                            last_seen). Unused yet.
```

---

## 9. PR and Merge Workflow

```bash
# After every session:
cd packages/averrow-ops && npx tsc --noEmit
git add -A
git commit -m "type(scope): description"
git push origin HEAD
```

Commit format:
```
feat(scope):      new feature
fix(scope):       bug fix
refactor(scope):  cleanup, no behavior change
docs(scope):      documentation only
chore(scope):     build, deps, config
```

Examples:
```
feat(brands): add favicon support to DimensionalAvatar
fix(sidebar): exact active state matching on all NavLinks
refactor(restructure-r2): rebuild Card + Button + Badge to CSS vars
docs(claude): update standing instructions for restructure
```

---

## 9a. Merge Policy — Claude Merges (owner decision 2026-10-05)

The owner no longer merges PRs by hand. **The orchestrating Claude session
decides when a PR merges and merges it.** This is standing authorization:
don't ask "should I merge?" for a PR that meets the criteria below.

**Who may merge**
- Only the **orchestrator** (the main session driving the work), and only
  PRs from the branch this session was assigned (every Claude session pushes
  as the same GitHub user, so the branch, not the author, says whose PR it
  is) or that the owner asked it to drive. Never another session's or a
  person's PR.
- **Subagents never merge**, never mark a PR ready for review, never tag
  and never push to `master`. They build, test, review and report; the
  orchestrator integrates, commits, and decides.

**Merge when ALL of these hold on the current head SHA**
1. Every CI check run is `completed` + `success`. No check still running,
   no red, no skipped-to-pass. (A check that its own trigger rules skip,
   e.g. a path-filtered job that didn't apply, is fine.) Never merge red; never skip, disable or
   quarantine a test to get green (§1A: failures go back to the owner of
   the code).
2. `mergeable_state` is `clean`: no conflicts. Resolve conflicts by merging
   `master` into the branch, then re-run the gate.
3. The §1A pipeline ran for the change, or the change was legitimately
   skippable under §1A (trivial edit, pure docs/changelog; the local gate
   still has to pass for any touched code):
   - the local gate passed (typecheck + `check:resource-drift` + tests for
     every touched package; `qa-verifier` for non-trivial changes);
   - the required review lanes ran: `code-reviewer` for any non-trivial
     diff, `appsec-reviewer` when it touches auth/RBAC/sessions/data
     exposure, `design-reviewer` when it changes UI;
   - **no unresolved blocking finding**: every High/Medium correctness or
     security finding is fixed and re-verified. Low/polish items may ship
     only if they are listed as follow-ups in the PR description.
4. No open human review thread and no "changes requested" review.
5. The PR description matches what is actually in the diff.

**How to merge**
- If branch protection reports `mergeable_state: blocked` because it wants a
  human approval, don't try to approve or bypass it: say once that the PR is
  green, reviewed and waiting only on that approval.
- Take the PR out of draft, then merge with `merge_method: "merge"`
  (merge commits are this repo's convention) and `expectedHeadSha` set to
  the SHA you verified, so a late push can't slip in unverified.
- Prefer small PRs merged as each goes green over one long-lived PR.
  Once a PR is merged it is finished: follow-up work restarts the branch
  from the new `master` and opens a new PR.

**After merge**
- Check the `Deploy — Averrow Worker` run (`deploy-radar.yml`) for the
  merge commit, including the migration step. A failed deploy is work
  now: fix forward in a new PR, or tell the owner exactly what is blocked.
- If `platform-version.json` changed, `tag-release.yml` creates the
  `vX.Y.Z` tag automatically (no manual tagging). If the version bump
  merged in an earlier PR, run the workflow manually (`workflow_dispatch`).
- Tell the owner what merged, in one short summary.

**Do NOT auto-merge; get the owner's explicit OK first** when the PR:
- drops, rebuilds or rewrites existing tables/columns, or deletes or
  overwrites user data (additive migrations — new tables, `ADD COLUMN`,
  non-destructive backfills — are fine);
- changes `wrangler.toml` bindings, secrets, cron schedules, or platform
  switches (`AI_MODE`, `ABUSE_AI_PROVIDER`), or adds a paid external service;
- widens access (a role gains permissions, an endpoint loses a guard, a
  tenant boundary changes);
- changes pricing, billing/Stripe behaviour, or legal/policy content
  (privacy, terms, DPA);
- bumps the MAJOR version;
- changes CI or deploy workflows (`.github/workflows/**`) or the rules that
  govern merging and agents (this §9a, §1A, `docs/CLAUDE_SUBAGENTS.md`,
  `.claude/agents/**`), so a session can never widen its own authority or
  drop a required check and merge that itself;
- is something the owner said to hold.
For these, get the PR green and fully reviewed, then ask once, with
the exact risk stated.

---

## 9b. Versioning & Changelogs

Single **platform version** `MAJOR.MINOR.PATCH`, source of truth
`/platform-version.json` (currently `4.0.0` — the v4 redesign line).

- **MAJOR** — re-architectures / paradigm shifts (curated, e.g. v4).
  **MINOR** — new user-facing features (`feat`).
  **PATCH** — fixes / improvements (`fix`/`perf`/`refactor`).
- Injected at build: the version is a Vite `define` (`__APP_VERSION__`); the
  commit SHA and build time are index.html `<meta>` tags (`buildMeta()`,
  `packages/shared/scripts/build-meta.ts`), never `define`d into the JS, so the
  bundle hash changes only with app code (see each app's `vite.config.ts` +
  `src/lib/version.ts`) and shown to **every
  logged-in user** in both apps' sidebars as `vX.Y.Z · <sha>`. The SHA
  auto-updates every deploy.
- **Three changelog registers, three audiences:**
  1. **Public** — `packages/averrow-marketing/src/data/changelog-entries.ts`
     (`/changelog`). **Generic, non-proprietary** — no internal codenames /
     infra / architecture.
  2. **Staff (internal)** — root `CHANGELOG.md`, detailed; may reference
     internals.
  3. **Tenant (in-app)** — customer register (same non-proprietary rule as
     public) + a notification when a new version is applied. *(In-app tenant
     changelog UI + applied-notification + the `platform_releases` contract
     history table are the remaining versioning slices.)*
- When shipping a user-facing release: bump `/platform-version.json`, add a
  public + staff changelog entry (strip proprietary detail from the public
  one). The `vX.Y.Z` tag is created automatically on `master` by
  `.github/workflows/tag-release.yml` when the version change merges (§9a).

---

## 10. Platform Diagnostics (Live Health Checks)

Claude Code can assess live platform health by calling the diagnostics endpoint.
This replaces manual D1 queries and gives full visibility into feeds, agents,
enrichment pipeline, and AI spend.

### How to run

```bash
# Requires AVERROW_INTERNAL_SECRET in environment
./scripts/platform-diagnostics.sh        # default 6-hour window
./scripts/platform-diagnostics.sh 24     # 24-hour window
```

### What it returns

The endpoint `GET /api/internal/platform-diagnostics?hours=N` returns:

| Section | Key metrics |
|---|---|
| `enrichment_pipeline` | `stuck_pile` (enriched but no geo), `cartographer_queue` (Phase 0 backlog, private IPs excluded), `cartographer_queue_raw` (unfiltered, for comparison), `private_ip_inflation`, `enriched_last_hour`, `enriched_last_24h`, `needs_dns`, `total_enriched`, `total_threats`, `active_threats` |
| `feeds.per_feed[]` | Per-feed: `pulls`, `success`, `partial`, `failed`, `failure_rate_pct`, `records_ingested`, `last_success_at`, `last_failure_at`, `enabled`, `paused_reason` |
| `feeds.at_risk[]` | Feeds approaching auto-pause threshold (>=60% of consecutive failure limit). Shows `pct_to_auto_pause`. |
| `feeds.recent_errors[]` | Last 20 failed pull error messages with timestamps |
| `agent_mesh.per_agent[]` | Per-agent: `total_runs`, `success`, `partial`, `failed`, `running`, `last_completed_at`, `last_error`, `total_records_processed`, `avg_duration_ms`, `dispatch_source` (`agent_runs` or `workflow`), `cooldown_skipped` (workflow-only), `legacy_inline` (only when an agent has BOTH workflow runs AND historical `agent_runs` rows — e.g. nexus pre-PR-D inline-recovery rows). Workflow-dispatched agents (currently just nexus) read from `agent_activity_log` event types `workflow_dispatched` / `batch_complete` / `workflow_dispatch_failed` / `workflow_cooldown_skip` rather than `agent_runs`. The query is a bare `GROUP BY agent_id` over `agent_runs` with no registry allowlist, so handler-dispatched writers that aren't a registered `AgentModule` (e.g. `daily_briefing`, see `docs/AI_AGENTS.md`) surface here too. |
| `agent_mesh.stalled[]` | Runs stuck in 'running' state >15 minutes |
| `agent_mesh.paused[]` | Every `agent_configs` row with `enabled = 0` (tripped breaker `auto:consecutive_failures` or manual): `paused_reason`, `paused_at`, `hours_paused`, `paused_after_n_failures`, `last_error`. Paused agents write no `agent_runs`, so they are absent from `per_agent` — read this block. |
| `cron_health[]` | `navigator` (+ historical `fast_tick`), `flight_control`, `orchestrator` run counts + success rate |
| `backlog_trends` | Per-pipeline: `current`, `previous`, `trend` (negative = draining) |
| `ai_spend_24h` | Per-agent: `calls`, `input_tokens`, `output_tokens`, `cost_usd`. Says what AI *cost*, not whether it *works* — a zero-cost window is identical for "nothing to classify" and "every call HTTP 400". Read `ai_health` for that. |
| `dmarc_ingest` | Hosted DMARC aggregate reporting (endpoint_version 18, additive): `reports_24h` (stored `dmarc_reports`), `verified_reports_24h` (`verified = 1`), `incomplete_reports_24h` (`processed <> 1`: writing or records failed), `last_report_at` (newest of last stored report / last enrollment report), `enrolled_brands` (`dmarc_enrollment` rows), `rollup_pending` (`rolled_up_at` NULL, processed 0 or 1; Navigator catches up ≤3/tick), `dropped_unenrolled_24h` (`unenrolled` only), `dropped_no_brand_24h`, `dropped_24h{no_brand,ineligible_brand,unenrolled,rate_limited,duplicate,unparseable,out_of_window,error}` (hourly KV buckets, best-effort; `error` = receiver threw). `verified_reports_24h` stays 0 until `TRUSTED_AUTHSERV_IDS` is populated (ships empty) — see the enablement procedure in `docs/EMAIL_ROUTING_RUNBOOK.md`. All zeros until the `*._report._dmarc.averrow.ca` TXT and the Email Routing rule exist. |
| `ai_health` | Is AI *working* (`ai_spend_24h` only says what it cost): `last_ledger_row_at`, `hours_since_last_call` (newest `budget_ledger` row = last SUCCESSFUL call; `null` = empty), `window_hours`, `per_agent[]` (`attempted`, `succeeded`, `skipped`, `last_run_at`, `first_failure_kind`, `first_error`), `agents_all_failing[]` (`attempted > 0`, `succeeded = 0`). Only counter-instrumented agents appear (analyst, observer, narrator, campaign_hunter) — absent ≠ healthy. Under `AI_MODE=rules_only` every call is a skip, so `attempted` stays 0 and `hours_since_last_call` grows without it being an outage. See §6 "AI-call health". |
| `platform_totals` | `brands`, `providers`, `campaigns`, `clusters`, `feeds_enabled`, `feeds_disabled` |
| `brand_count_drift` | Last cube_healer reconciliation of `brands.threat_count` AND `brands.active_threat_count` in one pass (`brandsChecked`, `drifted`, `fixed`, `checked_at`). Persistent large `drifted` = a brand-link writer is skipping the counter bump — see `lib/brand-count-reconciler.ts`. |
| `page_analysis` | Page-content scorer health + Lane 3 shadow telemetry over the analyzed `lookalike_domains` population. Cloaking (Wave 3, rec 4): `walls_observed`, `wall_rate_pct`, `by_family[]` (GROUP BY `page_anti_bot_wall`, migration 0260) — rising `wall_rate_pct` = growing crawler blind spot. **`fetched_ok` is a misnomer kept for contract stability**: it counts every row the pass has touched, successes and failures alike — `by_fetch_outcome[]` is the actual success/failure split (inferred from `page_ai_signals` being non-NULL, so rows last analyzed before migration 0264 read as `not_scored_*` until their next pass). `truncated: true` means the population exceeded `PAGE_DIAG_ROW_LIMIT` and **every number in the block is then a lower bound**. Lane 3 shadow blocks (migration 0264), structurally separate by design: `ai_build.*` (`scored`, `any_fired`, `by_signal[]` with rates, `class_a_cap_hits`, `escalations_attributable` — the metric that decides whether Class A is promoted or demoted to metadata — `escalations_any`, `persisted_delta_drift`, which is stale-weight-table detection and should decay on the 24h cadence; a value that doesn't is a writer bug), `exfil.*` (`by_sink_host[]`, `distinct_sink_ids`, `sink_ids_per_firing` — far below 1.0 means one operator running many kits, the clustering finding this lane exists to produce), `generator.by_token[]` (builder mix, weight 0). No rate is actionable below n=30. See `lib/page-fetch.ts` / `lib/page-phishing-scorer.ts` and `docs/LANE3_AI_BUILD_ARTIFACTS_SPEC.md` §6. |
| `velocity` | Weaponization-velocity distribution (Wave 3, rec 5) over `threats.weaponization_flag` (migration 0259): `by_flag[]` (`very_fast`/`fast`/`normal`/`not_computable`), `total`. Metadata/evidence only — never gates alert-triage/alert-ai-judge. **Read from KV only** (2026-11-23): Navigator computes it as a resumable rowid-chunk walk advanced ≤ 60 s on each of 4 ticks a day (05:45/09:45/17:45/21:45 UTC; `lib/velocity-diag.ts`, see §6 Navigator) and stores it only when a walk finishes (~2 ticks, 4h apart; stored at 09:45 / 21:45), so it is normally at most ~16h behind the table and stays servable 72h; none stored yet → `velocity: null` + `velocity_error`. The old in-request GROUP BY (~3.3M rows) spent D1's 10 s window itself and the sections after it (`dmarc_ingest`, `recent_platform_alerts`) failed overloaded. |
| `d1_hourly` / `d1_attribution_hourly` | Spike-hour attribution (endpoint_version 16). `d1_hourly[]`: per-UTC-hour account-wide `rows_read` / `rows_written` across every D1 database (+ `per_database[]`), window = `hours` capped at 48. `d1_attribution_hourly.hours[]`: the same hours' top Analytics Engine endpoints from `lib/d1-meter.ts` — `agent:<id>` (every `executeAgent` run) + `agent:<id>:bg` (its waitUntil tail), `agent:navigator:warm_<phase>:<slug>` (Navigator's page-load warms, one row per warm target since 2026-12-03 — per phase from 2026-11-23 — e.g. `agent:navigator:warm_B:threats_inflow_7d`), `cron:<expr>` (scheduled invocation) + `cron:<expr>:bg` (its waitUntil tail), `workflow:<name>` (per step; not `geoip_refresh`, deliberately unmetered). Meter layers are exclusive — an agent dispatched by a cron invocation, by Flight Control or by a Workflow is counted only in its own `agent:` rows, so `cron:` / `workflow:` rows hold only non-agent work and all per-job rows are disjoint and can be summed; that hour's `d1_hourly.rows_read` minus the sum is unmetered traffic (HTTP handlers, the GeoIP import). The inline-vs-`:bg` split of one layer is by time, not by job. Metering needs the `AE` binding; it is a no-op without it. Both AE readers group by `blob2` and fold the record weight in code (`foldAeRecordCount`: a `''` point counts `_sample_interval`, any store point `_sample_interval * double6`) — AE SQL answered HTTP 422 to the `if(blob2 = '', 1, double6)` form; an AE error now carries the head of AE's response body. `d1_attribution_24h` (24h top 40, sample-interval-weighted) carries the same labels next to the per-handler ones. **Warm roll-up (endpoint_version 20):** the 31 per-target warm labels can each fall below the top-N cut, so each `d1_attribution_hourly.hours[]` row and `d1_attribution_24h` carry an additive `rollups` array with one `agent:navigator:warm (roll-up)` row (`rollup: true`, `targets` = labels folded) summing every `agent:navigator:warm_*` label incl. `:bg` over the FULL list. It overlaps `endpoints` / `by_endpoint` — never add the two. The Databases page edge graph (`parseEndpointLabel`, `lib/db-health.ts`) folds them into one `navigator:warm` source. Slugs derive from the target's path text, so editing a warm's query string renames its label. `d1_top_queries_24h` is SAMPLED per-query data — see `d1_top_queries_note`; confirm a rare query's frequency before acting on it. |
| `_meta` | `db_clock_utc` (verify timezone), `window_hours`, `generated_at` |

**Overload-safe (endpoint_version 17, 2026-11-08; 18 on 2026-11-14 only adds `dmarc_ingest`, which is one of the sequential soft sections):** main-DB reads run one at a
time, and a section whose read fails falls back to empty/zero/null and adds a
top-level `<section>_error` key (e.g. `agent_mesh_error`) instead of a 500 —
check for `*_error` keys before trusting a zero. Full-table sections are
KV-cached with a single-flight refill: `enrichment_pipeline` 30 min (so
`enriched_last_hour` can lag ~30 min), `platform_totals` and `alerts.by_tier`
1 h (`platform_totals.brands` reads the shared `count.brands.total` counter,
1 h), `cartographer_exhausted_by_feed` 5 min. A read rejected by D1's overload
window is retried once after 10.5 s (`diagOverloadRetrier`, at most 2 retries
per request, so a call can take up to ~21 s longer); any other error fails
the section at once. The windowed `agent_mesh` / `feeds` rollups use a plain `started_at >= …` range served by `idx_agent_runs_started` / `idx_feed_pulls_started` (migration 0319). Before v17 the endpoint itself
fired ~40 concurrent reads and could trip D1's 10 s overload window on its own.

This table is a curated subset for common health-check reading, not an
exhaustive schema of the endpoint's response — several other blocks exist
(`dns_queue_parity`, `dns_queue_stability`, `alerts.by_tier`, etc.); read
`handlers/diagnostics.ts` for the full shape.

### When the user asks for a health check

If the user says **"run diagnostics"**, **"check platform health"**, **"how's the platform"**,
or **"assess the platform"**:

1. Run `./scripts/platform-diagnostics.sh` (or `./scripts/platform-diagnostics.sh 24` for a wider window)
2. Parse the JSON response
3. Report findings organized by priority:
   - **Critical:** stuck_pile > 0, feeds at_risk with pct_to_auto_pause >= 80%, stalled agents, `agent_mesh.paused[]` non-empty (agent circuit-broken/paused — quote `paused_reason` + `last_error`), failed cron, `ai_health.agents_all_failing` non-empty (AI outage — quote `first_error`)
   - **Warning:** feeds with failure_rate > 50%, enriched_last_hour < 20, cartographer_queue growing, `ai_health.hours_since_last_call` > 2 (or `null`) — benign only if every `per_agent[].attempted` is 0 AND ingestion is genuinely quiet; a silent ledger on a platform that is ingesting threats is suspect, not healthy
   - **Healthy:** everything else — summarize briefly
4. If enriched_last_hour looks suspiciously low, note it may be mid-cycle and suggest re-checking in 15 min
5. Compare `cartographer_queue` vs `cartographer_queue_raw` to flag private IP inflation

### Auth setup

The script requires `AVERROW_INTERNAL_SECRET` in the environment. This is the same
secret used by `/api/internal/agents/:name/run` and other internal endpoints. Set it:

```bash
export AVERROW_INTERNAL_SECRET="<from Cloudflare Worker secrets>"
```

The endpoint is also available at `/api/admin/platform-diagnostics` with super_admin JWT auth
for browser access.

---

## 11. What NOT to Build Without Explicit Instruction

- New npm packages without checking if existing ones cover the need
- New API endpoints for data derivable client-side
- Loading skeletons on views that already have them
- Refactoring working code during a bug fix session — one thing at a time
- Old design tokens (`glass-card`, `bg-cockpit`, `text-parchment`) in new files
- Duplicate utility functions — check `src/lib/` first
- `console.log` in production — use `agent_runs` error logging

---

## 12. Session Checklist (Before Marking Complete)

- [ ] `npx tsc --noEmit` passes in `packages/averrow-ops`
- [ ] New API endpoints added to `docs/API_REFERENCE.md`
- [ ] New agent logic follows `agent_runs` + `agent_events` pattern
- [ ] `RESTRUCTURE_SPEC.md` updated if architecture decisions were made
- [ ] Commit message follows `type(scope): description` format
- [ ] Pushed to feature branch (not master directly)
- [ ] When docs reference files, verified the files exist at the stated path
- [ ] When a task assumes current-state behavior, verified it in code (grep for the function, check cron schedule against wrangler.toml, confirm the agent actually runs)

---

## 13. Platform Context

Averrow is a **threat actor intelligence platform** — not just brand protection.

The goal: identify WHO is conducting attacks, HOW they operate, WHERE they move
infrastructure, and get ahead of them. Threats are evidence. Patterns are the product.

**Customer ROI:**
- Replaces 2–3 security analyst headcount
- Protects brand equity (irreplaceable once damaged)
- Protects customers (the real victims of impersonation attacks)
- Quantifiable: analyst-hours replaced, takedowns completed, exposure prevented

**The rule:** SQL does correlation. AI does narrative.
Never pay AI tokens to do what `GROUP BY` can do in 50ms.

**Pricing:** Free | Professional $1,499/mo | Business $3,999/mo | Enterprise
**Positioning:** Global (not Canada-first). Straight threat-intelligence + brand-protection messaging — **no aviation/military framing** in customer-facing copy (the Avro Arrow heritage narrative was removed from About in Jun 2026; agent role labels are reframed by function). The "Averrow" name is retained as the legal brand; its aviation derivation is no longer narrated. Internal agent code names (Sentinel/ASTRA/Observer/Navigator/Blackbox/Pathfinder) are unchanged.
**Parent company:** LRX Enterprises Inc. (Canadian-incorporated)
**Domains:** averrow.com (primary), averrow.ca (Canadian market)
