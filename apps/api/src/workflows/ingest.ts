import { NonRetryableError } from "cloudflare:workflows";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { chunkBlocks, type Chunk, type ChunkPage } from "@docchat/rag";
import { PdfParseError, parseDocument, unreadablePagesWarning } from "@docchat/rag/parse";
import { INGEST_LIMITS } from "@docchat/shared";
import { z } from "zod";
import { deleteChunksByVersion, deleteInsight, insertChunks, listChunks } from "../db/repos/chunks";
import { getDocument, getVersion, updateVersion } from "../db/repos/documents";
import { activateVersion, listSupersededToPurge } from "../db/repos/versions";
import type { Ctx, VersionRow } from "../db/types";
import { visibilityDelaysMs } from "../lib/backoff";
import { ingestDeps, type IngestDeps } from "../lib/ingest-deps";
import { log } from "../lib/log";
import type { ChunkVector } from "../lib/vectors";
import { generateInsights, insightModels, markInsightsFailed } from "../services/insights";
import { deletePrefix, getJson, getOriginal, putJson, tmpKey, versionPrefix } from "../services/storage";

export const IngestParamsSchema = z.object({
  workspaceId: z.string().min(1),
  documentId: z.string().min(1),
  versionId: z.string().min(1),
});
export type IngestParams = z.infer<typeof IngestParamsSchema>;

const PDF_MIME = "application/pdf";
/** Fixed by the Vectorize index (1024-d cosine, SRS 5.6). */
const DIMENSIONS = 1024;
/** Statuses in which a run may still write (FR-22). Anything else means the run is stale. */
const PROCESSING = new Set<string>(["queued", "parsing", "chunking", "embedding", "indexing", "activating"]);

/** Every step: three exponential retries, five seconds first, ten minutes at most. */
const STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "10 minutes" } as const;

const ERROR_CODES = [
  "ENCRYPTED_PDF",
  "TOO_MANY_PAGES",
  "NO_TEXT",
  "PARSE_ERROR",
  "EMBED_ERROR",
  "INDEX_TIMEOUT",
  "DOCUMENT_DELETED",
] as const;
type ErrorCode = (typeof ERROR_CODES)[number];

type Stage = "load" | "parse" | "chunk" | "embed" | "insert" | "upsert" | "visibility" | "activate";
/** The code for a failure that did not throw one: the stage it happened in decides it. */
const STAGE_CODE: Record<Stage, ErrorCode> = {
  load: "PARSE_ERROR",
  parse: "PARSE_ERROR",
  chunk: "PARSE_ERROR",
  embed: "EMBED_ERROR",
  insert: "INDEX_TIMEOUT",
  upsert: "INDEX_TIMEOUT",
  visibility: "INDEX_TIMEOUT",
  activate: "INDEX_TIMEOUT",
};

type VersionPatch = Parameters<typeof updateVersion>[2];
/** Step state holds ids, flags, mime and R2 keys only. The title is the filename, so the chunk step reads it. */
type LoadResult = { skip: true } | { skip: false; mime: string; r2Key: string };
interface ParseSummary {
  totalPages: number;
  pagesKnown: boolean;
  pagesDone: number;
  emptyPages: number;
  scannedPages: number;
  warnings: string[];
}
export type StoredChunk = Chunk & { id: string };

async function setStage(
  ctx: Ctx,
  documentId: string,
  versionId: string,
  status: VersionRow["status"],
  progress: number,
  extra: VersionPatch = {},
): Promise<void> {
  await updateVersion(ctx, versionId, { ...extra, status, progress });
  log("ingest.status", { documentId, versionId, status, progress });
}

async function readRequired(key: string): Promise<unknown> {
  const value = await getJson(key);
  if (value === null) throw new Error("intermediate file missing");
  return value;
}

/**
 * Replaces this version's chunk rows. Delete first, so a retried step never duplicates rows.
 * Returns how many rows were stored.
 */
export async function storeChunkRows(ctx: Ctx, versionId: string, chunks: StoredChunk[]): Promise<number> {
  await deleteChunksByVersion(ctx, versionId);
  const stored = await insertChunks(
    ctx,
    versionId,
    chunks.map((c) => ({
      id: c.id,
      ordinal: c.ordinal,
      kind: c.kind,
      text: c.text,
      token_count: c.tokenCount,
      page_start: c.pageStart > 0 ? c.pageStart : undefined,
      page_end: c.pageEnd > 0 ? c.pageEnd : undefined,
      heading_path: c.headingPath || undefined,
      context_prefix: c.contextPrefix,
    })),
  );
  return stored.length;
}

