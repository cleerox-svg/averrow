// App-store takedown hold (owner decision 2026-12-01). The first live
// app-store run produced 283 mostly-false-positive impersonation alerts, so
// Sparrow must not draft, auto-submit or follow up app-store takedowns until
// classification is proven. Pins:
//   1. Phase C2 creates nothing — and touches D1 not at all — even with a
//      qualifying HIGH impersonation listing present;
//   2. Phase G never dispatches an app_store takedown for an org whose
//      authorization covers app_store, while still submitting a domain one —
//      excluded in the candidate SQL (checked against the migrated schema)
//      and re-checked per row;
//   3. Phase H never follows up an app_store takedown.
// The dispatcher / follow-up submitter are mocked — no real send.

import { describe, it, expect, vi, beforeEach } from "vitest";

const dispatchSubmission = vi.fn(async () => ({
  result: {
    outcome: "queued" as const,
    submitter_kind: "email_draft",
    submitter_target: "abuse@registrar.example",
    request_summary: "draft",
  },
  submission_id: "sub-1",
}));
const submitFollowup = vi.fn(async () => ({
  outcome: "queued" as const,
  submitter_kind: "followup_email_draft",
  submitter_target: "abuse@registrar.example",
  request_summary: "followup",
}));
const recordSubmissionAttempt = vi.fn(async () => "sub-f");
vi.mock("../src/lib/takedown-submitters", () => ({
  dispatchSubmission,
  isQuotaBlocked: vi.fn(async () => false),
  quotaBlockedProviderNames: vi.fn(async () => [] as string[]),
  followupDraftSubmitter: { submitFollowup },
  recordSubmissionAttempt,
}));
vi.mock("../src/lib/notifications", () => ({ createNotification: vi.fn(async () => undefined) }));
vi.mock("../src/lib/org-events", () => ({ emitOrgEvent: vi.fn(async () => undefined) }));

import {
  createTakedownsFromAppStoreImpersonations,
  runPhaseGAutoSubmit,
  runPhaseHAutoFollowup,
} from "../src/agents/sparrow";
import { APP_STORE_TAKEDOWNS_HELD, APP_STORE_HOLD_EXCLUDE_SQL } from "../src/lib/app-store-takedown-hold";
import type { Env } from "../src/types";
import { hasSqlite, openMigratedDb, d1FromSqlite, type SqliteDb } from "./sqlite-d1-harness";

const ORG = 42;
const BRAND = "brand-1";
const MODULES = ["domain", "app_store"];

class MockKV {
  store = new Map<string, string>();
  async get(key: string): Promise<string | null> { return this.store.get(key) ?? null; }
  async put(key: string, value: string): Promise<void> { this.store.set(key, value); }
  async delete(key: string): Promise<void> { this.store.delete(key); }
}

interface Row {
  id: string; org_id: number; brand_id: string; module_key: string; source_type: string | null;
  target_type: string; target_value: string; target_url: string | null;
  evidence_summary: string; evidence_detail: string | null;
  provider_name: string; provider_abuse_contact: string | null; provider_method: string | null;
  severity: string; status: string; requested_at: string | null; requested_by: string | null;
  staff_severity_set_at: string | null; brand_owned: number;
  submitted_at: string; scope_json: string; prior_ticket_id: string | null;
}

const SCOPE = JSON.stringify({
  modules: MODULES, max_takedowns_per_month: null, mode: "auto",
  auto_followup_breached_sla_hours: 24,
});

function row(id: string, overrides: Partial<Row>): Row {
  return {
    id, org_id: ORG, brand_id: BRAND, module_key: "domain", source_type: "lookalike",
    target_type: "domain", target_value: `${id}.example`, target_url: null,
    evidence_summary: "phish", evidence_detail: null,
    provider_name: "GoDaddy", provider_abuse_contact: null, provider_method: "email",
    severity: "CRITICAL", status: "draft", requested_at: null, requested_by: null,
    staff_severity_set_at: null, brand_owned: 1,
    submitted_at: "2026-11-01 00:00:00", scope_json: SCOPE, prior_ticket_id: null,
    ...overrides,
  };
}

