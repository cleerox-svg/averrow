// Owner decision 2026-12-01: takedowns auto-submit only when a tenant
// admin/owner explicitly chose automation. Signing requires an explicit
// `mode` and at least one module; a missing/unknown mode normalizes to 'off'.

import { describe, it, expect } from "vitest";
import {
  handleRecordAuthorization, handleAdminRecordAuthorization, handleRevokeAuthorization,
  handleGetActiveAuthorization,
} from "../src/handlers/takedownAuthorizations";
import { normalizeScope, CURRENT_AGREEMENT_VERSION } from "../src/lib/takedown-authorizations";
import type { AuthContext } from "../src/middleware/auth";
import type { Env } from "../src/types";

class MockKV {
  async get(): Promise<string | null> { return null; }
  async put(): Promise<void> { /* no-op */ }
  async delete(): Promise<void> { /* no-op */ }
}

interface Rig {
  memberRole?: string | null;   // org_members role of the caller (tenant routes)
  signerOk?: boolean;           // staff route: signer lookup result
  orgStatus?: string | null;    // organizations.status; null = no such org
  existing?: boolean;           // an ACTIVE authorization already exists
}

function makeEnv(rig: Rig = {}) {
  const memberRole = rig.memberRole === undefined ? "owner" : rig.memberRole;
  const signerOk = rig.signerOk ?? true;
  const orgStatus = rig.orgStatus === undefined ? "active" : rig.orgStatus;
  const audits: Array<{ action: string; outcome: unknown }> = [];
  let storedScope: string | null = rig.existing
    ? JSON.stringify({ modules: ["domain"], mode: "semi_auto" }) : null;
  let insertBinds: unknown[] = [];
  const DB = {
    prepare(sql: string) {
      return {
        bind: (...binds: unknown[]) => ({
          sql, binds,
          all: async () => ({ results: [] as unknown[] }),
          run: async () => ({ success: true }),
          first: async <T>() => {
            if (sql.includes("FROM org_members om JOIN users")) {
              return (signerOk ? { role: "owner" } : null) as T | null;
            }
            if (sql.includes("FROM org_members")) {
              return (memberRole ? { role: memberRole } : null) as T | null;
            }
            if (sql.includes("FROM organizations")) {
              return (orgStatus ? { status: orgStatus } : null) as T | null;
            }
            return (storedScope === null ? null : ({
            id: "auth-1", org_id: 42, agreement_version: "v1", status: "active",
            signed_at: "2026-12-01T00:00:00Z", signed_by_user_id: "u-owner",
            signed_ip: null, signed_user_agent: null, scope_json: storedScope,
            revoked_at: null, revoked_by_user_id: null, revoked_reason: null,
            created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z",
            } as unknown as T));
          },
        }),
      };
    },
    async batch(stmts: Array<{ sql: string; binds: unknown[] }>) {
      const ins = stmts.find((s) => s.sql.includes("INSERT INTO takedown_authorizations"));
      if (ins) { storedScope = ins.binds[6] as string; insertBinds = ins.binds; }
      return [];
    },
  };
  const AUDIT_DB = {
    prepare: () => ({
      bind: (...b: unknown[]) => ({
        run: async () => { audits.push({ action: b[2] as string, outcome: b[8] }); return { success: true }; },
      }),
    }),
  };
  return { env: { DB, AUDIT_DB, CACHE: new MockKV() } as unknown as Env, stored: () => storedScope, audits, binds: () => insertBinds };
}

const OWNER = {
  userId: "u-owner", email: "o@cust.example", role: "client", orgId: "42", orgRole: "owner",
  embeddedScope: undefined, enrollOnly: false,
} as unknown as AuthContext;

const baseScope = {
  modules: ["domain"],
  max_takedowns_per_month: null,
  escalation: "manual_only",
  auto_followup_breached_sla_hours: null,
  high_risk_requires_per_takedown_approval: true,
};

function sign(env: Env, scope: Record<string, unknown>, version = CURRENT_AGREEMENT_VERSION): Promise<Response> {
  return handleRecordAuthorization(new Request("https://averrow.com/api/orgs/42/takedown-authorization", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agreement_version: version, scope }),
  }), env, "42", OWNER);
}

