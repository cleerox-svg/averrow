/**
 * POST /api/internal/app-store-classifier-v2/alert-cleanup
 *      ?step=relink|collapse|retriage|undo[&dry_run=0][&limit=N][&cursor=…][&run_at=…]
 *
 * Internal (AVERROW_INTERNAL_SECRET, checked by index.ts). Thin HTTP layer
 * over lib/app-store-alert-cleanup.ts: 400 on bad params, 409 for retriage
 * while v2 is not promoted, one audit_log row per applied call (dry runs
 * write nothing). Lives under the classifier-v2 prefix because
 * /api/internal/app-store/ is answered entirely by the GitHub-OIDC routes.
 */

import {
  AppStoreV2NotPromotedError,
  parseCleanupParams,
  runAppStoreAlertCleanup,
} from "../lib/app-store-alert-cleanup";
import { store } from "../lib/db-registry";
import { audit } from "../lib/audit";
import type { Env } from "../types";

export async function handleAppStoreAlertCleanup(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ success: false, error: "Method not allowed" }, { status: 405 });
  }
  const parsed = parseCleanupParams(url.searchParams);
  if (!parsed.ok) return Response.json({ success: false, error: parsed.error }, { status: 400 });
  const params = parsed.value;

  let result;
  try {
    result = await runAppStoreAlertCleanup(store(env, "core"), params);
  } catch (err) {
    if (err instanceof AppStoreV2NotPromotedError) {
      return Response.json({ success: false, error: err.message }, { status: 409 });
    }
    throw err;
  }

  if (!result.dry_run) {
    await audit(env, {
      action: "app_store_alert_cleanup",
      userId: null,
      resourceType: "alerts",
      details: {
        actor: "internal",
        step: result.step,
        run_at: result.run_at,
        cursor: result.cursor,
        next_cursor: result.next_cursor,
        limit: result.limit,
        scanned: result.scanned,
        eligible: result.eligible,
        applied: result.applied,
        skipped: result.skipped,
        done: result.done,
      },
      request,
    });
  }
  return Response.json({ success: true, data: result });
}
