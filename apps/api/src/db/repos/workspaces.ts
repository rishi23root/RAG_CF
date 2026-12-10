import { db } from "../client";
import { newId } from "../../lib/ids";
import type { Ctx, WorkspaceRow } from "../types";

// The one hand-written statement: workspaces has no workspace_id column, so it is scoped by owner.
export async function getWorkspace(ctx: Ctx): Promise<WorkspaceRow | null> {
  return db()
    .prepare("SELECT * FROM workspaces WHERE id = ? AND owner_user_id = ?")
    .bind(ctx.workspaceId, ctx.userId)
    .first<WorkspaceRow>();
}

// No ctx exists yet at sign-up (ADR-010: the auth task adds this), so this is keyed by the owner.
export async function getOrCreateWorkspaceForUser(userId: string): Promise<WorkspaceRow> {
  const select = () =>
    db().prepare("SELECT * FROM workspaces WHERE owner_user_id = ?").bind(userId).first<WorkspaceRow>();
  const existing = await select();
  if (existing) return existing;
  await db()
    .prepare(
      "INSERT INTO workspaces (id, owner_user_id, created_at) VALUES (?, ?, ?) ON CONFLICT(owner_user_id) DO NOTHING",
    )
    .bind(newId(), userId, Date.now())
    .run();
  const created = await select();
  if (!created) throw new Error("workspace was not created");
  return created;
}