describe("normalizeScope — mode is never derived from the legacy boolean", () => {
  it.each([true, false])("missing mode with legacy boolean %s → off", (flag) => {
    const s = normalizeScope({ ...baseScope, high_risk_requires_per_takedown_approval: flag });
    expect(s.mode).toBe("off");
    expect(s.high_risk_requires_per_takedown_approval).toBe(true);
  });
  it("unknown mode → off", () => {
    expect(normalizeScope({ ...baseScope, mode: "yolo" }).mode).toBe("off");
  });
  it("legacy boolean is false only for auto", () => {
    expect(normalizeScope({ ...baseScope, mode: "auto" }).high_risk_requires_per_takedown_approval).toBe(false);
    expect(normalizeScope({ ...baseScope, mode: "semi_auto" }).high_risk_requires_per_takedown_approval).toBe(true);
  });
});

describe("POST takedown-authorization — explicit consent required", () => {
  it("no mode → 400", async () => {
    const { env } = makeEnv();
    const res = await sign(env, baseScope);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("mode");
  });
  it("unknown mode → 400", async () => {
    const { env } = makeEnv();
    expect((await sign(env, { ...baseScope, mode: "yolo" })).status).toBe(400);
  });
  it("no modules → 400", async () => {
    const { env } = makeEnv();
    const res = await sign(env, { ...baseScope, modules: [], mode: "semi_auto" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("module");
  });
  it("explicit semi_auto round-trips", async () => {
    const { env, stored } = makeEnv();
    const res = await sign(env, { ...baseScope, mode: "semi_auto" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { authorization: { scope: { mode: string } } } };
    expect(body.data.authorization.scope.mode).toBe("semi_auto");
    expect(JSON.parse(stored() as string).mode).toBe("semi_auto");
  });
  it("explicit off is accepted", async () => {
    const { env } = makeEnv();
    expect((await sign(env, { ...baseScope, mode: "off" })).status).toBe(200);
  });
});

describe("tenant sign — agreement version and live org role", () => {
  it("a stale agreement version → 409 with a reload message", async () => {
    const { env } = makeEnv();
    const res = await sign(env, { ...baseScope, mode: "semi_auto" }, "v0.1-draft-2026-05");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/reload/i);
  });
  it("a demoted admin with an old token (JWT says owner, org_members says viewer) → 403", async () => {
    const { env } = makeEnv({ memberRole: "viewer" });
    expect((await sign(env, { ...baseScope, mode: "off" })).status).toBe(403);
  });
  it("a removed member with an old token → 403 on revoke too", async () => {
    const { env } = makeEnv({ memberRole: null });
    const res = await handleRevokeAuthorization(new Request("https://averrow.com/x", {
      method: "DELETE", headers: { "Content-Type": "application/json" }, body: "{}",
    }), env, "42", OWNER);
    expect(res.status).toBe(403);
  });
});

describe("staff record route — Manual only, customer signer, audited", () => {
  const STAFF = { userId: "root", email: "r@averrow.com", role: "super_admin", orgId: null, orgRole: null } as unknown as AuthContext;
  function record(env: Env, scope: Record<string, unknown>, version: string = CURRENT_AGREEMENT_VERSION) {
    return handleAdminRecordAuthorization(new Request("https://averrow.com/api/admin/orgs/42/takedown-authorization", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agreement_version: version, signed_by_user_id: "u-owner", scope }),
    }), env, "42", STAFF);
  }
  it.each(["semi_auto", "auto"])("mode %s → 400 and an audited refusal", async (mode) => {
    const { env, audits } = makeEnv();
    expect((await record(env, { ...baseScope, mode })).status).toBe(400);
    expect(audits.map((a) => a.action)).toContain("takedown_authorization_staff_record_refused");
  });
  it("signer who is not an active non-staff admin/owner → 400", async () => {
    const { env, audits } = makeEnv({ signerOk: false });
    expect((await record(env, { ...baseScope, mode: "off" })).status).toBe(400);
    expect(audits.map((a) => a.action)).toContain("takedown_authorization_staff_record_refused");
  });
  it.each([["suspended"], [null]])("org status %s → 404", async (st) => {
    const { env } = makeEnv({ orgStatus: st });
    expect((await record(env, { ...baseScope, mode: "off" })).status).toBe(404);
  });
  it("a valid Manual record succeeds and writes an audit row", async () => {
    const { env, audits, stored } = makeEnv();
    const res = await record(env, { ...baseScope, mode: "off" });
    expect(res.status).toBe(200);
    expect(JSON.parse(stored() as string).mode).toBe("off");
    expect(audits.map((a) => a.action)).toContain("takedown_authorization_staff_recorded");
  });
});

