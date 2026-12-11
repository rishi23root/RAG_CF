import { env, exports } from "cloudflare:workers";
import { createExecutionContext, introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { httpServerHandler } from "cloudflare:node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeleteDocumentResponseSchema } from "@docchat/shared";
import { workspaceHash } from "../../src/lib/log";
import type { ChatModel, ChatRequest, EmbeddingProvider, Reranker } from "@docchat/providers";
import { FakeMarkdownConverter, FakeOcrProvider } from "@docchat/providers/fakes";
import { createApp } from "../../src/app";
import type { ChatDeps } from "../../src/routes/chat";
import type { VectorStore } from "../../src/lib/vectors";
import { setIngestDepsForTests } from "../../src/lib/ingest-deps";
import { newId } from "../../src/lib/ids";
import { setImportFetchForTests } from "../../src/lib/ssrf";
import {
  activeVersionOf,
  closeAll,
  FakeVectorStore,
  newUser,
  rows,
  TestEmbedder,
  uploadTracked,
  waitUntil,
  type User,
} from "./ingest-helpers";

// Sentinel test (T-25): every flow that touches content runs once, then no log argument may contain a sentinel.
// The HTTP calls go through the Worker entry (sign-up, upload, delete) and through an app built with fake chat
// providers (chat), the same split chat.test.ts uses. The log calls are captured, not stubbed: the fakes stay real.

const BASE = "http://localhost:8787";
const CHAT_PORT = 8093;
const LEVELS = ["log", "info", "warn", "error", "debug"] as const;

// ---- chat app with fake providers -------------------------------------------------

class CountingEmbedder implements EmbeddingProvider {
  readonly model = "test-embed";

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(() => new Array<number>(1024).fill(0));
  }
}

class FixedReranker implements Reranker {
  readonly model = "test-rerank";

  async rerank(_query: string, passages: string[]): Promise<Array<{ index: number; score: number }>> {
    return passages.map((_, index) => ({ index, score: 0.9 - index * 0.001 }));
  }
}

class FixedChat implements ChatModel {
  constructor(
    readonly model: string,
    private readonly reply: string,
  ) {}

  async complete(_request: ChatRequest): Promise<string> {
    return this.reply;
  }

  async *stream(_request: ChatRequest): AsyncGenerator<string> {
    for (let i = 0; i < this.reply.length; i += 8) yield this.reply.slice(i, i + 8);
  }
}

/** Answers from the chunks the ingest run stored: every vector the fake store holds is a candidate. */
function chatVectors(store: FakeVectorStore): VectorStore {
  return {
    upsert: (namespace, vectors) => store.upsert(namespace, vectors),
    getByIds: (ids) => store.getByIds(ids),
    countVersion: (namespace, versionId) => store.countVersion(namespace, versionId),
    deleteByIds: (ids) => store.deleteByIds(ids),
    query: async () => [...store.vectors.keys()].map((id) => ({ id, score: 0.9 })),
  };
}

let vectors: FakeVectorStore;
let embedder: TestEmbedder;
let chatReply = "";

const chatApp = createApp({
  appDeps: (): ChatDeps => ({
    providers: {
      embedder: new CountingEmbedder(),
      reranker: new FixedReranker(),
      chat: new FixedChat("test-chat", chatReply),
      fallbackChat: new FixedChat("test-fallback", chatReply),
      ocr: new FakeOcrProvider(""),
      converter: new FakeMarkdownConverter(""),
    },
    vectors: chatVectors(vectors),
    local: false,
  }),
});
chatApp.listen(CHAT_PORT);
const chatHandler = httpServerHandler({ port: CHAT_PORT });

async function chatCall(user: User, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { "CF-Connecting-IP": user.ip, Origin: BASE, Cookie: user.cookie };
  let payload: string | undefined;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(new TextEncoder().encode(payload).byteLength);
  }
  if (!chatHandler.fetch) throw new Error("node:http bridge has no fetch handler");
  return chatHandler.fetch(new Request(BASE + path, { method, headers, body: payload }), env, createExecutionContext());
}

/** Test converter: strips tags and keeps the text. The Workers AI converter does not run in tests. */
class HtmlTestConverter {
  async toMarkdown(bytes: Uint8Array, _mimeType: string): Promise<string> {
    return new TextDecoder().decode(bytes).replace(/<[^>]+>/g, "\n").replace(/\n+/g, "\n");
  }
}

// ---- fake outbound fetch for the URL import ----------------------------------------

const pages = new Map<string, string>();

async function fakeFetch(input: RequestInfo | URL): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  const html = pages.get(url);
  if (html === undefined) return new Response("Not found", { status: 404 });
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// ---- log capture ------------------------------------------------------------------

let captured: unknown[][] = [];
let spies: Array<{ mockRestore(): void }> = [];

function captureLogs(): void {
  captured = [];
  spies = LEVELS.map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      captured.push(args);
    }),
  );
}

