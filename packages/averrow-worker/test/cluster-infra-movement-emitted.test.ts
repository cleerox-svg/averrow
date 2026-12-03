/**
 * detectClusterInfraMovement().emittedMovements — the hand-off to the
 * customer operation_movement alerts. It must contain a movement ONLY when
 * that cluster's pivot event insert AND cooldown stamp both succeeded
 * (length === result.emitted), and carry the raw, uncapped-count fields the
 * alert gate needs.
 */
import { describe, it, expect } from "vitest";
import {
  detectClusterInfraMovement,
  serializeFingerprint,
  buildFingerprint,
} from "../src/lib/cluster-infra-movement";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");

interface Cluster {
  id: string;
  brand_fanout: number;
  prior: string;
}

function mk(id: string, fanout = 2): Cluster {
  return { id, brand_fanout: fanout, prior: serializeFingerprint(buildFingerprint(["AS64500"], ["203.0.113.1"], [])) };
}

/** Fake D1. `failEvent` / `failStamp` name cluster ids whose writes throw. */
function fakeDb(clusters: Cluster[], opts: { failEvent?: string[]; failStamp?: string[] } = {}) {
  const events: Array<Record<string, unknown>> = [];
  const stamps: string[] = [];
  const db = {
    prepare(sql: string) {
      let binds: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) { binds = a; return stmt; },
        async all() {
          if (sql.includes("FROM infrastructure_clusters")) {
            return {
              results: clusters.map((c) => ({
                id: c.id, cluster_name: `Secret ${c.id}`, brand_fanout: c.brand_fanout, agent_notes: null,
                confidence_score: 80, infra_fingerprint: c.prior, last_movement_pivot_at: null,
              })),
            };
          }
          if (sql.includes("FROM threats")) {
            return {
              results: clusters.map((c) => ({
                cluster_id: c.id,
                asns: "AS64500,AS64502,AS64503",
                ips: "203.0.113.1,203.0.113.2,203.0.113.3",
                serials: "ser1",
              })),
            };
          }
          return { results: [] };
        },
        async run() {
          if (sql.includes("INSERT INTO agent_events")) {
            const payload = JSON.parse(binds[1] as string) as Record<string, unknown>;
            if (opts.failEvent?.includes(payload.cluster_id as string)) throw new Error("event insert failed");
            events.push(payload);
          } else if (sql.includes("SET last_movement_pivot_at")) {
            const id = binds[1] as string;
            if (opts.failStamp?.includes(id)) throw new Error("stamp failed");
            stamps.push(id);
          }
          return { success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };
  return { db: db as unknown as D1Database, events, stamps };
}

describe("detectClusterInfraMovement — emittedMovements", () => {
  it("one entry per emitted pivot, with counts, ASN lists, fan-out and the emit time", async () => {
    const { db, events } = fakeDb([mk("cluster_ip_203.0.113.1", 4)]);
    const r = await detectClusterInfraMovement(db, NOW);
    expect(r.emitted).toBe(1);
    expect(r.emittedMovements).toEqual([{
      cluster_id: "cluster_ip_203.0.113.1",
      brand_fanout: 4,
      new_ips: 2,
      new_asns: 2,
      new_serials: 1,
      new_asn_list: ["AS64502", "AS64503"],
      current_asns: ["AS64500", "AS64502", "AS64503"],
      prior_asns: ["AS64500"],
      movement_at: new Date(NOW).toISOString(),
    }]);
    expect(events).toHaveLength(1);
  });

  it("never carries the cluster name (staff naming) or any IP address", async () => {
    const { db } = fakeDb([mk("cluster_ip_203.0.113.1")]);
    const r = await detectClusterInfraMovement(db, NOW);
    const json = JSON.stringify(r.emittedMovements);
    expect(json).not.toContain("Secret");
    expect(json).not.toMatch(/203\.0\.113\.[23]/); // the new IPs (the cluster id itself is a key, not an IP list)
  });

  it("a failed event insert leaves that cluster out; the others are still emitted", async () => {
    const ids = ["cluster_ip_203.0.113.1", "cluster_ip_203.0.113.4", "cluster_ip_203.0.113.5"];
    const { db, stamps } = fakeDb(ids.map((i) => mk(i)), { failEvent: [ids[1]!] });
    const r = await detectClusterInfraMovement(db, NOW);
    expect(r.emitted).toBe(2);
    expect(r.emittedMovements.map((m) => m.cluster_id).sort()).toEqual([ids[0]!, ids[2]!].sort());
    expect(stamps).not.toContain(ids[1]); // event failed -> no stamp attempted
  });

  it("a failed cooldown stamp leaves that cluster out (event was written but the emit did not complete)", async () => {
    const ids = ["cluster_ip_203.0.113.1", "cluster_ip_203.0.113.4"];
    const { db } = fakeDb(ids.map((i) => mk(i)), { failStamp: [ids[0]!] });
    const r = await detectClusterInfraMovement(db, NOW);
    expect(r.emitted).toBe(1);
    expect(r.emittedMovements.map((m) => m.cluster_id)).toEqual([ids[1]]);
  });

  it("emittedMovements.length always equals emitted, including when everything fails or nothing moves", async () => {
    const ids = ["cluster_ip_203.0.113.1", "cluster_ip_203.0.113.4"];
    const allFail = await detectClusterInfraMovement(fakeDb(ids.map((i) => mk(i)), { failEvent: ids }).db, NOW);
    expect(allFail.emitted).toBe(0);
    expect(allFail.emittedMovements).toEqual([]);

    const none = await detectClusterInfraMovement(fakeDb([]).db, NOW);
    expect(none.emittedMovements).toEqual([]);
    expect(none.emitted).toBe(0);
  });

  it("a capped-out candidate (maxEventsPerRun) is never in emittedMovements", async () => {
    const ids = ["cluster_ip_203.0.113.1", "cluster_ip_203.0.113.4", "cluster_ip_203.0.113.5"];
    const { db } = fakeDb(ids.map((i) => mk(i)));
    const r = await detectClusterInfraMovement(db, NOW, { maxEventsPerRun: 1 });
    expect(r.emitted).toBe(1);
    expect(r.cappedOut).toBe(2);
    expect(r.emittedMovements).toHaveLength(1);
  });
});
