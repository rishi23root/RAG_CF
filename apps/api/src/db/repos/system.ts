import { db } from "../client";

/**
 * The deletion sweeper's query: documents left in 'deleting' since before `olderThan`, oldest first.
 * This is the only cross-workspace read. It returns ids only; every later step uses the scoped
 * functions with a ctx built from the pair (ticket decision 2).
 */
export async function listStuckDeletions(
  olderThan: number,
  limit: number,
): Promise<Array<{ workspaceId: string; documentId: string }>> {
  const result = await db()
    .prepare(
      "SELECT workspace_id, id FROM documents WHERE state = 'deleting' AND updated_at < ? ORDER BY updated_at LIMIT ?",
    )
    .bind(olderThan, limit)
    .all<{ workspace_id: string; id: string }>();
  return result.results.map((row) => ({ workspaceId: row.workspace_id, documentId: row.id }));
}
