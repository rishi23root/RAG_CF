import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { EmbeddingProvider } from "@docchat/providers";
import { newId } from "../../src/lib/ids";
import { createLocalVectorStore } from "../../src/lib/local-fakes";
import type { ChunkVector, VectorStore } from "../../src/lib/vectors";
import { expandNeighbours, retrieve, type RetrievedChunk, type RetrievalResult } from "../../src/services/retrieval";
import type { Ctx } from "../../src/db/types";
import * as sources from "../../src/db/repos/sources";
import * as documents from "../../src/db/repos/documents";
import * as chunks from "../../src/db/repos/chunks";
import { activateVersion } from "../../src/db/repos/versions";

// Test storage is shared across tests and files, so every seed uses fresh ids and never assumes an empty table.

const MODEL = "test-embed";

async function seedCtx(): Promise<Ctx> {
  const userId = newId();
  const workspaceId = newId();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      'insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values (?, ?, ?, 1, ?, ?)',
    ).bind(userId, "Test user", `${userId}@example.test`, now, now),
    env.DB.prepare("insert into workspaces (id, owner_user_id, created_at) values (?, ?, ?)").bind(
      workspaceId,
      userId,
      now,
    ),
  ]);
  return { userId, workspaceId };
}

function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`seed failed: ${what}`);
  return value;
}

interface ChunkSpec {
  text: string;
  kind?: "text" | "table" | "ocr";
  heading?: string;
  ordinal?: number;
  tokens?: number;
}

interface VersionSpec {
  chunks: ChunkSpec[];
  /** Defaults to MODEL. */
  embedModel?: string;
}

interface SeededVersion {
  versionId: string;
  chunkIds: string[];
}

interface SeededDocument {
  documentId: string;
  versions: SeededVersion[];
}

/** Creates a document whose versions are ready and activated in order; the last one is active. */
async function seedDocument(ctx: Ctx, sourceId: string, versionSpecs: VersionSpec[]): Promise<SeededDocument> {
  const doc = must(
    await documents.createDocument(ctx, { source_id: sourceId, title: "Doc", mime: "text/plain" }),
    "document",
  );
  const versions: SeededVersion[] = [];
  for (const [index, spec] of versionSpecs.entries()) {
    const versionNo = index + 1;
    const version = must(
      await documents.createVersion(ctx, {
        document_id: doc.id,
        version_no: versionNo,
        filename: "a.txt",
        r2_key: `r2/${newId()}`,
        sha256: "abc",
        size_bytes: 10,
        status: "ready",
      }),
      "version",
    );
    await documents.updateVersion(ctx, version.id, { embed_model: spec.embedModel ?? MODEL });
    const chunkIds = spec.chunks.map(() => newId());
    await chunks.insertChunks(
      ctx,
      version.id,
      spec.chunks.map((c, i) => ({
        id: chunkIds[i],
        ordinal: c.ordinal ?? i,
        kind: c.kind ?? "text",
        text: c.text,
        token_count: c.tokens ?? 10,
        heading_path: c.heading,
      })),
    );
    await documents.updateDocument(ctx, doc.id, { latest_version_no: versionNo });
    if (!(await activateVersion(ctx, doc.id, version.id))) throw new Error("seed failed: activate");
    versions.push({ versionId: version.id, chunkIds });
  }
  return { documentId: doc.id, versions };
}

async function seedSource(ctx: Ctx): Promise<string> {
  const source = await sources.createSource(ctx, { type: "upload", name: "Source" });
  return source.id;
}

/** Vectorize stand-in: records every query and answers with a preset id list. */
class RecordingVectorStore implements VectorStore {
  readonly queries: Array<{ namespace: string; opts: { topK: number; versionIds?: string[] } }> = [];
  ids: string[] = [];

  async upsert(): Promise<string | null> {
    return null;
  }

  async getByIds(): Promise<string[]> {
    return [];
  }

  async countVersion(): Promise<number> {
    return 0;
  }

  async query(
    namespace: string,
    _vector: number[],
    opts: { topK: number; versionIds?: string[] },
  ): Promise<Array<{ id: string; score: number }>> {
    this.queries.push({ namespace, opts });
    return this.ids.map((id, i) => ({ id, score: 1 - i / 1000 }));
  }

  async deleteByIds(): Promise<void> {}
}

class CountingEmbedder implements EmbeddingProvider {
  readonly model = MODEL;
  calls = 0;

