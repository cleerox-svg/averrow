import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from 'cloudflare:workers';
import type { Env } from '../types';
import { updateProviderTrends } from '../lib/provider-trends';
import { groupClusterComponents } from '../lib/cluster-components';
import { detectClusterInfraMovement } from '../lib/cluster-infra-movement';
import { createOperationMovementAlerts } from '../lib/operation-movement-alerts';
import { notRetiredClusterSql } from '../lib/cluster-status';
// Shared with agents/nexus.ts — both paths upsert the same
// `infrastructure_clusters` rows, so the lanes are ONE implementation.
import {
  runCertSerialLane,
  runCertSanLane,
  runPerIpLane,
  runSubnetLane,
  runRegistrarLane,
  runAsnLane,
  retireNonOperationalLaneClusters,
} from '../lib/nexus-threat-lanes';
import { runWithWorkflowMeter } from '../lib/d1-meter';
import { telemetryStore } from "../lib/db-route";

export type NexusWorkflowParams = {
  forceRefresh?: boolean;
  /** Skip the cron-window start deferral (see nexusDeferredStartAt). */
  immediate?: boolean;
};

// ─── D1 overload pacing (2026-12-02) ──────────────────────────────────
//
// Prod, 24h to 2026-12-02 01:00 UTC: core D1 overload rejections spiked on
// every NEXUS hour (00:106, 04:64, 08:113, 12:82, 16:79, 20:63 vs 0–35
// elsewhere) and nexus_run was the top overload source (208/24h, ~1.96M
// rows, ~1,000 statements per run). The workflow was dispatched at the top
// of the `7 * * * *` orchestrator tick and ran its lanes back-to-back while
// the 10-min feed pool, analyst, the :08 enricher, the :09 cartographer and
// the :16–:23 hourly crons (ct_monitor :18, greynoise :19 on every NEXUS
// hour, seclookup :21, lookalike :22, trademark :23; brand_scores at 00:16)
// were all hitting core. Three changes:
//
//   1. Deferred start. A cron-dispatched run (created at hour % 4 === 0,
//      before HH:NEXUS_CRON_START_MINUTE) first sleeps until
//      HH:NEXUS_CRON_START_MINUTE. :34 is the quietest stretch of a NEXUS
//      hour: after the feed pool / enrichment loop (≤ :19), the :09
//      cartographer (≤ :17), the :16–:23 crons and Navigator's :25 phase D;
//      after the :29 nrd_hagezi start (45 s processing budget). The 00/12
//      daily_snapshots (:28, chunked with 500 ms pauses, ≤ 8 min) can still
//      be finishing. A normal run's work spans ~:34–:38, ahead of the 00:41
//      observer and the :47 cube_healer (00 / 12); under sustained
//      overload (write retries up to 4 min per lane, step retries at
//      15 s / 30 s) it can run past :41 and overlap them on the 00 / 12
//      hours. An instance created any other time (a late tick), or with
//      `immediate: true` (the on-demand
//      /api/internal/agents/nexus/workflow route's default — see
//      nexusOnDemandParams), starts at once. The sleep is a Workflow sleep (no
//      CPU, no D1) computed from event.timestamp, so a replay resolves to
//      the same instant. Supervision is unaffected: the dispatch KV stamp
//      and the `workflow_dispatched` row are written at create time, and
//      FC's stall clock for nexus (360 min, last workflow event) and the
//      12 h dispatch-silence alert dwarf a ~27-minute wait.
//   2. Pacing. A NEXUS_PACE sleep after every heavy step (each lane scan,
//      the retire pass, component grouping) lets D1's rolling 10 s window
//      drain before the next burst.
//   3. Step retries back off ≥ 15 s (15 s, 30 s) so a retry never lands
//      inside the same overload window; the lane writes themselves are
//      batched and retried with the overload backoff
//      (lib/nexus-threat-lanes.ts applyLaneWrites) and their surviving
//      failures / retries are reported in batch_complete.

/** Minute of the hour a cron-dispatched NEXUS run starts its heavy work. */
export const NEXUS_CRON_START_MINUTE = 34;
/** Pause between heavy steps — past D1's rolling 10 s overload window. */
export const NEXUS_PACE = '12 seconds';
/** Step retry policy: exponential from 15 s, never inside the overload window. */
export const NEXUS_STEP_CONFIG = {
  retries: { limit: 2, delay: '15 seconds', backoff: 'exponential' },
  timeout: '10 minutes',
} as const;

/**
 * Params for the on-demand `POST /api/internal/agents/nexus/workflow` route.
 * An operator triggering NEXUS wants it now, so `immediate` defaults to
 * true; `?immediate=0` (or `false`) opts into the cron-window deferral.
 */