/**
 * Mock D1 for Phase G / H. The candidate SELECT returns `candidates` as-is
 * (so the per-row backstop is exercised) and records its SQL + binds so the
 * predicate can be checked against the real migrated schema.
 */
function makeEnv(candidates: Row[]) {
  const candidateQueries: Array<{ sql: string; binds: unknown[] }> = [];
  const claimed: string[] = [];
  const DB = {
    prepare(sql: string) {
      return {
        bind: (...binds: unknown[]) => ({
          all: async <T>() => {
            if (sql.includes("FROM takedown_requests tr")) {
              candidateQueries.push({ sql, binds });
              return { results: candidates as unknown as T[] };
            }
            if (sql.includes("FROM org_modules")) {
              return {
                results: MODULES.map((module_key) => ({
                  module_key, status: "active", activated_at: "2026-01-01T00:00:00Z",
                  suspended_at: null, trial_ends_at: null, config_json: null,
                })) as unknown as T[],
              };
            }
            return { results: [] as T[] };
          },
          first: async <T>() => {
            if (sql.includes("FROM takedown_authorizations")) {
              return {
                id: "auth-1", org_id: ORG, agreement_version: "msa-2026-05", status: "active",
                signed_at: "2026-05-07T00:00:00Z", signed_by_user_id: "u-owner",
                signed_ip: null, signed_user_agent: null, scope_json: SCOPE,
                revoked_at: null, revoked_by_user_id: null, revoked_reason: null,
                created_at: "2026-05-07T00:00:00Z", updated_at: "2026-05-07T00:00:00Z",
              } as unknown as T;
            }
            if (sql.includes("FROM takedown_providers")) {
              return {
                id: 7, provider_name: "GoDaddy", provider_type: "registrar",
                abuse_email: "abuse@registrar.example", abuse_url: null,
                abuse_api_url: null, abuse_api_type: null, auto_submit_enabled: 1,
              } as unknown as T;
            }
            return null;
          },
          run: async () => {
            if (sql.includes("UPDATE takedown_requests") && sql.includes("SET status = 'submitted'")) {
              claimed.push(binds[0] as string);
            }
            return { success: true, meta: { changes: 1 } };
          },
        }),
      };
    },
  };
  const env = { DB, CACHE: new MockKV() } as unknown as Env;
  return { env, candidateQueries, claimed };
}

const DOMAIN = row("td-domain", {});
const APP_STORE = row("td-app", {
  module_key: "app_store", source_type: "app_store", target_type: "mobile_app",
  target_value: "com.example.fake", provider_name: "GoDaddy",
});

const dispatchedIds = () =>
  dispatchSubmission.mock.calls.map((c) => (c as unknown as [unknown, { id: string }])[1].id);

beforeEach(() => {
  dispatchSubmission.mockClear();
  submitFollowup.mockClear();
  recordSubmissionAttempt.mockClear();
});

