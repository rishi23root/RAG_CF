import { env, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { SourceError, type FetchedItem } from "@docchat/connectors";
import { LIMITS } from "@docchat/shared";
import { z } from "zod";
import {
  beginDocumentDeletion,
  createDocument,
  createVersion,
  deleteDocument,
  deleteVersion,
  getDocument,
  getDocumentByExternalId,
  getVersion,
  getWorkspaceUsage,
  listDocumentsBySource,
  listVersions,
  updateDocument,
  updateVersion,
} from "../db/repos/documents";
import { deleteSource, getLiveSource, getSource, parseSourceConfig, updateSource } from "../db/repos/sources";
import type { Ctx, SourceRow } from "../db/types";
import { newId } from "../lib/ids";
import { log } from "../lib/log";
import { createUrlConnector } from "../lib/ssrf";
import { AppError } from "../middleware/error";
import { deleteOriginal, originalKey, putOriginal } from "../services/storage";
import { startDeletion } from "./delete";
import type { IngestParams } from "./ingest";

export const SyncParamsSchema = z.object({
  workspaceId: z.string().min(1),
  sourceId: z.string().min(1),
  mode: z.enum(["sync", "purge"]),
});
export type SyncParams = z.infer<typeof SyncParamsSchema>;

/** Every step: three exponential retries, five seconds first, ten minutes at most (as ingest). */
const STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "10 minutes" } as const;

export function documentLimitMessage(): string {
  return `You can keep up to ${LIMITS.maxDocumentsPerWorkspace} documents. Delete one to add another.`;
}

export function storageLimitMessage(): string {
  return `This page would pass your ${LIMITS.maxWorkspaceBytes / (1024 * 1024)} MB storage limit. Delete a document first.`;
}

/**
 * Starts the sync Workflow for one source. Its instance id is new, so each request runs its own
 * instance; the steps inside it make the import safe to retry.
 */
export async function startSync(params: SyncParams): Promise<void> {
  // The binding is still typed with the stub's params; the real workflow takes these.
  const workflow = env.SYNC_WF as unknown as Workflow<SyncParams>;
  try {
    await workflow.create({ id: newId(), params });
  } catch {
    throw new AppError("SYNC_UNAVAILABLE", 503, "We could not start the import. Try again in a moment.");
  }
}

/**
 * Begins the deletion of every document of a source and starts its delete Workflow. Returns the receipt
 * ids. A document already being deleted keeps its receipt and gets no second run.
 */
export async function deleteSourceDocuments(ctx: Ctx, sourceId: string): Promise<string[]> {
  const receiptIds: string[] = [];
  for (const doc of await listDocumentsBySource(ctx, sourceId)) {
    const begun = await beginDocumentDeletion(ctx, doc.id);
    if (!begun) continue;
    if (begun.created) {
      await startDeletion({ workspaceId: ctx.workspaceId, documentId: doc.id, receiptId: begun.receiptId });
    }
    receiptIds.push(begun.receiptId);
  }
  return receiptIds;
}

/** Purge rounds: a round every 30 seconds, so a source waits up to 20 minutes for its documents to go. */
const PURGE_ROUNDS = 40;
const PURGE_WAIT = "30 seconds";

/**
 * One purge round. Returns true when the source row is gone or was never to be purged. A source that is
 * not marked deleting is never removed here. An active document a racing sync made is deleted again.
 */
async function purgeRound(ctx: Ctx, sourceId: string): Promise<boolean> {
  const row = await getSource(ctx, sourceId);
  if (!row) return true;
  if (!parseSourceConfig(row).deleting) return true;
  const documents = await listDocumentsBySource(ctx, sourceId);
  if (documents.some((d) => d.state === "active")) await deleteSourceDocuments(ctx, sourceId);
  if (documents.length === 0) {
    await deleteSource(ctx, sourceId);
    return true;
  }
  return false;
}

/** What one import attempt decided. Ids and short messages only: step results are stored by the platform. */
type ImportOutcome =
  | { kind: "skip" }
  | { kind: "unchanged" }
  | { kind: "created"; documentId: string; versionId: string }
  | { kind: "error"; message: string };

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Fetches the source's one page. A failure the user should read becomes an error outcome, not a retry. */
async function fetchPage(source: SourceRow): Promise<{ ok: true; item: FetchedItem } | { ok: false; message: string }> {
  try {
    const connector = createUrlConnector();
    const cfg = connector.validateConfig(parseSourceConfig(source));
    const [listed] = (await connector.listItems(cfg)).items;
    if (!listed) return { ok: false, message: "The page could not be read." };
    return { ok: true, item: await connector.fetchItem(cfg, listed) };
  } catch (err) {
    if (err instanceof SourceError) return { ok: false, message: err.message };
    throw err;
  }
}

