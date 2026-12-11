import { INGEST_LIMITS } from "@docchat/shared";
import { db } from "../client";
import { newId } from "../../lib/ids";
import {
  deleteScoped,
  getScoped,
  insertScoped,
  insertStatement,
  listScoped,
  updateScoped,
} from "../scoped";

import type { ChunkRow, Ctx, InsightRow, VersionRow } from "../types";

export async function insertChunks(
  ctx: Ctx,
  versionId: string,
  chunks: Array<{
    id?: string;
    ordinal: number;
    kind: ChunkRow["kind"];
    text: string;
    token_count: number;
    page_start?: number;
    page_end?: number;
    heading_path?: string;
    context_prefix?: string;
  }>,
): Promise<Array<Omit<ChunkRow, "rowid">>> {
  const version = await getScoped<VersionRow>(ctx, "document_versions", versionId);
  if (!version || chunks.length === 0) return [];

  const rows: Array<Omit<ChunkRow, "rowid">> = chunks.map((c) => ({
    id: c.id ?? newId(),
    workspace_id: ctx.workspaceId,
    document_id: version.document_id,
    version_id: version.id,
    ordinal: c.ordinal,
    kind: c.kind,
    page_start: c.page_start ?? null,
    page_end: c.page_end ?? null,
    heading_path: c.heading_path ?? null,
    text: c.text,
    context_prefix: c.context_prefix ?? null,
    token_count: c.token_count,
  }));

  // Groups keep each D1 batch small. A guarded insert writes nothing if the version went away after the read above; report only rows that were stored.
  const stored: Array<Omit<ChunkRow, "rowid">> = [];
  for (let start = 0; start < rows.length; start += INGEST_LIMITS.insertBatch) {
    const group = rows.slice(start, start + INGEST_LIMITS.insertBatch);
    const statements = group.map((row) => {
      const { workspace_id: _workspaceId, ...values } = row;
      return insertStatement(ctx, "chunks", values, { table: "document_versions", id: version.id });
    });
    const results = await db().batch(statements);
    group.forEach((row, i) => {
      if ((results[i]?.meta.changes ?? 0) > 0) stored.push(row);
    });
  }
  return stored;
}

export function getChunk(ctx: Ctx, id: string): Promise<ChunkRow | null> {
  return getScoped<ChunkRow>(ctx, "chunks", id);
}

export function listChunks(ctx: Ctx, versionId: string): Promise<ChunkRow[]> {
  return listScoped<ChunkRow>(ctx, "chunks", { version_id: versionId }, "ordinal");
}

export function deleteChunksByVersion(ctx: Ctx, versionId: string): Promise<boolean> {
  return deleteScoped(ctx, "chunks", { version_id: versionId });
}

export async function createInsight(ctx: Ctx, versionId: string): Promise<InsightRow | null> {
  const version = await getScoped<VersionRow>(ctx, "document_versions", versionId);
  if (!version) return null;
  const row: InsightRow = {
    version_id: version.id,
    workspace_id: ctx.workspaceId,
    document_id: version.document_id,
    status: "pending",
    summary: null,
    outline_json: null,
    key_facts_json: null,
    questions_json: null,
    created_at: Date.now(),
  };
  const { workspace_id: _workspaceId, ...values } = row;
  const inserted = await insertScoped(ctx, "insights", values, {
    table: "document_versions",
    id: version.id,
  });
  return inserted ? row : null;
}

export function getInsight(ctx: Ctx, versionId: string): Promise<InsightRow | null> {
  return getScoped<InsightRow>(ctx, "insights", versionId, "version_id");
}

const INSIGHT_PATCH = [
  "status",
  "summary",
  "outline_json",
  "key_facts_json",
  "questions_json",
] as const;

export function updateInsight(
  ctx: Ctx,
  versionId: string,
  patch: Partial<Pick<InsightRow, (typeof INSIGHT_PATCH)[number]>>,
): Promise<boolean> {
  return updateScoped(ctx, "insights", versionId, patch, INSIGHT_PATCH, "version_id");
}

