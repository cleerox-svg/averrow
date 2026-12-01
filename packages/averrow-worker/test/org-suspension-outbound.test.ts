/**
 * Org suspension stops every CUSTOMER-FACING outbound path while ops
 * monitoring continues (owner decision 2026-11-30). A suspended org is
 * `organizations.status <> 'active'` (ACTIVE_ORG_SQL, lib/active-org-sql.ts).
 *
 * Each path is pinned both ways — skipped while suspended, working while
 * active — against a migration-derived SQLite schema (test/sqlite-d1-harness),
 * so the new organizations predicates run for real:
 *
 *   a. emitOrgEvent — no webhook / SIEM / SOAR fan-out;
 *   b. SUBSCRIBER_MAY_WATCH_BRAND_SQL — no brand-subscription fan-out to the
 *      suspended org's clients (staff unaffected); no new subscription;
 *   c. createNotification restrictToOrgMembers — a suspended org's event
 *      reaches no member, even one who also belongs to an active org;
 *   d. tenant weekly digest — no digest for a suspended org; removed members
 *      get none either;
 *   e. notification_narrator — no daily digest envelope (pushed) for a client
 *      whose only org is suspended; staff unaffected;
 *   f. Sparrow Phase G / H — no submission or follow-up under a suspended
 *      customer's authorization (incl. a suspension between read and claim);
 *   g. owningOrgIdSql — suspension does NOT move ownership: a suspended
 *      claimant keeps its drafts (Phase G / H gate the submission);
 *   h. abuse mailbox — no org-branded ack or determination while suspended;
 *      ingest and the triage Workflow dispatch continue.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ─── Module mocks (outbound transports only) ─────────────────────────
const { deliverWebhook, deliverToIntegrations, dispatchSubmission, submitFollowup } = vi.hoisted(() => ({
  deliverWebhook: vi.fn(async () => true),
  deliverToIntegrations: vi.fn(async () => undefined),
  dispatchSubmission: vi.fn(async () => ({
    result: {
      outcome: "queued" as const,
      submitter_kind: "email_draft",
      submitter_target: "abuse@registrar.example",
      request_summary: "draft",
    },
    submission_id: "sub-1",
  })),
  submitFollowup: vi.fn(async () => ({
    outcome: "queued" as const,
    submitter_kind: "followup_email_draft",
    submitter_target: "abuse@registrar.example",
    request_summary: "followup",
  })),
}));
vi.mock("../src/lib/webhooks", () => ({ deliverWebhook }));
vi.mock("../src/lib/integration-delivery", () => ({ deliverToIntegrations }));
vi.mock("../src/lib/push", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/push")>();
  return { ...actual, dispatchPush: vi.fn(async () => ({ sent: 0, failed: 0, expired: 0 })) };
});
vi.mock("../src/lib/takedown-submitters", () => ({
  dispatchSubmission,
  followupDraftSubmitter: { submitFollowup },
  recordSubmissionAttempt: vi.fn(async () => "sub-f"),
  isQuotaBlocked: vi.fn(async () => false),
  quotaBlockedProviderNames: vi.fn(async () => [] as string[]),
}));

import type { Env, UserRole } from "../src/types";
import { emitOrgEvent } from "../src/lib/org-events";
import { createNotification } from "../src/lib/notifications";
import { handleListNotificationsV2, handleUnreadCount } from "../src/handlers/notifications";
import { userMayWatchBrand } from "../src/lib/brand-subscription-access";
import { runWeeklyTenantDigest } from "../src/lib/tenant-digest";
import { notificationNarratorAgent } from "../src/agents/notification_narrator";
import {
  createTakedownsFromLookalikes, resolveOwningOrgId, runPhaseGAutoSubmit, runPhaseHAutoFollowup,
} from "../src/agents/sparrow";
import { deliverAbuseDetermination, sweepAbuseDeterminations } from "../src/lib/abuse-mailbox-determination";
import { handleAbuseMailboxEmail } from "../src/handlers/abuseMailboxEmail";
import {
  hasSqlite, openDerivedDb, d1FromSqlite, fakeKv, sqliteTimestampHoursAgo, type SqliteDb,
} from "./sqlite-d1-harness";

// ─── Shared helpers ──────────────────────────────────────────────────
interface ResendCall { to: string[]; subject: string }
const realFetch = globalThis.fetch;
let resendCalls: ResendCall[];

beforeEach(() => {
  resendCalls = [];
  deliverWebhook.mockClear();
  deliverToIntegrations.mockClear();
  dispatchSubmission.mockClear();
  submitFollowup.mockClear();
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://api.resend.com/emails") {
      resendCalls.push(JSON.parse(String(init?.body)) as ResendCall);
      return new Response(JSON.stringify({ id: "re_1" }), { status: 200 });
    }
    return new Response("unexpected fetch", { status: 500 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Insert = (table: string, row: Record<string, unknown>) => void;
function inserter(raw: SqliteDb): Insert {
  return (table, row) => {
    const cols = Object.keys(row);
    raw.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...cols.map((c) => row[c]));
  };
}
function seedOrg(insert: Insert, id: number, status: "active" | "suspended"): void {
  insert("organizations", { id, name: `Org ${id}`, slug: `org-${id}`, status });
}
function setOrgStatus(raw: SqliteDb, id: number, status: string): void {
  raw.prepare("UPDATE organizations SET status = ? WHERE id = ?").run(status, id);
}

const ACTIVE = 101;
const SUSPENDED = 202;

// ─── a. emitOrgEvent ─────────────────────────────────────────────────
describe.skipIf(!hasSqlite())("a. emitOrgEvent — webhook / SIEM / SOAR fan-out", () => {
  function env(): { raw: SqliteDb; env: Env } {
    const raw = openDerivedDb(["organizations"]);
    const insert = inserter(raw);
    seedOrg(insert, ACTIVE, "active");
    seedOrg(insert, SUSPENDED, "suspended");
    return { raw, env: { DB: d1FromSqlite(raw) } as unknown as Env };
  }

  it("delivers for an active org", async () => {
    const { env: e } = env();
    await emitOrgEvent(e, ACTIVE, "alert.created", { id: "a1" });
    expect(deliverWebhook).toHaveBeenCalledTimes(1);
    expect(deliverToIntegrations).toHaveBeenCalledTimes(1);
  });

  it("delivers nothing for a suspended or unknown org, and resumes once reactivated", async () => {
    const { raw, env: e } = env();
    await emitOrgEvent(e, SUSPENDED, "takedown.status_changed", { takedown_id: "t1" });
    await emitOrgEvent(e, 999, "alert.created", { id: "a2" });
    expect(deliverWebhook).not.toHaveBeenCalled();
    expect(deliverToIntegrations).not.toHaveBeenCalled();

    setOrgStatus(raw, SUSPENDED, "active");
    await emitOrgEvent(e, SUSPENDED, "takedown.status_changed", { takedown_id: "t1" });
    expect(deliverWebhook).toHaveBeenCalledTimes(1);
  });
});

// ─── b / c / e. notification fan-out + narrator ──────────────────────
const BRAND = "brand_shared";

function notifySetup(): { raw: SqliteDb; env: Env; insert: Insert } {
  const raw = openDerivedDb([
    "users", "brands", "organizations", "org_members", "org_brands", "notification_subscriptions",
    "notification_preferences", "notification_preferences_v2", "notifications",
    "notification_deliveries", "notification_type_mutes",
  ]);
  const insert = inserter(raw);
  for (const [id, role] of [
    ["usr_active", "client"], ["usr_susp", "client"], ["usr_both", "client"], ["usr_staff", "analyst"],
  ] as const) {
    insert("users", { id, email: `${id}@example.test`, name: id, role, status: "active" });
  }
  insert("brands", { id: BRAND, name: "Shared", canonical_domain: "shared.example" });
  seedOrg(insert, ACTIVE, "active");
  seedOrg(insert, SUSPENDED, "suspended");
  insert("org_members", { org_id: ACTIVE, user_id: "usr_active", role: "analyst", status: "active" });
  insert("org_members", { org_id: SUSPENDED, user_id: "usr_susp", role: "analyst", status: "active" });
  insert("org_members", { org_id: SUSPENDED, user_id: "usr_both", role: "analyst", status: "active" });
  insert("org_members", { org_id: ACTIVE, user_id: "usr_both", role: "analyst", status: "active" });
  const db = d1FromSqlite(raw, {
    swallow: (sql) => /notification_deliveries|push_|platform_config/i.test(sql),
  });
  return { raw, env: { DB: db, CACHE: fakeKv() } as unknown as Env, insert };
}

function recipientsOf(raw: SqliteDb, type?: string): string[] {
  const rows = (type
    ? raw.prepare("SELECT user_id FROM notifications WHERE type = ? ORDER BY user_id").all(type)
    : raw.prepare("SELECT user_id FROM notifications ORDER BY user_id").all()) as Array<{ user_id: string }>;
  return rows.map((r) => r.user_id);
}

describe.skipIf(!hasSqlite())("b. brand-subscription fan-out (SUBSCRIBER_MAY_WATCH_BRAND_SQL)", () => {
  it("a brand owned only by a suspended org reaches staff but not its clients; reactivation restores it", async () => {
    const { raw, env, insert } = notifySetup();
    insert("org_brands", { org_id: SUSPENDED, brand_id: BRAND });
    for (const uid of ["usr_susp", "usr_staff"]) {
      insert("notification_subscriptions", { user_id: uid, brand_id: BRAND, level: "watching" });
    }
    const send = (title: string) => createNotification(env, {
      type: "brand_threat", severity: "high", title, message: "m", audience: "tenant", brandId: BRAND,
      groupKey: `brand_threat:${title}`,
    });

    await send("while suspended");
    expect(recipientsOf(raw)).toEqual(["usr_staff"]);

    setOrgStatus(raw, SUSPENDED, "active");
    raw.exec("DELETE FROM notifications");
    await send("after reactivation");
    expect(recipientsOf(raw)).toEqual(["usr_staff", "usr_susp"]);
  });

  it("the write gate refuses a client whose owning org is suspended; staff unaffected", async () => {
    const { raw, env, insert } = notifySetup();
    insert("org_brands", { org_id: SUSPENDED, brand_id: BRAND });
    expect(await userMayWatchBrand(env.DB, "usr_susp", "client", BRAND)).toBe(false);
    expect(await userMayWatchBrand(env.DB, "usr_staff", "analyst", BRAND)).toBe(true);
    setOrgStatus(raw, SUSPENDED, "active");
    expect(await userMayWatchBrand(env.DB, "usr_susp", "client", BRAND)).toBe(true);
  });
});

describe.skipIf(!hasSqlite())("c. createNotification restrictToOrgMembers", () => {
  it("an event restricted to a suspended org reaches no member — even one also in an active org", async () => {
    const { raw, env, insert } = notifySetup();
    insert("org_brands", { org_id: SUSPENDED, brand_id: BRAND });
    insert("org_brands", { org_id: ACTIVE, brand_id: BRAND });
    for (const uid of ["usr_active", "usr_susp", "usr_both"]) {
      insert("notification_subscriptions", { user_id: uid, brand_id: BRAND, level: "default" });
    }
    const send = (orgId: number) => createNotification(env, {
      type: "brand_threat", severity: "high", title: `org ${orgId}`, message: "m",
      audience: "tenant", brandId: BRAND, restrictToOrgMembers: orgId, groupKey: `brand_threat:org_${orgId}`,
    });

    await send(SUSPENDED);
    expect(recipientsOf(raw)).toEqual([]);

    await send(ACTIVE);
    expect(recipientsOf(raw)).toEqual(["usr_active", "usr_both"]);
  });
});

describe.skipIf(!hasSqlite())("e. notification_narrator daily digest envelope", () => {
  it("skips a client whose only org is suspended; active clients and staff still get theirs", async () => {
    const { raw, env, insert } = notifySetup();
    for (const uid of ["usr_active", "usr_susp", "usr_staff"]) {
      insert("notification_preferences_v2", { user_id: uid, digest_mode: "daily", digest_severity_floor: "low" });
      insert("notifications", {
        id: `n_${uid}`, user_id: uid, type: "brand_threat", severity: "high", title: "t", message: "m",
      });
    }
    const run = () => notificationNarratorAgent.execute({
      env, runId: "r1", agentName: "notification_narrator", input: {}, triggeredBy: null,
    });

    await run();
    expect(recipientsOf(raw, "notification_digest")).toEqual(["usr_active", "usr_staff"]);

    setOrgStatus(raw, SUSPENDED, "active");
    await run();
    expect(recipientsOf(raw, "notification_digest")).toEqual(["usr_active", "usr_staff", "usr_susp"]);
  });
});

describe.skipIf(!hasSqlite())("c2. createNotification tagged with a suspended org (opts.orgId)", () => {
  it("reaches staff only — no customer row, no customer push", async () => {
    const { raw, env, insert } = notifySetup();
    insert("org_brands", { org_id: ACTIVE, brand_id: BRAND });
    for (const uid of ["usr_active", "usr_staff"]) {
      insert("notification_subscriptions", { user_id: uid, brand_id: BRAND, level: "watching" });
    }
    const send = (orgId: number) => createNotification(env, {
      type: "brand_threat", severity: "high", title: `tagged ${orgId}`, message: "m",
      audience: "tenant", brandId: BRAND, orgId: String(orgId), groupKey: `brand_threat:tagged_${orgId}`,
    });
    await send(SUSPENDED);
    expect(recipientsOf(raw)).toEqual(["usr_staff"]);
    raw.exec("DELETE FROM notifications");
    await send(ACTIVE);
    expect(recipientsOf(raw)).toEqual(["usr_active", "usr_staff"]);
  });
});

describe.skipIf(!hasSqlite())("e2. narrator digest — per-notification org check", () => {
  it("a client in an active AND a suspended org gets no digest of the suspended org's rows; untagged rows count", async () => {
    const { raw, env, insert } = notifySetup();
    insert("notification_preferences_v2", { user_id: "usr_both", digest_mode: "daily", digest_severity_floor: "low" });
    insert("notifications", {
      id: "n_susp", user_id: "usr_both", org_id: String(SUSPENDED), type: "brand_threat", severity: "high", title: "t", message: "m",
    });
    const run = () => notificationNarratorAgent.execute({
      env, runId: "r1", agentName: "notification_narrator", input: {}, triggeredBy: null,
    });
    await run();
    expect(recipientsOf(raw, "notification_digest")).toEqual([]);

    insert("notifications", {
      id: "n_untagged", user_id: "usr_both", type: "brand_threat", severity: "high", title: "t2", message: "m",
    });
    await run();
    expect(recipientsOf(raw, "notification_digest")).toEqual(["usr_both"]);
  });
});

describe.skipIf(!hasSqlite())("i. notification list + unread count", () => {
  it("hides a suspended org's rows from a client (org_id NULL stays); staff still see them", async () => {
    const { raw, env, insert } = notifySetup();
    for (const [id, uid, org] of [
      ["c_susp", "usr_both", String(SUSPENDED)], ["c_act", "usr_both", String(ACTIVE)], ["c_null", "usr_both", null],
      ["s_susp", "usr_staff", String(SUSPENDED)],
    ] as const) {
      insert("notifications", { id, user_id: uid, org_id: org, type: "brand_threat", severity: "high", title: id, message: "m" });
    }
    const list = async (uid: string, role: UserRole) => {
      const res = await handleListNotificationsV2(new Request("https://averrow.com/api/notifications?state=all"), env, uid, role);
      const body = (await res.json()) as { data: Array<{ id: string }>; unread_count: number };
      return { ids: body.data.map((r) => r.id).sort(), unread: body.unread_count };
    };
    const count = async (uid: string, role: UserRole) => {
      const res = await handleUnreadCount(new Request("https://averrow.com/api/notifications/unread-count"), env, uid, role);
      return ((await res.json()) as { count: number }).count;
    };
    expect(await list("usr_both", "client")).toEqual({ ids: ["c_act", "c_null"], unread: 2 });
    expect(await count("usr_both", "client")).toBe(2);
    expect(await list("usr_staff", "analyst")).toEqual({ ids: ["s_susp"], unread: 1 });
    expect(await count("usr_staff", "analyst")).toBe(1);

    setOrgStatus(raw, SUSPENDED, "active");
    expect((await list("usr_both", "client")).ids).toEqual(["c_act", "c_null", "c_susp"]);
    expect(await count("usr_both", "client")).toBe(3);
  });
});

// ─── d. tenant weekly digest ─────────────────────────────────────────
describe.skipIf(!hasSqlite())("d. tenant weekly digest", () => {
  function setup(): { raw: SqliteDb; env: Env } {
    const raw = openDerivedDb([
      "organizations", "org_brands", "brands", "org_members", "users", "notification_preferences",
      "threats", "alerts", "takedown_requests",
    ]);
    const insert = inserter(raw);
    seedOrg(insert, ACTIVE, "active");
    seedOrg(insert, SUSPENDED, "suspended");
    for (const [org, brand] of [[ACTIVE, "b_active"], [SUSPENDED, "b_susp"]] as const) {
      insert("brands", { id: brand, name: brand, canonical_domain: `${brand}.example` });
      insert("org_brands", { org_id: org, brand_id: brand, monitoring_config_json: JSON.stringify({ weekly_digest: true }) });
    }
    for (const [uid, org, status] of [
      ["u_active", ACTIVE, "active"], ["u_removed", ACTIVE, "removed"], ["u_susp", SUSPENDED, "active"],
    ] as const) {
      insert("users", { id: uid, email: `${uid}@example.test`, name: uid, role: "client", status: "active" });
      insert("org_members", { org_id: org, user_id: uid, role: "analyst", status });
    }
    return { raw, env: { DB: d1FromSqlite(raw), CACHE: fakeKv(), RESEND_API_KEY: "re_test" } as unknown as Env };
  }

  it("sends only to the active org's active members", async () => {
    const { env } = setup();
    const res = await runWeeklyTenantDigest(env, { ignoreMode: true });
    expect(res.outcomes.map((o) => o.org_id)).toEqual([ACTIVE]);
    expect(res.outcomes[0]).toMatchObject({ status: "sent", recipients: 1 });
    expect(resendCalls.flatMap((c) => c.to)).toEqual(["u_active@example.test"]);
  });

  it("a reactivated org gets its digest again", async () => {
    const { raw, env } = setup();
    setOrgStatus(raw, SUSPENDED, "active");
    const res = await runWeeklyTenantDigest(env, { ignoreMode: true, orgId: SUSPENDED });
    expect(res.outcomes).toEqual([expect.objectContaining({ org_id: SUSPENDED, status: "sent" })]);
    expect(resendCalls.flatMap((c) => c.to)).toEqual(["u_susp@example.test"]);
  });
});

// ─── f. Sparrow Phase G / Phase H ────────────────────────────────────
describe.skipIf(!hasSqlite())("f. Sparrow Phase G auto-submit + Phase H follow-up", () => {
  const ORG = 42;
  function setup(slaHours: number | null = null): { raw: SqliteDb; env: Env } {
    const raw = openDerivedDb([
      "takedown_requests", "takedown_submissions", "takedown_authorizations", "takedown_providers",
      "org_brands", "org_modules", "org_members", "users", "organizations",
    ]);
    const scope = {
      modules: ["domain"], max_takedowns_per_month: null, escalation: "manual_only",
      auto_followup_breached_sla_hours: slaHours, mode: "auto",
      semi_auto_rules: { auto_severities: [], auto_target_types: [], auto_provider_types: [] },
    };
    raw.exec(`
      INSERT INTO organizations (id, name, slug, status) VALUES (${ORG}, 'Cust', 'cust', 'suspended');
      INSERT INTO org_brands (org_id, brand_id) VALUES (${ORG}, 'b1');
      INSERT INTO org_modules (org_id, module_key, status) VALUES (${ORG}, 'domain', 'active');
      INSERT INTO takedown_providers (provider_name, provider_type, abuse_email, auto_submit_enabled)
        VALUES ('GoDaddy', 'registrar', 'abuse@registrar.example', 1);
    `);
    raw.prepare(
      `INSERT INTO takedown_authorizations (id, org_id, agreement_version, status, signed_at, signed_by_user_id, scope_json)
       VALUES ('auth1', ${ORG}, 'v1', 'active', datetime('now'), 't_cust', ?)`,
    ).run(JSON.stringify(scope));
    return { raw, env: { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env };
  }
  function insertTakedown(raw: SqliteDb, id: string, status: string, submittedAt: string | null = null): void {
    raw.prepare(
      `INSERT INTO takedown_requests (id, org_id, brand_id, target_type, target_value, evidence_summary,
         provider_name, module_key, status, severity, submitted_at)
       VALUES (?, ${ORG}, 'b1', 'domain', ?, 'phish', 'GoDaddy', 'domain', ?, 'CRITICAL', ?)`,
    ).run(id, `${id}.example`, status, submittedAt);
  }
  const statusOf = (raw: SqliteDb, id: string) =>
    (raw.prepare("SELECT status FROM takedown_requests WHERE id = ?").all(id)[0] as { status: string }).status;

  it("Phase G submits nothing under a suspended org's authorization; submits once active", async () => {
    const { raw, env } = setup();
    insertTakedown(raw, "td1", "draft");

    await runPhaseGAutoSubmit(env);
    expect(dispatchSubmission).not.toHaveBeenCalled();
    expect(statusOf(raw, "td1")).toBe("draft");
    expect(deliverWebhook).not.toHaveBeenCalled();

    setOrgStatus(raw, ORG, "active");
    const res = await runPhaseGAutoSubmit(env);
    expect(res.submitted).toBe(1);
    expect(dispatchSubmission).toHaveBeenCalledTimes(1);
    expect(statusOf(raw, "td1")).toBe("submitted");
  });

  it("Phase G's claim repeats the check: a suspension landing after selection → no send", async () => {
    const { raw, env } = setup();
    setOrgStatus(raw, ORG, "active");
    insertTakedown(raw, "td1", "draft");
    // Suspend the org at the provider lookup — after the candidate SELECT,
    // before the atomic claim.
    const db = env.DB;
    (env as { DB: D1Database }).DB = {
      ...db,
      batch: db.batch.bind(db),
      prepare: (sql: string) => {
        if (sql.includes("FROM takedown_providers")) setOrgStatus(raw, ORG, "suspended");
        return db.prepare(sql);
      },
    } as unknown as D1Database;

    const res = await runPhaseGAutoSubmit(env);
    expect(res.submitted).toBe(0);
    expect(dispatchSubmission).not.toHaveBeenCalled();
    expect(statusOf(raw, "td1")).toBe("draft");
  });

  it("Phase H sends no follow-up under a suspended org's authorization; follows up once active", async () => {
    const { raw, env } = setup(24);
    insertTakedown(raw, "td_live", "submitted", sqliteTimestampHoursAgo(100));

    expect((await runPhaseHAutoFollowup(env)).followups).toBe(0);
    expect(submitFollowup).not.toHaveBeenCalled();

    setOrgStatus(raw, ORG, "active");
    expect((await runPhaseHAutoFollowup(env)).followups).toBe(1);
    expect(submitFollowup).toHaveBeenCalledTimes(1);
  });
});

// ─── g. owningOrgIdSql ───────────────────────────────────────────────
describe.skipIf(!hasSqlite())("g. Sparrow ownership is unchanged by suspension", () => {
  function setup(): { raw: SqliteDb; env: Env; insert: Insert } {
    const raw = openDerivedDb([
      "lookalike_domains", "brands", "organizations", "org_brands", "takedown_requests", "takedown_evidence",
    ]);
    const insert = inserter(raw);
    insert("brands", { id: "b1", name: "Acme", canonical_domain: "acme.example" });
    insert("lookalike_domains", {
      id: "ld1", brand_id: "b1", domain: "acme-login.example", permutation_type: "typo", registered: 1,
      has_web: 1, has_mx: 0, threat_level: "HIGH", status: "monitoring", first_seen: "2026-10-01 00:00:00",
    });
    return { raw, env: { DB: d1FromSqlite(raw) } as unknown as Env, insert };
  }

  it("a suspended earliest claimant keeps ownership: drafts still carry its org_id", async () => {
    const { raw, env, insert } = setup();
    seedOrg(insert, SUSPENDED, "suspended");
    seedOrg(insert, ACTIVE, "active");
    insert("org_brands", { org_id: SUSPENDED, brand_id: "b1", created_at: "2026-01-01 00:00:00" });
    insert("org_brands", { org_id: ACTIVE, brand_id: "b1", created_at: "2026-02-01 00:00:00" });

    expect(await resolveOwningOrgId(env, "b1")).toBe(SUSPENDED);
    await createTakedownsFromLookalikes(env);
    const drafts = raw.prepare("SELECT org_id FROM takedown_requests").all() as Array<{ org_id: number }>;
    expect(drafts).toEqual([{ org_id: SUSPENDED }]);
  });

  it("only a suspended claimant → it still owns the brand (submission is gated in Phase G/H)", async () => {
    const { env, insert } = setup();
    seedOrg(insert, SUSPENDED, "suspended");
    insert("org_brands", { org_id: SUSPENDED, brand_id: "b1" });

    expect(await resolveOwningOrgId(env, "b1")).toBe(SUSPENDED);
  });
});

// ─── h. abuse mailbox ack + determination ────────────────────────────
describe.skipIf(!hasSqlite())("h. abuse-mailbox determination", () => {
  const ORG = 7;
  function setup(status: "active" | "suspended"): { raw: SqliteDb; env: Env } {
    const raw = openDerivedDb(["abuse_inbox_messages", "email_optouts", "organizations"]);
    const insert = inserter(raw);
    insert("organizations", { id: ORG, name: "Cust", slug: "cust", status });
    insert("abuse_inbox_messages", {
      id: "m1", org_id: ORG, forwarded_by_email: "reporter@customer.test",
      inbound_alias: "verify-acme@averrow.com", original_subject: "Urgent", url_count: 1, attachment_count: 0,
      auth_results: JSON.stringify({ spf: null, dkim: null, dmarc: null }), correlated_threat_ids: "[]",
      classification: "ambiguous", classified_by: "rules", classification_reason: "rules: ambiguous",
      responder_guard_version: 1,
    });
    const db = d1FromSqlite(raw, { swallow: (sql) => /org_abuse_branding/i.test(sql) });
    return { raw, env: { DB: db, CACHE: fakeKv(), RESEND_API_KEY: "re_test" } as unknown as Env };
  }
  const sentAt = (raw: SqliteDb) =>
    (raw.prepare("SELECT determination_sent_at AS s, responder_suppressed_reason AS r FROM abuse_inbox_messages").all()[0]);

  it("is not sent (nor claimed, nor suppressed) while the org is suspended; the sweeper skips it", async () => {
    const { raw, env } = setup("suspended");
    expect(await deliverAbuseDetermination(env, "m1")).toBe("not_ready");
    expect(await sweepAbuseDeterminations(env)).toMatchObject({ candidates: 0, sent: 0 });
    expect(resendCalls).toHaveLength(0);
    expect(sentAt(raw)).toEqual({ s: null, r: null });

    // Reactivated inside the lookback → the sweeper delivers it.
    setOrgStatus(raw, ORG, "active");
    expect(await sweepAbuseDeterminations(env)).toMatchObject({ candidates: 1, sent: 1 });
    expect(resendCalls.map((c) => c.to)).toEqual([["reporter@customer.test"]]);
  });

  it("is sent for an active org", async () => {
    const { env } = setup("active");
    expect(await deliverAbuseDetermination(env, "m1")).toBe("sent");
    expect(resendCalls).toHaveLength(1);
  });
});

describe("h. abuse-mailbox ack-on-receipt", () => {
  interface CapturedRun { sql: string; binds: unknown[] }
  function makeEnv(orgActive: boolean, captured: CapturedRun[], workflow: { create: ReturnType<typeof vi.fn> }): Env {
    function chain(sql: string, binds: unknown[] = []) {
      return {
        bind: (...next: unknown[]) => chain(sql, [...binds, ...next]),
        run: async () => { captured.push({ sql, binds }); return { success: true, meta: { changes: 1 } }; },
        all: async () => ({ results: [] }),
        first: async () => (sql.includes("FROM org_abuse_aliases")
          ? { org_id: 42, alias: "verify-acme@averrow.com" }
          : sql.includes("SELECT status FROM organizations WHERE id = ?")
            ? { status: orgActive ? "active" : "suspended" }
            : null),
      };
    }
    return {
      DB: { prepare: (sql: string) => chain(sql) },
      RESEND_API_KEY: "re_test",
      ABUSE_MAILBOX_TRIAGE: workflow,
    } as unknown as Env;
  }
  function message(): ForwardableEmailMessage {
    const body = [
      "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=acme.com; spf=pass smtp.mailfrom=acme.com; dmarc=pass header.from=acme.com policy.dmarc=reject",
      "From: Reporter <reporter@acme.com>",
      "To: verify-acme@averrow.com",
      "Subject: Fwd: Account Verification",
      "Content-Type: text/plain; charset=UTF-8",
      "",
      "---------- Forwarded message ----------",
      "From: Notifications <notify@bad-acme.example>",
      "Subject: Account Verification Required",
      "",
      "Click https://bad-acme.example/verify now.",
    ].join("\r\n");
    const enc = new TextEncoder().encode(body);
    return {
      from: "reporter@acme.com", to: "verify-acme@averrow.com", headers: new Headers(),
      raw: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc); c.close(); } }),
      rawSize: enc.length,
      setReject() { /* no-op */ },
      async forward() { /* no-op */ },
    } as unknown as ForwardableEmailMessage;
  }

  it("a suspended org's alias still ingests and dispatches triage, but sends no ack", async () => {
    const captured: CapturedRun[] = [];
    const workflow = { create: vi.fn(async () => ({})) };
    await handleAbuseMailboxEmail(message(), makeEnv(false, captured, workflow));
    expect(captured.some((c) => c.sql.includes("INSERT INTO abuse_inbox_messages"))).toBe(true);
    expect(workflow.create).toHaveBeenCalledTimes(1);
    expect(resendCalls).toHaveLength(0);
    expect(captured.some((c) => c.sql.includes("SET ack_sent_at"))).toBe(false);
  });

  it("an active org's alias acks", async () => {
    const captured: CapturedRun[] = [];
    const workflow = { create: vi.fn(async () => ({})) };
    await handleAbuseMailboxEmail(message(), makeEnv(true, captured, workflow));
    expect(resendCalls.map((c) => c.to)).toEqual([["reporter@acme.com"]]);
    expect(captured.some((c) => c.sql.includes("SET ack_sent_at"))).toBe(true);
  });
});
