import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { EmbeddingProvider, Reranker } from "@docchat/providers";
import { FakeChatModel } from "@docchat/providers/fakes";
import { parseGateThresholds } from "@docchat/rag";
import { newId } from "../../src/lib/ids";
import { workspaceHash } from "../../src/lib/log";
import type { VectorStore } from "../../src/lib/vectors";
import { retrieveEvidence, type EvidenceDeps, type EvidenceResult } from "../../src/services/retrieval";
import type { Ctx } from "../../src/db/types";
import * as sources from "../../src/db/repos/sources";
import * as documents from "../../src/db/repos/documents";
import * as chunks from "../../src/db/repos/chunks";
import { activateVersion } from "../../src/db/repos/versions";

// Test storage is shared across tests and files, so every seed uses fresh ids and never assumes an empty table.

const MODEL = "test-embed";

const thresholds = parseGateThresholds({ T_REFUSE: "0.5", T_ANSWER: "0.8", RERANK_MIN: "0.2" });

/** The fixture document, one chunk per entry, in ordinal order. */
const FIXTURE = [
  "The refund window for annual plans is 30 days from purchase.",
  "Shipping times apply to all orders within the continental region.",
  "Support is available by email on weekdays.",
  "BTCS3551 covers returns on annual plans.",
];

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
  heading?: string;
  contextPrefix?: string;
}

