import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseGateThresholds } from "@docchat/rag";
import { FakeChatModel, FakeReranker } from "@docchat/providers/fakes";
import { setIngestDepsForTests } from "../../src/lib/ingest-deps";
import { setInsightModelsForTests } from "../../src/services/insights";
import {
  activeVersionOf,
  chunkRowsOf,
  closeAll,
  fakeDeps,
  newUser,
  rows,
  TestEmbedder,
  uploadTracked,
  versionState,
  waitUntil,
} from "./ingest-helpers";
import { CandidateStore, GatedEmbedder, LexicalReranker, RecordingChat, startChatApp } from "./suite-helpers";

// Replacing a document swaps versions atomically for answers (SRS 7.5, CLAUDE.md rule 2 and 3). The index offers
// both versions' chunks (ignoreVersions), so only the D1 gate decides what an answer may use. Sleeps are not disabled:
// the visibility wait and the activation run for real.

const CHAT_PORT = 8096;
const QUESTION = "How long is the notice period?";
const MINIMAL_INSIGHTS = JSON.stringify({
  summary: "The notice terms are short. They give the period.",
  outline: [],
  keyFacts: [],
  questions: [],
});

const store = new CandidateStore();
store.ignoreVersions = true;
// Ingest holds its embedding on request. The question is embedded by its own embedder, so a held ingest cannot block it.
const embedder = new GatedEmbedder();
const chatEmbedder = new TestEmbedder();
const reranker = new LexicalReranker();
const chatModel = new RecordingChat();
const chat = startChatApp(CHAT_PORT, { embedder: chatEmbedder, reranker, chat: chatModel, vectors: store });

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** The distinct version numbers a streamed answer cites. */
function versionsOf(asked: { citations: Array<{ versionNo: number }> }): number[] {
  return [...new Set(asked.citations.map((c) => c.versionNo))];
}

beforeAll(() => {
  setIngestDepsForTests(fakeDeps(embedder, store));
  setInsightModelsForTests(() => ({
    chat: new FakeChatModel(MINIMAL_INSIGHTS),
    reranker: new FakeReranker(),
    thresholds: parseGateThresholds({ T_REFUSE: "0.20", T_ANSWER: "0.45", RERANK_MIN: "0.10" }),
  }));
});

afterEach(async () => {
  embedder.release();
  store.visible = true;
  await closeAll();
});

afterAll(() => {
  setIngestDepsForTests(null);
  setInsightModelsForTests(null);
});

describe("answers during and after a replacement", { timeout: 180_000 }, () => {
  it("answers from the old version until the new one is active, then only from the new one", async () => {
    const user = await newUser();
    const conversationId = await chat.newConversation(user);

    const v1 = await uploadTracked(user, bytesOf("Notice period: 30 days."), "policy.txt");
    await v1.instance.waitForStatus("complete");
    const v1ChunkIds = (await chunkRowsOf(v1.versionId)).map((c) => c.id);
    const v1Key = (await versionState(v1.versionId)).r2_key;
    if (!v1Key) throw new Error("version 1 has no R2 object before the swap");

    const first = await chat.ask(user, conversationId, QUESTION);
    expect(first.content).toContain("30 days");
    expect(versionsOf(first)).toEqual([1]);

    // Version 2 is held in its embedding step: the active version is still version 1.
    embedder.hold();
    const waitingBefore = embedder.waiting;
    const v2 = await uploadTracked(user, bytesOf("Notice period: 60 days."), "policy.txt", {
      replaceId: v1.documentId,
    });
    await waitUntil(async () => embedder.waiting > waitingBefore, "version 2 to reach the embed step");

    const during = await chat.ask(user, conversationId, QUESTION);
    expect(during.content).toContain("30 days");
    expect(versionsOf(during)).toEqual([1]);

    // Version 2's vectors are stored, but the store hides them from reads while its visibility check runs.
    store.visible = false;
    const checksBefore = store.getByIdsCalls;
    embedder.release();
    await waitUntil(
      async () =>
        (await chunkRowsOf(v2.versionId)).length > 0 &&
        store.idsOf(v2.versionId).length > 0 &&
        store.getByIdsCalls > checksBefore,
      "version 2 stored, and one visibility check run while hidden",
    );
    expect(await activeVersionOf(v1.documentId)).toBe(v1.versionId);

    const hidden = await chat.ask(user, conversationId, QUESTION);
    expect(hidden.content).toContain("30 days");
    expect(versionsOf(hidden)).toEqual([1]);
    // Not vacuous: the index did offer version 2's chunks, and the D1 gate is what kept them out of the answer.
    const v2Ids = new Set(store.idsOf(v2.versionId));
    expect(store.queries.at(-1)?.returnedIds.some((id) => v2Ids.has(id))).toBe(true);

    store.visible = true;
    await v2.instance.waitForStatus("complete");
    expect(await activeVersionOf(v1.documentId)).toBe(v2.versionId);

    // Version 1 is gone: its chunk rows, its vectors and its R2 object.
    expect(await rows("SELECT id FROM chunks WHERE version_id = ?", v1.versionId)).toEqual([]);
    expect(store.idsOf(v1.versionId)).toEqual([]);
    expect(await store.getByIds(v1ChunkIds)).toEqual([]);
    expect(await env.FILES.head(v1Key)).toBeNull();

    for (let i = 0; i < 5; i += 1) {
      const after = await chat.ask(user, conversationId, QUESTION);
      expect(after.content).toContain("60 days");
      expect(versionsOf(after)).toEqual([2]);
    }
  });
});