/** One import attempt. Creates a document or a new version when the content changed, else reports it unchanged. */
async function importSource(
  ctx: Ctx,
  sourceId: string,
  ids: { documentId: string; versionId: string },
): Promise<ImportOutcome> {
  const source = await getLiveSource(ctx, sourceId);
  if (!source || source.type !== "url") return { kind: "skip" };

  // A retried step: this attempt's version exists already, so it must not be made again.
  const made = await getVersion(ctx, ids.versionId);
  if (made) {
    const document = await getDocument(ctx, made.document_id);
    if (document) {
      await updateDocument(ctx, document.id, {
        latest_version_no: Math.max(document.latest_version_no, made.version_no),
      });
    }
    return { kind: "created", documentId: made.document_id, versionId: made.id };
  }

  const fetched = await fetchPage(source);
  if (!fetched.ok) return { kind: "error", message: fetched.message };
  const { item } = fetched;
  const sha256 = await sha256Hex(item.bytes);

  const existing = await getDocumentByExternalId(ctx, sourceId, item.externalId);
  if (existing?.state === "deleting") return { kind: "skip" };
  if (existing) {
    const newest = (await listVersions(ctx, existing.id)).find((v) => v.status !== "failed");
    if (newest?.sha256 === sha256) return { kind: "unchanged" };
  }

  const usage = await getWorkspaceUsage(ctx);
  if (!existing && usage.documents + 1 > LIMITS.maxDocumentsPerWorkspace) {
    return { kind: "error", message: documentLimitMessage() };
  }
  if (usage.bytes + item.bytes.length > LIMITS.maxWorkspaceBytes) {
    return { kind: "error", message: storageLimitMessage() };
  }

  const documentId = existing?.id ?? ids.documentId;
  const versionId = ids.versionId;
  const key = originalKey(ctx, documentId, versionId);
  let createdDocument = false;
  await putOriginal(key, item.bytes, { sha256, mime: item.mime });
  try {
    let versionNo = 1;
    if (existing) {
      const [newest] = await listVersions(ctx, existing.id);
      versionNo = Math.max(existing.latest_version_no, newest?.version_no ?? 0) + 1;
    } else {
      const created = await createDocument(ctx, {
        id: documentId,
        source_id: sourceId,
        external_id: item.externalId,
        title: item.title.slice(0, 200),
        mime: item.mime,
      });
      if (!created) throw new Error("source missing");
      createdDocument = true;
    }
    const version = await createVersion(ctx, {
      id: versionId,
      document_id: documentId,
      version_no: versionNo,
      filename: item.filename,
      r2_key: key,
      sha256,
      size_bytes: item.bytes.length,
    });
    if (!version) throw new Error("document missing");
    await updateDocument(ctx, documentId, { latest_version_no: versionNo });
    return { kind: "created", documentId, versionId };
  } catch (err) {
    // Best effort: the original error is the one to report.
    await Promise.allSettled([
      deleteVersion(ctx, versionId),
      createdDocument ? deleteDocument(ctx, documentId) : null,
      deleteOriginal(key),
    ]);
    // A concurrent sync made the same version first: the content is in place, so this run is done.
    if (err instanceof Error && err.message.includes("document_versions.version_no")) return { kind: "unchanged" };
    throw err;
  }
}

/** Starts the ingest Workflow for a new version. Its instance id is the version id, as for uploads. */
async function startIngest(params: IngestParams): Promise<void> {
  const workflow = env.INGEST_WF as unknown as Workflow<IngestParams>;
  try {
    await workflow.create({ id: params.versionId, params });
  } catch (err) {
    // A retried step finds the instance its first attempt started.
    try {
      await workflow.get(params.versionId);
    } catch {
      throw err;
    }
  }
}

async function finishSource(ctx: Ctx, sourceId: string, outcome: ImportOutcome): Promise<void> {
  if (outcome.kind === "skip") {
    // A skip leaves the source live but not syncing (its page is being deleted). A source gone or deleting stays as it is.
    if (await getLiveSource(ctx, sourceId)) await updateSource(ctx, sourceId, { status: "idle" });
    return;
  }
  if (outcome.kind === "error") {
    await updateSource(ctx, sourceId, { status: "error", last_error: outcome.message });
    return;
  }
  await updateSource(ctx, sourceId, { status: "idle", last_error: null, last_synced_at: Date.now() });
}

/**
 * Syncs one URL source: fetch, compare by sha256, store a new document or version, then start its
 * ingest. Steps keep only ids, kinds and short messages.
 */
export class SyncSourceWorkflow extends WorkflowEntrypoint<CloudflareEnv, SyncParams> {
  override async run(event: WorkflowEvent<SyncParams>, step: WorkflowStep) {
    const parsed = SyncParamsSchema.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("INVALID_PARAMS");
    const { workspaceId, sourceId, mode } = parsed.data;
    const ctx: Ctx = { workspaceId, userId: "" };

    if (mode === "purge") {
      for (let i = 0; i < PURGE_ROUNDS; i += 1) {
        const done = await step.do(`purge-${i}`, STEP, async (): Promise<boolean> => purgeRound(ctx, sourceId));
        if (done) {
          log("sync.purged", { instanceId: event.instanceId, status: "purged" });
          return { status: "purged" as const };
        }
        await step.sleep(`purge-wait-${i}`, PURGE_WAIT);
      }
      // A repeat DELETE starts a new purge.
      log("sync.purge_waiting", { instanceId: event.instanceId, status: "waiting" });
      return { status: "waiting" as const };
    }

    try {
      const ids = await step.do("ids", async () => ({ documentId: newId(), versionId: newId() }));
      const outcome = await step.do("import", STEP, async (): Promise<ImportOutcome> =>
        importSource(ctx, sourceId, ids),
      );
      if (outcome.kind === "created") {
        const { documentId, versionId } = outcome;
        await step.do("start-ingest", STEP, async () => {
          await startIngest({ workspaceId, documentId, versionId });
          await updateVersion(ctx, versionId, { workflow_instance_id: versionId });
          return { started: true as const };
        });
      }
      await step.do("finish", STEP, async () => {
        await finishSource(ctx, sourceId, outcome);
        return { status: outcome.kind };
      });
      log("sync.done", { instanceId: event.instanceId, status: outcome.kind });
      return { status: outcome.kind };
    } catch (err) {
      await step.do("fail", STEP, async () => {
        await updateSource(ctx, sourceId, { status: "error", last_error: "The import failed. Try again." });
        return { status: "failed" as const };
      });
      throw err;
    }
  }
}