function allLogText(): string {
  return captured
    .map((args) => args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "))
    .join("\n");
}

// ---- deletion ----------------------------------------------------------------------

let deleteSession: WorkflowIntrospector | null = null;

beforeEach(async () => {
  vectors = new FakeVectorStore();
  embedder = new TestEmbedder();
  pages.clear();
  // The same fakes as the ingest and sources tests: the HTML converter stands in for the AI-backed one.
  setIngestDepsForTests(() => ({
    parse: { ocr: new FakeOcrProvider(), converter: new HtmlTestConverter() },
    embedder,
    vectors,
  }));
  setImportFetchForTests(fakeFetch);
  captureLogs();
});

afterEach(async () => {
  await closeAll();
  if (deleteSession) await deleteSession.dispose();
  deleteSession = null;
  setIngestDepsForTests(null);
  setImportFetchForTests(null);
  for (const spy of spies) spy.mockRestore();
});

function entry(user: User, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { Origin: BASE, "CF-Connecting-IP": user.ip, Cookie: user.cookie };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return exports.default.fetch(
    new Request(BASE + "/api" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
}

describe("no content reaches the logs (T-25)", { timeout: 120_000 }, () => {
  it("logs no sentinel across upload, ingest, chat, URL import and delete, and logs the request lines", async () => {
    const run = newId();
    const textSentinel = `SENTINEL_TEXT_${run}`;
    const nameSentinel = `SENTINEL_NAME_${run}`;
    const urlSentinel = `SENTINEL_URL_${run}`;
    const pageSentinel = `SENTINEL_PAGE_${run}`;
    const questionSentinel = `SENTINEL_Q_${run}`;
    const answerSentinel = `SENTINEL_A_${run}`;
    const sentinels = [textSentinel, nameSentinel, urlSentinel, pageSentinel, questionSentinel, answerSentinel];

    const user = await newUser();

    // Upload and ingest: the text and the filename carry sentinels.
    const body = new TextEncoder().encode(`${textSentinel} The refund window for annual plans is 30 days. ${answerSentinel}`);
    const up = await uploadTracked(user, body, `${nameSentinel}.txt`);
    await up.instance.waitForStatus("complete");
    expect(await activeVersionOf(up.documentId)).toBe(up.versionId);

    // Chat: the fake answer carries the answer sentinel and cites the stored chunk.
    chatReply = `The refund window for annual plans is 30 days. ${answerSentinel} [1]`;
    const created = await chatCall(user, "POST", "/api/conversations", {});
    expect(created.status).toBe(201);
    const { id: conversationId } = (await created.json()) as { id: string };
    const answer = await chatCall(user, "POST", `/api/chat/${conversationId}/messages`, {
      question: `${questionSentinel} How long is the refund window for annual plans?`,
    });
    expect(answer.status).toBe(200);
    // Tokens arrive as separate SSE events, so the sentinel is checked on the joined text.
    const streamed = [...(await answer.text()).matchAll(/"text":"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`) as string).join("");
    expect(streamed).toContain(answerSentinel);

    // URL import: the address and the page text carry sentinels.
    const url = `https://docs.example.com/${urlSentinel}`;
    pages.set(url, `<!doctype html><html><body><main><p>${pageSentinel} The monthly fee is 42 units.</p></main></body></html>`);
    const imported = await entry(user, "POST", "/sources", { type: "url", url });
    expect(imported.status).toBe(202);
    // An imported document keeps its URL in external_id; wait until it is active.
    let importedId = "";
    await waitUntil(async () => {
      const [row] = await rows<{ id: string }>("SELECT id FROM documents WHERE workspace_id = ? AND external_id = ?", user.workspaceId, url);
      importedId = row?.id ?? "";
      return importedId !== "" && (await activeVersionOf(importedId)) !== null;
    }, "imported document to become active");

    // Delete the uploaded document and run its deletion to verified.
    deleteSession = await introspectWorkflow(env.DELETE_WF);
    await deleteSession.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    const deleted = await entry(user, "DELETE", `/documents/${up.documentId}`);
    expect(deleted.status).toBe(202);
    const { receiptId } = DeleteDocumentResponseSchema.parse(await deleted.json());
    await waitUntil(async () => {
      const status = await (await env.DELETE_WF.get(receiptId)).status();
      return status.status === "complete" || status.status === "errored";
    }, "deletion to finish");

    // Capture works: the request lines were written. Then no argument may carry a sentinel.
    expect(captured.some((args) => String(args[0]).includes('"event":"http.request"'))).toBe(true);
    // One line per request, with the route pattern and the 8-character workspace hash, never the raw id.
    const requestLines = captured
      .map((args) => String(args[0]))
      .filter((line) => line.includes('"event":"http.request"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const upload = requestLines.find((line) => line.route === "/api/documents" && line.method === "POST");
    expect(upload).toMatchObject({ httpStatus: 202, workspaceHash: expect.stringMatching(/^[0-9a-f]{8}$/) });
    expect(upload?.workspaceHash).not.toBe(user.workspaceId);
    expect(upload?.requestId).toEqual(expect.any(String));
    expect(JSON.stringify(requestLines)).not.toContain(user.workspaceId);
    const text = allLogText();
    // No captured line of any kind carries the raw workspace id: the hash stands in for it.
    expect(text).not.toContain(user.workspaceId);
    expect(text).toContain(workspaceHash(user.workspaceId));
    for (const sentinel of sentinels) expect(text, `log holds ${sentinel}`).not.toContain(sentinel);
  });
});

describe("request ids (T-25)", () => {
  it("answers an error body whose requestId equals the X-Request-Id header", async () => {
    const res = await exports.default.fetch(
      new Request(BASE + "/api/documents", { headers: { Origin: BASE, "CF-Connecting-IP": "10.9.9.9" } }),
    );
    expect(res.status).toBe(401);
    const header = res.headers.get("X-Request-Id");
    expect(header).toBeTruthy();
    const body = (await res.json()) as { error: { requestId: string } };
    expect(body.error.requestId).toBe(header);
  });
});
