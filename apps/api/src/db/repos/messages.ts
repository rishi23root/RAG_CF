import { db } from "../client";
import type { Ctx, MessageRow } from "../types";

export interface CitationMeta {
  title: string;
  versionNo: number;
  /** The page's address for a document imported from a URL source; null for every other document. */
  url: string | null;
}

/**
 * Title and version number for each of the given versions in this workspace.
 * A version that is missing, or belongs to another workspace, has no entry.
 */
export async function citationMeta(ctx: Ctx, versionIds: string[]): Promise<Map<string, CitationMeta>> {
  const meta = new Map<string, CitationMeta>();
  if (versionIds.length === 0) return meta;
  const { results } = await db()
    .prepare(
      `SELECT v.id AS version_id, v.version_no AS version_no, d.title AS title,
              CASE WHEN s.type = 'url' THEN d.external_id END AS url
       FROM json_each(?2) j
       JOIN document_versions v ON v.id = j.value AND v.workspace_id = ?1
       JOIN documents d ON d.id = v.document_id AND d.workspace_id = ?1
       LEFT JOIN sources s ON s.id = d.source_id AND s.workspace_id = ?1`,
    )
    .bind(ctx.workspaceId, JSON.stringify(versionIds))
    .all<{ version_id: string; version_no: number; title: string; url: string | null }>();
  for (const row of results) {
    meta.set(row.version_id, { title: row.title, versionNo: row.version_no, url: row.url ?? null });
  }
  return meta;
}

/** The newest `limit` messages of a conversation, oldest first. */
export async function listRecentMessages(ctx: Ctx, conversationId: string, limit: number): Promise<MessageRow[]> {
  const { results } = await db()
    .prepare(
      `SELECT * FROM messages
       WHERE workspace_id = ?1 AND conversation_id = ?2
       ORDER BY created_at DESC, id DESC
       LIMIT ?3`,
    )
    .bind(ctx.workspaceId, conversationId, limit)
    .all<MessageRow>();
  return results.reverse();
}