export function nexusOnDemandParams(url: URL): NexusWorkflowParams {
  const raw = url.searchParams.get('immediate');
  return { immediate: !(raw === '0' || raw === 'false') };
}

/**
 * When a run created at `createdAt` should start its heavy work, or null to
 * start at once. Only an instance created by the orchestrator's NEXUS tick
 * (UTC hour % 4 === 0, before HH:NEXUS_CRON_START_MINUTE) is deferred.
 */
export function nexusDeferredStartAt(createdAt: Date): Date | null {
  if (createdAt.getUTCHours() % 4 !== 0) return null;
  if (createdAt.getUTCMinutes() >= NEXUS_CRON_START_MINUTE) return null;
  const at = new Date(createdAt.getTime());
  at.setUTCMinutes(NEXUS_CRON_START_MINUTE, 0, 0);
  return at;
}

export class NexusWorkflow extends WorkflowEntrypoint<Env, NexusWorkflowParams> {
  /**
   * Workflow entrypoint. Delegates to `execute()` and records any terminal
   * failure to `agent_activity_log` before rethrowing (rethrow preserved so
   * Cloudflare still marks the instance `errored`).
   *
   * Why this wrapper exists: the Workflow path deliberately does NOT write
   * `agent_runs` (lib/workflow-dispatch.ts header), so a run that threw left
   * NO trace anywhere. `agent_mesh.stalled[]` only covers `agent_runs` rows
   * stuck in 'running', and platform-diagnostics infers a workflow agent's
   * health from `workflow_dispatched` vs `batch_complete` counts — so a run
   * that started and died read as "dispatched / running / 0 failed / no
   * last_error" indefinitely. That structural blind spot is how the
   * 2026-09 tail outage went unnoticed. This row is the missing surface.
   *
   * NOTE: `handlers/diagnostics.ts` filters its workflow rollup on
   * event_type IN ('workflow_dispatched','batch_complete',
   * 'workflow_dispatch_failed','workflow_cooldown_skip') — add
   * 'workflow_failed' there so it lands in `agent_mesh.per_agent.last_error`.
   */
  // Per-run D1 attribution → AE `workflow:nexus_run` (lib/d1-meter.ts):
  // this.env is swapped for a metered copy for the duration of the run and
  // the tally is flushed after every step.do callback.
  async run(event: WorkflowEvent<NexusWorkflowParams>, step: WorkflowStep) {
    return runWithWorkflowMeter(
      'workflow:nexus_run',
      this.env,
      step,
      (env) => { this.env = env; },
      (meteredStep) => this.meteredRun(event, meteredStep),
    );
  }

