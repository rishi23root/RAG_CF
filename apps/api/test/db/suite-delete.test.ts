import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ConversationDetailResponseSchema,
  DeleteDocumentResponseSchema,
  DeletionReceiptSchema,
  REDACTED_ANSWER,
} from "@docchat/shared";
import { parseGateThresholds } from "@docchat/rag";
import { FakeChatModel, FakeReranker } from "@docchat/providers/fakes";
import { setIngestDepsForTests } from "../../src/lib/ingest-deps";
import { setInsightModelsForTests } from "../../src/services/insights";
import {
  chunkRowsOf,
  closeAll,
  fakeDeps,
  newUser,
  rows,
  TestEmbedder,
  uploadTracked,
  type Tracked,
  type User,
} from "./ingest-helpers";
import { api, CandidateStore, LexicalReranker, RecordingChat, startChatApp } from "./suite-helpers";

// Deleting a document removes everything it left behind, verifies it and redacts the chat that cited it (SRS 3.8,
// FR-70..73, and 7.6). The real routes and the DELETE Workflow run; the vector store, the embedder and the models
// are fakes. The question is answered from the fee document, then the document is deleted, then the question is asked
// again. Sleeps are disabled for the delete Workflow only, as delete.test.ts does.

const CHAT_PORT = 8097;
const QUESTION = "What is the service fee?";
const FEE_V1 = "The service fee is 42 euros per month.";
const FEE_V2 = "The service fee is 55 euros per month.";
const LIGHTHOUSE = "The lighthouse on the headland was repainted in spring.";
const MINIMAL_INSIGHTS = JSON.stringify({
  summary: "The fee terms are short. They give the monthly amount.",
  outline: [],
  keyFacts: [],
  questions: [],
});
const TEN_MINUTES_MS = 10 * 60 * 1000;

const store = new CandidateStore();
const embedder = new TestEmbedder();
const chatEmbedder = new TestEmbedder();
const reranker = new LexicalReranker();
const chatModel = new RecordingChat();
const chat = startChatApp(CHAT_PORT, {
  embedder: chatEmbedder,
  reranker,
  chat: chatModel,
  vectors: store,
});

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

async function countRows(sql: string, bind: string): Promise<number> {
  const [row] = await rows<{ n: number }>(sql, bind);
  return row?.n ?? 0;
}

/** Uploads (or replaces) and waits until the version's ingest Workflow has completed. */
async function ingested(
  user: User,
  text: string,
  filename: string,
  replaceId?: string,
): Promise<Tracked> {
  const up = await uploadTracked(user, bytesOf(text), filename, replaceId ? { replaceId } : {});
  await up.instance.waitForStatus("complete");
  return up;
}

beforeAll(() => {
  setIngestDepsForTests(fakeDeps(embedder, store));
  setInsightModelsForTests(() => ({
    chat: new FakeChatModel(MINIMAL_INSIGHTS),
    reranker: new FakeReranker(),
    thresholds: parseGateThresholds({ T_REFUSE: "0.20", T_ANSWER: "0.45", RERANK_MIN: "0.10" }),
  }));
});

afterAll(() => {
  setIngestDepsForTests(null);
  setInsightModelsForTests(null);
});

