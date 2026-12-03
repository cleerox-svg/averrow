/**
 * Customer `operation_movement` alerts (G27): the pure gate, the customer-safe
 * content builder, and createOperationMovementAlerts end to end against a
 * fully migrated node:sqlite DB (real createAlert, real entitlement + recipient
 * reads, real alerts table incl. the 0347 CHECK).
 *
 * `emitOrgEvent` is mocked (as in create-alert-dedupe-by-source.test.ts) so
 * org-event fan-out is counted, not delivered.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import { insertThreats, many } from "./nexus-fixtures";
import type { Env } from "../src/types";
import type { EmittedMovement } from "../src/lib/cluster-infra-movement";
import type { BrandMovementScope } from "../src/lib/operation-movement-alerts";

const emitOrgEvent = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../src/lib/org-events", () => ({
  emitOrgEvent: (...args: unknown[]) => emitOrgEvent(...args),
}));

const {
  decideOperationMovementCluster,
  decideOperationMovementAlert,
  buildOperationMovementAlertContent,
  customerAsnList,
  scopeMovementToBrand,
  createOperationMovementAlerts,
  CUSTOMER_MOVEMENT_MAX_BRAND_FANOUT,
  CUSTOMER_MOVEMENT_MIN_BRAND_THREATS,
  CUSTOMER_MOVEMENT_COOLDOWN_HOURS,
} = await import("../src/lib/operation-movement-alerts");
const { createAlert } = await import("../src/lib/alerts");
const { MULTI_TENANT_ASNS, SINGLE_TENANT_IAAS_ASNS } = await import("../src/lib/shared-infra-asns");

// ─── Pure gate ────────────────────────────────────────────────────────────

const MULTI = [...MULTI_TENANT_ASNS][0]!; // a real multi-tenant entry
const IAAS = [...SINGLE_TENANT_IAAS_ASNS][0]!; // a real single-tenant IaaS entry

function clusterIn(over: Partial<Parameters<typeof decideOperationMovementCluster>[0]> = {}) {
  return {
    newIpCount: 2,
    newAsnCount: 1,
    brandFanout: 3,
    asns: ["AS64500", "AS64501"],
    retired: false,
    ...over,
  };
}
function alertIn(over: Partial<Parameters<typeof decideOperationMovementAlert>[0]> = {}) {
  return { ...clusterIn(), entitled: true, brandActiveThreats: 5, brandThreatsOnNewInfra: 2, ...over };
}

describe("operation-movement gate constants", () => {
  it("pin the tuned thresholds (prod-evidence gate)", () => {
    expect(CUSTOMER_MOVEMENT_MAX_BRAND_FANOUT).toBe(25);
    expect(CUSTOMER_MOVEMENT_MIN_BRAND_THREATS).toBe(3);
    expect(CUSTOMER_MOVEMENT_COOLDOWN_HOURS).toBe(168);
  });
  it("the fixtures' ASN picks are really in their lists", () => {
    expect(MULTI_TENANT_ASNS.has(MULTI)).toBe(true);
    expect(SINGLE_TENANT_IAAS_ASNS.has(IAAS)).toBe(true);
    expect(MULTI_TENANT_ASNS.has(IAAS)).toBe(false);
  });
});

describe("decideOperationMovementCluster", () => {
  it("passes a clean movement", () => {
    expect(decideOperationMovementCluster(clusterIn())).toEqual({ alert: true });
  });

  it.each([
    ["new IPs only", { newIpCount: 1, newAsnCount: 0 }],
    ["new ASNs only", { newIpCount: 0, newAsnCount: 1 }],
  ])("%s is enough", (_n, over) => {
    expect(decideOperationMovementCluster(clusterIn(over))).toEqual({ alert: true });
  });

  it("serial_only: no new IP and no new ASN (cert serials only) skips", () => {
    expect(decideOperationMovementCluster(clusterIn({ newIpCount: 0, newAsnCount: 0 }))).toEqual({ skip: "serial_only" });
  });

  it("fan-out boundary: 25 passes, 26 skips", () => {
    expect(decideOperationMovementCluster(clusterIn({ brandFanout: 25 }))).toEqual({ alert: true });
    expect(decideOperationMovementCluster(clusterIn({ brandFanout: 26 }))).toEqual({ skip: "fanout" });
  });

  it("multi-tenant ASN skips whether it is in the new set or the current set (same array), in any raw form", () => {
    expect(decideOperationMovementCluster(clusterIn({ asns: ["AS64500", MULTI] }))).toEqual({ skip: "multi_tenant_asn" });
    expect(decideOperationMovementCluster(clusterIn({ asns: [MULTI.slice(2)] }))).toEqual({ skip: "multi_tenant_asn" }); // bare digits
    expect(decideOperationMovementCluster(clusterIn({ asns: [`${MULTI} Some Name, Inc.`] }))).toEqual({ skip: "multi_tenant_asn" });
  });

  it("a single-tenant IaaS ASN must NOT skip (an IP there is one customer's VM)", () => {
    expect(decideOperationMovementCluster(clusterIn({ asns: [IAAS] }))).toEqual({ alert: true });
    for (const a of SINGLE_TENANT_IAAS_ASNS) {
      expect(decideOperationMovementCluster(clusterIn({ asns: [a] })), a).toEqual({ alert: true });
    }
  });

  it("every multi-tenant ASN skips", () => {
    for (const a of MULTI_TENANT_ASNS) {
      expect(decideOperationMovementCluster(clusterIn({ asns: [a] })), a).toEqual({ skip: "multi_tenant_asn" });
    }
  });

  it("retired wins over every other skip reason", () => {
    expect(decideOperationMovementCluster(clusterIn({ retired: true, newIpCount: 0, newAsnCount: 0, brandFanout: 99, asns: [MULTI] })))
      .toEqual({ skip: "retired" });
  });

  it("unparseable ASN strings never count as multi-tenant", () => {
    expect(decideOperationMovementCluster(clusterIn({ asns: ["", "garbage", "ASxyz"] }))).toEqual({ alert: true });
  });
});

describe("decideOperationMovementAlert", () => {
  it("passes when entitled with >= 3 active threats", () => {
    expect(decideOperationMovementAlert(alertIn())).toEqual({ alert: true });
  });
  it("threat boundary: 2 skips, 3 passes", () => {
    expect(decideOperationMovementAlert(alertIn({ brandActiveThreats: 2 }))).toEqual({ skip: "below_min_threats" });
    expect(decideOperationMovementAlert(alertIn({ brandActiveThreats: 3 }))).toEqual({ alert: true });
    expect(decideOperationMovementAlert(alertIn({ brandActiveThreats: 0 }))).toEqual({ skip: "below_min_threats" });
  });
  it("not entitled skips", () => {
    expect(decideOperationMovementAlert(alertIn({ entitled: false }))).toEqual({ skip: "not_entitled" });
  });
  it("cluster-level reasons take precedence over entitlement / threat count", () => {
    expect(decideOperationMovementAlert(alertIn({ entitled: false, brandActiveThreats: 0, retired: true }))).toEqual({ skip: "retired" });
    expect(decideOperationMovementAlert(alertIn({ entitled: false, brandActiveThreats: 0, newIpCount: 0, newAsnCount: 0 }))).toEqual({ skip: "serial_only" });
    expect(decideOperationMovementAlert(alertIn({ entitled: false, brandActiveThreats: 0, brandFanout: 26 }))).toEqual({ skip: "fanout" });
    expect(decideOperationMovementAlert(alertIn({ entitled: false, brandActiveThreats: 0, asns: [MULTI] }))).toEqual({ skip: "multi_tenant_asn" });
  });
  it("not_on_new_infra: none of the brand's threats on a new IP/ASN skips; 1 passes", () => {
    expect(decideOperationMovementAlert(alertIn({ brandThreatsOnNewInfra: 0 }))).toEqual({ skip: "not_on_new_infra" });
    expect(decideOperationMovementAlert(alertIn({ brandThreatsOnNewInfra: 1 }))).toEqual({ alert: true });
  });
  it("not_on_new_infra is checked after below_min_threats and not_entitled, before nothing else", () => {
    expect(decideOperationMovementAlert(alertIn({ brandActiveThreats: 2, brandThreatsOnNewInfra: 0 }))).toEqual({ skip: "below_min_threats" });
    expect(decideOperationMovementAlert(alertIn({ entitled: false, brandThreatsOnNewInfra: 0 }))).toEqual({ skip: "not_entitled" });
    expect(decideOperationMovementAlert(alertIn({ brandFanout: 26, brandThreatsOnNewInfra: 0 }))).toEqual({ skip: "fanout" });
  });
  it("not_entitled takes precedence over below_min_threats", () => {
    expect(decideOperationMovementAlert(alertIn({ entitled: false, brandActiveThreats: 1 }))).toEqual({ skip: "not_entitled" });
  });
});

// ─── Content builder / leak guard ─────────────────────────────────────────

const ALLOWED_DETAIL_KEYS = [
  "new_ip_count", "new_asn_count", "new_asns", "prev_asns",
  "your_active_threats", "movement_detected_at",
];

const CLUSTER_ID = "cluster_ip_203.0.113.9";

function movement(over: Partial<EmittedMovement> = {}): EmittedMovement {
  return {
    cluster_id: CLUSTER_ID,
    brand_fanout: 2,
    new_ips: 2,
    new_asns: 1,
    new_serials: 1,
    new_asn_list: ["AS64502"],
    current_asns: ["AS64500", "AS64502"],
    prior_asns: ["AS64500"],
    movement_at: "2026-12-03T10:00:00.000Z",
    // Internal-only lists; match the threats seeded by seedCluster().
    new_ip_list: ["203.0.113.12", "203.0.113.13"],
    new_asn_keys: ["AS64502"],
    ...over,
  };
}

function scopeIn(over: Partial<BrandMovementScope> = {}): BrandMovementScope {
  return { activeThreats: 4, onNewInfra: 2, newIpCount: 2, newAsns: ["AS64502"], prevAsns: ["AS64500"], ...over };
}

describe("scopeMovementToBrand", () => {
  const rows = [
    { ip: "203.0.113.10", asn: "AS64500", n: 1 },
    { ip: "203.0.113.11", asn: "AS64500", n: 1 },
    { ip: "203.0.113.12", asn: "AS64502 Org, Inc.", n: 1 },
    { ip: "203.0.113.13", asn: "64502", n: 1 },
  ];

  it("counts brand threats on new IPs / new ASNs; ASN matches across raw forms", () => {
    expect(scopeMovementToBrand(rows, ["203.0.113.12", "203.0.113.13"], ["AS64502"])).toEqual({
      activeThreats: 4, onNewInfra: 2, newIpCount: 2, newAsns: ["AS64502"], prevAsns: ["AS64500"],
    });
  });

  it("matches a trimmed IP against padded input on either side", () => {
    const r = scopeMovementToBrand([{ ip: "  203.0.113.10 ", asn: null, n: 2 }], [" 203.0.113.10"], []);
    expect(r).toMatchObject({ activeThreats: 2, onNewInfra: 2, newIpCount: 1 });
  });

  it("a threat on a new ASN only (old IP) counts as on new infra but adds no new IP", () => {
    const r = scopeMovementToBrand([{ ip: "198.51.100.1", asn: "AS64502 Org, Inc.", n: 3 }], ["203.0.113.12"], ["AS64502"]);
    expect(r).toMatchObject({ activeThreats: 3, onNewInfra: 3, newIpCount: 0, newAsns: ["AS64502"], prevAsns: [] });
  });

  it("a threat on both a new IP and a new ASN is counted once; threat counts (n) are summed", () => {
    const r = scopeMovementToBrand([{ ip: "203.0.113.12", asn: "AS64502", n: 5 }], ["203.0.113.12"], ["AS64502"]);
    expect(r).toMatchObject({ activeThreats: 5, onNewInfra: 5, newIpCount: 1 });
  });

  it("only other brands' infra is new: the brand's scope has onNewInfra 0", () => {
    const r = scopeMovementToBrand(rows.slice(0, 2), ["203.0.113.99"], ["AS64999"]);
    expect(r).toMatchObject({ activeThreats: 2, onNewInfra: 0, newIpCount: 0, newAsns: [] });
  });

  it("both lists absent (cached pre-deploy movement) fails closed: onNewInfra 0", () => {
    expect(scopeMovementToBrand(rows, undefined, undefined)).toMatchObject({ activeThreats: 4, onNewInfra: 0, newIpCount: 0, newAsns: [] });
    expect(scopeMovementToBrand(rows, [], [])).toMatchObject({ onNewInfra: 0 });
  });

  it("prevAsns excludes new ASNs, dedupes, drops unparseable, sorts, and caps at 10", () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ ip: null, asn: `AS${64600 + i}`, n: 1 }));
    const r = scopeMovementToBrand(
      [...many, { ip: null, asn: "AS64600 dup", n: 1 }, { ip: null, asn: "not an asn", n: 1 }, { ip: null, asn: "AS64502", n: 1 }],
      [], ["AS64502"],
    );
    expect(r.prevAsns).toHaveLength(10);
    expect(r.prevAsns).toEqual(Array.from({ length: 10 }, (_, i) => `AS${64600 + i}`));
    expect(r.prevAsns).not.toContain("AS64502");
    expect(r.newAsns).toEqual(["AS64502"]);
  });

  it("ignores zero/negative-count rows and null ip/asn", () => {
    const r = scopeMovementToBrand([{ ip: "203.0.113.12", asn: "AS64502", n: 0 }, { ip: null, asn: null, n: 2 }], ["203.0.113.12"], ["AS64502"]);
    expect(r).toEqual({ activeThreats: 2, onNewInfra: 0, newIpCount: 0, newAsns: [], prevAsns: [] });
  });
});

describe("buildOperationMovementAlertContent", () => {
  it("details has exactly the six allowlisted keys, all brand-scoped, no cluster_id", () => {
    const c = buildOperationMovementAlertContent(movement(), "Acme Corp", scopeIn());
    expect(Object.keys(c.details).sort()).toEqual([...ALLOWED_DETAIL_KEYS].sort());
    expect(ALLOWED_DETAIL_KEYS).toHaveLength(6);
    expect(c.details).toEqual({
      new_ip_count: 2,
      new_asn_count: 1,
      new_asns: "AS64502",
      prev_asns: "AS64500",
      your_active_threats: 4,
      movement_detected_at: "2026-12-03T10:00:00.000Z",
    });
    expect(c.details).not.toHaveProperty("cluster_id");
  });

  it("uses the scope, not the cluster-wide movement counts", () => {
    const c = buildOperationMovementAlertContent(
      movement({ new_ips: 40, new_asns: 9 }), "Acme", scopeIn({ newIpCount: 1, newAsns: [], onNewInfra: 1 }),
    );
    expect(c.details.new_ip_count).toBe(1);
    expect(c.details.new_asn_count).toBe(0);
    expect(c.summary).toContain("1 of your 4 active threats against Acme is now on 1 new IP address.");
  });

  it("title/summary name the brand, scoped counts and new ASNs", () => {
    const c = buildOperationMovementAlertContent(movement(), "Acme Corp", scopeIn());
    expect(c.title).toContain("Acme Corp");
    expect(c.summary).toContain("2 of your 4 active threats against Acme Corp are now on");
    expect(c.summary).toContain("a new hosting network (AS64502) and 2 new IP addresses");
  });

  it("plural networks wording", () => {
    const c = buildOperationMovementAlertContent(movement(), "Acme", scopeIn({ newAsns: ["AS64502", "AS64503"], newIpCount: 0 }));
    expect(c.summary).toContain("new hosting networks (AS64502, AS64503)");
    expect(c.summary).not.toContain("IP address");
  });

  it("falls back to 'your brand' for a null / blank brand name", () => {
    expect(buildOperationMovementAlertContent(movement(), null, scopeIn()).title).toContain("your brand");
    expect(buildOperationMovementAlertContent(movement(), "   ", scopeIn()).title).toContain("your brand");
  });

  it("raw ASN strings in the scope are normalised; unparseable values (org names) are dropped", () => {
    expect(customerAsnList(["64502", "AS64500 Evil Hosting LLC", "as64500", "not an asn", ""])).toEqual(["AS64500", "AS64502"]);
    const c = buildOperationMovementAlertContent(
      movement(), "Acme", scopeIn({ newAsns: ["AS64502 Secret Org Name"], prevAsns: ["Totally Unparseable"] }),
    );
    expect(c.details.new_asns).toBe("AS64502");
    expect(c.details.prev_asns).toBe("");
    expect(JSON.stringify(c)).not.toContain("Secret Org Name");
    expect(JSON.stringify(c)).not.toContain("Unparseable");
  });

  it("never emits the movement's internal IP / ASN lists", () => {
    const c = buildOperationMovementAlertContent(
      movement({ new_ip_list: ["203.0.113.12"], new_asn_keys: ["AS64502"] }), "Acme", scopeIn({ newIpCount: 1 }),
    );
    expect(JSON.stringify(c)).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
  });
});

// ─── End to end on a migrated DB ──────────────────────────────────────────

describe.skipIf(!hasSqlite())("createOperationMovementAlerts (real SQLite)", () => {
  let raw: SqliteDb;
  let env: Env;

  const alerts = () =>
    raw.prepare("SELECT * FROM alerts WHERE alert_type = 'operation_movement' ORDER BY org_id, brand_id").all() as Array<Record<string, unknown>>;

  function addOrg(id: number, opts: { status?: string; entitled?: boolean; member?: string | null } = {}) {
    raw.prepare("INSERT INTO organizations (id, name, slug, status) VALUES (?, ?, ?, ?)")
      .run(id, `Org ${id}`, `org-${id}`, opts.status ?? "active");
    raw.prepare("INSERT INTO org_brands (org_id, brand_id) VALUES (?, 'b_acme')").run(id);
    if (opts.entitled !== false) {
      raw.prepare("INSERT INTO org_modules (org_id, module_key, status) VALUES (?, 'threat_actor', 'active')").run(id);
    }
    if (opts.member !== null) {
      raw.prepare("INSERT INTO org_members (org_id, user_id, role, status) VALUES (?, ?, 'owner', 'active')")
        .run(id, opts.member ?? `user_${id}`);
    }
  }

  function seedCluster(opts: { id?: string; brandIds?: string[]; retired?: boolean; threats?: number } = {}) {
    const id = opts.id ?? CLUSTER_ID;
    raw.prepare(
      `INSERT INTO infrastructure_clusters (id, cluster_name, brand_ids, status, threat_count, retired_reason)
       VALUES (?, 'Operation SECRETNAME', ?, 'active', 10, ?)`,
    ).run(id, JSON.stringify(opts.brandIds ?? ["b_acme", "b_other"]), opts.retired ? "shared_infra" : null);
    insertThreats(raw, [
      ...many(opts.threats ?? 4, (i) => ({ id: `${id}_acme_${i}`, brand: "b_acme", ip: `203.0.113.${10 + i}`, asn: i < 2 ? "AS64500" : "AS64502 Org, Inc.", cluster_id: id })),
      // Another brand's threats in the same cluster — must never leak.
      ...many(5, (i) => ({ id: `${id}_other_${i}`, brand: "b_other", ip: `198.51.100.${i + 1}`, cluster_id: id })),
    ]);
  }

  beforeEach(() => {
    raw = openMigratedDb();
    env = { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env;
    emitOrgEvent.mockClear();
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b_acme', 'Acme Corp', 'acme.example', 'customer')").run();
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b_other', 'Globex Rival Brand', 'globex.example', 'monitored')").run();
  });

  it("two orgs on one brand, only one entitled: exactly one org-private row for the entitled org", async () => {
    addOrg(101, { entitled: true });
    addOrg(102, { entitled: false });
    seedCluster();

    const s = await createOperationMovementAlerts(env, [movement()]);
    expect(s).toMatchObject({ movements: 1, created: 1, errors: 0 });
    expect(s.skipped).toEqual({ not_entitled: 1 });

    const rows = alerts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      org_id: 101,
      brand_id: "b_acme",
      user_id: "user_101",
      alert_type: "operation_movement",
      severity: "medium",
      source_type: "infrastructure_cluster",
      source_id: CLUSTER_ID,
      status: "new",
    });
    expect(emitOrgEvent).toHaveBeenCalledTimes(1);
  });

  it("an entitled org whose brand has < 3 active threats gets nothing (below_min_threats)", async () => {
    addOrg(101);
    seedCluster({ threats: 2 });
    const s = await createOperationMovementAlerts(env, [movement()]);
    expect(s.created).toBe(0);
    expect(s.skipped).toEqual({ below_min_threats: 1 });
    expect(alerts()).toHaveLength(0);
  });

  it("only ACTIVE threats count toward the minimum", async () => {
    addOrg(101);
    seedCluster({ threats: 4 });
    raw.prepare("UPDATE threats SET status = 'remediated' WHERE id IN (?, ?)").run(`${CLUSTER_ID}_acme_0`, `${CLUSTER_ID}_acme_1`);
    const s = await createOperationMovementAlerts(env, [movement()]);
    expect(s.skipped).toEqual({ below_min_threats: 1 });
    expect(alerts()).toHaveLength(0);
  });

  it("a suspended org still gets the row (monitoring continues; only outbound delivery is gated elsewhere)", async () => {
    addOrg(101, { status: "suspended" });
    seedCluster();
    const s = await createOperationMovementAlerts(env, [movement()]);
    expect(s.created).toBe(1);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatchObject({ org_id: 101 });
  });

  it("an org with no active member is skipped as no_recipient", async () => {
    addOrg(101, { member: null });
    seedCluster();
    const s = await createOperationMovementAlerts(env, [movement()]);
    expect(s.created).toBe(0);
    expect(s.skipped).toEqual({ no_recipient: 1 });
  });

  it("no org brand in the cluster: no_customer_brands, nothing written", async () => {
    seedCluster({ brandIds: ["b_other"] }); // no org_brands rows at all
    const s = await createOperationMovementAlerts(env, [movement()]);
    expect(s.created).toBe(0);
    expect(s.skipped).toEqual({ no_customer_brands: 1 });
    expect(alerts()).toHaveLength(0);
  });

  it("cluster gate skips are counted with no per-org reads (serial_only / fanout / multi-tenant ASN)", async () => {
    addOrg(101);
    seedCluster();
    const s1 = await createOperationMovementAlerts(env, [movement({ new_ips: 0, new_asns: 0, new_asn_list: [] })]);
    expect(s1.skipped).toEqual({ serial_only: 1 });
    const s2 = await createOperationMovementAlerts(env, [movement({ brand_fanout: 26 })]);
    expect(s2.skipped).toEqual({ fanout: 1 });
    const s3 = await createOperationMovementAlerts(env, [movement({ current_asns: [MULTI], new_asn_list: [MULTI] })]);
    expect(s3.skipped).toEqual({ multi_tenant_asn: 1 });
    expect(alerts()).toHaveLength(0);
  });

  it("fan-out is the larger of the detection-time value and the re-read brand_ids length", async () => {
    addOrg(101);
    seedCluster({ brandIds: Array.from({ length: 30 }, (_, i) => `x${i}`) }); // re-read says 30
    const s = await createOperationMovementAlerts(env, [movement({ brand_fanout: 2 })]);
    expect(s.skipped).toEqual({ fanout: 1 });
  });

  it("a single-tenant IaaS ASN in the movement still alerts", async () => {
    addOrg(101);
    seedCluster();
    const s = await createOperationMovementAlerts(env, [movement({ current_asns: [IAAS], new_asn_list: [IAAS], prior_asns: [] })]);
    expect(s.created).toBe(1);
  });

  it("a retired (or missing) cluster is skipped as retired", async () => {
    addOrg(101);
    seedCluster({ retired: true });
    const s = await createOperationMovementAlerts(env, [movement()]);
    expect(s.skipped).toEqual({ retired: 1 });
    const s2 = await createOperationMovementAlerts(env, [movement({ cluster_id: "cluster_ip_gone" })]);
    expect(s2.skipped).toEqual({ retired: 1 });
    expect(alerts()).toHaveLength(0);
  });

  it("re-emit within 168h creates nothing; a Workflow-step retry (same call twice) creates no duplicate", async () => {
    addOrg(101);
    seedCluster();
    const first = await createOperationMovementAlerts(env, [movement()]);
    expect(first.created).toBe(1);

    const retry = await createOperationMovementAlerts(env, [movement()]);
    expect(retry.created).toBe(0);
    expect(retry.skipped).toEqual({ deduped: 1 });

    // A later re-emit (new movement_at) is still inside the window.
    raw.prepare("UPDATE alerts SET created_at = datetime('now', '-167 hours')").run();
    const reemit = await createOperationMovementAlerts(env, [movement({ movement_at: "2026-12-04T10:00:00.000Z" })]);
    expect(reemit.created).toBe(0);
    expect(alerts()).toHaveLength(1);
    expect(emitOrgEvent).toHaveBeenCalledTimes(1);
  });

  it("dedupe holds even when the existing alert was resolved / dismissed (excludeStatuses is empty)", async () => {
    addOrg(101);
    seedCluster();
    await createOperationMovementAlerts(env, [movement()]);
    raw.prepare("UPDATE alerts SET status = 'resolved'").run();
    expect((await createOperationMovementAlerts(env, [movement()])).created).toBe(0);
    raw.prepare("UPDATE alerts SET status = 'dismissed'").run();
    expect((await createOperationMovementAlerts(env, [movement()])).created).toBe(0);
  });

  it("after 168h a new alert can be created", async () => {
    addOrg(101);
    seedCluster();
    await createOperationMovementAlerts(env, [movement()]);
    raw.prepare("UPDATE alerts SET created_at = datetime('now', '-169 hours')").run();
    const s = await createOperationMovementAlerts(env, [movement()]);
    expect(s.created).toBe(1);
    expect(alerts()).toHaveLength(2);
  });

  it("dedupe is per (org, brand): an existing alert for org 1 does not block org 2", async () => {
    addOrg(101);
    seedCluster();
    await createOperationMovementAlerts(env, [movement()]);
    addOrg(102);
    const s = await createOperationMovementAlerts(env, [movement()]);
    expect(s.created).toBe(1);
    expect(s.skipped).toEqual({ deduped: 1 });
    expect(alerts().map((r) => r.org_id)).toEqual([101, 102]);
  });

  it("budget: a movement started past the deadline is skipped, never throws", async () => {
    addOrg(101);
    seedCluster();
    // nowMs far in the past => deadline already elapsed in real time.
    const s = await createOperationMovementAlerts(env, [movement()], Date.now() - 10 * 60_000);
    expect(s.created).toBe(0);
    expect(s.skipped).toEqual({ budget: 1 });
  });

  it("never throws: a D1 failure is counted in errors", async () => {
    addOrg(101);
    seedCluster();
    raw.exec("DROP TABLE org_brands");
    const s = await createOperationMovementAlerts(env, [movement()]);
    expect(s.errors).toBeGreaterThan(0);
    expect(s.created).toBe(0);
  });

  it("empty input and a missing DB binding return cleanly", async () => {
    expect(await createOperationMovementAlerts(env, [])).toEqual({ movements: 0, created: 0, skipped: {}, errors: 0 });
    const s = await createOperationMovementAlerts({ CACHE: fakeKv() } as unknown as Env, [movement()]);
    expect(s.errors).toBe(1);
  });

  it("only ANOTHER brand's threats sit on the new IPs/ASN: skipped not_on_new_infra, no row", async () => {
    addOrg(101);
    seedCluster(); // b_acme on .10-.13; b_other on 198.51.100.1-5 (asn null)
    const s = await createOperationMovementAlerts(env, [movement({
      new_ip_list: ["198.51.100.1", "198.51.100.2"],
      new_asn_keys: ["AS64999"],
    })]);
    expect(s.created).toBe(0);
    expect(s.skipped).toEqual({ not_on_new_infra: 1 });
    expect(alerts()).toHaveLength(0);
  });

  it("a cached pre-deploy movement without new_ip_list / new_asn_keys fails closed (no alert, no throw)", async () => {
    addOrg(101);
    seedCluster();
    const m = movement();
    delete (m as Partial<EmittedMovement>).new_ip_list;
    delete (m as Partial<EmittedMovement>).new_asn_keys;
    const s = await createOperationMovementAlerts(env, [m]);
    expect(s.created).toBe(0);
    expect(s.errors).toBe(0);
    expect(s.skipped).toEqual({ not_on_new_infra: 1 });
  });

  it("counts are brand-scoped: a second org brand with fewer new-infra threats gets its own numbers", async () => {
    addOrg(101);
    seedCluster();
    // New IPs only match two of Acme's four threats.
    const s = await createOperationMovementAlerts(env, [movement({ new_ip_list: ["203.0.113.10"], new_asn_keys: [] })]);
    expect(s.created).toBe(1);
    const d = JSON.parse(alerts()[0]!.details as string) as Record<string, unknown>;
    expect(d).toMatchObject({ new_ip_count: 1, new_asn_count: 0, new_asns: "", your_active_threats: 4, prev_asns: "AS64500, AS64502" });
    expect(alerts()[0]!.summary).toContain("1 of your 4 active threats against Acme Corp is now on 1 new IP address");
  });

  // ── Leak test ──────────────────────────────────────────────────────────
  it("leak: details keys are the allowlist; no other brand, IP, cluster name or org appears in the row", async () => {
    addOrg(101);
    addOrg(102, { entitled: true });
    seedCluster();
    // A multi-brand movement with infrastructure-revealing raw ASN strings.
    const m = movement({
      new_asn_list: ["AS64502 Evil Bulletproof Hosting LLC"],
      prior_asns: ["AS64500 Prior Org Name"],
      current_asns: ["AS64500 Prior Org Name", "AS64502 Evil Bulletproof Hosting LLC"],
    });
    const s = await createOperationMovementAlerts(env, [m]);
    expect(s.created).toBe(2);

    for (const row of alerts()) {
      const details = JSON.parse(row.details as string) as Record<string, unknown>;
      expect(Object.keys(details).every((k) => ALLOWED_DETAIL_KEYS.includes(k)), Object.keys(details).join()).toBe(true);
      expect(Object.keys(details).sort()).toEqual([...ALLOWED_DETAIL_KEYS].sort());
      expect(details.your_active_threats).toBe(4); // only this org's brand's threats, not 9
      const visible = JSON.stringify([row.title, row.summary, row.details, row.ai_assessment, row.staff_notes]);
      expect(visible).not.toContain("b_other");
      expect(visible).not.toContain("Globex");
      expect(visible).not.toContain("SECRETNAME");
      expect(visible).not.toContain("Bulletproof");
      expect(visible).not.toContain("Prior Org Name");
      expect(visible).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/); // no IP address (incl. inside a cluster id)
      expect(visible).not.toContain("cluster_ip");
      expect(visible).not.toContain("cluster_id");
      expect(details.new_ip_count).toBe(2);
      expect(details.new_asns).toBe("AS64502");
      expect(details.prev_asns).toBe("AS64500");
      expect(visible).not.toMatch(/Org 10[12]\b/); // no org names
      // Org-private: the OTHER org's id must not be stamped.
      expect([101, 102]).toContain(row.org_id);
    }
    expect(new Set(alerts().map((r) => r.org_id))).toEqual(new Set([101, 102]));
  });
});

// ─── createAlert: new options are additive ────────────────────────────────

describe.skipIf(!hasSqlite())("createAlert dedupeBySource.withinHours / matchOrgAndBrand", () => {
  let raw: SqliteDb;
  let env: Env;
  const base = (over: Record<string, unknown> = {}) => ({
    brandId: "b1",
    userId: "u1",
    alertType: "operation_movement" as const,
    severity: "medium" as const,
    title: "t",
    summary: "s",
    details: { k: "c1" },
    sourceType: "infrastructure_cluster",
    sourceId: "c1",
    orgId: 1,
    ...over,
  });
  const count = () => (raw.prepare("SELECT COUNT(*) AS n FROM alerts").get() as { n: number }).n;

  beforeEach(() => {
    raw = openMigratedDb();
    env = { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env;
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b1', 'Acme', 'acme.example', 'customer')").run();
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b2', 'Beta', 'beta.example', 'customer')").run();
  });

  it("without the new options, source dedupe is unchanged: any org/brand/age blocks", async () => {
    const d = { excludeStatuses: [] as string[] };
    expect(await createAlert(env.DB, base({ dedupeBySource: d }))).toBeTypeOf("string");
    raw.prepare("UPDATE alerts SET created_at = datetime('now', '-1000 hours')").run();
    expect(await createAlert(env.DB, base({ dedupeBySource: d, orgId: 2, brandId: "b2" }))).toBeNull();
    expect(count()).toBe(1);
  });

  it("matchOrgAndBrand: other org or other brand is not blocked; same pair is; org-less pairs with org-less only", async () => {
    const d = { excludeStatuses: [] as string[], matchOrgAndBrand: true };
    expect(await createAlert(env.DB, base({ dedupeBySource: d }))).toBeTypeOf("string");
    expect(await createAlert(env.DB, base({ dedupeBySource: d }))).toBeNull();
    expect(await createAlert(env.DB, base({ dedupeBySource: d, orgId: 2 }))).toBeTypeOf("string");
    expect(await createAlert(env.DB, base({ dedupeBySource: d, brandId: "b2" }))).toBeTypeOf("string");
    // org-less: not blocked by the org-stamped rows, but blocked by an org-less one
    expect(await createAlert(env.DB, base({ dedupeBySource: d, orgId: undefined }))).toBeTypeOf("string");
    expect(await createAlert(env.DB, base({ dedupeBySource: d, orgId: undefined }))).toBeNull();
    expect(count()).toBe(4);
  });

  it("withinHours: an alert older than the window no longer blocks; a newer one does", async () => {
    const d = { excludeStatuses: [] as string[], withinHours: 24 };
    await createAlert(env.DB, base({ dedupeBySource: d }));
    raw.prepare("UPDATE alerts SET created_at = datetime('now', '-23 hours')").run();
    expect(await createAlert(env.DB, base({ dedupeBySource: d }))).toBeNull();
    raw.prepare("UPDATE alerts SET created_at = datetime('now', '-25 hours')").run();
    expect(await createAlert(env.DB, base({ dedupeBySource: d }))).toBeTypeOf("string");
  });

  it.each([0, -5, 1.5, Number.NaN])("an invalid withinHours (%s) is ignored (no window: old alert still blocks)", async (bad) => {
    const d = { excludeStatuses: [] as string[], withinHours: bad };
    await createAlert(env.DB, base({ dedupeBySource: d }));
    raw.prepare("UPDATE alerts SET created_at = datetime('now', '-1000 hours')").run();
    expect(await createAlert(env.DB, base({ dedupeBySource: d }))).toBeNull();
  });

  it("callers without dedupeBySource (e.g. brand-wide alerts) insert duplicates as before, org_id NULL when unset", async () => {
    const a = await createAlert(env.DB, base({ orgId: undefined, alertType: "phishing_detected" }));
    const b = await createAlert(env.DB, base({ orgId: undefined, alertType: "phishing_detected" }));
    expect(a).toBeTypeOf("string");
    expect(b).toBeTypeOf("string");
    expect((raw.prepare("SELECT COUNT(*) AS n FROM alerts WHERE org_id IS NULL").get() as { n: number }).n).toBe(2);
  });
});
