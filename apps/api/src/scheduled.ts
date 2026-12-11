import { deleteExpiredAuthRows } from "./db/auth-db";
import { createReceipt, findReceiptForTarget } from "./db/repos/receipts";
import { listStuckDeletions } from "./db/repos/system";
import type { Ctx } from "./db/types";
import { log } from "./lib/log";
import { startDeletion, type DeleteParams } from "./workflows/delete";

/** A deletion counts as stuck after this long in 'deleting' (FR-77). */
const STUCK_AFTER_MS = 15 * 60_000;
/** Most documents one sweep restarts. */
const SWEEP_LIMIT = 50;
/** Most expired auth helper rows one sweep deletes. */
const AUTH_SWEEP_LIMIT = 500;
/** Instance statuses that are still running or will run again: the sweeper leaves these alone. */
const LIVE_STATUSES = new Set<string>(["queued", "running", "waiting", "paused", "waitingForPause"]);

/**
 * Starts or restarts the deletion of documents stuck in 'deleting' (FR-77). A missing instance is
 * started; one that finished without verifying (complete, errored, terminated, unknown) is restarted.
 * Each pair is isolated, so one failure does not stop the sweep.
 */
export async function sweepDeletions(env: CloudflareEnv): Promise<void> {
  const pairs = await listStuckDeletions(Date.now() - STUCK_AFTER_MS, SWEEP_LIMIT);
  for (const pair of pairs) {
    const ctx: Ctx = { workspaceId: pair.workspaceId, userId: "" };
    try {
      const receipt =
        (await findReceiptForTarget(ctx, "document", pair.documentId)) ??
        (await createReceipt(ctx, { target_type: "document", target_id: pair.documentId }));
      const params: DeleteParams = {
        workspaceId: pair.workspaceId,
        documentId: pair.documentId,
        receiptId: receipt.id,
      };
      // The binding is still typed with the stub's params; the real workflow takes these.
      const wf = env.DELETE_WF as unknown as Workflow<DeleteParams>;
      let instance: WorkflowInstance | null;
      try {
        instance = await wf.get(receipt.id);
      } catch {
        instance = null;
      }
      if (instance === null) {
        await startDeletion(params);
        continue;
      }
      const { status } = await instance.status();
      if (LIVE_STATUSES.has(status)) continue;
      await instance.restart();
    } catch {
      log("delete.sweep_failed", { documentId: pair.documentId, workspaceId: pair.workspaceId });
    }
  }
  log("delete.sweep", { count: pairs.length });
}

/** Cron entry (deletion sweeper every 15 min, source auto-sync daily). Logs ids and counts only. */
export async function scheduled(
  controller: ScheduledController,
  env: CloudflareEnv,
  _ctx: ExecutionContext,
): Promise<void> {
  log("scheduled", { cron: controller.cron });
  if (controller.cron === "*/15 * * * *") {
    // finally: a failing deletion sweep must not skip the auth sweep. The error still propagates afterwards.
    try {
      await sweepDeletions(env);
    } finally {
      await sweepAuthRows();
    }
  }
}

/** Deletes expired sign-in failure and Turnstile pass rows, 500 a run (issue #55). Logs the count only. */
export async function sweepAuthRows(): Promise<void> {
  try {
    const count = await deleteExpiredAuthRows(Date.now(), AUTH_SWEEP_LIMIT);
    log("auth.sweep", { count });
  } catch {
    log("auth.sweep_failed", {});
  }
}
