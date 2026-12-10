// Vectorize access for chunk vectors. Metadata is exactly four keys; chunk text lives in D1 only (CLAUDE.md, rule 5).

export interface ChunkVectorMetadata {
  version_id: string;
  document_id: string;
  kind: "text" | "table" | "ocr";
  page_start: number;
}

export interface ChunkVector {
  id: string;
  values: number[];
  metadata: ChunkVectorMetadata;
}

export interface VectorStore {
  /** Upserts into the workspace namespace. Returns the mutation id when the store gives one. */
  upsert(namespace: string, vectors: ChunkVector[]): Promise<string | null>;
  /** The ids, of those asked, that the store returns now. */
  getByIds(ids: string[]): Promise<string[]>;
  /** How many matches a query filtered on version_id returns now (topK 1 is enough). */
  countVersion(namespace: string, versionId: string, probe: number[]): Promise<number>;
  /** Nearest vectors in the namespace, ids and scores only, best first. With versionIds, only vectors whose metadata version_id is in the list. */
  query(namespace: string, vector: number[], opts: { topK: number; versionIds?: string[] }): Promise<Array<{ id: string; score: number }>>;
  deleteByIds(ids: string[]): Promise<void>;
}

// The installed Vectorize types do not declare mutationId on upsert results, so read it only when the store sends one.
function mutationIdOf(result: unknown): string | null {
  if (typeof result === "object" && result !== null && "mutationId" in result && typeof result.mutationId === "string") {
    return result.mutationId;
  }
  return null;
}

export function createVectorizeStore(index: VectorizeIndex): VectorStore {
  return {
    async upsert(namespace, vectors) {
      const result = await index.upsert(
        vectors.map((v) => ({
          id: v.id,
          values: v.values,
          namespace,
          metadata: {
            version_id: v.metadata.version_id,
            document_id: v.metadata.document_id,
            kind: v.metadata.kind,
            page_start: v.metadata.page_start,
          },
        })),
      );
      return mutationIdOf(result);
    },

    async getByIds(ids) {
      const found = await index.getByIds(ids);
      return found.map((v) => v.id);
    },

    async countVersion(namespace, versionId, probe) {
      const { matches } = await index.query(probe, {
        namespace,
        topK: 1,
        filter: { version_id: versionId },
        returnValues: false,
        returnMetadata: "none",
      });
      return matches.length;
    },

    async query(namespace, vector, opts) {
      const { matches } = await index.query(vector, {
        namespace,
        topK: opts.topK,
        returnValues: false,
        returnMetadata: "none",
        ...(opts.versionIds ? { filter: { version_id: { $in: opts.versionIds } } } : {}),
      });
      return matches.map((m) => ({ id: m.id, score: m.score }));
    },

    async deleteByIds(ids) {
      if (ids.length === 0) return;
      await index.deleteByIds(ids);
    },
  };
}
