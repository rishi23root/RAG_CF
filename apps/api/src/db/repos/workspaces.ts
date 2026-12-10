import { db } from "../client";
import type { Ctx, WorkspaceRow } from "../types";

// The one hand-written statement: workspaces has no workspace_id column, so it is scoped by owner.
export async function getWorkspace(ctx: Ctx): Promise<WorkspaceRow | null> {
  return db()
    .prepare("SELECT * FROM workspaces WHERE id = ? AND owner_user_id = ?")
    .bind(ctx.workspaceId, ctx.userId)
    .first<WorkspaceRow>();
}
