import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseDocument } from "@docchat/rag/parse";
import { parseGateThresholds } from "@docchat/rag";
import { FakeChatModel, FakeMarkdownConverter, FakeOcrProvider, FakeReranker } from "@docchat/providers/fakes";
import { visibilityDelaysMs } from "../../src/lib/backoff";
import { LOG_FIELDS } from "../../src/lib/log";
import { setIngestDepsForTests, type IngestDeps } from "../../src/lib/ingest-deps";
import { setInsightModelsForTests } from "../../src/services/insights";
import { activateVersion } from "../../src/db/repos/versions";
import { versionPrefix } from "../../src/services/storage";
import {
  discardVersion,
  purgeSuperseded,
  storeChunkRows,
  type StoredChunk,
} from "../../src/workflows/ingest";
import type { Ctx } from "../../src/db/types";
import {
  FakeVectorStore,
  TestEmbedder,
  activeVersionOf,
  chunkRowsOf,
  closeAll,
  failAfterFirstCall,
  fakeDeps,
  ingestLines,
  makeTextPdf,
  newUser,
  rows,
  uploadTracked,
  versionState,
  waitUntil,
  type User,
} from "./ingest-helpers";

const PAGES = [
  "Harbor lanterns guard the northern quay.",
  "Second page describes lighthouses along the coast.",
  "Third page lists tide tables for the spring.",
];

let vectors: FakeVectorStore;
let embedder: TestEmbedder;
let spy: ReturnType<typeof spyOnLog>;

function spyOnLog() {
  return vi.spyOn(console, "log").mockImplementation(() => {});
}

const logs = () => ingestLines(spy.mock.calls);

/** A well-formed insight reply with no facts or questions: the version ends ready. */
const MINIMAL_INSIGHTS = JSON.stringify({
  summary: "The guide covers harbors. It lists lighthouses. It gives tide tables.",
  outline: [],
  keyFacts: [],
  questions: [],
});

beforeEach(() => {
  vectors = new FakeVectorStore();
  embedder = new TestEmbedder();
  spy = spyOnLog();
  setIngestDepsForTests(fakeDeps(embedder, vectors));
  setInsightModelsForTests(() => ({
    chat: new FakeChatModel(MINIMAL_INSIGHTS),
    reranker: new FakeReranker(),
    thresholds: parseGateThresholds({ T_REFUSE: "0.20", T_ANSWER: "0.45", RERANK_MIN: "0.10" }),
  }));
});

afterEach(async () => {
  await closeAll();
  setIngestDepsForTests(null);
  setInsightModelsForTests(null);
  spy.mockRestore();
});

/** The chunk rows of a version, rebuilt as the workflow's StoredChunk shape. */
async function storedChunksOf(versionId: string): Promise<StoredChunk[]> {
  return (await chunkRowsOf(versionId)).map((c) => ({
    id: c.id,
    ordinal: c.ordinal,
    kind: c.kind,
    text: c.text,
    headingPath: c.heading_path ?? "",
    pageStart: c.page_start ?? 0,
    pageEnd: c.page_end ?? 0,
    contextPrefix: c.context_prefix ?? "",
    tokenCount: c.token_count,
  }));
}

function ctxOf(user: User): Ctx {
  return { userId: "", workspaceId: user.workspaceId };
}

async function filesUnder(prefix: string): Promise<string[]> {
  return (await env.FILES.list({ prefix })).objects.map((o) => o.key);
}

/**
 * Uploads a replacement whose document is deleted while its visibility check waits, so the run
 * loses activation and discards itself. Returns both versions once the run has finished.
 */
async function discardedReplacement(user: User) {
  const v1 = await uploadTracked(user, makeTextPdf(PAGES), "a.pdf");
  await v1.instance.waitForStatus("complete");

  vectors.visible = false;
  const checksBefore = vectors.getByIdsCalls;
  const v2 = await uploadTracked(user, makeTextPdf(["Second version about kestrels."]), "a.pdf", {
    replaceId: v1.documentId,
  });
  await waitUntil(async () => vectors.getByIdsCalls > checksBefore, "v2 visibility check");
  await env.DB.prepare("UPDATE documents SET state = 'deleting' WHERE id = ?").bind(v1.documentId).run();
  vectors.visible = true;
  await v2.instance.waitForStatus("complete");
  return { v1, v2 };
}