export const versionVectorIds = (versionId: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `${versionId}-${i}`);

export async function deleteVectors(deps: IngestDeps, ids: string[]): Promise<void> {
  for (let start = 0; start < ids.length; start += INGEST_LIMITS.upsertBatch) {
    await deps.vectors.deleteByIds(ids.slice(start, start + INGEST_LIMITS.upsertBatch));
  }
}

/** Evenly spread ids, always including the first and the last. */
function spreadSample(ids: string[], size: number): string[] {
  if (ids.length <= size) return [...ids];
  const picked = new Set<number>();
  for (let i = 0; i < size; i += 1) picked.add(Math.round((i * (ids.length - 1)) / (size - 1)));
  return [...picked].flatMap((index) => ids[index] ?? []);
}

/**
 * Stops a run whose document is being deleted (ticket decision 1): no chunk row or vector is written
 * for a document that is not active. Non-retryable, so the failure handler records it.
 */
export async function assertDocumentActive(ctx: Ctx, documentId: string): Promise<void> {
  const document = await getDocument(ctx, documentId);
  if (!document || document.state !== "active") throw new NonRetryableError("DOCUMENT_DELETED");
}

export function codeOf(error: unknown, stage: Stage): ErrorCode {
  if (error instanceof Error) {
    // The Workflows engine prefixes a thrown error's message with its class ("NonRetryableError: NO_TEXT").
    const code = ERROR_CODES.find((c) => error.message === c || error.message.endsWith(`: ${c}`));
    if (code) return code;
  }
  return STAGE_CODE[stage];
}

/**
 * Purges every superseded version of the document, except `keepVersionId`: vectors, chunk rows,
 * insight, R2 objects and the original's key. Rows and objects that are already gone are skipped,
 * so a repeat run deletes nothing and does not throw. Returns how many versions it visited.
 */
export async function purgeSuperseded(
  ctx: Ctx,
  deps: IngestDeps,
  documentId: string,
  keepVersionId: string,
): Promise<number> {
  const stale = (await listSupersededToPurge(ctx, documentId)).filter((v) => v.id !== keepVersionId);
  for (const old of stale) {
    const rows = await listChunks(ctx, old.id);
    await deleteVectors(deps, rows.map((r) => r.id));
    await deleteChunksByVersion(ctx, old.id);
    await deleteInsight(ctx, old.id);
    await deletePrefix(versionPrefix(ctx, documentId, old.id));
    await updateVersion(ctx, old.id, { r2_key: null });
  }
  return stale.length;
}

/**
 * Removes everything a version that lost activation left behind: its vectors, chunk rows, and every
 * R2 object under its prefix (original and tmp/). The version ends superseded with no original.
 * Safe to repeat: the second call finds nothing to delete and keeps the first superseded_at.
 */
export async function discardVersion(
  ctx: Ctx,
  deps: IngestDeps,
  documentId: string,
  versionId: string,
  chunkCount: number,
): Promise<void> {
  await deleteVectors(deps, versionVectorIds(versionId, chunkCount));
  await deleteChunksByVersion(ctx, versionId);
  await deletePrefix(versionPrefix(ctx, documentId, versionId));
  const current = await getVersion(ctx, versionId);
  await updateVersion(ctx, versionId, {
    status: "superseded",
    superseded_at: current?.superseded_at ?? Date.now(),
    r2_key: null,
  });
}

