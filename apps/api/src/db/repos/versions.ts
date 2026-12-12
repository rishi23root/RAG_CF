import { db } from "../client";
import type { Ctx, VersionRow } from "../types";
import { getDocument, listVersions } from "./documents";

/**
 * FR-22: one D1 batch. Activates only while the document is 'active' and no newer version's number is recorded.
 * The version's own number is recorded as the latest, so a version whose Workflow started before the route
 * recorded its number is not discarded. A version whose Workflow never started never raises the number.
 * `mime`, when given, becomes the document's type with the active pointer (the version's own type).
 * Returns true when, after the batch, the document's active version is this one.
 */
export async function activateVersion(
  ctx: Ctx,
  documentId: string,
  versionId: string,
  now = Date.now(),
  mime?: string,
): Promise<boolean> {
  const statements = [
    // a) point the document at this version and record its number, only if it is active and no newer number is recorded
    db()
      .prepare(
        "UPDATE documents SET active_version_id = ?1, updated_at = ?2, mime = COALESCE(?5, mime), latest_version_no = (SELECT version_no FROM document_versions WHERE id = ?1 AND workspace_id = ?4 AND document_id = ?3) WHERE id = ?3 AND workspace_id = ?4 AND state = 'active' AND latest_version_no <= (SELECT version_no FROM document_versions WHERE id = ?1 AND workspace_id = ?4 AND document_id = ?3)",
      )
      .bind(versionId, now, documentId, ctx.workspaceId, mime ?? null),
    // b) supersede the other ready versions, only once the document points at this version
    db()
      .prepare(
        "UPDATE document_versions SET status = 'superseded', superseded_at = ?2 WHERE document_id = ?3 AND workspace_id = ?4 AND id != ?1 AND status = 'ready' AND EXISTS (SELECT 1 FROM documents WHERE id = ?3 AND workspace_id = ?4 AND active_version_id = ?1)",
      )
      .bind(versionId, now, documentId, ctx.workspaceId),
    // c) mark this version ready, only once the document points at it
    db()
      .prepare(
        "UPDATE document_versions SET status = 'ready', progress = 100, activated_at = ?2 WHERE id = ?1 AND workspace_id = ?4 AND EXISTS (SELECT 1 FROM documents WHERE id = ?3 AND workspace_id = ?4 AND active_version_id = ?1)",
      )
      .bind(versionId, now, documentId, ctx.workspaceId),
  ];
  await db().batch(statements);
  const doc = await getDocument(ctx, documentId);
  return doc?.active_version_id === versionId;
}

/** Superseded versions whose R2 original has not been purged yet. */
export async function listSupersededToPurge(ctx: Ctx, documentId: string): Promise<VersionRow[]> {
  const versions = await listVersions(ctx, documentId);
  return versions.filter((v) => v.status === "superseded" && v.r2_key !== null);
}