interface VersionSpec {
  chunks: ChunkSpec[];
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
    await documents.updateVersion(ctx, version.id, { embed_model: MODEL });
    const chunkIds = spec.chunks.map(() => newId());
    await chunks.insertChunks(
      ctx,
      version.id,
      spec.chunks.map((c, i) => ({
        id: chunkIds[i],
        ordinal: i,
        kind: "text",
        text: c.text,
        token_count: 10,
        heading_path: c.heading,
        context_prefix: c.contextPrefix,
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
  readonly queries: Array<{ namespace: string }> = [];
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

  async query(namespace: string): Promise<Array<{ id: string; score: number }>> {
    this.queries.push({ namespace });
    return this.ids.map((id, i) => ({ id, score: 1 - i / 1000 }));
  }

  async deleteByIds(): Promise<void> {}
}

class CountingEmbedder implements EmbeddingProvider {
  readonly model = MODEL;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(() => new Array<number>(1024).fill(0));
  }
}

/** Scores each passage with the given function and records every call. */
class ScriptedReranker implements Reranker {
  readonly model = "test-rerank";
  readonly calls: Array<{ query: string; passages: string[] }> = [];

  constructor(private readonly score: (query: string, passage: string, index: number) => number) {}

  async rerank(query: string, passages: string[]): Promise<Array<{ index: number; score: number }>> {
    this.calls.push({ query, passages });
    return passages.map((passage, index) => ({ index, score: this.score(query, passage, index) }));
  }
}

const STOP_WORDS = new Set([
  "about", "from", "have", "that", "their", "there", "this", "what", "when", "where", "which", "with", "your",
  "does", "into", "will", "than", "much", "many", "more", "over", "are", "can", "how", "who", "why", "was",
]);

/** Lowercase words of at least four letters or digits, without common question words. */
function contentWords(text: string): string[] {
  const words = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
}

/** The share of the question's content words that the passage contains. */
function shareOfWords(query: string, passage: string): number {
  const wanted = new Set(contentWords(query));
  if (wanted.size === 0) return 0;
  const have = new Set(contentWords(passage));
  let hits = 0;
  for (const word of wanted) if (have.has(word)) hits += 1;
  return hits / wanted.size;
}

const shareReranker = (): ScriptedReranker => new ScriptedReranker((q, p) => shareOfWords(q, p));

/** Seeds the fixture in a new workspace and returns the ctx, the store ids and the document. */
async function seedFixture(): Promise<{ ctx: Ctx; store: RecordingVectorStore; doc: SeededDocument }> {
  const ctx = await seedCtx();
  const sourceId = await seedSource(ctx);
  const doc = await seedDocument(ctx, sourceId, [{ chunks: FIXTURE.map((text) => ({ text })) }]);
  const store = new RecordingVectorStore();
  store.ids = doc.versions[0]!.chunkIds;
  return { ctx, store, doc };
}

function depsFor(
  store: VectorStore,
  reranker: Reranker,
  extra: { chat?: FakeChatModel } = {},
): EvidenceDeps & { chat?: FakeChatModel } {
  return { embedder: new CountingEmbedder(), vectors: store, reranker, thresholds, ...extra };
}

function okResult(result: EvidenceResult): Extract<EvidenceResult, { status: "ok" }> {
  if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
  return result;
}

describe("retrieveEvidence gate", () => {
  it("refuses unanswerable questions, and never calls the chat model", async () => {
    const { ctx, store } = await seedFixture();
    const chat = new FakeChatModel();
    const complete = vi.spyOn(chat, "complete");
    const stream = vi.spyOn(chat, "stream");
    const deps = depsFor(store, shareReranker(), { chat });

    const questions = [
      "What is the warranty period for the blue widget?",
      "What does the support team charge per hour?",
      "Who is the CEO of Acme?",
    ];
    for (const question of questions) {
      const result = okResult(await retrieveEvidence(ctx, deps, { question }));
      expect(result.decision).toBe("refuse");
    }

    expect(complete).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
  });

  it("answers a question the fixture covers, with the best chunk first", async () => {
    const { ctx, store, doc } = await seedFixture();
    const chat = new FakeChatModel();
    const complete = vi.spyOn(chat, "complete");
    const stream = vi.spyOn(chat, "stream");
    const deps = depsFor(store, shareReranker(), { chat });

    const result = okResult(await retrieveEvidence(ctx, deps, { question: "What is the refund window for annual plans?" }));

    expect(result.decision).toBe("answer");
    expect(result.sources[0]?.id).toBe(doc.versions[0]!.chunkIds[0]);
    expect(result.sources[0]?.rerankScore).toBe(1);
    expect(complete).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
  });

  it("is low for a weak top score when the rare code is in an active chunk", async () => {
    const { ctx, store } = await seedFixture();
    const result = okResult(
      await retrieveEvidence(ctx, depsFor(store, shareReranker()), { question: "What does BTCS3551 cover for shipping?" }),
    );
    expect(result.decision).toBe("low");
    expect(result.sources.length).toBeGreaterThan(0);
  });

  it("refuses a weak top score when the rare code is absent from the evidence", async () => {
    const { ctx, store } = await seedFixture();
    const result = okResult(
      await retrieveEvidence(ctx, depsFor(store, shareReranker()), { question: "What does ZX7741 cover for shipping?" }),
    );
    expect(result.decision).toBe("refuse");
    expect(result.sources.length).toBeGreaterThan(0);
  });

  it("refuses when the rare code exists only in another workspace's document", async () => {
    const { ctx, store } = await seedFixture();

    const other = await seedCtx();
    const otherSource = await seedSource(other);
    const otherDoc = await seedDocument(other, otherSource, [
      { chunks: [{ text: "ZX7741 covers shipping for the other workspace." }] },
    ]);
    store.ids = [...store.ids, otherDoc.versions[0]!.chunkIds[0]!];

    const result = okResult(
      await retrieveEvidence(ctx, depsFor(store, shareReranker()), { question: "What does ZX7741 cover for shipping?" }),
    );
    expect(result.decision).toBe("refuse");
    expect(result.sources.map((s) => s.documentId)).not.toContain(otherDoc.documentId);
  });

  it("refuses when the rare code exists only in a superseded version", async () => {
    const ctx = await seedCtx();
    const sourceId = await seedSource(ctx);
    const doc = await seedDocument(ctx, sourceId, [
      { chunks: [{ text: "Legacy ZX7741 covers shipping terms." }] },
      { chunks: [{ text: "Shipping times apply to all orders." }] },
    ]);
    const store = new RecordingVectorStore();
    store.ids = [doc.versions[0]!.chunkIds[0]!, doc.versions[1]!.chunkIds[0]!];

    const result = okResult(
      await retrieveEvidence(ctx, depsFor(store, shareReranker()), { question: "What does ZX7741 cover for shipping?" }),
    );
    expect(result.decision).toBe("refuse");
    expect(result.sources.map((s) => s.id)).toEqual([doc.versions[1]!.chunkIds[0]]);
  });

  it("refuses with no sources when the top score is below rerankMin, even with a rare-term hit", async () => {
    const { ctx, store } = await seedFixture();
    const result = okResult(
      await retrieveEvidence(ctx, depsFor(store, new ScriptedReranker(() => 0.1)), {
        question: "What does BTCS3551 cover for shipping?",
      }),
    );
    expect(result).toEqual({ status: "ok", decision: "refuse", sources: [] });
  });

  /** Three documents of eight chunks each, all candidates for one question. */
  async function seedThreeDocuments(): Promise<{ ctx: Ctx; store: RecordingVectorStore }> {
    const ctx = await seedCtx();
    const sourceId = await seedSource(ctx);
    const store = new RecordingVectorStore();
    for (let d = 0; d < 3; d += 1) {
      const doc = await seedDocument(ctx, sourceId, [
        { chunks: Array.from({ length: 8 }, (_, i) => ({ text: `Policy clause ${i} for topic ${d}.` })) },
      ]);
      store.ids.push(...doc.versions[0]!.chunkIds);
    }
    return { ctx, store };
  }

  it("keeps at most 8 sources when more than 8 reach rerankMin, and drops those below it", async () => {
    const { ctx, store } = await seedThreeDocuments();
    // Scores fall by 0.06 a step from 0.95: the first 13 reach rerankMin (0.2), the rest do not.
    const reranker = new ScriptedReranker((_q, _p, index) => 0.95 - index * 0.06);

    const result = okResult(await retrieveEvidence(ctx, depsFor(store, reranker), { question: "What is the policy clause?" }));

    expect(reranker.calls[0]!.passages.length).toBeGreaterThan(13);
    expect(result.sources).toHaveLength(8);
    for (const source of result.sources) expect(source.rerankScore).toBeGreaterThanOrEqual(thresholds.rerankMin);
    const scores = result.sources.map((s) => s.rerankScore);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    expect(result.decision).toBe("answer");
  });

  it("keeps only the candidates at or above rerankMin when there are fewer than 8", async () => {
    const { ctx, store } = await seedThreeDocuments();
    // Five candidates reach rerankMin; the rest score 0.1, below it.
    const scores = [0.9, 0.8, 0.7, 0.6, 0.5];
    const reranker = new ScriptedReranker((_q, _p, index) => scores[index] ?? 0.1);

    const result = okResult(await retrieveEvidence(ctx, depsFor(store, reranker), { question: "What is the policy clause?" }));

    expect(reranker.calls[0]!.passages.length).toBeGreaterThan(scores.length);
    expect(result.sources.map((s) => s.rerankScore)).toEqual(scores);
    expect(result.decision).toBe("answer");
  });

  it("refuses when the rare code exists only in a document outside documentIds, in the same workspace", async () => {
    const { ctx, store, doc } = await seedFixture();
    const sourceId = await seedSource(ctx);
    const outside = await seedDocument(ctx, sourceId, [
      { chunks: [{ text: "ZX7741 covers shipping for another document." }] },
    ]);
    store.ids = [...store.ids, outside.versions[0]!.chunkIds[0]!];
    const deps = depsFor(store, shareReranker());
    const question = "What does ZX7741 cover for shipping?";

    const scoped = okResult(await retrieveEvidence(ctx, deps, { question, documentIds: [doc.documentId] }));
    expect(scoped.decision).toBe("refuse");
    expect(scoped.sources.map((s) => s.documentId)).not.toContain(outside.documentId);

    // Control: without the scope the other document is in the evidence, so the scope is what blocked it.
    const unscoped = okResult(await retrieveEvidence(ctx, deps, { question }));
    expect(unscoped.decision).toBe("low");
    expect(unscoped.sources.map((s) => s.documentId)).toContain(outside.documentId);
  });

  it("sends the context prefix with the text to the reranker", async () => {
    const ctx = await seedCtx();
    const sourceId = await seedSource(ctx);
    const seeded = await seedDocument(ctx, sourceId, [
      { chunks: [{ text: "Refunds take 30 days.", contextPrefix: "Section: Refunds" }] },
    ]);
    const store = new RecordingVectorStore();
    store.ids = seeded.versions[0]!.chunkIds;

    const reranker = new ScriptedReranker(() => 0.9);
    await retrieveEvidence(ctx, depsFor(store, reranker), { question: "How long do refunds take?" });

    expect(reranker.calls[0]!.passages).toEqual(["Section: Refunds\n\nRefunds take 30 days."]);
  });

  it("does not call the reranker for an empty scope", async () => {
    const ctx = await seedCtx();
    const reranker = new ScriptedReranker(() => 1);
    const store = new RecordingVectorStore();

    expect(await retrieveEvidence(ctx, depsFor(store, reranker), { question: "anything at all" })).toEqual({
      status: "empty_scope",
    });
    expect(reranker.calls).toHaveLength(0);
  });

  /** Runs retrieveEvidence and returns the parsed retrieval.gate entry and every console.log line of the run. */
  async function gateLog(
    ctx: Ctx,
    store: VectorStore,
    question: string,
  ): Promise<{ gate: Record<string, unknown> | undefined; lines: string[] }> {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    let lines: string[];
    try {
      await retrieveEvidence(ctx, depsFor(store, shareReranker()), { question });
      // Read before restoring: mockRestore clears the recorded calls.
      lines = spy.mock.calls.map((call) => String(call[0]));
    } finally {
      spy.mockRestore();
    }
    const gate = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.event === "retrieval.gate");
    return { gate, lines };
  }

  it("logs retrieval.gate with refused 0 for a low answer, and neither the question nor chunk text", async () => {
    const { ctx, store } = await seedFixture();
    const question = "What does BTCS3551 cover for shipping?";
    const { gate, lines } = await gateLog(ctx, store, question);

    expect(gate).toBeDefined();
    expect(gate).toMatchObject({ event: "retrieval.gate", workspaceHash: workspaceHash(ctx.workspaceId), count: 2 });
    expect(gate).not.toHaveProperty("workspaceId");
    expect(typeof gate?.topScore).toBe("number");
    expect(gate?.refused).toBe(0);

    const everything = lines.join("\n");
    expect(everything).not.toContain(question);
    expect(everything).not.toContain("BTCS3551");
    for (const text of FIXTURE) expect(everything).not.toContain(text);
  });

  it("logs retrieval.gate with refused 1 and a numeric topScore for a refusal, and no question or chunk text", async () => {
    const { ctx, store } = await seedFixture();
    const question = "What does ZX7741 cover for shipping?";
    const { gate, lines } = await gateLog(ctx, store, question);

    expect(gate).toMatchObject({ event: "retrieval.gate", workspaceHash: workspaceHash(ctx.workspaceId) });
    expect(gate?.refused).toBe(1);
    expect(typeof gate?.topScore).toBe("number");
    expect(gate?.topScore).toBeCloseTo(1 / 3);

    const everything = lines.join("\n");
    expect(everything).not.toContain(question);
    expect(everything).not.toContain("ZX7741");
    for (const text of FIXTURE) expect(everything).not.toContain(text);
  });
});