describe("normalizeScope — escalation defaults to manual_only", () => {
  it("missing or unknown escalation → manual_only", () => {
    expect(normalizeScope({ modules: ["domain"] }).escalation).toBe("manual_only");
    expect(normalizeScope({ modules: ["domain"], escalation: "x" }).escalation).toBe("manual_only");
    expect(normalizeScope({ modules: ["domain"], escalation: "auto_resubmit_on_pivot" }).escalation).toBe("auto_resubmit_on_pivot");
  });
  it("the legacy boolean is optional on sign", async () => {
    const { env } = makeEnv();
    const { high_risk_requires_per_takedown_approval: _drop, ...noLegacy } = baseScope;
    void _drop;
    expect((await sign(env, { ...noLegacy, mode: "off" })).status).toBe(200);
  });
});

describe("staff record route — not customer-signed, no replacement, current version", () => {
  const STAFF = { userId: "root", email: "r@averrow.com", role: "super_admin", orgId: null, orgRole: null } as unknown as AuthContext;
  const rec = (env: Env, version: string = CURRENT_AGREEMENT_VERSION, extra: Record<string, unknown> = {}) =>
    handleAdminRecordAuthorization(new Request("https://averrow.com/x", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agreement_version: version, signed_by_user_id: "u-owner",
        signed_ip: "9.9.9.9", signed_user_agent: "staff-ua",
        scope: { ...baseScope, mode: "off", ...extra },
      }),
    }), env, "42", STAFF);

  it("stores NULL ip/ua and the averrow_staff marker, even if the body supplies ip/ua", async () => {
    const { env, stored, binds } = makeEnv();
    expect((await rec(env)).status).toBe(200);
    expect(binds()[4]).toBeNull();
    expect(binds()[5]).toBeNull();
    expect(JSON.parse(stored() as string).recorded_by).toBe("averrow_staff");
  });
  it("409 when an active authorization already exists (customer's choice is not replaced)", async () => {
    const { env, audits } = makeEnv({ existing: true });
    expect((await rec(env)).status).toBe(409);
    expect(audits.map((a) => a.action)).toContain("takedown_authorization_staff_record_refused");
  });
  it("409 for a stale agreement_version", async () => {
    const { env } = makeEnv();
    expect((await rec(env, "v0.1-draft-2026-05")).status).toBe(409);
  });
  it("the tenant GET shows it as Averrow-recorded, never the customer signer", async () => {
    const { env } = makeEnv();
    await rec(env);
    const res = await handleGetActiveAuthorization(new Request("https://averrow.com/x"), env, "42", OWNER);
    const body = (await res.json()) as { data: { authorization: Record<string, unknown> } };
    expect(body.data.authorization).toMatchObject({
      recorded_by: "averrow_staff", signed_by_user_id: null, signed_by_name: "Averrow SOC",
      signed_ip: null, signed_user_agent: null,
    });
  });
  it("a customer cannot spoof recorded_by on the tenant sign route", async () => {
    const { env, stored } = makeEnv();
    await sign(env, { ...baseScope, mode: "off", recorded_by: "averrow_staff" });
    expect(JSON.parse(stored() as string).recorded_by).toBeUndefined();
  });
});

describe("validateScope — auto_followup_breached_sla_hours is null or an integer 1-720", () => {
  it.each([0, -5, 721, 1.5, "72"])("%s → 400", async (v) => {
    const { env } = makeEnv();
    expect((await sign(env, { ...baseScope, mode: "semi_auto", auto_followup_breached_sla_hours: v })).status).toBe(400);
  });
  it.each([null, 1, 72, 720])("%s → 200", async (v) => {
    const { env } = makeEnv();
    expect((await sign(env, { ...baseScope, mode: "semi_auto", auto_followup_breached_sla_hours: v })).status).toBe(200);
  });
});
