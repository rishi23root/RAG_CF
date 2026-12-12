import { newId } from "../../lib/ids";
import { db } from "../client";
import { deleteScoped, getScoped, insertScoped, listScoped, updateScoped } from "../scoped";
import type { Ctx, DocumentRow, VersionRow } from "../types";
import { createReceipt, findReceiptForTarget } from "./receipts";

export async function createDocument(
  ctx: Ctx,
  input: { id?: string; source_id: string; title: string; mime: string; external_id?: string },
): Promise<DocumentRow | null> {
  const now = Date.now();
  const row: DocumentRow = {
    id: input.id ?? newId(),
    workspace_id: ctx.workspaceId,
    source_id: input.source_id,
    external_id: input.external_id ?? null,
    title: input.title,
    mime: input.mime,
    active_version_id: null,
    latest_version_no: 0,
    state: "active",
    created_at: now,
    updated_at: now,
  };
  const { workspace_id: _workspaceId, ...values } = row;
  const inserted = await insertScoped(ctx, "documents", values, {
    table: "sources",
    id: input.source_id,
  });
  return inserted ? row : null;
}

export function getDocument(ctx: Ctx, id: string): Promise<DocumentRow | null> {
  return getScoped<DocumentRow>(ctx, "documents", id);
}

/** The document a source made for one external item (for URL imports, the URL). Any state. */
export async function getDocumentByExternalId(
  ctx: Ctx,
  sourceId: string,
  externalId: string,
): Promise<DocumentRow | null> {
  const rows = await listScoped<DocumentRow>(ctx, "documents", { source_id: sourceId, external_id: externalId }, "id");
  return rows[0] ?? null;
}

export function listDocumentsBySource(ctx: Ctx, sourceId: string): Promise<DocumentRow[]> {
  return listScoped<DocumentRow>(ctx, "documents", { source_id: sourceId }, "created_at, id");
}

/** What counts against the quotas (FR-12): every document row, and the bytes of versions that still have a file. */
export async function getWorkspaceUsage(ctx: Ctx): Promise<{ documents: number; bytes: number }> {
  const row = await db()
    .prepare(
      "SELECT (SELECT COUNT(*) FROM documents WHERE workspace_id = ?1) AS documents, (SELECT COALESCE(SUM(size_bytes), 0) FROM document_versions WHERE workspace_id = ?1 AND r2_key IS NOT NULL) AS bytes",
    )
    .bind(ctx.workspaceId)
    .first<{ documents: number; bytes: number }>();
  return { documents: row?.documents ?? 0, bytes: row?.bytes ?? 0 };
}

export function listDocuments(ctx: Ctx): Promise<DocumentRow[]> {
  return listScoped<DocumentRow>(ctx, "documents", {}, "created_at DESC, id DESC");
}

const DOCUMENT_PATCH = ["title", "state", "latest_version_no"] as const;

export function updateDocument(
  ctx: Ctx,
  id: string,
  patch: Partial<Pick<DocumentRow, (typeof DOCUMENT_PATCH)[number]>>,
): Promise<boolean> {
  return updateScoped(ctx, "documents", id, { ...patch, updated_at: Date.now() }, [
    ...DOCUMENT_PATCH,
    "updated_at",
  ]);
}

/**
 * Records a version number as the document's latest. The column never goes down: a higher number already
 * recorded stays. Used by every writer, so the order of two writers does not matter.
 */
export async function raiseLatestVersion(ctx: Ctx, documentId: string, versionNo: number): Promise<void> {
  await db()
    .prepare(
      "UPDATE documents SET latest_version_no = MAX(latest_version_no, ?1), updated_at = ?2 WHERE id = ?3 AND workspace_id = ?4",
    )
    .bind(versionNo, Date.now(), documentId, ctx.workspaceId)
    .run();
}

export function deleteDocument(ctx: Ctx, id: string): Promise<boolean> {
  return deleteScoped(ctx, "documents", { id });
}

/**
 * Starts deleting a document: the receipt and the 'deleting' mark are written in one D1 batch.
 * Concurrent DELETEs of one document get one receipt. Returns null when the document is not the caller's.
 */
export async function beginDocumentDeletion(
  ctx: Ctx,
  documentId: string,
): Promise<{ receiptId: string; created: boolean } | null> {
  const now = Date.now();
  const receiptId = newId();
  const [receiptInsert] = await db().batch([
    db()
      .prepare(
        "INSERT INTO deletion_receipts (id, workspace_id, target_type, target_id, status, counts_json, started_at, verified_at) SELECT ?, ?, 'document', ?, 'running', NULL, ?, NULL WHERE EXISTS (SELECT 1 FROM documents WHERE id = ? AND workspace_id = ? AND state = 'active')",
      )
      .bind(receiptId, ctx.workspaceId, documentId, now, documentId, ctx.workspaceId),
    db()
      .prepare("UPDATE documents SET state = 'deleting', updated_at = ? WHERE id = ? AND workspace_id = ? AND state = 'active'")
      .bind(now, documentId, ctx.workspaceId),
  ]);
  if ((receiptInsert?.meta.changes ?? 0) > 0) return { receiptId, created: true };

  const document = await getDocument(ctx, documentId);
  if (!document) return null;
  if (document.state === "deleting") {
    const existing = await findReceiptForTarget(ctx, "document", documentId);
    if (existing) return { receiptId: existing.id, created: false };
    const created = await createReceipt(ctx, { target_type: "document", target_id: documentId });
    return { receiptId: created.id, created: true };
  }
  return null;
}