  async embed(texts: string[]): Promise<number[][]> {
    this.calls += 1;
    return texts.map(() => new Array<number>(1024).fill(0));
  }
}

function expectQueriesIn(store: RecordingVectorStore, ctx: Ctx): void {
  expect(store.queries.length).toBeGreaterThan(0);
  for (const q of store.queries) expect(q.namespace).toBe(ctx.workspaceId);
}

/** Runs retrieval with the given vector candidates and returns the chunks. A "?" question keeps FTS out of it. */
async function chunksFor(ctx: Ctx, ids: string[]): Promise<RetrievedChunk[]> {
  const store = new RecordingVectorStore();
  store.ids = ids;
  const result = await retrieve(ctx, { embedder: new CountingEmbedder(), vectors: store }, { question: "?" });
  if (result.status !== "ok") throw new Error("expected a scope with documents");
  return result.chunks;
}

function okResult(result: RetrievalResult): Extract<RetrievalResult, { status: "ok" }> {
  if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
  return result;
}

describe("retrieve", () => {
  it("returns only chunks that pass the D1 gate and counts each drop reason", async () => {
    const ctx = await seedCtx();
    const sourceId = await seedSource(ctx);
    const tag = newId().toLowerCase();
    const term = `good${tag}`;

    const good = await seedDocument(ctx, sourceId, [{ chunks: [{ text: `${term} alpha` }] }]);
    // Superseded: v1 is replaced by v2, and only v2 is active.
    const old = await seedDocument(ctx, sourceId, [
      { chunks: [{ text: "stale wording" }] },
      { chunks: [{ text: "current wording" }] },
    ]);
    const deleting = await seedDocument(ctx, sourceId, [{ chunks: [{ text: "deleting wording" }] }]);
    await documents.updateDocument(ctx, deleting.documentId, { state: "deleting" });

    const other = await seedCtx();
    const otherSource = await seedSource(other);
    const otherDoc = await seedDocument(other, otherSource, [{ chunks: [{ text: `${term} elsewhere` }] }]);

    const store = new RecordingVectorStore();
    store.ids = [
      good.versions[0]!.chunkIds[0]!,
      old.versions[0]!.chunkIds[0]!,
      deleting.versions[0]!.chunkIds[0]!,
      otherDoc.versions[0]!.chunkIds[0]!,
      newId(),
    ];
    const result = okResult(
      await retrieve(ctx, { embedder: new CountingEmbedder(), vectors: store }, { question: term }),
    );

    expect(result.chunks.map((c) => c.id)).toEqual([good.versions[0]!.chunkIds[0]]);
    expect(result.dropped).toEqual({
      not_found: 2,
      deleting: 1,
      superseded: 1,
      out_of_scope: 0,
      embed_model: 0,
      changed: 0,
    });
    expectQueriesIn(store, ctx);
  });

  it("queries the vector store in the namespace of the calling workspace", async () => {
    const ctxA = await seedCtx();
    const ctxB = await seedCtx();
    const sourceA = await seedSource(ctxA);
    const sourceB = await seedSource(ctxB);
    await seedDocument(ctxA, sourceA, [{ chunks: [{ text: "apples" }] }]);
    await seedDocument(ctxB, sourceB, [{ chunks: [{ text: "pears" }] }]);

    const store = new RecordingVectorStore();
    const deps = { embedder: new CountingEmbedder(), vectors: store };
    await retrieve(ctxA, deps, { question: "apples" });
    await retrieve(ctxB, deps, { question: "pears" });

    expect(store.queries.map((q) => q.namespace)).toEqual([ctxA.workspaceId, ctxB.workspaceId]);
  });

  it("uses topK 40 with a version filter up to 60 versions, and topK 100 with no filter above that", async () => {
    const ctx = await seedCtx();
    const sourceId = await seedSource(ctx);
    for (let i = 0; i < 60; i += 1) {
      await seedDocument(ctx, sourceId, [{ chunks: [{ text: `doc ${i}` }] }]);
    }

    const store = new RecordingVectorStore();
    const deps = { embedder: new CountingEmbedder(), vectors: store };
    await retrieve(ctx, deps, { question: "doc" });
    expect(store.queries).toHaveLength(1);
    expect(store.queries[0]!.opts.topK).toBe(40);
    expect(store.queries[0]!.opts.versionIds).toHaveLength(60);

    await seedDocument(ctx, sourceId, [{ chunks: [{ text: "doc 60" }] }]);
    await retrieve(ctx, deps, { question: "doc" });
    expect(store.queries).toHaveLength(2);
    expect(store.queries[1]!.opts.topK).toBe(100);
    expect(store.queries[1]!.opts.versionIds).toBeUndefined();
    expectQueriesIn(store, ctx);
  }, 120_000);

  it("keeps at most 40 full-text hits", async () => {
    const ctx = await seedCtx();
    const sourceId = await seedSource(ctx);
    const term = `rare${newId().toLowerCase()}`;
    // 8 documents, 45 chunks, every chunk contains the term.
    for (let d = 0; d < 8; d += 1) {
      const count = d < 5 ? 6 : 5;
      const specs = Array.from({ length: count }, (_, i) => ({ text: `${term} passage ${i}` }));
      await seedDocument(ctx, sourceId, [{ chunks: specs }]);
    }

    const result = okResult(
      await retrieve(ctx, { embedder: new CountingEmbedder(), vectors: new RecordingVectorStore() }, { question: term }),
    );
    expect(result.counts.fts).toBe(40);
  }, 60_000);

  it("returns empty_scope before any embedder, vector or FTS call", async () => {
    const ctx = await seedCtx();
    const other = await seedCtx();
    const otherSource = await seedSource(other);
    const otherDoc = await seedDocument(other, otherSource, [{ chunks: [{ text: "elsewhere" }] }]);

    const ownSource = await seedSource(ctx);
    await seedDocument(ctx, ownSource, [{ chunks: [{ text: "mine" }] }]);

    const embedder = new CountingEmbedder();
    const store = new RecordingVectorStore();
    store.ids = [otherDoc.versions[0]!.chunkIds[0]!];
    const deps = { embedder, vectors: store };

    const emptyWorkspace = await seedCtx();
    expect(await retrieve(emptyWorkspace, deps, { question: "anything" })).toEqual({ status: "empty_scope" });
    expect(await retrieve(ctx, deps, { question: "elsewhere", documentIds: [otherDoc.documentId] })).toEqual({
      status: "empty_scope",
    });

    expect(embedder.calls).toBe(0);
    expect(store.queries).toHaveLength(0);
  });

  it("does not vector-search versions embedded with another model, and gates the candidate as embed_model", async () => {
    const ctx = await seedCtx();
    const sourceId = await seedSource(ctx);
    const tag = newId().toLowerCase();
    const term = `model${tag}`;

    const current = await seedDocument(ctx, sourceId, [{ chunks: [{ text: `${term} current` }] }]);
    const old = await seedDocument(ctx, sourceId, [
      { chunks: [{ text: `${term} legacy` }], embedModel: "old-model" },
    ]);

    const store = new RecordingVectorStore();
    store.ids = [old.versions[0]!.chunkIds[0]!];
    const result = okResult(
      await retrieve(ctx, { embedder: new CountingEmbedder(), vectors: store }, { question: term }),
    );

    expect(store.queries[0]!.opts.versionIds).toEqual([current.versions[0]!.versionId]);
    expect(result.dropped).toEqual({
      not_found: 0,
      deleting: 0,
      superseded: 0,
      out_of_scope: 0,
      embed_model: 1,
      changed: 0,
    });
    // Full-text search does not depend on the embedding model, so the chunk is still found.
    const found = result.chunks.find((c) => c.id === old.versions[0]!.chunkIds[0]);
    expect(found).toBeDefined();
    expect(found?.vectorRank).toBeNull();
    expect(found?.ftsRank).not.toBeNull();
    expectQueriesIn(store, ctx);
  });

  it("drops a candidate from a document outside documentIds as out_of_scope", async () => {
    const ctx = await seedCtx();
    const sourceId = await seedSource(ctx);
    const docA = await seedDocument(ctx, sourceId, [{ chunks: [{ text: "alpha passage" }] }]);
    const docB = await seedDocument(ctx, sourceId, [{ chunks: [{ text: "beta passage" }] }]);

    const store = new RecordingVectorStore();
    store.ids = [docB.versions[0]!.chunkIds[0]!];
    const result = okResult(
      await retrieve(
        ctx,
        { embedder: new CountingEmbedder(), vectors: store },
        { question: "alpha", documentIds: [docA.documentId] },
      ),
    );

    expect(result.dropped.out_of_scope).toBe(1);
    expect(result.chunks.map((c) => c.id)).not.toContain(docB.versions[0]!.chunkIds[0]);
    expectQueriesIn(store, ctx);
  });

  it("accepts 200 candidate ids and gates the 199 unknown ones as not_found", async () => {
    const ctx = await seedCtx();
    const sourceId = await seedSource(ctx);
    const good = await seedDocument(ctx, sourceId, [{ chunks: [{ text: "gamma passage" }] }]);
    const goodId = good.versions[0]!.chunkIds[0]!;

    const store = new RecordingVectorStore();
    store.ids = [...Array.from({ length: 199 }, () => newId()), goodId];
    const result = okResult(
      await retrieve(ctx, { embedder: new CountingEmbedder(), vectors: store }, { question: "gamma" }),
    );

    expect(result.dropped.not_found).toBe(199);
    expect(result.chunks.map((c) => c.id)).toContain(goodId);
  });

  it("resolves for hostile questions through the real full-text path", async () => {
    const ctx = await seedCtx();
    const sourceId = await seedSource(ctx);
    const good = await seedDocument(ctx, sourceId, [{ chunks: [{ text: "alpha beta gamma" }] }]);
    const goodId = good.versions[0]!.chunkIds[0]!;

    const hostile = [
      '"',
      "NEAR(a b, 3)",
      "col:term",
      "^start",
      "a OR",
      "OR",
      "'); drop table chunks; --",
      "***",
      'foo* AND "bar',
      "4,200 BTCS3551",
      "\u0000",
      "🙂 漢字",
    ];
    for (const question of hostile) {
      const store = new RecordingVectorStore();
      store.ids = [goodId];
      const deps = { embedder: new CountingEmbedder(), vectors: store };
      await expect(retrieve(ctx, deps, { question })).resolves.toMatchObject({ status: "ok" });
    }

    // The table is still there and the chunk still reads back.
    expect(await chunks.getChunk(ctx, goodId)).not.toBeNull();
  });

  it("finds a code-like token through full-text search", async () => {
    const ctx = await seedCtx();
    const sourceId = await seedSource(ctx);
    const doc = await seedDocument(ctx, sourceId, [
      { chunks: [{ text: "The ticker BTCS3551 closed higher in the quarter." }, { text: "Unrelated paragraph." }] },
    ]);
    const target = doc.versions[0]!.chunkIds[0]!;

    const result = okResult(
      await retrieve(
        ctx,
        { embedder: new CountingEmbedder(), vectors: new RecordingVectorStore() },
        { question: "What is BTCS3551?" },
      ),
    );

    const hit = result.chunks.find((c) => c.id === target);
    expect(hit).toBeDefined();
    expect(hit?.ftsRank).not.toBeNull();
  });

  it("adds same-heading and table-continuation neighbours, never superseded ones, and nothing past the budget", async () => {
    const ctx = await seedCtx();
    const sourceId = await seedSource(ctx);
    const doc = await seedDocument(ctx, sourceId, [
      {
        chunks: [
          { text: "zero", heading: "A" },
          { text: "one", heading: "B" },
          { text: "two", heading: "B" },
          { text: "three", kind: "table" },
          { text: "four", kind: "table" },
        ],
      },
    ]);
    const ids = doc.versions[0]!.chunkIds;
    const chunkAt = (n: number): string => must(ids[n], "chunk");
    const c0 = chunkAt(0);
    const c1 = chunkAt(1);
    const c2 = chunkAt(2);
    const c3 = chunkAt(3);
    const c4 = chunkAt(4);

    // Anchors come back through retrieval, so they have the real shape and pass the gate.
    const anchors = await chunksFor(ctx, [c2, c3]);
    const anchor2 = must(anchors.find((c) => c.id === c2), "anchor 2");
    const anchor3 = must(anchors.find((c) => c.id === c3), "anchor 3");

    const expanded = await expandNeighbours(ctx, [anchor2, anchor3]);
    expect(expanded.map((e) => e.chunk.id).sort()).toEqual([c1, c4].sort());
    expect(expanded.find((e) => e.chunk.id === c1)?.anchorId).toBe(c2);
    expect(expanded.find((e) => e.chunk.id === c4)?.anchorId).toBe(c3);
    expect(expanded.map((e) => e.chunk.id)).not.toContain(c0);

    // The superseded version has same-heading chunks at adjacent ordinals; they must never be added.
    const older = await seedDocument(ctx, sourceId, [
      { chunks: [{ text: "older one", heading: "B", ordinal: 1 }, { text: "older three", heading: "B", ordinal: 3 }] },
      { chunks: [{ text: "current two", heading: "B", ordinal: 2 }] },
    ]);
    const currentTwo = await chunksFor(ctx, [must(older.versions[1]?.chunkIds[0], "current chunk")]);
    expect(await expandNeighbours(ctx, currentTwo)).toEqual([]);

    // A budget equal to the two anchors' tokens leaves no room for a neighbour.
    const tight = await expandNeighbours(ctx, [anchor2, anchor3], anchor2.tokenCount + anchor3.tokenCount);
    expect(tight).toEqual([]);
  });

  it("the local vector store filters by version within one namespace", async () => {
    const store = createLocalVectorStore(env.FILES);
    const ns1 = newId();
    const ns2 = newId();
    const v1 = newId();
    const v2 = newId();
    const a = newId();
    const b = newId();
    const c = newId();
    const unit = (i: number): number[] => {
      const x = new Array<number>(1024).fill(0);
      x[i] = 1;
      return x;
    };
    const vector = (id: string, values: number[], versionId: string): ChunkVector => ({
      id,
      values,
      metadata: { version_id: versionId, document_id: newId(), kind: "text", page_start: 1 },
    });

    await store.upsert(ns1, [vector(a, unit(0), v1), vector(b, unit(1), v2)]);
    await store.upsert(ns2, [vector(c, unit(0), v1)]);

    const onlyV1 = await store.query(ns1, unit(0), { topK: 10, versionIds: [v1] });
    expect(onlyV1.map((m) => m.id)).toEqual([a]);

    const everything = await store.query(ns1, unit(0), { topK: 10 });
    expect(everything.map((m) => m.id).sort()).toEqual([a, b].sort());
    expect(everything.map((m) => m.id)).not.toContain(c);
  });
});

