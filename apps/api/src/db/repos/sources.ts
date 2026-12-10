import { newId } from "../../lib/ids";
import { deleteScoped, getScoped, insertScoped, listScoped, updateScoped } from "../scoped";
import type { Ctx, SourceRow } from "../types";

export async function createSource(
  ctx: Ctx,
  input: { id?: string; type: SourceRow["type"]; name: string; config_json?: string; auto_sync?: number },
): Promise<SourceRow> {
  const row: SourceRow = {
    id: input.id ?? newId(),
    workspace_id: ctx.workspaceId,
    type: input.type,
    name: input.name,
    config_json: input.config_json ?? "{}",
    status: "idle",
    auto_sync: input.auto_sync ?? 0,
    last_synced_at: null,
    last_error: null,
    created_at: Date.now(),
  };
  const { workspace_id: _workspaceId, ...values } = row;
  await insertScoped(ctx, "sources", values);
  return row;
}

export function getSource(ctx: Ctx, id: string): Promise<SourceRow | null> {
  return getScoped<SourceRow>(ctx, "sources", id);
}

export function listSources(ctx: Ctx): Promise<SourceRow[]> {
  return listScoped<SourceRow>(ctx, "sources", {}, "created_at DESC, id DESC");
}

const SOURCE_PATCH = [
  "name",
  "config_json",
  "status",
  "auto_sync",
  "last_synced_at",
  "last_error",
] as const;

export function updateSource(
  ctx: Ctx,
  id: string,
  patch: Partial<Pick<SourceRow, (typeof SOURCE_PATCH)[number]>>,
): Promise<boolean> {
  return updateScoped(ctx, "sources", id, patch, SOURCE_PATCH);
}

export function deleteSource(ctx: Ctx, id: string): Promise<boolean> {
  return deleteScoped(ctx, "sources", { id });
}
