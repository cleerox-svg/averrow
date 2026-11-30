/**
 * Tenant preview mint with `org_id` (2026-11-30): with a seat in another org
 * the token used to carry the FIRST active seat's org, and a removed seat
 * for the requested org was never re-activated. Now the seat for org_id is
 * upserted active (viewer, least privilege) and the JWT org + embedded brand
 * scope are that org's.
 */

import { describe, it, expect } from "vitest";
import { hasSqlite, openDerivedDb, d1FromSqlite, type SqliteDb } from "./sqlite-d1-harness";
import { handleMintUiPreviewJwt } from "../src/handlers/auth";
import { verifyJWT } from "../src/lib/jwt";
import type { Env } from "../src/types";

const SECRET = "test-secret-mint-preview-org";

function rig(): { raw: SqliteDb; env: Env } {
  const raw = openDerivedDb(["users", "organizations", "org_members", "org_brands"]);
  raw.exec("INSERT INTO organizations (id, name, slug) VALUES (1, 'One', 'one'), (5, 'Five', 'five')");
  raw.exec("INSERT INTO org_brands (org_id, brand_id, is_primary) VALUES (1, 'b_one', 1), (5, 'b_five', 1)");
  const auditDb = { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }) };
  return { raw, env: { JWT_SECRET: SECRET, DB: d1FromSqlite(raw), AUDIT_DB: auditDb } as unknown as Env };
}

const mint = (env: Env, q: string) =>
  handleMintUiPreviewJwt(new Request(`https://averrow.com/api/internal/auth/mint-ui-preview-jwt?${q}`, { method: "POST" }), env);

async function claims(res: Response): Promise<Record<string, unknown>> {
  expect(res.status).toBe(200);
  const body = await res.json() as { data: { jwt: string } };
  return (await verifyJWT(body.data.jwt, SECRET)) as unknown as Record<string, unknown>;
}

const seat = (raw: SqliteDb, org: number) =>
  raw.prepare("SELECT role, status FROM org_members WHERE user_id = 'claude_ui_tenant' AND org_id = ?").all(org)[0] as
    { role: string; status: string } | undefined;

describe.skipIf(!hasSqlite())("mint-ui-preview-jwt tenant org_id", () => {
  it("issues the token for the requested org even with an existing seat elsewhere", async () => {
    const { raw, env } = rig();
    await claims(await mint(env, "surface=tenant&org_id=1"));
    const c = await claims(await mint(env, "surface=tenant&org_id=5"));
    expect(c.org_id).toBe("5");
    expect(c.org_role).toBe("viewer");
    expect(c.org_scope).toEqual({ org_id: 5, brand_ids: ["b_five"] });
    expect(seat(raw, 1)?.status).toBe("active");
  });

  it("re-activates a removed seat and forces it back to viewer", async () => {
    const { raw, env } = rig();
    await claims(await mint(env, "surface=tenant&org_id=5"));
    raw.exec("UPDATE org_members SET status = 'removed', role = 'admin', deprovisioned_at = datetime('now') WHERE org_id = 5");
    const c = await claims(await mint(env, "surface=tenant&org_id=5"));
    expect(seat(raw, 5)).toEqual({ role: "viewer", status: "active" });
    expect(c.org_id).toBe("5");
    expect(c.org_role).toBe("viewer");
  });

  it("refuses a suspended org (409) and writes no seat", async () => {
    const { raw, env } = rig();
    raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 5");
    const res = await mint(env, "surface=tenant&org_id=5");
    expect(res.status).toBe(409);
    expect(seat(raw, 5)).toBeUndefined();
  });

  it("without org_id keeps the first-active-seat behaviour", async () => {
    const { env } = rig();
    await claims(await mint(env, "surface=tenant&org_id=1"));
    const c = await claims(await mint(env, "surface=tenant"));
    expect(c.org_id).toBe("1");
    expect(c.role).toBe("client");
  });
});