  private async meteredRun(event: WorkflowEvent<NexusWorkflowParams>, step: WorkflowStep) {
    try {
      return await this.execute(event, step);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        await (await telemetryStore(this.env)).prepare(`
          INSERT INTO agent_activity_log (id, agent_id, event_type, message, metadata_json, severity)
          VALUES (?, 'nexus', 'workflow_failed', ?, ?, 'critical')
        `).bind(
          crypto.randomUUID(),
          `NEXUS Workflow terminated before completion: ${message.slice(0, 400)}`,
          JSON.stringify({ error: message.slice(0, 1000), triggered_by: 'workflow' }),
        ).run();
      } catch {
        // The audit write must never mask the original failure.
      }
      throw err;
    }
  }

  private async execute(event: WorkflowEvent<NexusWorkflowParams>, step: WorkflowStep) {
    // Step 0: de-stack from the :07–:23 burst (see the header above).
    const deferUntil = event.payload?.immediate ? null : nexusDeferredStartAt(new Date(event.timestamp));
    if (deferUntil) await step.sleepUntil('defer-start', deferUntil);

    // Step 1: Count (non-retired) clusters before run
    const before = await step.do('count-before', async () => {
      const result = await this.env.DB.prepare(
        `SELECT COUNT(*) as count FROM infrastructure_clusters WHERE ${notRetiredClusterSql()}`
      ).first<{ count: number }>();
      return { clusters_before: result?.count ?? 0 };
    });

    await step.do('log-start', async () => {
      await (await telemetryStore(this.env)).prepare(`
        INSERT INTO agent_activity_log (id, agent_id, event_type, message, metadata_json, severity)
        VALUES (?, 'nexus', 'started', ?, ?, 'info')
      `).bind(
        crypto.randomUUID(),
        `NEXUS Workflow started — ${before.clusters_before} existing clusters`,
        JSON.stringify({ clusters_before: before.clusters_before, triggered_by: 'workflow' })
      ).run();
    });

    // Steps 1a-2: the six threats-table lanes, MOST-SPECIFIC FIRST
    // (cert-serial → cert-SAN → per-IP → /24 → registrar → ASN). Every
    // stamp carries a `cluster_id IS NULL` guard, so step order is
    // precedence — do not reorder. The lane bodies live in
    // lib/nexus-threat-lanes.ts and are the SAME functions agents/nexus.ts
    // calls, so the workflow and the manual-fallback agent upsert identical
    // rows (ids, names, confidence, country_counts, stamp predicates) — see
    // test/nexus-lane-parity.test.ts. Each step is retry-idempotent:
    // deterministic ids + ON CONFLICT DO UPDATE + the cluster_id IS NULL
    // stamp. Pure SQL, no AI.
    const laneRetries = NEXUS_STEP_CONFIG;
    const pace = (after: string) => step.sleep(`pace-after-${after}`, NEXUS_PACE);
    const certSerialLane = await step.do('cert-serial-correlation', laneRetries, async () => {
      const r = await runCertSerialLane(this.env.DB);
      return { clustersWritten: r.clustersWritten, serialsAnalyzed: r.analyzed, writeErrors: r.writeErrors, writeRetries: r.writeRetries };
    });
    await pace('cert-serial');
    const certSanLane = await step.do('cert-san-correlation', laneRetries, async () => {
      const r = await runCertSanLane(this.env.DB);
      return { clustersWritten: r.clustersWritten, sanSetsAnalyzed: r.analyzed, writeErrors: r.writeErrors, writeRetries: r.writeRetries };
    });
    await pace('cert-san');
    const perIpLane = await step.do('per-ip-correlation', laneRetries, async () => {
      const r = await runPerIpLane(this.env.DB);
      return { clustersWritten: r.clustersWritten, ipsAnalyzed: r.analyzed, writeErrors: r.writeErrors, writeRetries: r.writeRetries };
    });
    await pace('per-ip');
    const subnetLane = await step.do('subnet24-correlation', laneRetries, async () => {
      const r = await runSubnetLane(this.env.DB);
      return { clustersWritten: r.clustersWritten, subnetsAnalyzed: r.analyzed, writeErrors: r.writeErrors, writeRetries: r.writeRetries };
    });
    await pace('subnet24');
    const registrarLane = await step.do('registrar-correlation', laneRetries, async () => {
      const r = await runRegistrarLane(this.env.DB);
      return { clustersWritten: r.clustersWritten, registrarsAnalyzed: r.analyzed, writeErrors: r.writeErrors, writeRetries: r.writeRetries };
    });
    await pace('registrar');

    // Step 2: ASN correlation (RUNS LAST — mops up only unclaimed threats;
    // emits dormancy pivot_detected → Observer). The per-cluster detail the
    // agent path turns into outputs is dropped here: step results are
    // persisted and must stay small.
    const correlation = await step.do('asn-correlation', laneRetries, async () => {
      const r = await runAsnLane(this.env.DB, await telemetryStore(this.env));
      return {
        clustersWritten: r.clustersWritten,
        pivotsDetected: r.pivotsDetected,
        accelerating: r.accelerating,
        asnsAnalyzed: r.analyzed,
        writeErrors: r.writeErrors,
        writeRetries: r.writeRetries,
      };
    });
    await pace('asn');

    // Step 2a: retire ASN / per-IP rows the reworked lanes no longer emit
    // (shared-infra ASN-only, IP-reputation, hub IPs, malformed-ASN keys) so
    // they stop reaching readers. Before the component post-pass so retired
    // rows never group. Idempotent (only active/dormant rows are touched).
    const retired = await step.do('retire-non-operational', laneRetries, async () => {
      return await retireNonOperationalLaneClusters(this.env.DB);
    });
    await pace('retire');

    // Step 2b: Connected-components grouping post-pass (S2.4 / D5a).
    // Runs AFTER every per-key stamping lane above so it groups the
    // fully-populated infrastructure_clusters rows. Uses SPECIFIC-evidence
    // bridges only (cert-serial / cert-SAN / per-IP); ASN / /24 / registrar
    // clusters receive a component_id but never bridge. Stamps
    // infrastructure_clusters.component_id; does NOT touch
    // threats.cluster_id or the `asns` array (component grouping is a
    // separate label, kept out of the Attributor's asns.length>=3 gate).
    // Kept in lockstep with agents/nexus.ts's post-pass — the SAME helper
    // (lib/cluster-components.groupClusterComponents) is called identically
    // in both paths so component_id never diverges by dispatch source.
    // Retry-idempotent: diff-writes only, a rerun over unchanged data
    // writes 0 rows. Pure SQL/deterministic, no AI.
    const components = await step.do('component-grouping', NEXUS_STEP_CONFIG, async () => {
      return await groupClusterComponents(this.env.DB);
    });
    await pace('components');

    // Step 2c: Infrastructure-movement pivot trigger (S2.4 / D5b). Additive
    // SECOND `pivot_detected` trigger alongside the ASN-lane DORMANCY pivot
    // in step 2: fires when a bridge-kind cluster (cert-serial / cert-SAN /
    // per-IP) GAINS new infra vs its last-run fingerprint (register-then-
    // move / expand). Same event_type + target_agent='observer',
    // discriminated by payload_json.kind='infra_movement' — no new dispatch
    // wiring. Flood-controlled (prior-snapshot required, significance +
    // confidence floor, 24h per-cluster cooldown, per-run hard cap). Kept in
    // lockstep with agents/nexus.ts's post-pass — the SAME helper
    // (lib/cluster-infra-movement.detectClusterInfraMovement) is called
    // identically in both paths so movement never diverges by dispatch
    // source. Idempotent diff, no AI.
    const movement = await step.do('infra-movement', NEXUS_STEP_CONFIG, async () => {
      return await detectClusterInfraMovement(this.env.DB, Date.now(), {}, await telemetryStore(this.env));
    });

    // Step 2d: customer `operation_movement` alerts (G27) for the movements
    // just emitted — strict gate, org-private, deduped per (org, brand,
    // cluster) over 168h inside createAlert's atomic insert, so a step retry
    // never duplicates. createOperationMovementAlerts never throws; the
    // step's catch is belt-and-braces so alerting can never fail NEXUS.
    // Same helper as agents/nexus.ts. Skipped (no step, no pace) when
    // nothing moved — the common case.
    // `?? []`: on a resumed instance the 'infra-movement' step result can be
    // a cached pre-deploy value without `emittedMovements`.
    let movementAlerts: Awaited<ReturnType<typeof createOperationMovementAlerts>> | null = null;
    const emittedMovements = movement.emittedMovements ?? [];
    if (emittedMovements.length > 0) {
      movementAlerts = await step.do('operation-movement-alerts', NEXUS_STEP_CONFIG, async () => {
        try {
          return await createOperationMovementAlerts(this.env, emittedMovements);
        } catch {
          return { movements: emittedMovements.length, created: 0, skipped: {}, errors: 1 };
        }
      });
      await pace('operation-movement-alerts');
    }

    // Step 3: Update hosting provider trends
    const providers = await step.do('update-provider-trends', async () => {
      // Phase 2 D1 migration: read aggregates from threat_cube_provider
      // instead of GROUP BY scanning the full threats table. Mirrors
      // the cartographer aggregateProviderStats migration in PR-B
      // (#1278). The cube is hour-bucketed with denormalized severity
      // + threat_type, so summing across 7d / 30d slices is bounded
      // by the cube row count, not the threats count.
      //
      // Note: total_count + active_count don't exist as a clean
      // slice in the cube (active_threat_count is a separate
      // pre-computed column on hosting_providers, maintained by
      // cartographer Phase 5). We pull the rolling-window inflows
      // from the cube and leave active/total to cartographer's own
      // path — re-running them here would duplicate work and the
      // pre-computed columns are already fresh.
      //
      // Delegates to lib/provider-trends.ts which adds a diff-filter
      // step: read current trend_7d/trend_30d and skip the UPDATE
      // when the values match. Halved the per-tick UPDATE count in
      // the 2026-05-20 write-budget audit.
      const result = await updateProviderTrends(this.env.DB);
      return {
        providers_updated: result.providers_updated,
        providers_zeroed: result.providers_zeroed,
      };
    });

    // Per-lane write failures that survived the retries, and retries spent.
    // A non-zero write_errors means clusters / stamps were really lost this
    // run (before 2026-12-02 overload rejections were dropped silently).
    const { writeErrors: asnWriteErrors, writeRetries: asnWriteRetries, ...asnCounts } = correlation;
    const writeErrors = {
      cert_serial: certSerialLane.writeErrors,
      cert_san: certSanLane.writeErrors,
      per_ip: perIpLane.writeErrors,
      subnet24: subnetLane.writeErrors,
      registrar: registrarLane.writeErrors,
      asn: asnWriteErrors,
    };
    const writeRetries = {
      cert_serial: certSerialLane.writeRetries,
      cert_san: certSanLane.writeRetries,
      per_ip: perIpLane.writeRetries,
      subnet24: subnetLane.writeRetries,
      registrar: registrarLane.writeRetries,
      asn: asnWriteRetries,
    };
    const writeErrorsTotal = Object.values(writeErrors).reduce((a, b) => a + b, 0);
    const writeRetriesTotal = Object.values(writeRetries).reduce((a, b) => a + b, 0);

    // Aggregate cluster counts across all lanes for the completion log.
    const laneMeta = {
      cert_serial_clusters: certSerialLane.clustersWritten,
      serials_analyzed: certSerialLane.serialsAnalyzed,
      cert_san_clusters: certSanLane.clustersWritten,
      san_sets_analyzed: certSanLane.sanSetsAnalyzed,
      per_ip_clusters: perIpLane.clustersWritten,
      ips_analyzed: perIpLane.ipsAnalyzed,
      subnet24_clusters: subnetLane.clustersWritten,
      subnets_analyzed: subnetLane.subnetsAnalyzed,
      registrar_clusters: registrarLane.clustersWritten,
      registrars_analyzed: registrarLane.registrarsAnalyzed,
      retired_rows_scanned: retired.rowsScanned,
      retired_shared_infra: retired.markedSharedInfra,
      retired_superseded: retired.markedSuperseded,
      // Surfaced so every batch_complete records the infrastructure_clusters
      // row count the tail steps had to read — the leading indicator for the
      // unbounded-growth failure this run used to die of.
      component_clusters_read: components.clustersRead,
      components_formed: components.componentsFormed,
      component_clusters_grouped: components.clustersGrouped,
      component_ids_written: components.componentIdsWritten,
      component_ids_cleared: components.componentIdsCleared,
      components_skipped_over_cap: components.componentsSkippedOverCap,
      leaves_skipped_multi_component: components.leavesSkippedMultiComponent,
      infra_movement_emitted: movement.emitted,
      infra_movement_candidates: movement.candidates,
      infra_movement_over_cap_skipped: movement.overCapSkipped,
      infra_movement_capped_out: movement.cappedOut,
      infra_movement_fingerprints_written: movement.fingerprintsWritten,
      // G27 customer alerts — zeros when nothing moved. skipped is a
      // reason → count map (serial_only, fanout, multi_tenant_asn, …).
      operation_movement_alerts_created: movementAlerts?.created ?? 0,
      operation_movement_alerts_skipped: movementAlerts?.skipped ?? {},
      operation_movement_alerts_errors: movementAlerts?.errors ?? 0,
      write_errors: writeErrors,
      write_errors_total: writeErrorsTotal,
      write_retries: writeRetries,
      write_retries_total: writeRetriesTotal,
    };
    const totalClustersWritten =
      correlation.clustersWritten + certSerialLane.clustersWritten +
      certSanLane.clustersWritten + perIpLane.clustersWritten +
      subnetLane.clustersWritten + registrarLane.clustersWritten;

    // Step 4: Log completion
    await step.do('log-complete', async () => {
      await (await telemetryStore(this.env)).prepare(`
        INSERT INTO agent_activity_log (id, agent_id, event_type, message, metadata_json, severity)
        VALUES (?, 'nexus', 'batch_complete', ?, ?, ?)
      `).bind(
        crypto.randomUUID(),
        `NEXUS complete — ${totalClustersWritten} clusters written (${certSerialLane.clustersWritten} cert-serial, ${certSanLane.clustersWritten} cert-SAN, ${perIpLane.clustersWritten} per-IP, ${correlation.clustersWritten} ASN, ${subnetLane.clustersWritten} /24, ${registrarLane.clustersWritten} registrar), ${components.componentsFormed} components (${components.clustersGrouped} clusters grouped), ${correlation.pivotsDetected} dormancy pivots, ${movement.emitted} infra-movement pivots, ${providers.providers_updated} providers updated, ${providers.providers_zeroed} providers zeroed, ${writeErrorsTotal} lane write errors (${writeRetriesTotal} retries)`,
        JSON.stringify({ ...asnCounts, ...laneMeta, ...providers }),
        writeErrorsTotal > 0 ? 'warning' : 'info',
      ).run();

      await (await telemetryStore(this.env)).prepare(`
        INSERT INTO agent_events (id, event_type, source_agent, payload_json, priority, status)
        VALUES (?, 'nexus_complete', 'nexus', ?, 2, 'pending')
      `).bind(
        crypto.randomUUID(),
        JSON.stringify({ ...asnCounts, ...laneMeta, ...providers })
      ).run();
    });

    return { ...asnCounts, ...laneMeta, ...providers };
  }
}
