import { env } from "cloudflare:workers";
import express, { Router, type RequestHandler } from "express";
import { pipeline, Readable } from "node:stream";
import { z } from "zod";
import {
  ChunkResponseSchema,
  BulkDeleteRequestSchema,
  BulkDeleteResponseSchema,
  DeleteDocumentResponseSchema,
  DocumentDetailSchema,
  DocumentIdSchema,
  DocumentListResponseSchema,
  ListDocumentsQuerySchema,
  LIMITS,
  PROCESSING_STATUSES,
  ReindexResponseSchema,
  UploadResponseSchema,
  type ChunkResponse,
  type DocumentDetail,
  type DocumentListResponse,
  type DocumentSummary,
  type ReindexResponse,
  type UploadResponse,
} from "@docchat/shared";
import {
  beginDocumentDeletion,
  createDocument,
  createVersion,
  deleteDocument,
  deleteVersion,
  getDocument,
  listDocuments,
  listVersions,
  raiseLatestVersion,
  updateVersion,
} from "../db/repos/documents";
import { getChunk, getInsight } from "../db/repos/chunks";
import { createSource, listSources } from "../db/repos/sources";
import type { Ctx, DocumentRow, SourceRow, VersionRow } from "../db/types";
import { newId } from "../lib/ids";
import { log } from "../lib/log";
import { AppError } from "../middleware/error";
import { rateLimitUpload } from "../middleware/rate-limit";
import { requireCtx, requireSession } from "../middleware/session";
import { presentInsights } from "../services/insights";
import { startDeletion } from "../workflows/delete";
import { sniffMime } from "../services/sniff";
import { copyOriginal, deleteOriginal, getOriginal, originalKey, putOriginal } from "../services/storage";

const FilenameSchema = z
  .string()
  .transform((raw, check) => {
    try {
      const name = decodeURIComponent(raw).replace(/\p{Cc}/gu, "");
      return (name.split(/[/\\]/).pop() ?? "").trim();
    } catch {
      check.addIssue({ code: "custom", message: "bad encoding" });
      return z.NEVER;
    }
  })
  .pipe(z.string().min(1).max(255));

const UploadHeadersSchema = z.object({
  "x-filename": FilenameSchema,
  "x-replace-document-id": z
    .string()
    .regex(/^[0-9A-HJKMNP-TV-Z]{26}$/)
    .optional(),
  "x-allow-duplicate": z.string().optional(),
});

const BodyErrorSchema = z.object({ type: z.string().optional(), status: z.number().min(400).max(499) });

const invalidInput = () => new AppError("INVALID_INPUT", 400, "Invalid request.");
const notFound = () => new AppError("NOT_FOUND", 404, "Document not found.");

const parseJson = express.json({ limit: "16kb" });

// Parses the body for these routes only. A router-wide parser would consume streams other routers read.
const jsonBody: RequestHandler = (req, res, next) => {
  // express.json skips other content types, so a body sent as text/plain would be ignored silently.
  // req.is() returns null when there is no body; a Content-Length of 0 is no body either.
  const sentBody = req.headers["content-length"] !== "0";
  if (req.is("application/json") === false && sentBody) {
    next(new AppError("VALIDATION", 400, "Request body must be valid JSON."));
    return;
  }
  parseJson(req, res, (err?: unknown) => {
    if (err) {
      next(new AppError("VALIDATION", 400, "Request body must be valid JSON."));
      return;
    }
    next();
  });
};

