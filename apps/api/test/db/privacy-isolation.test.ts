import { env, exports } from "cloudflare:workers";
import { createExecutionContext, introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { httpServerHandler } from "cloudflare:node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CreateSourceResponseSchema, DeleteDocumentResponseSchema } from "@docchat/shared";
import type { ChatModel, ChatRequest, EmbeddingProvider, Reranker } from "@docchat/providers";
import { FakeMarkdownConverter, FakeOcrProvider } from "@docchat/providers/fakes";
import { createApp } from "../../src/app";
import type { ChatDeps } from "../../src/routes/chat";
import { setIngestDepsForTests } from "../../src/lib/ingest-deps";
import { setImportFetchForTests } from "../../src/lib/ssrf";
import {
  activeVersionOf,
  chunkRowsOf,
  closeAll,
  FakeVectorStore,
  makeTextPdf,
  newUser,
  rows,
  TestEmbedder,
  uploadTracked,
  waitUntil,
  type User,
} from "./ingest-helpers";

// Cross-workspace isolation (NFR-05, CLAUDE.md rule 1): user B calls every id route with user A's ids and must get
// 404. Nothing of A's changes, and A can still read its own resources. Only the chat route needs the fake-provider
// app (the same split chat.test.ts uses); every other route goes through the Worker entry.

const BASE = "http://localhost:8787";
const CHAT_PORT = 8095;

// ---- chat app with fake providers (only used to reach the chat route) ---------------

class SilentEmbedder implements EmbeddingProvider {
  readonly model = "test-embed";

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(() => new Array<number>(1024).fill(0));
  }
}

class SilentReranker implements Reranker {
  readonly model = "test-rerank";

  async rerank(_query: string, passages: string[]): Promise<Array<{ index: number; score: number }>> {
    return passages.map((_, index) => ({ index, score: 0.9 }));
  }
}

class SilentChat implements ChatModel {
  constructor(readonly model: string) {}

  async complete(_request: ChatRequest): Promise<string> {
    return "";
  }

  async *stream(_request: ChatRequest): AsyncGenerator<string> {
    yield "";
  }
}

const chatApp = createApp({
  appDeps: (): ChatDeps => ({
    providers: {
      embedder: new SilentEmbedder(),
      reranker: new SilentReranker(),
      chat: new SilentChat("test-chat"),
      fallbackChat: new SilentChat("test-fallback"),
      ocr: new FakeOcrProvider(""),
      converter: new FakeMarkdownConverter(""),
    },
    vectors: new FakeVectorStore(),
    local: false,
  }),
});
chatApp.listen(CHAT_PORT);
const chatHandler = httpServerHandler({ port: CHAT_PORT });

async function chatCall(user: User, path: string, body: unknown): Promise<Response> {
  const payload = JSON.stringify(body);
  const headers: Record<string, string> = {
    "CF-Connecting-IP": user.ip,
    Origin: BASE,
    Cookie: user.cookie,
    "Content-Type": "application/json",
    "Content-Length": String(new TextEncoder().encode(payload).byteLength),
  };
  if (!chatHandler.fetch) throw new Error("node:http bridge has no fetch handler");
  return chatHandler.fetch(new Request(BASE + path, { method: "POST", headers, body: payload }), env, createExecutionContext());
}

// ---- HTTP helpers through the Worker entry ----------------------------------------------

