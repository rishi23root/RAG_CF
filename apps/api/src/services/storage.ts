// R2 access for uploaded originals. Keys and metadata never carry a filename (SRS 5.7).
import { env } from "cloudflare:workers";
import type { Ctx } from "../db/types";

export function versionPrefix(ctx: Ctx, documentId: string, versionId: string): string {
  return `ws/${ctx.workspaceId}/doc/${documentId}/v/${versionId}/`;
}

/** Every R2 key of one document, across all its versions, starts with this prefix (SRS 7.6). */
export function documentPrefix(ctx: Ctx, documentId: string): string {
  return `ws/${ctx.workspaceId}/doc/${documentId}/`;
}

export function originalKey(ctx: Ctx, documentId: string, versionId: string): string {
  return versionPrefix(ctx, documentId, versionId) + "original";
}

export function tmpKey(ctx: Ctx, documentId: string, versionId: string, name: string): string {
  return versionPrefix(ctx, documentId, versionId) + "tmp/" + name;
}

export async function putOriginal(key: string, bytes: Uint8Array, meta: { sha256: string; mime: string }) {
  await env.FILES.put(key, bytes, { customMetadata: meta, httpMetadata: { contentType: meta.mime } });
}

/** Copies an original to its own key, with its metadata. False when the source is missing. */
export async function copyOriginal(fromKey: string, toKey: string): Promise<boolean> {
  const object = await env.FILES.get(fromKey);
  if (!object) return false;
  await env.FILES.put(toKey, object.body, {
    customMetadata: object.customMetadata,
    httpMetadata: object.httpMetadata,
  });
  return true;
}

export function getOriginal(key: string): Promise<R2ObjectBody | null> {
  return env.FILES.get(key);
}

export function deleteOriginal(key: string): Promise<void> {
  return env.FILES.delete(key);
}

export async function putJson(key: string, value: unknown): Promise<void> {
  await env.FILES.put(key, JSON.stringify(value), { httpMetadata: { contentType: "application/json" } });
}

export async function getJson(key: string): Promise<unknown | null> {
  const object = await env.FILES.get(key);
  if (!object) return null;
  return object.json<unknown>();
}

/** Deletes every object under the prefix, page by page. Returns how many were deleted. */
export async function deletePrefix(prefix: string): Promise<number> {
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix, cursor });
    const keys = page.objects.map((object) => object.key);
    if (keys.length > 0) {
      await env.FILES.delete(keys);
      deleted += keys.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return deleted;
}

/** Counts the objects under the prefix, page by page. Deletes nothing. */
export async function countPrefix(prefix: string): Promise<number> {
  let count = 0;
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix, cursor });
    count += page.objects.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return count;
}
