import { env, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { DeletionCountsSchema, INGEST_LIMITS, PROCESSING_STATUSES, type DeletionCounts } from "@docchat/shared";
import { z } from "zod";
import { countDocumentDerived, deleteDocumentDerived, maxOrdinalByVersion } from "../db/repos/chunks";
import { countMessagesCiting, redactMessagesCiting } from "../db/repos/conversations";
import { deleteDocumentRows, getDocument, listVersions } from "../db/repos/documents";
import { getReceipt, updateReceipt } from "../db/repos/receipts";
import type { Ctx } from "../db/types";
import { visibilityDelaysMs } from "../lib/backoff";
import { ingestDeps, type IngestDeps } from "../lib/ingest-deps";
import { log } from "../lib/log";
import { countPrefix, deletePrefix, documentPrefix } from "../services/storage";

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

/** Every step: three exponential retries, five seconds first, ten minutes at most (as ingest). */
const STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "10 minutes" } as const;
/** Vectorize getByIds is called in groups of this size. */
const GET_BY_IDS_BATCH = 20;

interface Target {
  versionId: string;
  vectorCount: number;
}
type LoadResult =
  | { skip: true }
  | { skip: false; targets: Target[]; ingestInstances: string[] };

function parseCounts(json: string | null): DeletionCounts | null {
  if (!json) return null;
  try {
    const parsed = DeletionCountsSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The vector ids of one version: `{versionId}-{ordinal}`, as ingest writes them. */
function versionVectorIds(versionId: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${versionId}-${i}`);
}

async function deleteVectors(deps: IngestDeps, ids: string[]): Promise<void> {
  for (let start = 0; start < ids.length; start += INGEST_LIMITS.upsertBatch) {
    await deps.vectors.deleteByIds(ids.slice(start, start + INGEST_LIMITS.upsertBatch));
  }
}

/**
 * Deletes one document, step by step, and writes "verified" only after the vectors, chunk rows, insights
 * and R2 objects are checked gone (SRS 7.6, FR-77). A run that cannot verify ends "failed" and keeps the
 * document in 'deleting', so the cron sweeper retries it.
 */
export class DeleteDocumentWorkflow extends WorkflowEntrypoint<CloudflareEnv, DeleteParams> {
  override async run(event: WorkflowEvent<DeleteParams>, step: WorkflowStep) {
    const parsed = DeleteParamsSchema.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("INVALID_PARAMS");
    const { workspaceId, documentId, receiptId } = parsed.data;
    const ctx: Ctx = { workspaceId, userId: "" };
    const deps = ingestDeps(this.env);

    const loaded = await step.do("load", STEP, async (): Promise<LoadResult> => {
      const receipt = await getReceipt(ctx, receiptId);
      if (
        !receipt ||
        receipt.target_type !== "document" ||
        receipt.target_id !== documentId ||
        receipt.status === "verified"
      ) {
        return { skip: true };
      }
      const document = await getDocument(ctx, documentId);
      if (document && document.state !== "deleting") return { skip: true };

      const versions = await listVersions(ctx, documentId);
      const ordinals = await maxOrdinalByVersion(ctx, documentId);
      const targets: Target[] = versions.map((v) => ({
        versionId: v.id,
        vectorCount: Math.max(v.chunk_count ?? 0, (ordinals.get(v.id) ?? -1) + 1),
      }));
      const ingestInstances = versions.flatMap((v) =>
        (PROCESSING_STATUSES as readonly string[]).includes(v.status) && v.workflow_instance_id
          ? [v.workflow_instance_id]
          : [],
      );

      // Counts are written once. A restarted run keeps the first run's counts.
      if (parseCounts(receipt.counts_json) === null) {
        const derived = await countDocumentDerived(ctx, documentId);
        const counts = DeletionCountsSchema.parse({
          r2Objects: await countPrefix(documentPrefix(ctx, documentId)),
          vectors: targets.reduce((sum, t) => sum + t.vectorCount, 0),
          chunks: derived.chunks,
          insights: derived.insights,
          versions: versions.length,
          messagesRedacted: await countMessagesCiting(ctx, documentId),
        });
        await updateReceipt(ctx, receiptId, { counts_json: JSON.stringify(counts) });
      }
      if (receipt.status === "failed") await updateReceipt(ctx, receiptId, { status: "running" });

      log("delete.status", { documentId, instanceId: receiptId, step: "load", count: targets.length });
      return { skip: false, targets, ingestInstances };
    });
    if (loaded.skip) return { status: "skipped" as const };

    await step.do("stop-ingest", STEP, async (): Promise<{ stopped: number }> => {
      let stopped = 0;
      for (const id of loaded.ingestInstances) {
        try {
          await (await this.env.INGEST_WF.get(id)).terminate();
          stopped += 1;
        } catch {
          // Already finished.
        }
      }
      return { stopped };
    });

    for (const [i, target] of loaded.targets.entries()) {
      await step.do(`delete-vectors-${i}`, STEP, async (): Promise<{ deleted: number }> => {
        const ids = versionVectorIds(target.versionId, target.vectorCount);
        await deleteVectors(deps, ids);
        return { deleted: ids.length };
      });
    }

    await step.do("redact-messages", STEP, async (): Promise<{ redacted: number }> => ({
      redacted: await redactMessagesCiting(ctx, documentId),
    }));

    await step.do("delete-chunks", STEP, async (): Promise<{ chunks: number; insights: number }> =>
      deleteDocumentDerived(ctx, documentId),
    );

    await step.do("delete-r2", STEP, async (): Promise<{ deleted: number }> => ({
      deleted: await deletePrefix(documentPrefix(ctx, documentId)),
    }));

    // Vectorize writes are asynchronous: a delete may not be visible yet, and a lost one is sent again.
    const allVectorIds = (): string[] =>
      loaded.targets.flatMap((t) => versionVectorIds(t.versionId, t.vectorCount));
    const delays = visibilityDelaysMs();
    let verified = false;
    for (let i = 0; ; i += 1) {
      const check = await step.do(`verify-${i}`, STEP, async (): Promise<{ ok: boolean }> => {
        let ok = true;
        const ids = allVectorIds();
        for (let start = 0; start < ids.length; start += GET_BY_IDS_BATCH) {
          const found = await deps.vectors.getByIds(ids.slice(start, start + GET_BY_IDS_BATCH));
          if (found.length > 0) {
            ok = false;
            await deps.vectors.deleteByIds(found);
          }
        }
        const derived = await countDocumentDerived(ctx, documentId);
        if (derived.chunks > 0 || derived.insights > 0) ok = false;
        const prefix = documentPrefix(ctx, documentId);
        if ((await countPrefix(prefix)) > 0) {
          ok = false;
          await deletePrefix(prefix);
        }
        return { ok };
      });
      if (check.ok) {
        verified = true;
        break;
      }
      const delay = delays[i];
      if (delay === undefined) break;
      await step.sleep(`verify-wait-${i}`, delay);
    }

    if (!verified) {
      await step.do("give-up", STEP, async (): Promise<{ status: "failed" }> => {
        await updateReceipt(ctx, receiptId, { status: "failed" });
        log("delete.failed", { documentId, instanceId: receiptId });
        return { status: "failed" as const };
      });
      return { status: "failed" as const };
    }

    // The only step that writes "verified". A retry after the rows are gone only re-checks them.
    const runStartedAt = event.timestamp.getTime();
    await step.do("finish", STEP, async (): Promise<{ verifiedAt: number }> => {
      await deleteDocumentRows(ctx, documentId);
      if ((await getDocument(ctx, documentId)) !== null || (await listVersions(ctx, documentId)).length > 0) {
        throw new Error("rows remain");
      }
      const verifiedAt = Date.now();
      await updateReceipt(ctx, receiptId, { status: "verified", verified_at: verifiedAt });
      return { verifiedAt };
    });

    log("delete.verified", { documentId, instanceId: receiptId, durationMs: Date.now() - runStartedAt });
    return { status: "verified" as const };
  }
}