function api(user: User, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { Origin: BASE, "CF-Connecting-IP": user.ip, Cookie: user.cookie };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return exports.default.fetch(
    new Request(BASE + "/api" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
}

// ---- fakes for ingest, the URL import and the deletion workflow -------------------------

class HtmlTestConverter {
  async toMarkdown(bytes: Uint8Array, _mimeType: string): Promise<string> {
    return new TextDecoder().decode(bytes).replace(/<[^>]+>/g, "\n").replace(/\n+/g, "\n");
  }
}

const PAGE_URL = "https://docs.example.com/isolation-guide";
const PAGE_HTML = "<!doctype html><html><body><main><p>The monthly fee is 42 units.</p></main></body></html>";

async function fakeFetch(input: RequestInfo | URL): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== PAGE_URL) return new Response("Not found", { status: 404 });
  return new Response(PAGE_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

let deleteSession: WorkflowIntrospector | null = null;
// One store and one embedder for the whole file: ingest must see its own upserts, and the fakes are set before
// beforeAll runs, because the ingest workflows that beforeAll starts read them.
const vectors = new FakeVectorStore();
const embedder = new TestEmbedder();

afterEach(async () => {
  await closeAll();
});

afterAll(async () => {
  if (deleteSession) await deleteSession.dispose();
  deleteSession = null;
  setIngestDepsForTests(null);
  setImportFetchForTests(null);
});

// ---- owner A's resources, created once ----------------------------------------------------

interface Resources {
  documentId: string;
  chunkId: string;
  conversationId: string;
  sourceId: string;
  receiptId: string;
  /** A's second document: deleted to create the receipt, so it is gone from the list afterwards. */
  deletedDocumentId: string;
}

let owner: User;
let intruder: User;
let r: Resources;

beforeAll(async () => {
  setIngestDepsForTests(() => ({
    parse: { ocr: new FakeOcrProvider(), converter: new HtmlTestConverter() },
    embedder,
    vectors,
  }));
  setImportFetchForTests(fakeFetch);

  owner = await newUser();
  intruder = await newUser();

  // A text document, ingested to ready so a chunk id exists.
  const doc = await uploadTracked(owner, makeTextPdf(["The annual plan refund window is 30 days."]), "policy.pdf");
  await doc.instance.waitForStatus("complete");
  expect(await activeVersionOf(doc.documentId)).toBe(doc.versionId);
  const [chunk] = await chunkRowsOf(doc.versionId);
  if (!chunk) throw new Error("the ingested document has no chunk");

  // A second document, ingested, then deleted: its deletion receipt is A's receipt.
  deleteSession = await introspectWorkflow(env.DELETE_WF);
  await deleteSession.modifyAll(async (m) => {
    await m.disableSleeps();
  });
  const second = await uploadTracked(owner, makeTextPdf(["A second, unrelated document."]), "second.pdf");
  await second.instance.waitForStatus("complete");
  const deleted = await api(owner, "DELETE", `/documents/${second.documentId}`);
  expect(deleted.status).toBe(202);
  const { receiptId } = DeleteDocumentResponseSchema.parse(await deleted.json());

  // A conversation, through the real route.
  const created = await api(owner, "POST", "/conversations", {});
  expect(created.status).toBe(201);
  const { id: conversationId } = (await created.json()) as { id: string };

  // A URL source, through the real route. The fake page is served by the import fetch.
  const source = await api(owner, "POST", "/sources", { type: "url", url: PAGE_URL });
  expect(source.status).toBe(202);
  const { sourceId } = CreateSourceResponseSchema.parse(await source.json());
  await waitUntil(async () => (await rows("SELECT id FROM sources WHERE id = ?", sourceId)).length === 1, "source row");

  r = {
    documentId: doc.documentId,
    chunkId: chunk.id,
    conversationId,
    sourceId,
    receiptId,
    deletedDocumentId: second.documentId,
  };
}, 120_000);

// ---- the id routes, each called by B with A's ids ----------------------------------------

interface IdRoute {
  name: string;
  call: (user: User) => Promise<Response>;
}

const ID_ROUTES: IdRoute[] = [
  { name: "GET /documents/:id", call: (u) => api(u, "GET", `/documents/${r.documentId}`) },
  { name: "GET /documents/:id/chunks/:chunkId", call: (u) => api(u, "GET", `/documents/${r.documentId}/chunks/${r.chunkId}`) },
  { name: "GET /documents/:id/file", call: (u) => api(u, "GET", `/documents/${r.documentId}/file`) },
  { name: "POST /documents/:id/reindex", call: (u) => api(u, "POST", `/documents/${r.documentId}/reindex`) },
  { name: "DELETE /documents/:id", call: (u) => api(u, "DELETE", `/documents/${r.documentId}`) },
  { name: "GET /conversations/:id", call: (u) => api(u, "GET", `/conversations/${r.conversationId}`) },
  {
    name: "PATCH /conversations/:id",
    call: (u) => api(u, "PATCH", `/conversations/${r.conversationId}`, { title: "Taken over" }),
  },
  { name: "DELETE /conversations/:id", call: (u) => api(u, "DELETE", `/conversations/${r.conversationId}`) },
  {
    name: "POST /chat/:conversationId/messages",
    call: (u) => chatCall(u, `/api/chat/${r.conversationId}/messages`, { question: "What is the refund window?" }),
  },
  { name: "POST /sources/:id/sync", call: (u) => api(u, "POST", `/sources/${r.sourceId}/sync`) },
  { name: "PATCH /sources/:id", call: (u) => api(u, "PATCH", `/sources/${r.sourceId}`, { name: "Taken over" }) },
  { name: "DELETE /sources/:id", call: (u) => api(u, "DELETE", `/sources/${r.sourceId}`) },
  { name: "GET /receipts/:id", call: (u) => api(u, "GET", `/receipts/${r.receiptId}`) },
];

describe("cross-workspace id routes answer 404 (CLAUDE.md rule 1)", { timeout: 120_000 }, () => {
  it.each(ID_ROUTES)("$name gives 404 to another workspace", async ({ call }) => {
    const res = await call(intruder);
    expect(res.status).toBe(404);
  });

  it("bulk delete does not delete another workspace's document", async () => {
    const res = await api(intruder, "POST", "/documents/bulk-delete", { ids: [r.documentId] });
    expect(res.status).toBe(404);
    const [row] = await rows<{ state: string }>("SELECT state FROM documents WHERE id = ?", r.documentId);
    expect(row?.state).toBe("active");
    expect(await activeVersionOf(r.documentId)).not.toBeNull();
  });

  it("leaves the owner's data intact: every resource is still readable by A", async () => {
    expect((await api(owner, "GET", `/documents/${r.documentId}`)).status).toBe(200);
    expect((await api(owner, "GET", `/documents/${r.documentId}/chunks/${r.chunkId}`)).status).toBe(200);
    expect((await api(owner, "GET", `/documents/${r.documentId}/file`)).status).toBe(200);
    expect((await api(owner, "GET", `/conversations/${r.conversationId}`)).status).toBe(200);
    expect((await api(owner, "GET", `/receipts/${r.receiptId}`)).status).toBe(200);
    const sources = (await (await api(owner, "GET", "/sources")).json()) as { items: Array<{ id: string }> };
    expect(sources.items.map((s) => s.id)).toContain(r.sourceId);
    const [row] = await rows<{ title: string }>("SELECT title FROM conversations WHERE id = ?", r.conversationId);
    expect(row).toBeDefined();
    expect(row?.title).not.toBe("Taken over");
    const [src] = await rows<{ name: string }>("SELECT name FROM sources WHERE id = ?", r.sourceId);
    expect(src?.name).not.toBe("Taken over");
  });
});