function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const result = schema.safeParse(body);
  if (result.success) return result.data as z.output<S>;
  const message = result.error.issues
    .map((issue) => {
      const path = issue.path.map(String).join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
  throw new AppError("VALIDATION", 400, message);
}

const parseRaw = express.raw({ type: () => true, limit: LIMITS.maxFileBytes });
const readBody: RequestHandler = (req, res, next) => {
  parseRaw(req, res, (err?: unknown) => {
    const parsed = BodyErrorSchema.safeParse(err);
    if (!parsed.success) next(err);
    else if (parsed.data.type !== "entity.too.large") next(invalidInput());
    else next(new AppError("FILE_TOO_LARGE", 413, "This file is too large. The limit is 25 MB per file."));
  });
};

/** The id of the active document whose active version has these bytes (FR-14). */
async function findActiveDuplicate(ctx: Ctx, sha256: string): Promise<string | null> {
  const [documents, versions] = await Promise.all([listDocuments(ctx), listVersions(ctx)]);
  const sameBytes = new Set(versions.filter((v) => v.sha256 === sha256).map((v) => v.id));
  const duplicate = documents.find(
    (d) => d.state === "active" && d.active_version_id !== null && sameBytes.has(d.active_version_id),
  );
  return duplicate?.id ?? null;
}

/** What counts against the workspace quotas (FR-12). Versions with a purged file hold no bytes. */
async function getUsage(ctx: Ctx): Promise<{ documents: number; bytes: number }> {
  const [documents, versions] = await Promise.all([listDocuments(ctx), listVersions(ctx)]);
  const bytes = versions.reduce((sum, v) => (v.r2_key === null ? sum : sum + v.size_bytes), 0);
  return { documents: documents.length, bytes };
}

/** The one built-in "Uploads" source of a workspace (FR-60). */
async function getOrCreateUploadsSource(ctx: Ctx): Promise<SourceRow> {
  const find = async () => (await listSources(ctx)).find((source) => source.type === "upload");
  const existing = await find();
  if (existing) return existing;
  try {
    // The id is the workspace id, so two concurrent creations collide on the primary key.
    return await createSource(ctx, { id: ctx.workspaceId, type: "upload", name: "Uploads" });
  } catch (err) {
    const winner = await find();
    if (!winner) throw err;
    return winner;
  }
}

/** `stored` is true once this upload's rows exist and are therefore already counted. */
async function assertWithinQuota(ctx: Ctx, upload: { isNewDocument: boolean; size: number }, stored: boolean) {
  const usage = await getUsage(ctx);
  if (upload.isNewDocument && usage.documents + (stored ? 0 : 1) > LIMITS.maxDocumentsPerWorkspace) {
    throw new AppError(
      "DOCUMENT_LIMIT",
      429,
      `You can keep up to ${LIMITS.maxDocumentsPerWorkspace} documents. Delete one to add another.`,
    );
  }
  if (usage.bytes + (stored ? 0 : upload.size) > LIMITS.maxWorkspaceBytes) {
    throw new AppError("STORAGE_LIMIT", 413, "This file would pass your 500 MB storage limit. Delete a document first.");
  }
}

type IngestParams = { workspaceId: string; documentId: string; versionId: string };

async function startIngest(params: IngestParams): Promise<void> {
  // The binding is still typed with the stub's params; the real workflow takes these.
  const workflow = env.INGEST_WF as unknown as Workflow<IngestParams>;
  try {
    await workflow.create({ id: params.versionId, params });
  } catch {
    throw new AppError("INGEST_UNAVAILABLE", 503, "We could not start processing. Try again in a moment.");
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return Buffer.from(digest).toString("hex");
}

type VersionWrite = {
  documentId: string;
  versionId: string;
  /** The version's own original, already stored under this key. */
  key: string;
  filename: string;
  sha256: string;
  size: number;
  quota: { isNewDocument: boolean; size: number };
  /** True when this call created the document, so a failure removes it again. */
  createdDocument: boolean;
  /** Runs first, inside the same cleanup: creates the document (upload) and returns the version number. */
  prepare: () => Promise<number>;
};

/**
 * Writes one version's row and starts its ingestion, then records the workflow id and the latest number.
 * Returns the version number. A failure before the Workflow starts removes what this call wrote, including `key`;
 * after it starts, the Workflow owns the version and the two records are best effort.
 */
async function writeVersion(ctx: Ctx, write: VersionWrite): Promise<number> {
  try {
    const versionNo = await write.prepare();
    const version = await createVersion(ctx, {
      id: write.versionId,
      document_id: write.documentId,
      version_no: versionNo,
      filename: write.filename,
      r2_key: write.key,
      sha256: write.sha256,
      size_bytes: write.size,
    });
    if (!version) throw notFound();
    // Checked again now that the rows exist: parallel uploads must not pass a limit together.
    await assertWithinQuota(ctx, write.quota, true);
    await startIngest({ workspaceId: ctx.workspaceId, documentId: write.documentId, versionId: write.versionId });
    // Once the Workflow has started it owns the version: it may already have activated it, and it records its own
    // workflow id and number. So these two writes are best effort: a failure here must neither remove the version
    // (the catch below) nor fail a request whose ingestion has started.
    const recorded = await Promise.allSettled([
      updateVersion(ctx, write.versionId, { workflow_instance_id: write.versionId }),
      raiseLatestVersion(ctx, write.documentId, versionNo),
    ]);
    if (recorded.some((result) => result.status === "rejected")) {
      log("ingest.record_failed", { documentId: write.documentId, versionId: write.versionId });
    }
    return versionNo;
  } catch (err) {
    // Best effort: the original error is the one to report.
    await Promise.allSettled([
      deleteVersion(ctx, write.versionId),
      write.createdDocument ? deleteDocument(ctx, write.documentId) : null,
      deleteOriginal(write.key),
    ]);
    if (err instanceof Error && err.message.includes("document_versions.version_no")) {
      throw new AppError("VERSION_CONFLICT", 409, "This document changed in the meantime. Try again.");
    }
    throw err;
  }
}

const upload: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const headers = UploadHeadersSchema.safeParse(req.headers);
    // The web type check does not treat Buffer.isBuffer as a type guard, hence the cast.
    const bytes = Buffer.isBuffer(req.body) ? (req.body as Buffer) : null;
    if (!headers.success || !bytes?.length) throw invalidInput();
    const filename = headers.data["x-filename"];
    const replaceId = headers.data["x-replace-document-id"];

    const mime = sniffMime(bytes, filename);
    if (!mime) {
      throw new AppError(
        "UNSUPPORTED_TYPE",
        415,
        "This file type is not supported. Upload a PDF, DOCX, XLSX, XLS, TXT, MD, CSV or HTML file.",
      );
    }
    const sha256 = await sha256Hex(bytes);

    const replaced = replaceId ? await getDocument(ctx, replaceId) : null;
    if (replaceId && replaced?.state !== "active") throw notFound();

    if (headers.data["x-allow-duplicate"] !== "1") {
      const documentId = await findActiveDuplicate(ctx, sha256);
      if (documentId) {
        throw new AppError("DUPLICATE", 409, "You already have this file.", { documentId });
      }
    }

    const quota = { isNewDocument: !replaced, size: bytes.length };
    await assertWithinQuota(ctx, quota, false);

    const documentId = replaced?.id ?? newId();
    const versionId = newId();
    const key = originalKey(ctx, documentId, versionId);
    await putOriginal(key, bytes, { sha256, mime });
    const versionNo = await writeVersion(ctx, {
      documentId,
      versionId,
      key,
      filename,
      sha256,
      size: bytes.length,
      quota,
      createdDocument: !replaced,
      prepare: async () => {
        if (replaced) {
          const [newest] = await listVersions(ctx, documentId);
          return Math.max(replaced.latest_version_no, newest?.version_no ?? 0) + 1;
        }
        const source = await getOrCreateUploadsSource(ctx);
        const created = await createDocument(ctx, { id: documentId, source_id: source.id, title: filename, mime });
        if (!created) throw new Error("uploads source missing");
        return 1;
      },
    });

    const body: UploadResponse = UploadResponseSchema.parse({ documentId, versionId, versionNo });
    res.status(202).json(body);
  } catch (err) {
    next(err);
  }
};