export function deleteInsight(ctx: Ctx, versionId: string): Promise<boolean> {
  return deleteScoped(ctx, "insights", { version_id: versionId });
}

export type GateReason = "not_found" | "deleting" | "superseded" | "out_of_scope" | "embed_model";

const CHUNK_COLUMNS =
  "c.rowid, c.id, c.workspace_id, c.document_id, c.version_id, c.ordinal, c.kind, c.page_start, c.page_end, c.heading_path, c.text, c.context_prefix, c.token_count";

const GATE_SQL = `SELECT j.value AS id, c.document_id AS document_id,
  CASE
    WHEN c.id IS NULL OR d.id IS NULL THEN 'not_found'
    WHEN d.state <> 'active' THEN 'deleting'
    WHEN d.active_version_id IS NULL OR c.version_id <> d.active_version_id THEN 'superseded'
    WHEN ?3 IS NOT NULL AND d.id NOT IN (SELECT value FROM json_each(?3)) THEN 'out_of_scope'
    WHEN v.embed_model IS NULL OR v.embed_model <> ?4 THEN 'embed_model'
    ELSE NULL END AS reason
FROM json_each(?1) j
LEFT JOIN chunks c ON c.id = j.value AND c.workspace_id = ?2
LEFT JOIN documents d ON d.id = c.document_id AND d.workspace_id = ?2
LEFT JOIN document_versions v ON v.id = c.version_id AND v.workspace_id = ?2
ORDER BY j.key`;

const FTS_SQL = `SELECT c.id AS id, c.document_id AS document_id, bm25(chunks_fts) AS score
FROM chunks_fts JOIN chunks c ON c.rowid = chunks_fts.rowid
JOIN documents d ON d.id = c.document_id AND d.active_version_id = c.version_id
WHERE chunks_fts MATCH ?1 AND c.workspace_id = ?2 AND d.workspace_id = ?2 AND d.state = 'active'
  AND (?3 IS NULL OR d.id IN (SELECT value FROM json_each(?3)))
ORDER BY score LIMIT ?4`;

/** A JSON array of document ids for `json_each`, or null for "all documents". */
function scopeJson(documentIds: string[] | null): string | null {
  return documentIds === null ? null : JSON.stringify(documentIds);
}

/** Checks each vector candidate against D1, in input order. A null reason means the candidate passed. */
export async function gateVectorCandidates(
  ctx: Ctx,
  ids: string[],
  documentIds: string[] | null,
  embedModel: string,
): Promise<Array<{ id: string; documentId: string | null; reason: GateReason | null }>> {
  if (ids.length === 0) return [];
  const { results } = await db()
    .prepare(GATE_SQL)
    .bind(JSON.stringify(ids), ctx.workspaceId, scopeJson(documentIds), embedModel)
    .all<{ id: string; document_id: string | null; reason: GateReason | null }>();
  return results.map((r) => ({
    id: r.id,
    // Never expose an id that is not in this workspace.
    documentId: r.reason === "not_found" ? null : r.document_id,
    reason: r.reason,
  }));
}

/** Keyword search over the active chunks in scope, best BM25 first. `match` must already be sanitised. */
export async function ftsSearch(
  ctx: Ctx,
  match: string,
  documentIds: string[] | null,
  limit: number,
): Promise<Array<{ id: string; documentId: string; score: number }>> {
  const { results } = await db()
    .prepare(FTS_SQL)
    .bind(match, ctx.workspaceId, scopeJson(documentIds), limit)
    .all<{ id: string; document_id: string; score: number }>();
  return results.map((r) => ({ id: r.id, documentId: r.document_id, score: r.score }));
}