describe("app-store takedown hold (owner decision 2026-12-01)", () => {
  it("the hold is on", () => {
    expect(APP_STORE_TAKEDOWNS_HELD).toBe(true);
  });

  it("Phase C2 returns an empty tally without touching D1", async () => {
    const prepare = vi.fn(() => { throw new Error("C2 must not query D1 while held"); });
    const batch = vi.fn(async () => { throw new Error("C2 must not write D1 while held"); });
    const tally = await createTakedownsFromAppStoreImpersonations({ DB: { prepare, batch } } as unknown as Env);
    expect(tally).toEqual({ created: 0, failed: 0, firstError: null });
    expect(prepare).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });

  describe.skipIf(!hasSqlite())("against the migrated schema", () => {
    let raw: SqliteDb;
    const insert = (table: string, r: Record<string, unknown>): void => {
      const cols = Object.keys(r);
      raw.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
        .run(...cols.map((c) => r[c] as never));
    };
    const count = (sql: string): number => (raw.prepare(sql).all() as Array<{ n: number }>)[0]!.n;

    beforeEach(() => {
      raw = openMigratedDb();
      insert("brands", { id: BRAND, name: "Acme", canonical_domain: "acme.example" });
    });

    it("Phase C2 drafts nothing even with a qualifying HIGH impersonation listing", async () => {
      insert("app_store_listings", {
        id: "asl-1", brand_id: BRAND, store: "ios", app_id: "123", app_name: "Acme Wallet",
        classification: "impersonation", status: "active", severity: "HIGH", impersonation_score: 0.95,
      });
      const tally = await createTakedownsFromAppStoreImpersonations({ DB: d1FromSqlite(raw) } as unknown as Env);
      expect(tally).toEqual({ created: 0, failed: 0, firstError: null });
      expect(count("SELECT COUNT(*) AS n FROM takedown_requests")).toBe(0);
      expect(count("SELECT COUNT(*) AS n FROM takedown_evidence")).toBe(0);
    });

    it("Phase G's candidate SQL excludes app_store rows (either column) and keeps the domain one", async () => {
      const { env, candidateQueries } = makeEnv([]);
      await runPhaseGAutoSubmit(env);
      expect(candidateQueries).toHaveLength(1);
      const { sql, binds } = candidateQueries[0]!;
      expect(sql).toContain(APP_STORE_HOLD_EXCLUDE_SQL);

      insert("organizations", { id: ORG, name: "Acme Org", slug: "acme-org", status: "active" });
      insert("org_brands", { org_id: ORG, brand_id: BRAND });
      const td = (id: string, module_key: string, source_type: string | null) => insert("takedown_requests", {
        id, org_id: ORG, brand_id: BRAND, module_key, source_type,
        target_type: "domain", target_value: `${id}.example`, evidence_summary: "x",
        provider_name: "GoDaddy", status: "draft", severity: "HIGH",
      });
      td("keep-domain", "domain", "lookalike");
      td("keep-null-source", "domain", null);
      td("held-module", "app_store", "app_store");
      td("held-source-only", "domain", "app_store");
      td("held-module-only", "app_store", null);

      const ids = (raw.prepare(sql).all(...(binds as never[])) as Array<{ id: string }>).map((r) => r.id).sort();
      expect(ids).toEqual(["keep-domain", "keep-null-source"]);
    });

    it("Phase H's candidate SQL excludes app_store rows", async () => {
      const { env, candidateQueries } = makeEnv([]);
      await runPhaseHAutoFollowup(env);
      expect(candidateQueries).toHaveLength(1);
      expect(candidateQueries[0]!.sql).toContain(APP_STORE_HOLD_EXCLUDE_SQL);
    });
  });

  it("Phase G: authorized for app_store, still never dispatches the app_store draft; the domain one is submitted", async () => {
    const { env, claimed } = makeEnv([APP_STORE, DOMAIN]);
    const res = await runPhaseGAutoSubmit(env);
    expect(res.submitted).toBe(1);
    expect(res.skipped).toBe(1);
    expect(dispatchedIds()).toEqual(["td-domain"]);
    expect(claimed).toEqual(["td-domain"]);
  });

  it("Phase G: a row with only source_type='app_store' is held too", async () => {
    const { env, claimed } = makeEnv([row("td-src", { source_type: "app_store" })]);
    const res = await runPhaseGAutoSubmit(env);
    expect(res.submitted).toBe(0);
    expect(dispatchSubmission).not.toHaveBeenCalled();
    expect(claimed).toEqual([]);
  });

  it("Phase H: follows up the domain takedown, never the app_store one", async () => {
    const { env } = makeEnv([
      { ...APP_STORE, status: "submitted" },
      { ...DOMAIN, status: "submitted" },
    ]);
    const res = await runPhaseHAutoFollowup(env);
    expect(res).toEqual({ followups: 1, skipped: 1 });
    expect(submitFollowup).toHaveBeenCalledTimes(1);
    const sent = (submitFollowup.mock.calls[0] as unknown as [unknown, { id: string }])[1];
    expect(sent.id).toBe("td-domain");
  });
});