/**
 * Runs the active file again as a new version (FR-19). The new version gets its own copy of the original,
 * because purging the old version deletes its object. No duplicate check: the same bytes are the point.
 */
const reindex: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const document = await getDocument(ctx, String(req.params.id));
    if (document?.state !== "active") throw notFound();
    const versions = await listVersions(ctx, document.id);
    const newest = versions[0];
    // A re-index now would be superseded by the pending upload, so wait for it to finish.
    if (newest && (PROCESSING_STATUSES as readonly string[]).includes(newest.status)) {
      throw new AppError("STILL_PROCESSING", 409, "This document is still processing. Try again when it finishes.");
    }
    const active = versions.find((v) => v.id === document.active_version_id);
    if (!active?.r2_key) throw new AppError("NOT_READY", 409, "This document has no ready version to re-index.");

    const quota = { isNewDocument: false, size: active.size_bytes };
    await assertWithinQuota(ctx, quota, false);
    const versionId = newId();
    const key = originalKey(ctx, document.id, versionId);
    if (!(await copyOriginal(active.r2_key, key))) {
      throw new AppError("NOT_READY", 409, "This document has no ready version to re-index.");
    }
    await writeVersion(ctx, {
      documentId: document.id,
      versionId,
      key,
      filename: active.filename,
      sha256: active.sha256,
      size: active.size_bytes,
      quota,
      createdDocument: false,
      // The same read as the checks above, so a concurrent upload ends in VERSION_CONFLICT.
      prepare: async () => Math.max(document.latest_version_no, newest?.version_no ?? 0) + 1,
    });

    const body: ReindexResponse = ReindexResponseSchema.parse({ versionId });
    res.status(202).json(body);
  } catch (err) {
    next(err);
  }
};

