/**
 * Notification creation with rate limiting + push delivery.
 *
 * Three-layer gate (per FarmTrack pattern):
 *   1. Platform (`platform_config.push_enabled` + VAPID configured)
 *   2. Per-user pref:
 *        - userToggleable event flag in `notification_preferences` (e.g. brand_threat)
 *        - global channel flag for push (`push_notifications`)
 *   3. Quiet hours (`notification_preferences.quiet_hours_*`) —
 *        suppress PUSH only; in-app row always writes.
 *        Critical-severity events break through quiet hours when
 *        `critical_breakthrough = 1`.
 *
 * The event list, dedup windows, and which events are user-toggleable all
 * live in `notification-events.ts` — that module is the single source of
 * truth. Add new events there, never here.
 *
 * Signature change in PR 3a: the first arg is now `Env` (not `D1Database`)
 * so we can also reach the VAPID secret + read platform_config. Callers
 * are updated in lock-step. The function still writes the same in-app
 * `notifications` row it always did; push delivery is a NEW side effect
 * that fires after the in-app insert succeeds.
 */

import { isOrgActiveForDelivery } from "./org-status";
import type { Env } from '../types';
import {
  NOTIFICATION_EVENT_DEDUP,
  NOTIFICATION_EVENTS,
  USER_TOGGLEABLE_EVENTS,
  type NotificationEventKey,
  type NotificationSeverity,
} from '@averrow/shared';
import {
  dispatchPush,
  isInQuietHours,
  isStickyPushType,
  pushDeliveryOutcome,
  type PushPayload,
  type QuietHoursPrefs,
} from './push';
import { SUBSCRIBER_MAY_WATCH_BRAND_SQL } from './brand-subscription-access';
import { ACTIVE_ORG_SQL } from './active-org-sql';

// Re-exported for callers that already imported these names.
export type NotificationType = NotificationEventKey;
export type Severity = NotificationSeverity;

const KNOWN_EVENT_KEYS: ReadonlySet<NotificationEventKey> = new Set(
  NOTIFICATION_EVENTS.map((e) => e.key)
);

const USER_TOGGLEABLE_EVENT_KEYS: ReadonlySet<NotificationEventKey> = new Set(
  USER_TOGGLEABLE_EVENTS.map((e) => e.key)
);

interface CreateNotificationOpts {
  userId?: string | null;
  type: NotificationType;
  severity: Severity;
  title: string;
  message: string;
  link?: string;
  metadata?: Record<string, unknown>;

  // ── N3 additions (NOTIFICATIONS_AUDIT.md §10) ────────────────────────
  /**
   * Audience routing. Defaults to 'tenant'. When 'tenant' + a brandId is
   * resolvable (from `brandId` arg or `metadata.brand_id`), recipients
   * are users with a notification_subscriptions row at level != 'ignored'
   * for that brand — `client` subscribers only while an org they actively
   * belong to owns the brand (SUBSCRIBER_MAY_WATCH_BRAND_SQL; staff are
   * unaffected). When 'super_admin', recipients are all users with
   * role='super_admin'. When 'all' (legacy), every active user — kept
   * for compatibility with system-wide events.
   */
  audience?: 'tenant' | 'super_admin' | 'team' | 'all';
  brandId?: string | null;
  orgId?: string | null;
  /**
   * Optional recipient filter for audience='tenant'. When set, brand
   * subscribers are additionally required to be ACTIVE org_members of this
   * org — for events whose payload belongs to one org (e.g. an abuse-mailbox
   * capture) even though it is keyed by a brand other orgs also monitor.
   * The org itself must be active (`ACTIVE_ORG_SQL`): a suspended org's
   * restricted event reaches no subscriber. The opted-in super_admin firehose half of the tenant audience is
   * unaffected. Ignored for every other audience.
   */
  restrictToOrgMembers?: string | number | null;
  /**
   * Static template fields (Q5). Surfaced in the UI as "Why am I seeing
   * this?" / "What should I do?".
   */
  reasonText?: string;
  recommendedAction?: string;
  /**
   * Dedup key. When present, replaces the legacy metadata-LIKE dedup
   * scan. Format: `<type>:<entity_id>` — e.g. `brand_threat:brand_42`.
   */
  groupKey?: string;
}

