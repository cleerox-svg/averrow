/**
 * POST /api/internal/app-store-classifier-v2/alert-cleanup
 *      ?step=relink|collapse|retriage|undo[&dry_run=0][&limit=N][&cursor=…][&run_at=…]
 *
 * Internal (AVERROW_INTERNAL_SECRET, checked by index.ts). Thin HTTP layer
 * over lib/app-store-alert-cleanup.ts: 400 on bad params, 409 for retriage
 * while v2 is not promoted, one audit_log row per applied call (dry runs
 * write nothing; an undo row also records undone_at). A write batch that
 * fails part-way (after the lib's retries) still writes that row, with
 * outcome 'failure', the run_at, the rows applied so far and the error, and
 * answers 500 with the partial result in `data`. Lives under the classifier-v2 prefix because
 * /api/internal/app-store/ is answered entirely by the GitHub-OIDC routes.
 */

import {
  AppStoreAlertCleanupApplyError,
  AppStoreV2NotPromotedError,
  parseCleanupParams,
  runAppStoreAlertCleanup,
  type CleanupResult,
} from "../lib/app-store-alert-cleanup";
import { store } from "../lib/db-registry";
import { audit } from "../lib/audit";
import type { Env } from "../types";

function auditDetails(result: CleanupResult, error?: string): Record<string, unknown> {
  return {
    actor: "internal",
    step: result.step,
    run_at: result.run_at,
    ...(result.step === "undo" ? { undone_at: result.undone_at ?? null } : {}),
    cursor: result.cursor,
    next_cursor: result.next_cursor,
    limit: result.limit,
    scanned: result.scanned,
    eligible: result.eligible,
    applied: result.applied,
    skipped: result.skipped,
    done: result.done,
    ...(error !== undefined ? { error } : {}),
  };
}

export async function handleAppStoreAlertCleanup(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ success: false, error: "Method not allowed" }, { status: 405 });
  }
  const parsed = parseCleanupParams(url.searchParams);
  if (!parsed.ok) return Response.json({ success: false, error: parsed.error }, { status: 400 });
  const params = parsed.value;

  let result: CleanupResult;
  try {
    result = await runAppStoreAlertCleanup(store(env, "core"), params);
  } catch (err) {
    if (err instanceof AppStoreV2NotPromotedError) {
      return Response.json({ success: false, error: err.message }, { status: 409 });
    }
    if (err instanceof AppStoreAlertCleanupApplyError) {
      // Part of the call landed: record it (with run_at, so it can be undone)
      // and hand the partial result back instead of a bare 500.
      await audit(env, {
        action: "app_store_alert_cleanup",
        userId: null,
        resourceType: "alerts",
        outcome: "failure",
        details: auditDetails(err.result, err.message),
        request,
      });
      return Response.json({ success: false, error: err.message, data: err.result }, { status: 500 });
    }
    throw err;
  }

  if (!result.dry_run) {
    await audit(env, {
      action: "app_store_alert_cleanup",
      userId: null,
      resourceType: "alerts",
      details: auditDetails(result),
      request,
    });
  }
  return Response.json({ success: true, data: result });
}
