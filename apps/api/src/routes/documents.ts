import { env } from "cloudflare:workers";
import express, { Router, type RequestHandler } from "express";
import { pipeline, Readable } from "node:stream";
import { z } from "zod";
import {
  BulkDeleteRequestSchema,
  BulkDeleteResponseSchema,
  DeleteDocumentResponseSchema,
  DocumentDetailSchema,
  DocumentIdSchema,
  DocumentListResponseSchema,
  LIMITS,
  UploadResponseSchema,
  type DocumentDetail,
  type DocumentListResponse,
  type DocumentSummary,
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
  updateDocument,
  updateVersion,
} from "../db/repos/documents";
import { createSource, listSources } from "../db/repos/sources";
import type { Ctx, DocumentRow, SourceRow, VersionRow } from "../db/types";
import { newId } from "../lib/ids";
import { AppError } from "../middleware/error";
import { rateLimitUpload } from "../middleware/rate-limit";
import { requireCtx, requireSession } from "../middleware/session";
import { startDeletion } from "../workflows/delete";
import { sniffMime } from "../services/sniff";
import { deleteOriginal, getOriginal, originalKey, putOriginal } from "../services/storage";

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
    let versionNo = 1;
    await putOriginal(key, bytes, { sha256, mime });
    try {
      if (replaced) {
        const [newest] = await listVersions(ctx, documentId);
        versionNo = Math.max(replaced.latest_version_no, newest?.version_no ?? 0) + 1;
      } else {
        const source = await getOrCreateUploadsSource(ctx);
        const created = await createDocument(ctx, { id: documentId, source_id: source.id, title: filename, mime });
        if (!created) throw new Error("uploads source missing");
      }
      const version = await createVersion(ctx, {
        id: versionId,
        document_id: documentId,
        version_no: versionNo,
        filename,
        r2_key: key,
        sha256,
        size_bytes: bytes.length,
      });
      if (!version) throw notFound();
      // Checked again now that the rows exist: parallel uploads must not pass a limit together.
      await assertWithinQuota(ctx, quota, true);
      await startIngest({ workspaceId: ctx.workspaceId, documentId, versionId });
      await updateVersion(ctx, versionId, { workflow_instance_id: versionId });
      await updateDocument(ctx, documentId, { latest_version_no: versionNo });
    } catch (err) {
      // Best effort: the original error is the one to report.
      await Promise.allSettled([
        deleteVersion(ctx, versionId),
        replaced ? null : deleteDocument(ctx, documentId),
        deleteOriginal(key),
      ]);
      if (err instanceof Error && err.message.includes("document_versions.version_no")) {
        throw new AppError("VERSION_CONFLICT", 409, "This document changed while you uploaded. Try again.");
      }
      throw err;
    }

    const body: UploadResponse = UploadResponseSchema.parse({ documentId, versionId, versionNo });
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
    createdAt: document.created_at,
    updatedAt: document.updated_at,
  };
}

const listDocumentsHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const [documents, versions, sources] = await Promise.all([
      listDocuments(ctx),
      listVersions(ctx),
      listSources(ctx),
    ]);
    const items = documents.flatMap((document) => {
      if (document.state !== "active") return [];
      const picked = pickVersions(document, versions);
      return picked ? [summarize(document, sources, picked)] : [];
    });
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
documentsRouter.post("/documents", requireSession, rateLimitUpload, readBody, upload);
documentsRouter.get("/documents/:id/file", requireSession, download);
documentsRouter.post("/documents/bulk-delete", requireSession, jsonBody, bulkDeleteHandler);
documentsRouter.delete("/documents/:id", requireSession, deleteDocumentHandler);