// Per-event toggle columns, derived from the registry so every
// user-toggleable event's opt-out is actually honored at send time (a
// hand-maintained list here silently ignored the toggles added later).
const USER_TOGGLEABLE_PREF_SELECT = USER_TOGGLEABLE_EVENTS
  .map((e) => `np.${e.key}`)
  .join(', ');

interface UserPrefRow extends Partial<Record<NotificationEventKey, number | null>> {
  // Per-event toggles come from the extended Record. `null` when row
  // doesn't exist (defaults-if-absent).
  // Global channel + DND (v1 — legacy)
  push_notifications?: number | null;
  quiet_hours_start?: string | null;
  quiet_hours_end?: string | null;
  quiet_hours_tz?: string | null;
  critical_breakthrough?: number | null;
  // NX6 fix: v2 fields joined so the push gate can use the modern
  // source-of-truth. The NX5 preferences UI writes push_severity_floor
  // (NotificationPreferencesV2) but the legacy v1 push_notifications
  // column was the gate — so users who toggled push via the new UI
  // never actually received pushes.
  v2_push_severity_floor?: string | null;
  v2_quiet_hours_start?: string | null;
  v2_quiet_hours_end?: string | null;
  v2_quiet_hours_timezone?: string | null;
  v2_critical_bypasses_quiet?: number | null;
}

const SEVERITY_RANK: Record<string, number> = {
  info: 0, low: 1, medium: 2, high: 3, critical: 4,
};

// Notification types that are valuable to tenant brand subscribers but
// not actionable by super_admins. These get the regular tenant recipient
// resolution (notification_subscriptions) but skip the super_admin
// show_tenant_notifications opt-in path — even when a super_admin has
// the firehose toggle on. Super admins can still view them per-brand
// in the admin alerts surface when investigating.
//
// `intel_recommended_action` is the canonical entry: DMARC=none + other
// hygiene callouts that only the brand owner can fix. Production audit
// on 2026-05-16 showed one super_admin receiving 538 of these in 24h
// for random unclaimed brands.
const TENANT_ONLY_TYPES: ReadonlySet<string> = new Set([
  'intel_recommended_action',
]);

/**
 * Synthetic service users are never recipients of AUDIENCE fan-out. They
 * have no devices and no human reading the inbox, so every broadcast just
 * wrote dead in-app rows plus (before the delivery-audit fix) false push
 * "succeeded" audit rows. The marker is the fixed id prefix used by
 * handleMintServiceJwt (`service_account_mcp`, handlers/auth.ts). The row's
 * stored role is an `analyst` placeholder (and was `super_admin` before
 * SECURITY_AUDIT O1), so role filters alone don't keep it out of the
 * 'team' / 'super_admin' audiences. An explicit `opts.userId` is honoured
 * as-is — this only filters audience resolution.
 */
export const SERVICE_ACCOUNT_ID_PREFIX = 'service_account_';

export function isServiceAccountUserId(id: string): boolean {
  return id.startsWith(SERVICE_ACCOUNT_ID_PREFIX);
}

/** Push payload for one notification row. Sticky (`requireInteraction`)
 *  only for STICKY_PUSH_TYPES — the key is omitted otherwise. */
export function buildNotificationPushPayload(
  opts: Pick<CreateNotificationOpts, 'title' | 'message' | 'link' | 'severity' | 'type'>,
  notificationId: string,
): PushPayload {
  const payload: PushPayload = {
    title: opts.title,
    body: opts.message,
    url: opts.link,
    tag: `${opts.type}-${notificationId}`,
    notificationId,
    severity: opts.severity,
    type: opts.type,
  };
  if (isStickyPushType(opts.type)) payload.requireInteraction = true;
  return payload;
}