/**
 * Removes a document's version and document rows, once its vectors and R2 objects are verified gone.
 * Only a document in 'deleting' state is removed, so an active document is never touched.
 */
export async function deleteDocumentRows(ctx: Ctx, documentId: string): Promise<void> {
  await db().batch([
    db()
      .prepare(
        "DELETE FROM document_versions WHERE document_id = ? AND workspace_id = ? AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND workspace_id = ? AND state = 'deleting')",
      )
      .bind(documentId, ctx.workspaceId, documentId, ctx.workspaceId),
    db()
      .prepare("DELETE FROM documents WHERE id = ? AND workspace_id = ? AND state = 'deleting'")
      .bind(documentId, ctx.workspaceId),
  ]);
}

export async function createVersion(
  ctx: Ctx,
  input: {
    id?: string;
    document_id: string;
    version_no: number;
    filename: string;
    r2_key: string;
    sha256: string;
    size_bytes: number;
    status?: VersionRow["status"];
  },
): Promise<VersionRow | null> {
  const row: VersionRow = {
    id: input.id ?? newId(),
    workspace_id: ctx.workspaceId,
    document_id: input.document_id,
    version_no: input.version_no,
    filename: input.filename,
    r2_key: input.r2_key,
    sha256: input.sha256,
    size_bytes: input.size_bytes,
    page_count: null,
    status: input.status ?? "queued",
    progress: 0,
    pages_done: 0,
    error_code: null,
    warnings_json: null,
    parser: null,
    parser_version: null,
    embed_model: null,
    chunk_count: null,
    table_count: null,
    ocr_pages: null,
    workflow_instance_id: null,
    vector_mutation_id: null,
    created_at: Date.now(),
    activated_at: null,
    superseded_at: null,
  };
  const { workspace_id: _workspaceId, ...values } = row;
  const inserted = await insertScoped(ctx, "document_versions", values, {
    table: "documents",
    id: input.document_id,
  });
  return inserted ? row : null;
}

export function getVersion(ctx: Ctx, id: string): Promise<VersionRow | null> {
  return getScoped<VersionRow>(ctx, "document_versions", id);
}

/** One document's versions, or every version in the workspace when no id is given. */
export function listVersions(ctx: Ctx, documentId?: string): Promise<VersionRow[]> {
  return listScoped<VersionRow>(
    ctx,
    "document_versions",
    documentId === undefined ? {} : { document_id: documentId },
    "version_no DESC",
  );
}

const VERSION_PATCH = [
  "status",
  "progress",
  "pages_done",
  "page_count",
  "r2_key",
  "error_code",
  "warnings_json",
  "parser",
  "parser_version",
  "embed_model",
  "chunk_count",
  "table_count",
  "ocr_pages",
  "workflow_instance_id",
  "vector_mutation_id",
  "activated_at",
  "superseded_at",
] as const;

export function updateVersion(
  ctx: Ctx,
  id: string,
  patch: Partial<Pick<VersionRow, (typeof VERSION_PATCH)[number]>>,
): Promise<boolean> {
  return updateScoped(ctx, "document_versions", id, patch, VERSION_PATCH);
}

export function deleteVersion(ctx: Ctx, id: string): Promise<boolean> {
  return deleteScoped(ctx, "document_versions", { id });
}

export interface ScopeVersion {
  documentId: string;
  versionId: string;
  embedModel: string | null;
}

/** The active version of each active document in scope (all documents when documentIds is null). */
export async function resolveScope(ctx: Ctx, documentIds: string[] | null): Promise<ScopeVersion[]> {
  const { results } = await db()
    .prepare(
      `SELECT d.id AS document_id, d.active_version_id AS version_id, v.embed_model AS embed_model
       FROM documents d JOIN document_versions v ON v.id = d.active_version_id AND v.workspace_id = d.workspace_id
       WHERE d.workspace_id = ?1 AND d.state = 'active' AND d.active_version_id IS NOT NULL
         AND (?2 IS NULL OR d.id IN (SELECT value FROM json_each(?2)))
       ORDER BY d.id`,
    )
    .bind(ctx.workspaceId, documentIds === null ? null : JSON.stringify(documentIds))
    .all<{ document_id: string; version_id: string; embed_model: string | null }>();
  return results.map((r) => ({
    documentId: r.document_id,
    versionId: r.version_id,
    embedModel: r.embed_model,
  }));
}
