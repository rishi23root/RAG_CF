import { INGEST_LIMITS } from "@docchat/shared";
import { newId } from "../../lib/ids";
import {
  deleteScoped,
  getScoped,
  insertScoped,
  insertStatement,
  listScoped,
  updateScoped,
} from "../scoped";
import { db } from "../client";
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
