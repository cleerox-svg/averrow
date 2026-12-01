// Owner decision 2026-12-01: takedowns auto-submit only when a tenant
// admin/owner explicitly chose automation. Signing requires an explicit
// `mode` and at least one module; a missing/unknown mode normalizes to 'off'.

import { describe, it, expect } from "vitest";
import { handleRecordAuthorization } from "../src/handlers/takedownAuthorizations";
import { normalizeScope } from "../src/lib/takedown-authorizations";
import type { AuthContext } from "../src/middleware/auth";
import type { Env } from "../src/types";

class MockKV {
  async get(): Promise<string | null> { return null; }
  async put(): Promise<void> { /* no-op */ }
  async delete(): Promise<void> { /* no-op */ }
}

function makeEnv() {
  let storedScope: string | null = null;
  const DB = {
    prepare(sql: string) {
      return {
        bind: (...binds: unknown[]) => ({
          sql, binds,
          run: async () => ({ success: true }),
          first: async <T>() => (storedScope === null ? null : ({
            id: "auth-1", org_id: 42, agreement_version: "v1", status: "active",
            signed_at: "2026-12-01T00:00:00Z", signed_by_user_id: "u-owner",
            signed_ip: null, signed_user_agent: null, scope_json: storedScope,
            revoked_at: null, revoked_by_user_id: null, revoked_reason: null,
            created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z",
          } as unknown as T)),
        }),
      };
    },
    async batch(stmts: Array<{ sql: string; binds: unknown[] }>) {
      const ins = stmts.find((s) => s.sql.includes("INSERT INTO takedown_authorizations"));
      if (ins) storedScope = ins.binds[6] as string;
      return [];
    },
  };
  return { env: { DB, CACHE: new MockKV() } as unknown as Env, stored: () => storedScope };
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

function sign(env: Env, scope: Record<string, unknown>): Promise<Response> {
  return handleRecordAuthorization(new Request("https://averrow.com/api/orgs/42/takedown-authorization", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agreement_version: "v1", scope }),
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
