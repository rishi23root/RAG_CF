import { z } from "zod";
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

const SourceConfigSchema = z.object({ url: z.string().optional(), deleting: z.boolean().optional() });

/** The config JSON of a source. Bad JSON reads as an empty config. */
export function parseSourceConfig(row: SourceRow): { url?: string; deleting?: boolean } {
  let json: unknown;
  try {
    json = JSON.parse(row.config_json);
  } catch {
    return {};
  }
  const parsed = SourceConfigSchema.safeParse(json);
  return parsed.success ? parsed.data : {};
}

/** The stored JSON object, every key kept. Anything else (bad JSON, an array, a scalar) reads as {}. */
function parseJsonObject(text: string): Record<string, unknown> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return {};
  }
  return typeof json === "object" && json !== null && !Array.isArray(json)
    ? (json as Record<string, unknown>)
    : {};
}

/** Sources that are not being deleted. A source marked 'deleting' is hidden from the API. */
export async function listLiveSources(ctx: Ctx): Promise<SourceRow[]> {
  return (await listSources(ctx)).filter((s) => !parseSourceConfig(s).deleting);
}

export async function getLiveSource(ctx: Ctx, id: string): Promise<SourceRow | null> {
  const row = await getSource(ctx, id);
  if (!row || parseSourceConfig(row).deleting) return null;
  return row;
}

/**
 * Marks a source 'deleting' in its config, which hides it from the API. The status column allows no
 * other value for this, so the mark lives in config_json. Its documents and then its row are removed
 * by the delete flow and the purge.
 */
export async function markSourceDeleting(ctx: Ctx, id: string): Promise<boolean> {
  const row = await getSource(ctx, id);
  if (!row) return false;
  const stored = parseJsonObject(row.config_json);
  const config_json = JSON.stringify({ ...stored, deleting: true });
  return updateSource(ctx, id, { config_json, status: "idle" });
}
