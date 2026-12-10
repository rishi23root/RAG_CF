import { env } from "cloudflare:workers";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { z } from "zod";
import { log } from "../lib/log";
import { readObjectSize, type SpikeParams } from "./spike-step";

export const DeleteParamsSchema = z.object({
  workspaceId: z.string().min(1),
  documentId: z.string().min(1),
  receiptId: z.string().min(1),
});
export type DeleteParams = z.infer<typeof DeleteParamsSchema>;

/**
 * Starts the delete Workflow for a receipt. The instance id is the receipt id, so a repeat start
 * finds the running instance. A start that failed is retried by the cron sweeper (FR-77).
 * Returns false when neither the start nor the lookup of an existing instance worked.
 */
export async function startDeletion(params: DeleteParams): Promise<boolean> {
  // The binding is still typed with the stub's params; the real workflow takes these.
  const wf = env.DELETE_WF as unknown as Workflow<DeleteParams>;
  try {
    await wf.create({ id: params.receiptId, params });
    return true;
  } catch {
    try {
      await wf.get(params.receiptId);
      return true;
    } catch {
      log("delete.start_failed", { documentId: params.documentId, instanceId: params.receiptId });
      return false;
    }
  }
}

/** Spike version (T-02A, ADR-009). The real steps replace this body later. */
export class DeleteDocumentWorkflow extends WorkflowEntrypoint<CloudflareEnv, SpikeParams> {
  override async run(event: WorkflowEvent<SpikeParams>, step: WorkflowStep) {
    return readObjectSize(this.env, step, event.payload);
  }
}