describe("delete removes everything and redacts the chat (SRS 7.6)", { timeout: 180_000 }, () => {
  it("removes R2 objects, vectors, chunks, FTS rows, insights and versions, verifies, and redacts the answer", async () => {
    const deleteSession = await introspectWorkflow(env.DELETE_WF);
    try {
      const user = await newUser();
      const conversationId = await chat.newConversation(user);

      // The fee document: version 1, then version 2 replaces it. The lighthouse document keeps the workspace non-empty.
      const fee1 = await ingested(user, FEE_V1, "fee.txt");
      const v1ChunkIds = (await chunkRowsOf(fee1.versionId)).map((c) => c.id);
      const fee = await ingested(user, FEE_V2, "fee.txt", fee1.documentId);
      expect(fee.documentId).toBe(fee1.documentId);
      await ingested(user, LIGHTHOUSE, "lighthouse.txt");

      // The question is answered from the fee document, which creates the cited message.
      const before = await chat.ask(user, conversationId, QUESTION);
      expect(before.status).toBe("answered");
      expect(before.content).toContain("55 euros");
      expect(before.citations.some((c) => c.documentId === fee.documentId)).toBe(true);

      // What the document holds before the delete: chunk ids, vector ids and R2 keys under its prefix.
      const v2ChunkIds = (await chunkRowsOf(fee.versionId)).map((c) => c.id);
      const vectorIds = store.idsOf(fee.versionId);
      const prefix = `ws/${user.workspaceId}/doc/${fee.documentId}/`;
      const r2Keys = (await env.FILES.list({ prefix })).objects.map((o) => o.key);
      expect(v2ChunkIds.length).toBeGreaterThan(0);
      expect(vectorIds.length).toBeGreaterThan(0);
      expect(r2Keys.length).toBeGreaterThan(0);

      // DELETE through the route; the Workflow runs without its sleeps.
      await deleteSession.modifyAll(async (m) => {
        await m.disableSleeps();
      });
      const res = await api(user, "DELETE", `/documents/${fee.documentId}`);
      expect(res.status).toBe(202);
      const { receiptId } = DeleteDocumentResponseSchema.parse(await res.json());
      const instance = (await deleteSession.get()).at(-1);
      if (!instance) throw new Error("no delete instance");
      await instance.waitForStatus("complete");

      // The receipt is verified, within ten minutes of its start, and counts the redacted answer once.
      const receipt = DeletionReceiptSchema.parse(
        await (await api(user, "GET", `/receipts/${receiptId}`)).json(),
      );
      expect(receipt.status).toBe("verified");
      expect(receipt.verifiedAt).not.toBeNull();
      const verifiedAt = receipt.verifiedAt ?? Number.NaN;
      expect(verifiedAt).toBeGreaterThanOrEqual(receipt.startedAt);
      expect(verifiedAt - receipt.startedAt).toBeLessThanOrEqual(TEN_MINUTES_MS);
      expect(receipt.counts?.messagesRedacted).toBe(1);

      // Storage: no R2 object, no chunk, insight, version or document row, and no FTS match for the term.
      expect((await env.FILES.list({ prefix })).objects).toEqual([]);
      expect(
        await countRows("SELECT COUNT(*) AS n FROM chunks WHERE document_id = ?", fee.documentId),
      ).toBe(0);
      expect(
        await countRows("SELECT COUNT(*) AS n FROM insights WHERE document_id = ?", fee.documentId),
      ).toBe(0);
      expect(
        await countRows(
          "SELECT COUNT(*) AS n FROM document_versions WHERE document_id = ?",
          fee.documentId,
        ),
      ).toBe(0);
      expect(
        await countRows("SELECT COUNT(*) AS n FROM documents WHERE id = ?", fee.documentId),
      ).toBe(0);
      const fts = await rows<{ n: number }>(
        "SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'euros'",
      );
      expect(fts[0]?.n).toBe(0);

      // Vectors: no chunk id of either version is still stored, and the version's ids are gone.
      const formerIds = [...v1ChunkIds, ...v2ChunkIds];
      expect(await store.getByIds(formerIds)).toEqual([]);
      expect(store.idsOf(fee.versionId)).toEqual([]);
      expect(store.idsOf(fee1.versionId)).toEqual([]);

      // Chat: the cited answer is redacted with no citations.
      const detail = ConversationDetailResponseSchema.parse(
        await (await api(user, "GET", `/conversations/${conversationId}`)).json(),
      );
      const assistant = detail.messages.filter((m) => m.role === "assistant");
      expect(assistant).toHaveLength(1);
      expect(assistant[0]).toMatchObject({
        content: REDACTED_ANSWER,
        status: "redacted",
        citations: [],
      });

      // The same question now refuses: nothing it could match is left, and no passage or prompt carries the old fee.
      const passagesBefore = reranker.passages.length;
      const promptsBefore = chatModel.prompts.length;
      const again = await chat.ask(user, conversationId, QUESTION);
      expect(again.status).toBe("refused");
      expect(again.content).not.toContain("55");
      expect(again.citations.some((c) => c.documentId === fee.documentId)).toBe(false);
      expect(reranker.passages.slice(passagesBefore).some((p) => p.includes("55 euros"))).toBe(
        false,
      );
      expect(chatModel.prompts.slice(promptsBefore).some((p) => p.includes("55 euros"))).toBe(
        false,
      );
    } finally {
      await deleteSession.dispose();
      await closeAll();
    }
  });
});