/** RFC 5987 value: encodeURIComponent leaves ' ( ) * which the header does not allow. */
function encodeFilename(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

const download: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const document = await getDocument(ctx, String(req.params.id));
    if (document?.state !== "active") throw notFound();
    const versions = await listVersions(ctx, document.id);
    const version = document.active_version_id
      ? versions.find((v) => v.id === document.active_version_id)
      : versions[0];
    const object = version?.r2_key ? await getOriginal(version.r2_key) : null;
    if (!version || !object) throw notFound();

    const mime = object.customMetadata?.mime ?? "application/octet-stream";
    const source = Readable.fromWeb(object.body as unknown as Parameters<typeof Readable.fromWeb>[0]);
    res.setHeader("Content-Type", mime.startsWith("text/") ? `${mime}; charset=utf-8` : mime);
    res.setHeader("Content-Length", object.size);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const isPdf = mime === "application/pdf";
    const disposition = isPdf ? "inline" : "attachment";
    res.setHeader("Content-Disposition", `${disposition}; filename*=UTF-8''${encodeFilename(version.filename)}`);
    if (!isPdf) res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    // pipeline keeps backpressure and cancels the R2 stream if the client goes away.
    // Headers are already out, so a failure can only cut the response short.
    pipeline(source, res, () => {});
  } catch (err) {
    next(err);
  }
};

const WarningsSchema = z.array(z.string());

/** The shown version's warnings; bad JSON reads as none. */
function parseWarnings(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = WarningsSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

/** The newest version ("latest") and the one shown: the active version, else the newest. */
function pickVersions(
  document: DocumentRow,
  versions: VersionRow[],
): { latest: VersionRow; shown: VersionRow } | null {
  const own = versions.filter((v) => v.document_id === document.id);
  const latest = own[0];
  if (!latest) return null;
  const shown = own.find((v) => v.id === document.active_version_id) ?? latest;
  return { latest, shown };
}

function sourceTypeOf(sources: SourceRow[], document: DocumentRow): DocumentSummary["source"] {
  const source = sources.find((s) => s.id === document.source_id);
  if (!source) throw new Error("document without a source");
  return source.type;
}

function summarize(
  document: DocumentRow,
  sources: SourceRow[],
  picked: { latest: VersionRow; shown: VersionRow },
): DocumentSummary {
  const { latest, shown } = picked;
  return {
    id: document.id,
    title: document.title,
    filename: shown.filename,
    mime: document.mime,
    source: sourceTypeOf(sources, document),
    status: latest.status,
    progress: latest.progress,
    versionNo: shown.version_no,
    sizeBytes: shown.size_bytes,
    pageCount: shown.page_count,
    hasActiveVersion: document.active_version_id !== null,
    createdAt: document.created_at,
    updatedAt: document.updated_at,
  };
}

type ListQuery = z.output<typeof ListDocumentsQuerySchema>;

const COMPARATORS: Record<ListQuery["sort"], (a: DocumentSummary, b: DocumentSummary) => number> = {
  updated: (a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  name: (a, b) =>
    a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" }) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  size: (a, b) => b.sizeBytes - a.sizeBytes || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
};

function matchesStatus(filter: NonNullable<ListQuery["status"]>, status: DocumentSummary["status"]): boolean {
  if (filter === "ready") return status === "ready";
  if (filter === "failed") return status === "failed";
  return (PROCESSING_STATUSES as readonly string[]).includes(status);
}

/** Filters and sorts the caller's list. The rows are already scoped to the workspace; this only narrows them. */
function filterAndSort(items: DocumentSummary[], query: ListQuery): DocumentSummary[] {
  // NFC on both sides, so a decomposed title (e.g. "n" + combining tilde) matches the composed form and back.
  const needle = query.q?.normalize("NFC").toLowerCase() ?? "";
  return items
    .filter(
      (item) =>
        (needle === "" || item.title.normalize("NFC").toLowerCase().includes(needle)) &&
        (query.status === undefined || matchesStatus(query.status, item.status)) &&
        (query.source === undefined || item.source === query.source),
    )
    .sort(COMPARATORS[query.sort]);
}

const listDocumentsHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const query = parseBody(ListDocumentsQuerySchema, req.query);
    const [documents, versions, sources] = await Promise.all([
      listDocuments(ctx),
      listVersions(ctx),
      listSources(ctx),
    ]);
    const summaries = documents.flatMap((document) => {
      if (document.state !== "active") return [];
      const picked = pickVersions(document, versions);
      return picked ? [summarize(document, sources, picked)] : [];
    });
    const items = filterAndSort(summaries, query);
    const body: DocumentListResponse = DocumentListResponseSchema.parse({ items });
    res.setHeader("Cache-Control", "private, no-store");
    res.json(body);
  } catch (err) {
    next(err);
  }
};

const getDocumentHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const document = await getDocument(ctx, String(req.params.id));
    if (document?.state !== "active") throw notFound();
    const [versions, sources] = await Promise.all([
      listVersions(ctx, document.id),
      listSources(ctx),
    ]);
    const picked = pickVersions(document, versions);
    if (!picked) throw notFound();
    const insightRow = await getInsight(ctx, picked.shown.id);
    const body: DocumentDetail = DocumentDetailSchema.parse({
      ...summarize(document, sources, picked),
      versions: versions
        .filter((v) => v.document_id === document.id)
        .map((v) => ({
          id: v.id,
          versionNo: v.version_no,
          filename: v.filename,
          status: v.status,
          progress: v.progress,
          pagesDone: v.pages_done,
          pageCount: v.page_count,
          sizeBytes: v.size_bytes,
          errorCode: v.error_code,
          createdAt: v.created_at,
          activatedAt: v.activated_at,
        })),
      warnings: parseWarnings(picked.shown.warnings_json),
      insights: insightRow ? presentInsights(insightRow) : null,
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.json(body);
  } catch (err) {
    next(err);
  }
};

const getChunkHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const document = await getDocument(ctx, String(req.params.id));
    if (document?.state !== "active") throw notFound();
    const chunk = await getChunk(ctx, String(req.params.chunkId));
    if (chunk?.document_id !== document.id) throw notFound();
    const body: ChunkResponse = ChunkResponseSchema.parse({
      chunk: {
        text: chunk.text,
        pageStart: chunk.page_start,
        pageEnd: chunk.page_end,
        kind: chunk.kind,
        headingPath: chunk.heading_path,
      },
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.json(body);
  } catch (err) {
    next(err);
  }
};

/**
 * Starts the deletion of one document. A repeat DELETE of a document already being deleted returns
 * the same receipt and starts nothing. Other workspaces' ids and unknown ids are 404.
 */
const deleteDocumentHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const parsed = DocumentIdSchema.safeParse(req.params.id);
    if (!parsed.success) throw notFound();
    const id = parsed.data;
    const begun = await beginDocumentDeletion(ctx, id);
    if (!begun) throw notFound();
    // A false start is not an error here: the cron sweeper retries it.
    if (begun.created) {
      await startDeletion({ workspaceId: ctx.workspaceId, documentId: id, receiptId: begun.receiptId });
    }
    const body = DeleteDocumentResponseSchema.parse({ receiptId: begun.receiptId });
    res.status(202).json(body);
  } catch (err) {
    next(err);
  }
};

/**
 * Starts the deletion of up to BULK_DELETE_MAX documents. Every id is checked before any change,
 * so one unknown or foreign id returns 404 with nothing deleted.
 */
const bulkDeleteHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const body = parseBody(BulkDeleteRequestSchema, req.body);
    const ids = [...new Set(body.ids)];
    for (const id of ids) {
      if (!(await getDocument(ctx, id))) throw notFound();
    }
    const receiptIds: string[] = [];
    for (const id of ids) {
      const begun = await beginDocumentDeletion(ctx, id);
      if (!begun) throw notFound();
      if (begun.created) {
        await startDeletion({ workspaceId: ctx.workspaceId, documentId: id, receiptId: begun.receiptId });
      }
      receiptIds.push(begun.receiptId);
    }
    const response = BulkDeleteResponseSchema.parse({ receiptIds });
    res.status(202).json(response);
  } catch (err) {
    next(err);
  }
};

export const documentsRouter = Router();
documentsRouter.get("/documents", requireSession, listDocumentsHandler);
documentsRouter.get("/documents/:id", requireSession, getDocumentHandler);
documentsRouter.get("/documents/:id/chunks/:chunkId", requireSession, getChunkHandler);
documentsRouter.post("/documents", requireSession, rateLimitUpload, readBody, upload);
documentsRouter.post("/documents/:id/reindex", requireSession, rateLimitUpload, reindex);
documentsRouter.get("/documents/:id/file", requireSession, download);
documentsRouter.post("/documents/bulk-delete", requireSession, jsonBody, bulkDeleteHandler);
documentsRouter.delete("/documents/:id", requireSession, deleteDocumentHandler);
