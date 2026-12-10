// Local-only stand-ins for Workers AI embeddings and Vectorize, used by `wrangler dev --local` (see deps.ts).
// The vector store keeps each vector as one R2 object so it survives across the upload request, the Workflow run and later queries.
// Keys hold ids and numbers only: no chunk text is stored here (CLAUDE.md, rule 5).

import { z } from "zod";
import type { ChatModel, ChatRequest, EmbeddingProvider } from "@docchat/providers";
import { REWRITE_PROMPT } from "@docchat/rag";
import type { ChunkVector, ChunkVectorMetadata, VectorStore } from "./vectors";

const DIMENSIONS = 1024;
const PREFIX = "local-vectors/";
const DELETE_BATCH = 1000;

const StoredVectorSchema = z.object({
  namespace: z.string(),
  values: z.array(z.number()),
  metadata: z.object({
    version_id: z.string(),
    document_id: z.string(),
    kind: z.enum(["text", "table", "ocr"]),
    page_start: z.number(),
  }),
});
type StoredVector = z.infer<typeof StoredVectorSchema>;

/** FNV-1a, 32-bit. Fixed constants, so the same token always lands in the same slot. */
function fnv1a(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Bag of hashed words, L2-normalised. Texts that share words score closer by cosine similarity. */
function hashEmbed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const tokens = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0);
  for (const token of tokens) {
    const slot = fnv1a(token) % DIMENSIONS;
    vector[slot] = (vector[slot] ?? 0) + 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((x) => x / norm);
}

export class LocalHashEmbedder implements EmbeddingProvider {
  readonly model = "local-hash";

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(hashEmbed);
  }
}

function keyOf(id: string): string {
  return PREFIX + id;
}

/** Every stored vector under the prefix, page by page. */
async function* allStored(bucket: R2Bucket): AsyncGenerator<{ id: string; stored: StoredVector }> {
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: PREFIX, cursor });
    for (const object of page.objects) {
      const body = await bucket.get(object.key);
      if (!body) continue;
      const stored = StoredVectorSchema.parse(await body.json());
      yield { id: object.key.slice(PREFIX.length), stored };
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

/** Brute-force cosine search over one namespace, highest score first. For local dev only. */
export async function queryLocalVectors(
  bucket: R2Bucket,
  namespace: string,
  vector: number[],
  topK: number,
): Promise<Array<{ id: string; score: number; metadata: ChunkVectorMetadata }>> {
  const scored: Array<{ id: string; score: number; metadata: ChunkVectorMetadata }> = [];
  for await (const { id, stored } of allStored(bucket)) {
    if (stored.namespace !== namespace) continue;
    scored.push({ id, score: cosine(vector, stored.values), metadata: stored.metadata });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

export function createLocalVectorStore(bucket: R2Bucket): VectorStore {
  return {
    async upsert(namespace, vectors: ChunkVector[]) {
      await Promise.all(
        vectors.map((v) => {
          const stored: StoredVector = {
            namespace,
            values: v.values,
            metadata: {
              version_id: v.metadata.version_id,
              document_id: v.metadata.document_id,
              kind: v.metadata.kind,
              page_start: v.metadata.page_start,
            },
          };
          return bucket.put(keyOf(v.id), JSON.stringify(stored));
        }),
      );
      return null;
    },

    async getByIds(ids) {
      const found = await Promise.all(ids.map(async (id) => ((await bucket.head(keyOf(id))) === null ? null : id)));
      return found.filter((id): id is string => id !== null);
    },

    async countVersion(namespace, versionId, _probe) {
      let count = 0;
      for await (const { stored } of allStored(bucket)) {
        if (stored.namespace === namespace && stored.metadata.version_id === versionId) count += 1;
      }
      return count;
    },

    async query(namespace, vector, opts) {
      const all = await queryLocalVectors(bucket, namespace, vector, Number.MAX_SAFE_INTEGER);
      const allowed = opts.versionIds ? new Set(opts.versionIds) : null;
      return all
        .filter((m) => allowed === null || allowed.has(m.metadata.version_id))
        .slice(0, opts.topK)
        .map((m) => ({ id: m.id, score: m.score }));
    },

    async deleteByIds(ids) {
      const keys = ids.map(keyOf);
      for (let start = 0; start < keys.length; start += DELETE_BATCH) {
        await bucket.delete(keys.slice(start, start + DELETE_BATCH));
      }
    },
  };
}

const REWRITE_MARKER = "Last user question: ";
const FIRST_SOURCE = /^\[1\] (\(.*?\)) (.*)$/m;

/**
 * Local-only chat model. It answers from the first source it is given (its first sentence, cited [1]),
 * returns the question as the rewrite, and says NOT_FOUND when there is no source. Deterministic, no network.
 */
export class LocalSourceChatModel implements ChatModel {
  readonly model = "local-source-chat";

  async complete(request: ChatRequest): Promise<string> {
    return this.reply(request);
  }

  async *stream(request: ChatRequest): AsyncGenerator<string> {
    const text = this.reply(request);
    for (let i = 0; i < text.length; i += 4) yield text.slice(i, i + 4);
  }

  private reply(request: ChatRequest): string {
    const system = request.messages.find((m) => m.role === "system")?.content ?? "";
    const user = request.messages.find((m) => m.role === "user")?.content ?? "";
    if (system === REWRITE_PROMPT) {
      const at = user.lastIndexOf(REWRITE_MARKER);
      return (at >= 0 ? user.slice(at + REWRITE_MARKER.length) : user).trim();
    }
    const source = FIRST_SOURCE.exec(user)?.[2]?.trim();
    if (!source) return "NOT_FOUND";
    const first = source.split(/(?<=[.!?])\s/)[0] ?? source;
    return `${first} [1]`;
  }
}
