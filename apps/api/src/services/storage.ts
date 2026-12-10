// R2 access for uploaded originals. Keys and metadata never carry a filename (SRS 5.7).
import { env } from "cloudflare:workers";
import type { Ctx } from "../db/types";

export function originalKey(ctx: Ctx, documentId: string, versionId: string): string {
  return `ws/${ctx.workspaceId}/doc/${documentId}/v/${versionId}/original`;
}

export async function putOriginal(key: string, bytes: Uint8Array, meta: { sha256: string; mime: string }) {
  await env.FILES.put(key, bytes, { customMetadata: meta, httpMetadata: { contentType: meta.mime } });
}

export function getOriginal(key: string): Promise<R2ObjectBody | null> {
  return env.FILES.get(key);
}

export function deleteOriginal(key: string): Promise<void> {
  return env.FILES.delete(key);
}