describe("makeTextPdf", () => {
  it("builds a PDF whose every page parses back to its text", async () => {
    const parsed = await parseDocument(makeTextPdf(PAGES), "application/pdf", {
      ocr: new FakeOcrProvider(),
      converter: new FakeMarkdownConverter(""),
    });
    expect(parsed.totalPages).toBe(3);
    const text = parsed.pages.map((p) => p.markdown).join("\n");
    expect(text).toContain("lanterns");
    expect(text).toContain("lighthouses");
    expect(text).toContain("tide tables");
  });
});

describe("IngestVersionWorkflow", { timeout: 60_000 }, () => {
  it("runs every stage in order, ends ready, and leaves rows, FTS, vectors and an insight", async () => {
    const user = await newUser();
    const up = await uploadTracked(user, makeTextPdf(PAGES), "guide.pdf");
    await up.instance.waitForStatus("complete");

    const statusLines = logs().filter((l) => l.event === "ingest.status" && l.versionId === up.versionId);
    const statuses = [...new Set(statusLines.map((l) => l.status))];
    expect(statuses).toEqual(["queued", "parsing", "chunking", "embedding", "indexing", "activating", "ready"]);
    const progress = statusLines.map((l) => Number(l.progress));
    for (let i = 1; i < progress.length; i += 1) expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]!);

    expect(await activeVersionOf(up.documentId)).toBe(up.versionId);
    const version = await versionState(up.versionId);
    expect(version).toMatchObject({ status: "ready", progress: 100, page_count: 3 });

    const chunks = await chunkRowsOf(up.versionId);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.map((c) => c.id)).toEqual(chunks.map((c) => `${up.versionId}-${c.ordinal}`));
    expect(version.chunk_count).toBe(chunks.length);

    const fts = await rows<{ n: number }>(
      "SELECT count(*) AS n FROM chunks_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE version_id = ?) AND chunks_fts MATCH ?",
      up.versionId,
      "lighthouses",
    );
    expect(fts[0]?.n).toBeGreaterThan(0);

    expect(vectors.idsOf(up.versionId).sort()).toEqual(chunks.map((c) => c.id).sort());
    for (const c of chunks) expect(vectors.vectors.get(c.id)?.namespace).toBe(user.workspaceId);

    expect(await filesUnder(versionPrefix(ctxOf(user), up.documentId, up.versionId) + "tmp/")).toEqual([]);
    expect(await rows<{ status: string }>("SELECT status FROM insights WHERE version_id = ?", up.versionId)).toEqual([
      { status: "ready" },
    ]);
  });

  it("sends metadata with exactly four keys and no chunk text", async () => {
    const user = await newUser();
    const up = await uploadTracked(user, makeTextPdf(PAGES), "guide.pdf");
    await up.instance.waitForStatus("complete");

    const chunks = await chunkRowsOf(up.versionId);
    expect(vectors.upserted).toHaveLength(chunks.length);
    for (const meta of vectors.upserted) {
      expect(Object.keys(meta).sort()).toEqual(["document_id", "kind", "page_start", "version_id"]);
      for (const value of Object.values(meta)) {
        for (const c of chunks) {
          const text = String(value);
          expect(text === c.text || text.includes(c.text)).toBe(false);
        }
      }
    }
  });

  it("keeps the active version until the new one is ready, then purges the old one", async () => {
    const user = await newUser();
    const v1 = await uploadTracked(user, makeTextPdf(["Version one talks about zephyrquartz."]), "a.pdf");
    await v1.instance.waitForStatus("complete");
    const v1Before = await versionState(v1.versionId);
    expect(v1Before.r2_key).not.toBeNull();
    const v1Key = v1Before.r2_key!;
    expect(await chunkRowsOf(v1.versionId)).not.toHaveLength(0);

    // Hide the vectors so v2 waits in its visibility check, durably, before activation.
    vectors.visible = false;
    const checksBefore = vectors.getByIdsCalls;
    const v2 = await uploadTracked(user, makeTextPdf(["Version two talks about glaciers."]), "a.pdf", {
      replaceId: v1.documentId,
    });
    await waitUntil(async () => vectors.getByIdsCalls > checksBefore, "v2 visibility check");

    expect(await activeVersionOf(v1.documentId)).toBe(v1.versionId);
    expect((await versionState(v1.versionId)).status).toBe("ready");
    expect((await versionState(v2.versionId)).status).toBe("indexing");

    vectors.visible = true;
    await v2.instance.waitForStatus("complete");

    expect(await activeVersionOf(v1.documentId)).toBe(v2.versionId);
    expect((await versionState(v2.versionId)).status).toBe("ready");
    const v1After = await versionState(v1.versionId);
    expect(v1After.status).toBe("superseded");
    expect(v1After.r2_key).toBeNull();
    expect(await chunkRowsOf(v1.versionId)).toEqual([]);
    expect(
      await rows<{ n: number }>("SELECT count(*) AS n FROM chunks_fts WHERE chunks_fts MATCH ?", "zephyrquartz"),
    ).toEqual([{ n: 0 }]);
    expect(vectors.idsOf(v1.versionId)).toEqual([]);
    expect(await rows("SELECT version_id FROM insights WHERE version_id = ?", v1.versionId)).toEqual([]);
    expect(await env.FILES.head(v1Key)).toBeNull();
    expect(await filesUnder(versionPrefix(ctxOf(user), v1.documentId, v1.versionId))).toEqual([]);
  });

  it("fails the new version with EMBED_ERROR and leaves the active one untouched", async () => {
    const user = await newUser();
    const v1 = await uploadTracked(user, makeTextPdf(PAGES), "a.pdf");
    await v1.instance.waitForStatus("complete");

    embedder.failWith = new Error("embedding service is down");
    const v2 = await uploadTracked(user, makeTextPdf(["Replacement text that cannot embed."]), "a.pdf", {
      replaceId: v1.documentId,
      noRetryDelays: true,
    });
    await v2.instance.waitForStatus("complete");

    expect(await versionState(v2.versionId)).toMatchObject({ status: "failed", error_code: "EMBED_ERROR" });
    expect(await activeVersionOf(v1.documentId)).toBe(v1.versionId);
    expect((await versionState(v1.versionId)).status).toBe("ready");
    expect(await chunkRowsOf(v2.versionId)).toEqual([]);
    expect(vectors.idsOf(v2.versionId)).toEqual([]);
  });

  it("fails with INDEX_TIMEOUT after the visibility schedule when vectors never appear", async () => {
    vectors.visible = false;
    const user = await newUser();
    const up = await uploadTracked(user, makeTextPdf(PAGES), "a.pdf", { noSleeps: true, noRetryDelays: true });
    await up.instance.waitForStatus("complete");

    expect(await versionState(up.versionId)).toMatchObject({ status: "failed", error_code: "INDEX_TIMEOUT" });
    expect(await activeVersionOf(up.documentId)).toBeNull();
    // The vectors were written before the check failed, so the cleanup must remove them.
    expect(vectors.upsertCalls).toBeGreaterThan(0);
    expect(vectors.idsOf(up.versionId)).toEqual([]);
    expect(await chunkRowsOf(up.versionId)).toEqual([]);
    expect(await filesUnder(versionPrefix(ctxOf(user), up.documentId, up.versionId) + "tmp/")).toEqual([]);

    const delays = visibilityDelaysMs();
    expect(delays.reduce((sum, d) => sum + d, 0)).toBeLessThanOrEqual(10 * 60 * 1000);
    for (let i = 0; i <= delays.length; i += 1) {
      expect(await up.instance.waitForStepResult({ name: `check-visible-${i}` })).toEqual({ visible: false });
    }
    // One getByIds per visibility check: the first check, then one after each delay.
    expect(vectors.getByIdsCalls).toBe(delays.length + 1);
  });

  it("retries an upsert that failed once and still ends with one row and one vector per chunk", async () => {
    vectors.upsertFailuresLeft = 1;
    const user = await newUser();
    const up = await uploadTracked(user, makeTextPdf(PAGES), "a.pdf", { noRetryDelays: true });
    await up.instance.waitForStatus("complete");

    expect((await versionState(up.versionId)).status).toBe("ready");
    const chunks = await chunkRowsOf(up.versionId);
    const n = chunks.length;
    expect(n).toBeGreaterThan(0);
    expect(vectors.upsertCalls).toBeGreaterThanOrEqual(2);
    expect(new Set(vectors.idsOf(up.versionId)).size).toBe(n);
    const fts = await rows<{ n: number }>(
      "SELECT count(*) AS n FROM chunks_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE version_id = ?)",
      up.versionId,
    );
    expect(fts[0]?.n).toBe(n);

    // Running the insert body again replaces the rows rather than adding to them.
    const stored = await storedChunksOf(up.versionId);
    await storeChunkRows(ctxOf(user), up.versionId, stored);
    await storeChunkRows(ctxOf(user), up.versionId, stored);
    expect(await chunkRowsOf(up.versionId)).toHaveLength(n);
  });

  it("discards a version whose document was deleted before activation", async () => {
    const user = await newUser();
    const { v1, v2 } = await discardedReplacement(user);

    const after = await versionState(v2.versionId);
    expect(after).toMatchObject({ status: "superseded", r2_key: null });
    expect(await activeVersionOf(v1.documentId)).toBe(v1.versionId);
    expect(vectors.idsOf(v2.versionId)).toEqual([]);
    expect(await chunkRowsOf(v2.versionId)).toEqual([]);
    // The original and the tmp files go with the discard, not only the rows.
    expect(await filesUnder(versionPrefix(ctxOf(user), v1.documentId, v2.versionId))).toEqual([]);
  });

  it("parses a 60-page PDF in three bounded steps and cleans up its temporary files", async () => {
    const user = await newUser();
    const pages = Array.from({ length: 60 }, (_, i) => `Page ${i + 1} mentions the orchard number ${i + 1}.`);
    const up = await uploadTracked(user, makeTextPdf(pages), "long.pdf");
    await up.instance.waitForStatus("complete");

    for (const name of ["parse-1", "parse-2", "parse-3"]) {
      const result = await up.instance.waitForStepResult({ name });
      expect(JSON.stringify(result).length).toBeLessThan(1024 * 1024);
      expect((result as { pagesDone: number }).pagesDone).toBeLessThanOrEqual(25);
    }
    expect(await versionState(up.versionId)).toMatchObject({ status: "ready", page_count: 60 });
    expect(await filesUnder(versionPrefix(ctxOf(user), up.documentId, up.versionId) + "tmp/")).toEqual([]);
  });

  it("logs only allow-listed fields, never document text, filenames or titles", async () => {
    const user = await newUser();
    const phrase = "lantern-mosaic-kelp";
    const name = "secret-ledger-2026.pdf";
    const ok = await uploadTracked(user, makeTextPdf([`Notes about ${phrase}.`]), name);
    await ok.instance.waitForStatus("complete");

    embedder.failWith = new Error("embedding service is down");
    const bad = await uploadTracked(user, makeTextPdf([`Other notes about ${phrase}.`]), "other-ledger.pdf", {
      noRetryDelays: true,
    });
    await bad.instance.waitForStatus("complete");

    const lines = logs();
    const events = new Set(lines.map((l) => l.event));
    expect(events.has("ingest.ready")).toBe(true);
    expect(events.has("ingest.failed")).toBe(true);
    const allowed = new Set<string>([...LOG_FIELDS, "event"]);
    for (const line of lines) {
      for (const key of Object.keys(line)) expect(allowed.has(key)).toBe(true);
    }
    const raw = spy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(raw).not.toContain(phrase);
    expect(raw).not.toContain("secret-ledger");
    expect(raw).not.toContain("Notes about");
    expect(raw).not.toContain("other-ledger");
  });

  it("keeps the filename and the title out of every step result", async () => {
    const user = await newUser();
    const up = await uploadTracked(user, makeTextPdf(PAGES), "ledger-quarry-2026.pdf");
    await up.instance.waitForStatus("complete");

    const names = [
      "load",
      "parse-1",
      "chunk",
      "embed-0",
      "insert-chunks",
      "upsert-0",
      "visibility-sample",
      "check-visible-0",
      "mark-activating",
      "activate",
      "cleanup-tmp",
      "purge-old",
      "insights",
    ];
    for (const name of names) {
      const text = JSON.stringify(await up.instance.waitForStepResult({ name }));
      expect(text, name).not.toContain("ledger");
    }
  });

  it("reaches ready when every external call fails once after doing its work", async () => {
    const user = await newUser();
    const base = fakeDeps(embedder, vectors)();
    const deps: IngestDeps = {
      parse: base.parse,
      embedder: {
        model: embedder.model,
        embed: failAfterFirstCall((texts: string[]) => embedder.embed(texts), "embed response lost"),
      },
      vectors: {
        upsert: failAfterFirstCall(vectors.upsert.bind(vectors), "upsert response lost"),
        getByIds: failAfterFirstCall(vectors.getByIds.bind(vectors), "getByIds response lost"),
        countVersion: failAfterFirstCall(vectors.countVersion.bind(vectors), "countVersion response lost"),
        query: async () => [],
        deleteByIds: vectors.deleteByIds.bind(vectors),
      },
    };
    setIngestDepsForTests(() => deps);
    const up = await uploadTracked(user, makeTextPdf(PAGES), "a.pdf", { noRetryDelays: true });
    await up.instance.waitForStatus("complete");

    // Each wrapped call ran twice: once with its work done and its response lost, then again.
    expect(embedder.calls).toBeGreaterThanOrEqual(2);
    expect(vectors.getByIdsCalls).toBeGreaterThanOrEqual(2);
    expect(vectors.upsertCalls).toBeGreaterThanOrEqual(2);

    expect(await activeVersionOf(up.documentId)).toBe(up.versionId);
    expect(await versionState(up.versionId)).toMatchObject({ status: "ready", progress: 100 });
    const chunks = await chunkRowsOf(up.versionId);
    const n = chunks.length;
    expect(n).toBeGreaterThan(0);
    expect((await versionState(up.versionId)).chunk_count).toBe(n);
    const fts = await rows<{ n: number }>(
      "SELECT count(*) AS n FROM chunks_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE version_id = ?)",
      up.versionId,
    );
    expect(fts[0]?.n).toBe(n);

    const expectedIds = Array.from({ length: n }, (_, i) => `${up.versionId}-${i}`);
    // The re-upsert reused the same ids: the store holds n vectors, and every id is one of the n.
    expect(vectors.vectors.size).toBe(n);
    expect([...vectors.vectors.keys()].sort()).toEqual([...expectedIds].sort());
    expect(new Set(vectors.upsertedIds)).toEqual(new Set(expectedIds));
    expect(vectors.upsertedIds.length).toBeGreaterThan(n);
    for (const value of vectors.vectors.values()) expect(value.namespace).toBe(user.workspaceId);

    expect(await filesUnder(versionPrefix(ctxOf(user), up.documentId, up.versionId) + "tmp/")).toEqual([]);
  });

  it("re-running activation on an active version changes no statuses and no active pointer", async () => {
    const user = await newUser();
    const v1 = await uploadTracked(user, makeTextPdf(PAGES), "a.pdf");
    await v1.instance.waitForStatus("complete");
    const v2 = await uploadTracked(user, makeTextPdf(["Second version about kestrels."]), "a.pdf", {
      replaceId: v1.documentId,
    });
    await v2.instance.waitForStatus("complete");

    expect(await activateVersion(ctxOf(user), v1.documentId, v2.versionId)).toBe(true);
    expect(await activeVersionOf(v1.documentId)).toBe(v2.versionId);
    expect((await versionState(v2.versionId)).status).toBe("ready");
    expect((await versionState(v1.versionId)).status).toBe("superseded");
  });

  it("re-running the purge after a swap deletes nothing and leaves the new version intact", async () => {
    const user = await newUser();
    const v1 = await uploadTracked(user, makeTextPdf(PAGES), "a.pdf");
    await v1.instance.waitForStatus("complete");
    const v2 = await uploadTracked(user, makeTextPdf(["Second version about kestrels."]), "a.pdf", {
      replaceId: v1.documentId,
    });
    await v2.instance.waitForStatus("complete");

    const chunksBefore = await chunkRowsOf(v2.versionId);
    const vectorIdsBefore = vectors.idsOf(v2.versionId).sort();
    const originalKey = (await versionState(v2.versionId)).r2_key;
    expect(chunksBefore.length).toBeGreaterThan(0);
    expect(originalKey).not.toBeNull();

    const deps = fakeDeps(embedder, vectors)();
    expect(await purgeSuperseded(ctxOf(user), deps, v1.documentId, v2.versionId)).toBe(0);

    expect(await chunkRowsOf(v2.versionId)).toEqual(chunksBefore);
    expect(vectors.idsOf(v2.versionId).sort()).toEqual(vectorIdsBefore);
    expect(await env.FILES.head(originalKey!)).not.toBeNull();
    expect(await activeVersionOf(v1.documentId)).toBe(v2.versionId);
  });

  it("re-running the discard of a stale version is a no-op", async () => {
    const user = await newUser();
    const { v1, v2 } = await discardedReplacement(user);
    const ctx = ctxOf(user);
    const chunkCount = (await versionState(v2.versionId)).chunk_count ?? 0;
    expect(chunkCount).toBeGreaterThan(0);
    const supersededAt = await rows("SELECT superseded_at FROM document_versions WHERE id = ?", v2.versionId);
    const deps = fakeDeps(embedder, vectors)();

    await discardVersion(ctx, deps, v1.documentId, v2.versionId, chunkCount);
    await discardVersion(ctx, deps, v1.documentId, v2.versionId, chunkCount);

    expect(await versionState(v2.versionId)).toMatchObject({ status: "superseded", r2_key: null });
    expect(await chunkRowsOf(v2.versionId)).toEqual([]);
    expect(vectors.idsOf(v2.versionId)).toEqual([]);
    expect(await filesUnder(versionPrefix(ctx, v1.documentId, v2.versionId))).toEqual([]);
    expect(await rows("SELECT superseded_at FROM document_versions WHERE id = ?", v2.versionId)).toEqual(supersededAt);
    expect(await activeVersionOf(v1.documentId)).toBe(v1.versionId);
  });

  it("keeps an activated version serving when its activate step fails on every attempt", async () => {
    const user = await newUser();
    const v1 = await uploadTracked(user, makeTextPdf(PAGES), "a.pdf");
    await v1.instance.waitForStatus("complete");

    vectors.visible = false;
    const checksBefore = vectors.getByIdsCalls;
    const v2 = await uploadTracked(user, makeTextPdf(["Replacement that activates before its step fails."]), "a.pdf", {
      replaceId: v1.documentId,
      noRetryDelays: true,
    });
    await waitUntil(async () => vectors.getByIdsCalls > checksBefore, "v2 visibility check");
    // The activate step now throws on every attempt without running its body. The batch it
    // would have run is committed here instead, as if the response to it was lost.
    await v2.instance.modify(async (m) => {
      await m.mockStepError({ name: "activate" }, new Error("activate unavailable"));
    });
    expect(await activateVersion(ctxOf(user), v1.documentId, v2.versionId)).toBe(true);
    vectors.visible = true;
    await v2.instance.waitForStatus("complete");

    expect(await activeVersionOf(v1.documentId)).toBe(v2.versionId);
    expect(await versionState(v2.versionId)).toMatchObject({ status: "ready", progress: 100, error_code: null });
    const chunks = await chunkRowsOf(v2.versionId);
    expect(chunks.length).toBeGreaterThan(0);
    expect(vectors.idsOf(v2.versionId).sort()).toEqual(chunks.map((c) => c.id).sort());
    expect(await versionState(v1.versionId)).toMatchObject({ status: "superseded", r2_key: null });
    expect(await chunkRowsOf(v1.versionId)).toEqual([]);
  });
});