describe("retrieval repo reads", () => {
  it("retrieval repo reads never return another workspace's data", async () => {
    const ctxA = await seedCtx();
    const sourceA = await seedSource(ctxA);
    const term = `isol${newId().toLowerCase()}`;
    const docA = await seedDocument(ctxA, sourceA, [
      {
        chunks: [
          { text: `${term} first`, heading: "H", ordinal: 0 },
          { text: `${term} second`, heading: "H", ordinal: 1 },
        ],
      },
    ]);
    const vA = docA.versions[0]!.versionId;
    const chunkA0 = docA.versions[0]!.chunkIds[0]!;
    const chunkA1 = docA.versions[0]!.chunkIds[1]!;

    const ctxB = await seedCtx();

    // From workspace B, nothing of A is visible.
    expect(await documents.resolveScope(ctxB, null)).toEqual([]);
    expect(await documents.resolveScope(ctxB, [docA.documentId])).toEqual([]);
    expect(await chunks.gateVectorCandidates(ctxB, [chunkA0], null, MODEL)).toEqual([
      { id: chunkA0, documentId: null, reason: "not_found" },
    ]);
    expect(await chunks.ftsSearch(ctxB, `"${term}"`, null, 40)).toEqual([]);
    expect(await chunks.loadGatedChunks(ctxB, [chunkA0], null)).toEqual([]);
    expect(await chunks.listAdjacentChunks(ctxB, [{ versionId: vA, ordinal: 0 }])).toEqual([]);

    // The same calls from A return A's data.
    const scopeA = await documents.resolveScope(ctxA, null);
    expect(scopeA.map((s) => s.versionId)).toEqual([vA]);
    expect(await chunks.gateVectorCandidates(ctxA, [chunkA0], null, MODEL)).toEqual([
      { id: chunkA0, documentId: docA.documentId, reason: null },
    ]);
    expect((await chunks.ftsSearch(ctxA, `"${term}"`, null, 40)).map((h) => h.id).sort()).toEqual(
      [chunkA0, chunkA1].sort(),
    );
    expect((await chunks.loadGatedChunks(ctxA, [chunkA0], null)).map((c) => c.id)).toEqual([chunkA0]);
    expect((await chunks.listAdjacentChunks(ctxA, [{ versionId: vA, ordinal: 0 }])).map((c) => c.id)).toEqual([
      chunkA1,
    ]);
  });
});