export async function createNotification(env: Env, opts: CreateNotificationOpts): Promise<number> {
  // Defense-in-depth: refuse unknown event keys before we hit the SQL CHECK.
  if (!KNOWN_EVENT_KEYS.has(opts.type)) {
    return 0;
  }

  const db = env.DB;

  // NX5: per-type mute check. Super admin can silence a notification
  // type for N hours during an incident via /api/admin/notifications/mute.
  // Producers continue running; we suppress at recipient resolution
  // time so the mute is honored without changing the producer code.
  // Best-effort — if the mute table query fails, fall through and
  // deliver as normal (the audit row is the source of truth).
  try {
    const muted = await db.prepare(
      `SELECT 1 FROM notification_type_mutes
        WHERE type = ? AND user_id IS NULL AND muted_until > datetime('now')
        LIMIT 1`
    ).bind(opts.type).first<{ '1': number }>();
    if (muted) return 0;
  } catch {
    // Table may not exist in older test fixtures — ignore.
  }
  const metadataJson = opts.metadata ? JSON.stringify(opts.metadata) : null;

  // ─── Resolve audience + scope ────────────────────────────────────────
  // N1: audience is now effectively required. The legacy default was
  // 'tenant', which silently fell through to "all active users" when no
  // brandId was derivable — that's the bug that caused super-admins to
  // receive every campaign_escalation / agent_milestone / feed_health
  // ping. The new resolution path:
  //
  //   - opts.audience present  → use as-is.
  //   - opts.audience missing  → infer from brandId presence:
  //                              brandId set    → 'tenant'  (brand event)
  //                              brandId absent → 'team'    (staff-wide,
  //                                                          excludes clients)
  //
  // To explicitly broadcast to every active user including tenants, set
  // `audience: 'all'`. Don't omit the field hoping for that behavior.
  const brandId = (opts.brandId ?? (opts.metadata?.brand_id as string | undefined)) ?? null;
  const audience: NonNullable<CreateNotificationOpts['audience']> =
    opts.audience ?? (brandId ? 'tenant' : 'team');
  const groupKey = opts.groupKey ?? (brandId ? `${opts.type}:${brandId}` : null);

  // ─── Dedup ────────────────────────────────────────────────────────────
  // Prefer group_key (canonical, indexed). Fall back to legacy metadata
  // LIKE for callers that haven't been updated yet.
  //
  // PR-BM (2026-05-21): switched COUNT(*) → SELECT 1 ... LIMIT 1. The
  // dedup is a binary decision ("does any row exist in the window?"),
  // so counting every matching row is wasted work.
  //
  // PR-BN (2026-05-22): added ORDER BY created_at DESC. Post-PR-BM
  // diagnostics showed LIMIT 1 alone wasn't reducing rows/call (still
  // 21K rows/call) because the planner was scanning the full (type,
  // group_key) prefix and picking any row — not short-circuiting at
  // the newest. The explicit ORDER BY forces the planner to walk
  // idx_notifications_dedup (type, group_key, created_at DESC) in
  // sort order and seek the newest row first. With LIMIT 1 that's a
  // ≤1-row read whether dedup hits (returns the newest matching row)
  // or misses (newest is older than the window — no rows match).
  // Together the two clauses unlock the ~12M reads/day savings.
  if (groupKey) {
    const window = NOTIFICATION_EVENT_DEDUP[opts.type];
    const existing = await db.prepare(
      `SELECT 1 AS hit FROM notifications
       WHERE type = ? AND group_key = ? AND created_at > datetime('now', ?)
       ORDER BY created_at DESC
       LIMIT 1`
    ).bind(opts.type, groupKey, window).first<{ hit: number }>();
    if (existing) return 0;
  } else {
    const rateKey = getRateKey(opts);
    if (rateKey) {
      const window = NOTIFICATION_EVENT_DEDUP[opts.type];
      const existing = await db.prepare(
        `SELECT 1 AS hit FROM notifications
         WHERE type = ? AND created_at > datetime('now', ?)
         AND metadata LIKE ?
         ORDER BY created_at DESC
         LIMIT 1`
      ).bind(opts.type, window, `%${rateKey}%`).first<{ hit: number }>();
      if (existing) return 0;
    }
  }

  // ─── Resolve target users ─────────────────────────────────────────────
  let userIds: string[];
  if (opts.userId) {
    userIds = [opts.userId];
  } else if (audience === 'super_admin') {
    const users = await db.prepare(
      "SELECT id FROM users WHERE status = 'active' AND role = 'super_admin'"
    ).all<{ id: string }>();
    userIds = users.results.map(u => u.id);
  } else if (audience === 'tenant' && brandId) {
    // Per §10.2: subscriptions level 'ignored' opts the user out;
    // 'default' and 'watching' both receive (severity floor handled
    // separately downstream).
    //
    // Q3 / N5: super_admins with show_tenant_notifications=1 are
    // ALSO recipients regardless of subscription — they explicitly
    // opted into the tenant firehose.
    //
    // NX-push-uxr+1: types in TENANT_ONLY_TYPES (hygiene callouts the
    // super_admin can't action — e.g. intel_recommended_action for
    // brand DMARC=none) skip the super_admin half of the UNION. Brand
    // subscribers still receive them. Production audit showed a single
    // super_admin getting 538 DMARC-hygiene notifications in 24h about
    // random unclaimed brands they have no power to fix.
    const includeSuperAdmins = !TENANT_ONLY_TYPES.has(opts.type);
    // restrictToOrgMembers: subscribers must also be active members of
    // that org, and the org must be active — a suspended org's event goes
    // to no member (see the option's doc). A bound parameter, never inlined.
    const orgFilter = opts.restrictToOrgMembers !== undefined && opts.restrictToOrgMembers !== null;
    // Org-ownership filter (always on): a `client` subscriber receives a
    // brand's tenant content only while an org they actively belong to
    // owns that brand. Staff subscribers are unaffected. This neutralises
    // cross-tenant rows written before the PUT gate existed and rows left
    // behind when an org releases a brand or a member leaves.
    const subscriberSql = `SELECT DISTINCT u.id
           FROM users u
           JOIN notification_subscriptions ns ON ns.user_id = u.id
          WHERE u.status = 'active'
            AND ns.brand_id = ?
            AND ns.level != 'ignored'
            AND ${SUBSCRIBER_MAY_WATCH_BRAND_SQL}` + (orgFilter
      ? `
            AND EXISTS (SELECT 1 FROM org_members om
                          JOIN organizations o ON o.id = om.org_id
                         WHERE om.user_id = u.id
                           AND om.org_id = ?
                           AND om.status = 'active'
                           AND ${ACTIVE_ORG_SQL})`
      : '');
    const sql = includeSuperAdmins
      ? `${subscriberSql}
         UNION
         SELECT u.id
           FROM users u
           JOIN notification_preferences_v2 p ON p.user_id = u.id
          WHERE u.status = 'active'
            AND u.role = 'super_admin'
            AND p.show_tenant_notifications = 1`
      : subscriberSql;
    const binds: unknown[] = orgFilter ? [brandId, opts.restrictToOrgMembers] : [brandId];
    const users = await db.prepare(sql).bind(...binds).all<{ id: string }>();
    userIds = users.results.map(u => u.id);
  } else if (audience === 'team') {
    // Staff-wide: every non-client role. Used for cross-cutting agent
    // telemetry (feed health, agent stalls) where ops, SOC analysts,
    // sales, and support all want visibility, but tenant customers
    // (role='client') don't.
    const users = await db.prepare(
      "SELECT id FROM users WHERE status = 'active' AND role != 'client'"
    ).all<{ id: string }>();
    userIds = users.results.map(u => u.id);
  } else {
    // Explicit 'all' — every active user, tenants included. Reserved
    // for genuine cross-cutting events (platform maintenance, ToS
    // updates). Reaching this branch with audience='tenant' + no brandId
    // means the caller forgot to pass a brand; we log to console for
    // observability and broadcast staff-wide (NOT all users) to limit
    // the blast radius until the call site is fixed.
    if (audience === 'tenant' && !brandId) {
      console.warn(
        `[createNotification] type=${opts.type} requested audience=tenant but no brandId resolvable; downgrading to team broadcast`,
      );
      const users = await db.prepare(
        "SELECT id FROM users WHERE status = 'active' AND role != 'client'"
      ).all<{ id: string }>();
      userIds = users.results.map(u => u.id);
    } else {
      const users = await db.prepare("SELECT id FROM users WHERE status = 'active'").all<{ id: string }>();
      userIds = users.results.map(u => u.id);
    }
  }

  // Audience fan-out never targets synthetic service accounts (see
  // SERVICE_ACCOUNT_ID_PREFIX). Explicit opts.userId is left untouched.
  if (!opts.userId) {
    userIds = userIds.filter((id) => !isServiceAccountUserId(id));
  }

  // Org suspension: a notification tagged with a suspended org (opts.orgId)
  // reaches staff only — no customer row, so no customer push either (the
  // list / unread-count / digest readers hide such rows from clients too).
  // Fails closed: an unreadable org status is treated as suspended.
  if (opts.orgId !== undefined && opts.orgId !== null && userIds.length > 0
      && !(await isOrgActiveForDelivery(env, opts.orgId))) {
    const staff = await db.prepare(
      "SELECT id FROM users WHERE status = 'active' AND role != 'client'",
    ).all<{ id: string }>();
    const staffIds = new Set(staff.results.map((u) => u.id));
    userIds = userIds.filter((id) => staffIds.has(id));
  }

  // The last silent no-op in the chain. Every gate above returns 0 for a
  // reason it can state, but an EMPTY recipient list just falls through
  // this loop: no row, no throw, no log, and `created = 0` is
  // indistinguishable from "deduped". A platform alert whose audience is
  // 'super_admin' at a moment when no active super_admin exists (all
  // deactivated, role renamed, a fresh environment) therefore vanishes
  // completely. For the AI-outage alert in particular the silence IS the
  // defect being fixed, so make it audible.
  if (userIds.length === 0) {
    console.warn(
      `[createNotification] type=${opts.type} audience=${audience} resolved ZERO recipients — ` +
      `notification dropped. No row was written. Check that at least one active user matches ` +
      `this audience (super_admin => users.status='active' AND role='super_admin').`,
    );
    return 0;
  }

  let created = 0;
  for (const uid of userIds) {
    // Pull every pref we might need in one query — v1 (event flags +
    // legacy push toggle + DND) JOIN v2 (modern severity floors +
    // quiet hours). NX6 fix: prior versions queried v1 only, so the
    // push gate used the legacy push_notifications column even after
    // the NX5 UI moved users to the v2 push_severity_floor model.
    // Users who set their preferences in the new UI never got pushes
    // because v1.push_notifications stayed at 0/null.
    const pref = await db.prepare(
      `SELECT ${USER_TOGGLEABLE_PREF_SELECT},
              np.push_notifications,
              np.quiet_hours_start, np.quiet_hours_end, np.quiet_hours_tz,
              np.critical_breakthrough,
              pv.push_severity_floor      AS v2_push_severity_floor,
              pv.quiet_hours_start        AS v2_quiet_hours_start,
              pv.quiet_hours_end          AS v2_quiet_hours_end,
              pv.quiet_hours_timezone     AS v2_quiet_hours_timezone,
              pv.critical_bypasses_quiet  AS v2_critical_bypasses_quiet
         FROM users u
         LEFT JOIN notification_preferences    np ON np.user_id = u.id
         LEFT JOIN notification_preferences_v2 pv ON pv.user_id = u.id
        WHERE u.id = ?`,
    ).bind(uid).first<UserPrefRow>();

    // ── Gate 2a: per-event opt-out (only for user-toggleable events) ──
    if (USER_TOGGLEABLE_EVENT_KEYS.has(opts.type) && pref) {
      const eventEnabled = pref[opts.type];
      if (eventEnabled === 0) continue;
    }

    // ── Write the in-app row (always — DND doesn't suppress in-app) ──
    // Schema columns from migration 0127: id, user_id, brand_id, org_id,
    // audience, type, severity, title, message, reason_text,
    // recommended_action, link, state (defaults to 'unread'), group_key,
    // metadata. created_at + updated_at have DB defaults.
    const notificationId = crypto.randomUUID();
    await db.prepare(
      `INSERT INTO notifications
         (id, user_id, brand_id, org_id, audience,
          type, severity, title, message,
          reason_text, recommended_action, link,
          group_key, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      notificationId, uid, brandId, opts.orgId ?? null, audience,
      opts.type, opts.severity, opts.title, opts.message,
      opts.reasonText ?? null, opts.recommendedAction ?? null, opts.link ?? null,
      groupKey, metadataJson,
    ).run();
    created++;

    // ── Per-channel delivery audit (migration 0131) ─────────────────
    // The in_app row above always succeeds at this point (the INSERT
    // would have thrown otherwise). Record it so the delivery audit
    // can prove a notification reached at least one channel.
    await recordDelivery(env, notificationId, uid, "in_app", "succeeded", null);

    // ── Push delivery — best-effort, never fails the in-app write ──
    // Inline await is fine: dispatchPush parallelizes per-device sends
    // and each one has a 5s timeout (see lib/push.ts).
    const pushAllowed = await shouldSendPush(opts, pref);
    if (pushAllowed) {
      // Mark the attempt synchronously so the audit can see "push
      // attempted" even if the worker is killed before dispatchPush
      // resolves. dispatchPush's own per-device telemetry lives in
      // push_devices / push_delivery_log.
      await recordDelivery(env, notificationId, uid, "push", "attempted", null);
      // The final status comes from dispatchPush's counts, not from the
      // promise merely resolving — dispatchPush never throws, so the old
      // "resolved => succeeded" rule stamped `succeeded` for users with
      // zero devices and for sends every device rejected.
      dispatchPush(env, uid, buildNotificationPushPayload(opts, notificationId)).then(
        (result) => {
          const outcome = pushDeliveryOutcome(result);
          return recordDelivery(env, notificationId, uid, "push", outcome.status, outcome.reason);
        },
        (err: unknown) => {
          const reason = err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
          return recordDelivery(env, notificationId, uid, "push", "failed", reason);
        },
      ).catch(() => { /* swallow — in-app row is the source of truth */ });
    } else {
      // Capture the reason a notification skipped the push channel so
      // the audit can distinguish "user opted out" from "delivery broke".
      const v2Floor = pref?.v2_push_severity_floor;
      const v1Enabled = pref?.push_notifications === 1;
      const reason = !pref
        ? "no preferences row"
        : v2Floor === 'off'
          ? "v2 push_severity_floor=off"
          : v2Floor && (SEVERITY_RANK[opts.severity] ?? 0) < (SEVERITY_RANK[v2Floor] ?? 0)
            ? `severity ${opts.severity} below floor ${v2Floor}`
            : !v2Floor && !v1Enabled
              ? "v1 push_notifications opt-out (no v2 row)"
              : "quiet hours / DND";
      await recordDelivery(env, notificationId, uid, "push", "skipped", reason);
    }
  }
  return created;
}

/** Gate 2b + Gate 3: should we attempt push delivery for this event/user?
 *
 * NX6 fix: v2 push_severity_floor is the canonical source. v1
 * push_notifications is the legacy fallback for users without a v2
 * row (rare — handleGetPreferencesV2 auto-seeds them on first read).
 *
 * Push fires when EITHER:
 *   - v2 push_severity_floor != 'off' AND notification severity meets the floor, OR
 *   - v2 not present AND v1 push_notifications === 1 (legacy users).
 *
 * Quiet hours + critical breakthrough: resolved as one set by
 * resolveQuietHours — v2's set whenever a v2 row exists, else v1's.
 */
async function shouldSendPush(
  opts: CreateNotificationOpts,
  pref: UserPrefRow | null,
): Promise<boolean> {
  if (!pref) return false;

  // ── Channel gate: v2 floor first, v1 toggle as fallback ──────────
  const v2Floor = pref.v2_push_severity_floor;
  let v2Allows = false;
  if (v2Floor && v2Floor !== 'off') {
    const eventRank = SEVERITY_RANK[opts.severity] ?? 0;
    const floorRank = SEVERITY_RANK[v2Floor] ?? 0;
    v2Allows = eventRank >= floorRank;
  }
  const v1Allows = pref.push_notifications === 1;
  // v2 is the canonical source — only fall back to v1 when no v2 row exists.
  const v2HasRow = !!v2Floor;
  const allowed = v2HasRow ? v2Allows : v1Allows;
  if (!allowed) return false;

  const quiet = resolveQuietHours(pref);
  if (quiet && isInQuietHours(quiet)) {
    if (opts.severity === 'critical' && quiet.criticalBreakthrough) return true;
    return false;
  }
  return true;
}

/** The quiet-hours columns of the v1 ⋈ v2 preference join (plus the v2
 *  push floor, used only as a "v2 row exists" signal). */
export type QuietHoursPrefSource = Pick<UserPrefRow,
  | 'quiet_hours_start' | 'quiet_hours_end' | 'quiet_hours_tz' | 'critical_breakthrough'
  | 'v2_push_severity_floor'
  | 'v2_quiet_hours_start' | 'v2_quiet_hours_end' | 'v2_quiet_hours_timezone'
  | 'v2_critical_bypasses_quiet'>;

/** True when the LEFT JOIN found a notification_preferences_v2 row. Its
 *  push_severity_floor, quiet_hours_timezone and critical_bypasses_quiet
 *  columns are NOT NULL, so any of them being non-null means the row exists. */
function hasV2Row(pref: QuietHoursPrefSource): boolean {
  return pref.v2_push_severity_floor != null
    || pref.v2_quiet_hours_timezone != null
    || pref.v2_critical_bypasses_quiet != null;
}

/** Pick the quiet-hours set ATOMICALLY from one table — never field-by-field.
 *
 *  A per-field `v2 ?? v1` merge once took start/end from v1 and the timezone
 *  from the auto-seeded v2 row, evaluating the user's window in UTC, so the
 *  set always comes whole from one table.
 *
 *  Which table: v2 whenever a v2 row EXISTS — the same rule as the push
 *  channel gate in shouldSendPush. The settings UI writes quiet hours to v2
 *  only (Phase 3, D4), and turning quiet hours off there writes a NULL v2
 *  window; falling back to v1 on an incomplete v2 window would resurrect the
 *  legacy window (migration 0281 copied v1 → v2 without clearing v1) and keep
 *  suppressing a user who turned quiet hours off. The legacy v1 set is used
 *  only for users with no v2 row at all.
 *
 *  Deploy dependency: migration 0281 must be applied before (or with) this
 *  worker, so v1-only windows have been copied into existing v2 rows.
 *
 *  Returns null when the chosen set has no complete window (no quiet hours). */
export function resolveQuietHours(pref: QuietHoursPrefSource): QuietHoursPrefs | null {
  if (hasV2Row(pref)) {
    const v2Start = pref.v2_quiet_hours_start ?? null;
    const v2End = pref.v2_quiet_hours_end ?? null;
    if (!v2Start || !v2End) return null;
    return {
      start: v2Start,
      end: v2End,
      tz: pref.v2_quiet_hours_timezone ?? null,
      criticalBreakthrough: pref.v2_critical_bypasses_quiet === 1,
    };
  }
  const v1Start = pref.quiet_hours_start ?? null;
  const v1End = pref.quiet_hours_end ?? null;
  if (v1Start && v1End) {
    return {
      start: v1Start,
      end: v1End,
      tz: pref.quiet_hours_tz ?? null,
      // Critical-breakthrough precedence (b0ce7f8) is unchanged: the v2 flag
      // when a v2 row exists, else v1. This branch only runs without a v2
      // row, so v2_critical_bypasses_quiet is null here and v1 decides; the
      // `!= null` check is kept so the rule reads the same in both places.
      // Legacy read kept for ONE release (old clients may PATCH v1 quiet
      // fields for users who never got a v2 row), then removed.
      criticalBreakthrough: pref.v2_critical_bypasses_quiet != null
        ? pref.v2_critical_bypasses_quiet === 1
        : pref.critical_breakthrough === 1,
    };
  }
  return null;
}

function getRateKey(opts: CreateNotificationOpts): string | null {
  if (!opts.metadata) return null;
  const m = opts.metadata;
  if (m.brand_id) return `"brand_id":"${m.brand_id}"`;
  if (m.campaign_id) return `"campaign_id":"${m.campaign_id}"`;
  if (m.feed_name) return `"feed_name":"${m.feed_name}"`;
  if (m.agent_id) return `"agent_id":"${m.agent_id}"`;
  return null;
}

/** Per-channel delivery audit. Failures here must never break the
 *  notification flow — wrap and swallow. Migration 0131. Exported for the
 *  platform email-escalation path (lib/platform-templates.ts). */
export async function recordDelivery(
  env: Env,
  notificationId: string,
  userId: string,
  channel: "in_app" | "push" | "email",
  status: "attempted" | "succeeded" | "failed" | "skipped",
  reason: string | null,
): Promise<void> {
  try {
    const completedAt = status === "attempted" ? null : new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO notification_deliveries
         (id, notification_id, user_id, channel, status, reason, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (notification_id, user_id, channel)
       DO UPDATE SET status = excluded.status,
                     reason = excluded.reason,
                     completed_at = excluded.completed_at`,
    ).bind(
      crypto.randomUUID(),
      notificationId,
      userId,
      channel,
      status,
      reason,
      completedAt,
    ).run();
  } catch {
    // Audit table missing or transient D1 error — never fatal. The
    // in-app row is the source of truth.
  }
}