export class IngestVersionWorkflow extends WorkflowEntrypoint<CloudflareEnv, IngestParams> {
  override async run(event: WorkflowEvent<IngestParams>, step: WorkflowStep) {
    const parsed = IngestParamsSchema.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("INVALID_PARAMS");
    const { workspaceId, documentId, versionId } = parsed.data;
    const ctx: Ctx = { workspaceId, userId: "" };
    const deps = ingestDeps(this.env);
    const tmpPrefix = tmpKey(ctx, documentId, versionId, "");
    const tmp = (name: string) => tmpKey(ctx, documentId, versionId, name);
    const readChunks = async (): Promise<StoredChunk[]> => (await readRequired(tmp("chunks.json"))) as StoredChunk[];
    const readEmbeddings = async (batch: number): Promise<number[][]> =>
      (await readRequired(tmp(`emb-${batch}.json`))) as number[][];

    let stage: Stage = "load";
    let chunkCount: number | null = null;
    // True once this version is the document's active one: by this run's activation, or by one that committed before a failure.
    let activated: boolean;

    try {
      stage = "load";
      const loaded = await step.do("load", STEP, async (): Promise<LoadResult> => {
        const version = await getVersion(ctx, versionId);
        const document = await getDocument(ctx, documentId);
        if (!version || !document || !PROCESSING.has(version.status) || document.state !== "active") {
          return { skip: true };
        }
        log("ingest.status", { documentId, versionId, status: version.status, progress: version.progress });
        const r2Key = version.r2_key;
        const original = r2Key ? await getOriginal(r2Key) : null;
        if (!r2Key || !original) throw new NonRetryableError("PARSE_ERROR");
        await setStage(ctx, documentId, versionId, "parsing", 5, { workflow_instance_id: event.instanceId });
        // The type this version was uploaded as. The document's own type is its first upload's.
        return { skip: false, mime: original.customMetadata?.mime ?? document.mime, r2Key };
      });
      if (loaded.skip) return { status: "skipped" as const };
      const { mime, r2Key } = loaded;
      const isPdf = mime === PDF_MIME;

      stage = "parse";
      const parseBatch = (k: number) =>
        step.do(`parse-${k}`, STEP, async (): Promise<ParseSummary> => {
          const original = await getOriginal(r2Key);
          if (!original) throw new NonRetryableError("PARSE_ERROR");
          const bytes = new Uint8Array(await original.arrayBuffer());
          const first = (k - 1) * INGEST_LIMITS.pagesPerStep + 1;
          const wanted = Array.from({ length: INGEST_LIMITS.pagesPerStep }, (_, i) => first + i);
          const result = await parseDocument(bytes, mime, deps.parse, isPdf ? { pages: wanted } : {}).catch(
            (error: unknown) => {
              if (error instanceof PdfParseError) throw new NonRetryableError(error.code);
              throw error;
            },
          );
          const pages = result.pages;
          const emptyPages = pages.filter((p) => p.empty === true).length;
          const scannedPages = pages.filter((p) => p.scanned).length;
          // The count-based warning is written once, by the chunk step, over all batches.
          const warnings = result.warnings.filter((w) => w !== unreadablePagesWarning(emptyPages));
          await putJson(
            tmp(`pages-${k}.json`),
            pages.map((p) => ({ page: p.page, blocks: p.blocks, scanned: p.scanned })),
          );
          const through = result.pagesKnown ? Math.min(k * INGEST_LIMITS.pagesPerStep, result.totalPages) : 0;
          const progress =
            result.pagesKnown && result.totalPages > 0 ? 5 + Math.round((35 * through) / result.totalPages) : 40;
          const extra: VersionPatch = { pages_done: result.pagesKnown ? through : pages.length };
          if (isPdf && result.pagesKnown) extra.page_count = result.totalPages;
          await setStage(ctx, documentId, versionId, "parsing", progress, extra);
          return {
            totalPages: result.totalPages,
            pagesKnown: result.pagesKnown,
            pagesDone: pages.length,
            emptyPages,
            scannedPages,
            warnings,
          };
        });

      const first = await parseBatch(1);
      const batches: ParseSummary[] = [first];
      if (isPdf && first.pagesKnown && first.totalPages > INGEST_LIMITS.pagesPerStep) {
        const count = Math.ceil(first.totalPages / INGEST_LIMITS.pagesPerStep);
        for (let k = 2; k <= count; k += 1) batches.push(await parseBatch(k));
      }
      const totals = {
        emptyPages: batches.reduce((sum, b) => sum + b.emptyPages, 0),
        scannedPages: batches.reduce((sum, b) => sum + b.scannedPages, 0),
        warnings: [...new Set(batches.flatMap((b) => b.warnings))],
      };

      stage = "chunk";
      const chunked = await step.do("chunk", STEP, async (): Promise<{ chunkCount: number }> => {
        await setStage(ctx, documentId, versionId, "chunking", 45);
        // The title is the filename, so it is read here and never kept in step state.
        const document = await getDocument(ctx, documentId);
        if (!document) throw new NonRetryableError("PARSE_ERROR");
        const pages: ChunkPage[] = [];
        for (let k = 1; k <= batches.length; k += 1) {
          pages.push(...((await readRequired(tmp(`pages-${k}.json`))) as ChunkPage[]));
        }
        const chunks: StoredChunk[] = chunkBlocks(pages, { title: document.title }).map((c) => ({
          ...c,
          id: `${versionId}-${c.ordinal}`,
        }));
        if (chunks.length === 0) throw new NonRetryableError("NO_TEXT");
        await putJson(tmp("chunks.json"), chunks);
        const warnings =
          totals.emptyPages > 0 ? [...totals.warnings, unreadablePagesWarning(totals.emptyPages)] : totals.warnings;
        await updateVersion(ctx, versionId, {
          chunk_count: chunks.length,
          table_count: chunks.filter((c) => c.kind === "table").length,
          ocr_pages: totals.scannedPages,
          warnings_json: warnings.length > 0 ? JSON.stringify(warnings) : null,
        });
        // Last, so a retry after a failure above still finds the pages.
        await deletePrefix(tmp("pages-"));
        return { chunkCount: chunks.length };
      });
      const total = chunked.chunkCount;
      chunkCount = total;

      stage = "embed";
      const batchCount = Math.ceil(total / INGEST_LIMITS.embedBatch);
      for (let b = 0; b < batchCount; b += 1) {
        await step.do(`embed-${b}`, STEP, async (): Promise<{ batch: number; count: number }> => {
          const chunks = await readChunks();
          const slice = chunks.slice(b * INGEST_LIMITS.embedBatch, (b + 1) * INGEST_LIMITS.embedBatch);
          await setStage(ctx, documentId, versionId, "embedding", 50 + Math.round((30 * (b + 1)) / batchCount));
          // contextPrefix is the title, heading path and page; it goes in front of the text for embedding.
          const vectors = await deps.embedder.embed(slice.map((c) => `${c.contextPrefix}\n\n${c.text}`));
          if (vectors.length !== slice.length || vectors.some((v) => v.length !== DIMENSIONS)) {
            throw new NonRetryableError("EMBED_ERROR");
          }
          await putJson(tmp(`emb-${b}.json`), vectors);
          await updateVersion(ctx, versionId, { embed_model: deps.embedder.model });
          return { batch: b, count: vectors.length };
        });
      }

      stage = "insert";
      await step.do("insert-chunks", STEP, async (): Promise<{ stored: number }> => {
        await assertDocumentActive(ctx, documentId);
        await setStage(ctx, documentId, versionId, "indexing", 85);
        const stored = await storeChunkRows(ctx, versionId, await readChunks());
        if (stored !== total) throw new Error("chunk rows incomplete");
        return { stored };
      });

      stage = "upsert";
      const group = INGEST_LIMITS.upsertBatch;
      const groupCount = Math.ceil(total / group);
      for (let u = 0; u < groupCount; u += 1) {
        await step.do(`upsert-${u}`, STEP, async (): Promise<{ upserted: number }> => {
          await assertDocumentActive(ctx, documentId);
          if (u === 0) await setStage(ctx, documentId, versionId, "indexing", 90);
          const chunks = (await readChunks()).slice(u * group, (u + 1) * group);
          const rowsByBatch = new Map<number, number[][]>();
          const vectors: ChunkVector[] = [];
          for (const [i, c] of chunks.entries()) {
            const global = u * group + i;
            const batch = Math.floor(global / INGEST_LIMITS.embedBatch);
            let rows = rowsByBatch.get(batch);
            if (!rows) {
              rows = await readEmbeddings(batch);
              rowsByBatch.set(batch, rows);
            }
            const values = rows[global % INGEST_LIMITS.embedBatch];
            if (!values) throw new Error("embedding missing");
            vectors.push({
              id: c.id,
              values,
              metadata: { version_id: versionId, document_id: documentId, kind: c.kind, page_start: c.pageStart },
            });
          }
          const mutationId = await deps.vectors.upsert(workspaceId, vectors);
          if (mutationId !== null) await updateVersion(ctx, versionId, { vector_mutation_id: mutationId });
          return { upserted: vectors.length };
        });
      }

      stage = "visibility";
      const sample = await step.do("visibility-sample", STEP, async (): Promise<{ ids: string[] }> => {
        const chunks = await readChunks();
        return { ids: spreadSample(chunks.map((c) => c.id), INGEST_LIMITS.visibilitySample) };
      });
      const delays = visibilityDelaysMs();
      for (let i = 0; ; i += 1) {
        const check = await step.do(`check-visible-${i}`, STEP, async (): Promise<{ visible: boolean }> => {
          const probe = (await readEmbeddings(0))[0];
          if (!probe) throw new Error("probe vector missing");
          const found = new Set(await deps.vectors.getByIds(sample.ids));
          const allFound = sample.ids.every((id) => found.has(id));
          const counted = allFound ? await deps.vectors.countVersion(workspaceId, versionId, probe) : 0;
          return { visible: allFound && counted > 0 };
        });
        if (check.visible) break;
        const delay = delays[i];
        if (delay === undefined) throw new NonRetryableError("INDEX_TIMEOUT");
        await step.sleep(`visible-wait-${i}`, delay);
      }

      stage = "activate";
      // Its own step, so a retry of `activate` never writes "activating" over a version the batch already made ready.
      await step.do("mark-activating", STEP, async (): Promise<{ marked: boolean }> => {
        await setStage(ctx, documentId, versionId, "activating", 95);
        return { marked: true };
      });
      const activation = await step.do("activate", STEP, async (): Promise<{ activated: boolean }> => ({
        activated: await activateVersion(ctx, documentId, versionId, Date.now(), mime),
      }));
      if (!activation.activated) {
        await step.do("discard", STEP, async (): Promise<{ discarded: boolean }> => {
          await discardVersion(ctx, deps, documentId, versionId, total);
          return { discarded: true };
        });
        log("ingest.status", { documentId, versionId, status: "superseded", progress: 95 });
        return { status: "superseded" as const };
      }
      activated = true;
    } catch (error) {
      const errorCode = codeOf(error, stage);
      const outcome = await step.do("fail", STEP, async (): Promise<{ active: boolean }> => {
        const document = await getDocument(ctx, documentId);
        if (document?.active_version_id === versionId) {
          // The activation batch committed before the failure, so this version serves. Nothing is torn down.
          await updateVersion(ctx, versionId, { status: "ready", progress: 100 });
          return { active: true };
        }
        await updateVersion(ctx, versionId, { status: "failed", error_code: errorCode });
        if (chunkCount !== null) {
          await deleteVectors(deps, versionVectorIds(versionId, chunkCount));
        }
        await deleteChunksByVersion(ctx, versionId);
        await deletePrefix(tmpPrefix);
        log("ingest.failed", { versionId, errorCode });
        return { active: false };
      });
      if (!outcome.active) return { status: "failed" as const, errorCode };
      activated = true;
    }

    if (activated) log("ingest.status", { documentId, versionId, status: "ready", progress: 100 });

    // The version is active from here on; a failure below does not change that.
    // cleanup-tmp runs first, so this version's chunk text is gone even if purge-old exhausts its retries.
    await step.do("cleanup-tmp", STEP, async (): Promise<{ deleted: number }> => ({
      deleted: await deletePrefix(tmpPrefix),
    }));
    await step.do("purge-old", STEP, async (): Promise<{ purged: number }> => ({
      purged: await purgeSuperseded(ctx, deps, documentId, versionId),
    }));
    // Insights never change the version's status. A failed run is recorded on the insight row only.
    try {
      await step.do("insights", STEP, async (): Promise<{ outcome: string }> => ({
        outcome: await generateInsights(
          ctx,
          { ...insightModels(this.env), embedder: deps.embedder, vectors: deps.vectors },
          { documentId, versionId },
        ),
      }));
    } catch {
      await step.do("insights-failed", STEP, async (): Promise<{ failed: boolean }> => {
        await markInsightsFailed(ctx, { documentId, versionId });
        return { failed: true };
      });
    }

    const finalCount = chunkCount ?? 0;
    log("ingest.ready", { versionId, chunkCount: finalCount, durationMs: Date.now() - event.timestamp.getTime() });
    return { status: "ready" as const, chunkCount: finalCount };
  }
}