/** The chunks among ids that are still active, in their active version, and in scope. Order is not guaranteed. */
export async function loadGatedChunks(ctx: Ctx, ids: string[], documentIds: string[] | null): Promise<ChunkRow[]> {
  if (ids.length === 0) return [];
  const { results } = await db()
    .prepare(
      `SELECT ${CHUNK_COLUMNS}
       FROM json_each(?1) j
       JOIN chunks c ON c.id = j.value AND c.workspace_id = ?2
       JOIN documents d ON d.id = c.document_id AND d.workspace_id = ?2 AND d.state = 'active' AND d.active_version_id = c.version_id
       WHERE (?3 IS NULL OR d.id IN (SELECT value FROM json_each(?3)))`,
    )
    .bind(JSON.stringify(ids), ctx.workspaceId, scopeJson(documentIds))
    .all<ChunkRow>();
  return results;
}

/** Chunks at ordinal -1 and +1 around each anchor, in the anchor's version, only while that version is active. */
export async function listAdjacentChunks(
  ctx: Ctx,
  anchors: Array<{ versionId: string; ordinal: number }>,
): Promise<ChunkRow[]> {
  if (anchors.length === 0) return [];
  const { results } = await db()
    .prepare(
      `SELECT DISTINCT ${CHUNK_COLUMNS}
       FROM json_each(?2) a
       -- the unary + keeps the workspace predicate but stops the planner using ix_chunks_ws for it
       JOIN chunks c ON c.version_id = json_extract(a.value, '$.v')
         AND c.ordinal IN (json_extract(a.value, '$.o') - 1, json_extract(a.value, '$.o') + 1)
         AND +c.workspace_id = ?1
       JOIN documents d ON d.id = c.document_id AND d.workspace_id = ?1 AND d.state = 'active' AND d.active_version_id = c.version_id`,
    )
    .bind(ctx.workspaceId, JSON.stringify(anchors.map((a) => ({ v: a.versionId, o: a.ordinal }))))
    .all<ChunkRow>();
  return results;
}

/** How many chunk and insight rows one document still has in this workspace. */
export async function countDocumentDerived(
  ctx: Ctx,
  documentId: string,
): Promise<{ chunks: number; insights: number }> {
  const chunkCount = await db()
    .prepare("SELECT COUNT(*) AS n FROM chunks WHERE document_id = ? AND workspace_id = ?")
    .bind(documentId, ctx.workspaceId)
    .first<{ n: number }>();
  const insightCount = await db()
    .prepare("SELECT COUNT(*) AS n FROM insights WHERE document_id = ? AND workspace_id = ?")
    .bind(documentId, ctx.workspaceId)
    .first<{ n: number }>();
  return { chunks: chunkCount?.n ?? 0, insights: insightCount?.n ?? 0 };
}

/** Deletes one document's chunk rows (FTS follows by trigger) and insight rows, in one batch. */
export async function deleteDocumentDerived(
  ctx: Ctx,
  documentId: string,
): Promise<{ chunks: number; insights: number }> {
  const [chunkResult, insightResult] = await db().batch([
    db()
      .prepare("DELETE FROM chunks WHERE document_id = ? AND workspace_id = ?")
      .bind(documentId, ctx.workspaceId),
    db()
      .prepare("DELETE FROM insights WHERE document_id = ? AND workspace_id = ?")
      .bind(documentId, ctx.workspaceId),
  ]);
  return {
    chunks: chunkResult?.meta.changes ?? 0,
    insights: insightResult?.meta.changes ?? 0,
  };
}

/** The highest chunk ordinal of each version of one document, so a delete can rebuild every vector id. */
export async function maxOrdinalByVersion(ctx: Ctx, documentId: string): Promise<Map<string, number>> {
  const result = await db()
    .prepare(
      "SELECT version_id, MAX(ordinal) AS m FROM chunks WHERE document_id = ? AND workspace_id = ? GROUP BY version_id",
    )
    .bind(documentId, ctx.workspaceId)
    .all<{ version_id: string; m: number }>();
  return new Map(result.results.map((row) => [row.version_id, row.m]));
}
