import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@docchat/shared";
import { createSseParser } from "@docchat/shared";
import type { ChatModel, ChatRequest, EmbeddingProvider, Reranker } from "@docchat/providers";
import { FakeMarkdownConverter, FakeOcrProvider } from "@docchat/providers/fakes";
import { httpServerHandler } from "cloudflare:node";
import { createApp } from "../../src/app";
import type { ChatDeps } from "../../src/routes/chat";
import type { VectorStore } from "../../src/lib/vectors";
import { newId } from "../../src/lib/ids";
import type { Ctx } from "../../src/db/types";
import * as sources from "../../src/db/repos/sources";
import * as documents from "../../src/db/repos/documents";
import * as chunks from "../../src/db/repos/chunks";
import { activateVersion } from "../../src/db/repos/versions";

// Each test signs up its own user: the chat limit is per user, and the local limiter is shared across tests.
// The gate thresholds come from the committed wrangler vars (T_REFUSE 0.20, T_ANSWER 0.45, RERANK_MIN 0.10).

const BASE = "http://localhost:8787";
const MODEL = "test-embed";

const QUESTION = "How long is the refund window for annual plans?";
const ANSWER_SENTENCE = "The refund window for annual plans is 30 days from purchase.";
const GATE_TEXT = "I couldn't find this in your documents.";
const UNVERIFIED_TEXT = "I found related passages but couldn't verify an answer.";

// The first chunk is long, so the snippet cut (300 characters) is exercised.
const FIXTURE = [
  `${ANSWER_SENTENCE} ${"Filler words describe the policy in more detail. ".repeat(12)}`,
  "Shipping times apply to all orders within the continental region.",
  "Support is available by email on weekdays.",
  "BTCS3551 covers returns on annual plans.",
];

// ---- HTTP client -------------------------------------------------------------

// toFetchHandler always listens on the port the test entry already uses, so this file serves its own app on another port.
const CHAT_TEST_PORT = 8091;
const chatApp = createApp({ appDeps: () => currentDeps() });
chatApp.listen(CHAT_TEST_PORT);
const handler = httpServerHandler({ port: CHAT_TEST_PORT });

let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `10.3.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;
}

interface Client {
  call(method: string, path: string, opts?: { body?: unknown; cookie?: string; raw?: string }): Promise<Response>;
}

function client(): Client {
  const ip = nextIp();
  return {
    async call(method, path, opts = {}) {
      const headers: Record<string, string> = { "CF-Connecting-IP": ip, Origin: BASE };
      let body: string | undefined;
      if (opts.raw !== undefined) {
        body = opts.raw;
        headers["Content-Type"] = "application/json";
      } else if (opts.body !== undefined) {
        body = JSON.stringify(opts.body);
        headers["Content-Type"] = "application/json";
      }
      // Without Content-Length the bridge gives Express no body to parse (the entry path adds it).
      if (body !== undefined) headers["Content-Length"] = String(new TextEncoder().encode(body).byteLength);
      if (opts.cookie) headers.Cookie = opts.cookie;
      if (!handler.fetch) throw new Error("node:http bridge has no fetch handler");
      return handler.fetch(new Request(BASE + path, { method, headers, body }), env, createExecutionContext());
    },
  };
}

function cookiePairs(res: Response): string[] {
  return res.headers.getSetCookie().map((c) => c.split(";")[0] ?? "");
}

async function passCookie(c: Client): Promise<string> {
  const res = await c.call("POST", "/api/auth-ext/turnstile", { body: { token: "t" } });
  if (res.status !== 200) throw new Error(`turnstile ${res.status} ${await res.clone().text()}`);
  const pass = cookiePairs(res).find((p) => p.startsWith("docchat_turnstile="));
  if (!pass) throw new Error("no pass cookie");
  return pass;
}

let emailCounter = 0;

// ---- Accounts and seeding ------------------------------------------------------

interface Account {
  client: Client;
  cookie: string;
  ctx: Ctx;
  documentId: string;
  chunkIds: string[];
  conversationId: string;
}

function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`seed failed: ${what}`);
  return value;
}

/** Signs up a user, puts one active document with the fixture chunks in their workspace, and opens a conversation. */
async function account(): Promise<Account> {
  const c = client();
  emailCounter += 1;
  const email = `chat${emailCounter}-${Date.now()}@example.test`;
  const pass = await passCookie(c);
  const signUp = await c.call("POST", "/api/auth/sign-up/email", {
    body: { email, password: "correct-horse-1", name: "Chat" },
    cookie: pass,
  });
  expect(signUp.status).toBe(200);
  const session = cookiePairs(signUp).find((p) => p.includes("session_token"));
  if (!session) throw new Error("no session cookie");
  // The workspace is created on the first signed-in request.
  await c.call("GET", "/api/conversations", { cookie: session });
  const row = await env.DB.prepare(
    'SELECT u.id AS userId, w.id AS workspaceId FROM "user" u JOIN workspaces w ON w.owner_user_id = u.id WHERE u.email = ?',
  )
    .bind(email)
    .first<Ctx>();
  const ctx = must(row, "identity");

  const source = await sources.createSource(ctx, { type: "upload", name: "Source" });
  const doc = must(
    await documents.createDocument(ctx, { source_id: source.id, title: "Refund policy", mime: "text/plain" }),
    "document",
  );
  const version = must(
    await documents.createVersion(ctx, {
      document_id: doc.id,
      version_no: 1,
      filename: "policy.txt",
      r2_key: `r2/${newId()}`,
      sha256: "abc",
      size_bytes: 10,
      status: "ready",
    }),
    "version",
  );
  await documents.updateVersion(ctx, version.id, { embed_model: MODEL });
  const chunkIds = FIXTURE.map(() => newId());
  await chunks.insertChunks(
    ctx,
    version.id,
    FIXTURE.map((text, i) => ({ id: chunkIds[i], ordinal: i, kind: "text", text, token_count: 10 })),
  );
  await documents.updateDocument(ctx, doc.id, { latest_version_no: 1 });
  if (!(await activateVersion(ctx, doc.id, version.id))) throw new Error("seed failed: activate");

  const conversation = await c.call("POST", "/api/conversations", { body: {}, cookie: session });
  expect(conversation.status).toBe(201);
  const created = (await conversation.json()) as { id: string };
  return { client: c, cookie: session, ctx, documentId: doc.id, chunkIds, conversationId: created.id };
}

// ---- Fakes ---------------------------------------------------------------------

class CountingEmbedder implements EmbeddingProvider {
  readonly model = MODEL;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(() => new Array<number>(1024).fill(0));
  }
}

/** Returns the same candidate ids for every query, best first. */
class FixedVectors implements VectorStore {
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

  async query(): Promise<Array<{ id: string; score: number }>> {
    return this.ids.map((id, i) => ({ id, score: 1 - i / 1000 }));
  }

  async deleteByIds(): Promise<void> {}
}

/** Gives every passage the same score, so the rerank order is the candidate order. */
class FixedReranker implements Reranker {
  readonly model = "test-rerank";

  constructor(private readonly score: number) {}

  async rerank(_query: string, passages: string[]): Promise<Array<{ index: number; score: number }>> {
    return passages.map((_, index) => ({ index, score: this.score - index * 0.001 }));
  }
}

type Step = string | "stall" | "throw";

/** A chat model whose reply for each call comes from a script. It records the requests it receives. */
class ScriptedChat implements ChatModel {
  readonly streamRequests: ChatRequest[] = [];
  readonly completeRequests: ChatRequest[] = [];

  constructor(
    readonly model: string,
    private readonly script: (call: number, request: ChatRequest) => Step,
  ) {}

  async complete(request: ChatRequest): Promise<string> {
    this.completeRequests.push(request);
    const step = this.script(this.completeRequests.length, request);
    if (step === "throw") throw new Error("upstream failed");
    if (step === "stall") return new Promise<never>(() => {});
    return step;
  }

  async *stream(request: ChatRequest): AsyncGenerator<string> {
    this.streamRequests.push(request);
    const step = this.script(this.streamRequests.length, request);
    if (step === "throw") throw new Error("upstream failed");
    if (step === "stall") await new Promise<never>(() => {});
    const text = step === "stall" || step === "throw" ? "" : step;
    for (let i = 0; i < text.length; i += 4) yield text.slice(i, i + 4);
  }
}

const alwaysSay = (text: string) => (): Step => text;

interface Scene {
  chat: ScriptedChat;
  fallback: ScriptedChat;
  reranker: FixedReranker;
  vectors: FixedVectors;
  timing?: { firstTokenMs?: number; rewriteMs?: number };
}

let scene: Scene;

function currentDeps(): ChatDeps {
  return {
    providers: {
      embedder: new CountingEmbedder(),
      reranker: scene.reranker,
      chat: scene.chat,
      fallbackChat: scene.fallback,
      ocr: new FakeOcrProvider(""),
      converter: new FakeMarkdownConverter(""),
    },
    vectors: scene.vectors,
    local: false,
    timing: scene.timing,
  };
}

/** Sets the fakes for one test. The default answers from the first chunk and scores every passage high. */
function useScene(acc: Account, overrides: Partial<Omit<Scene, "vectors">> = {}): void {
  const vectors = new FixedVectors();
  vectors.ids = acc.chunkIds;
  scene = {
    chat: new ScriptedChat("test-chat", alwaysSay(ANSWER_SENTENCE + " [1]")),
    fallback: new ScriptedChat("test-fallback", alwaysSay("refund window annual plans")),
    reranker: new FixedReranker(0.9),
    vectors,
    ...overrides,
  };
}

afterEach(() => vi.restoreAllMocks());

// ---- Helpers ---------------------------------------------------------------------

async function ask(acc: Account, question: string, conversationId = acc.conversationId): Promise<Response> {
  return acc.client.call("POST", `/api/chat/${conversationId}/messages`, {
    body: { question },
    cookie: acc.cookie,
  });
}

interface Stream {
  status: number;
  events: ChatEvent[];
  raw: string;
  elapsedMs: number;
}

/** Reads an answer stream to the end and parses every event. `raw` lets a test count events the parser dropped. */
async function readStream(acc: Account, question: string): Promise<Stream> {
  const started = Date.now();
  const res = await ask(acc, question);
  const raw = await res.text();
  const events: ChatEvent[] = [];
  createSseParser((event) => events.push(event))(raw);
  return { status: res.status, events, raw, elapsedMs: Date.now() - started };
}

function namesOf(events: ChatEvent[]): string[] {
  return events.map((e) => e.event);
}

function tokensOf(events: ChatEvent[]): string {
  return events.map((e) => (e.event === "token" ? e.data.text : "")).join("");
}

async function messagesOf(acc: Account) {
  const res = await acc.client.call("GET", `/api/conversations/${acc.conversationId}`, { cookie: acc.cookie });
  expect(res.status).toBe(200);
  return ((await res.json()) as { messages: Array<{ id: string; role: string; content: string; status: string; citations: unknown[] }> }).messages;
}

function lastVerdict(events: ChatEvent[]) {
  const verdicts = events.filter((e) => e.event === "verdict");
  const verdict = verdicts[verdicts.length - 1];
  if (!verdict || verdict.event !== "verdict") throw new Error("no verdict");
  return verdict.data;
}

// ---- Cases -------------------------------------------------------------------------

describe("POST /api/chat/:id/messages, answered", () => {
  it("streams the events in order and saves the answer with its citations", async () => {
    const acc = await account();
    useScene(acc);
    const stream = await readStream(acc, QUESTION);

    expect(stream.status).toBe(200);
    // Every raw event block parsed, so the client would have accepted each one.
    expect(stream.events.length).toBe(stream.raw.split("\n\n").filter((b) => b.length > 0).length);
    const names = namesOf(stream.events);
    const stageIndex = (stage: string) => stream.events.findIndex((e) => e.event === "status" && e.data.stage === stage);
    expect(stream.events[0]).toEqual({ event: "status", data: { stage: "retrieving" } });
    expect(stageIndex("retrieving")).toBeLessThan(stageIndex("reranking"));
    expect(stageIndex("reranking")).toBeLessThan(stageIndex("answering"));
    const firstToken = names.indexOf("token");
    expect(stageIndex("answering")).toBeLessThan(firstToken);
    expect(names.filter((n) => n === "token").length).toBeGreaterThan(1);
    expect(names.slice(-3)).toEqual(["citations", "verdict", "done"]);

    const verdict = lastVerdict(stream.events);
    expect(verdict).toEqual({ status: "answered" });
    expect(tokensOf(stream.events)).toBe(ANSWER_SENTENCE + " [1]");

    const citationEvent = stream.events.find((e) => e.event === "citations");
    if (!citationEvent || citationEvent.event !== "citations") throw new Error("no citations");
    const [citation] = citationEvent.data.citations;
    expect(citationEvent.data.citations).toHaveLength(1);
    expect(citation).toEqual({
      n: 1,
      documentId: acc.documentId,
      versionId: expect.any(String),
      versionNo: 1,
      title: "Refund policy",
      pageStart: null,
      pageEnd: null,
      chunkId: acc.chunkIds[0],
      kind: "text",
      snippet: expect.any(String),
      source: "text",
    });
    expect(citation?.snippet.length).toBeLessThanOrEqual(300);
    expect(citation?.snippet.startsWith("The refund window")).toBe(true);

    const done = stream.events[stream.events.length - 1];
    if (!done || done.event !== "done") throw new Error("no done");
    const messages = await messagesOf(acc);
    const assistant = messages.find((m) => m.role === "assistant");
    expect(done.data.messageId).toBe(assistant?.id);
    expect(assistant).toMatchObject({ status: "answered", content: ANSWER_SENTENCE + " [1]", citations: citationEvent.data.citations });

    const row = await env.DB.prepare("SELECT cited_document_ids FROM messages WHERE id = ?")
      .bind(done.data.messageId)
      .first<{ cited_document_ids: string }>();
    expect(JSON.parse(row?.cited_document_ids ?? "null")).toEqual([acc.documentId]);
  });
});

describe("POST /api/chat/:id/messages, long snippets", () => {
  it("a snippet full of emoji stays within the schema's own count, and the answer goes through", async () => {
    const acc = await account();
    useScene(acc);
    const active = await env.DB.prepare("SELECT active_version_id AS versionId FROM documents WHERE id = ?")
      .bind(acc.documentId)
      .first<{ versionId: string }>();
    // 401 code points, 801 UTF-16 units. The snippet keeps the first 300 code points: the leading character and 299 emoji.
    const chunkId = newId();
    await chunks.insertChunks(acc.ctx, must(active, "active version").versionId, [
      {
        id: chunkId,
        ordinal: 10,
        kind: "text",
        text: `x${"😀".repeat(400)} ${ANSWER_SENTENCE}`,
        token_count: 10,
      },
    ]);
    scene.vectors.ids = [chunkId];

    const stream = await readStream(acc, QUESTION);

    expect(stream.status).toBe(200);
    expect(namesOf(stream.events)).not.toContain("error");
    // Every raw event block parsed, so the client would have accepted the citations event.
    expect(stream.events.length).toBe(stream.raw.split("\n\n").filter((b) => b.length > 0).length);
    const citationEvent = stream.events.find((e) => e.event === "citations");
    if (!citationEvent || citationEvent.event !== "citations") throw new Error("no citations");
    const [citation] = citationEvent.data.citations;
    expect(citation?.chunkId).toBe(chunkId);
    expect(lastVerdict(stream.events)).toEqual({ status: "answered" });
    expect(Array.from(citation?.snippet ?? "")).toHaveLength(300);
    expect(citation?.snippet).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(citation?.snippet.startsWith("x😀")).toBe(true);
  });
});

describe("POST /api/chat/:id/messages, verification", () => {
  it("a made-up number is never answered: one regeneration, then a refusal", async () => {
    const acc = await account();
    const invented = "The refund window for annual plans is 45 days from purchase. [1]";
    useScene(acc, { chat: new ScriptedChat("test-chat", alwaysSay(invented)) });
    const stream = await readStream(acc, QUESTION);

    expect(scene.chat.streamRequests).toHaveLength(2);
    const verdict = lastVerdict(stream.events);
    expect(verdict.status).toBe("refused");
    expect(verdict.reason).toBe("unverified");
    expect(verdict.content).toBe(UNVERIFIED_TEXT);
    const answering = stream.events.filter((e) => e.event === "status" && e.data.stage === "answering");
    expect(answering).toHaveLength(2);
  });

  it("a first invented number that the regeneration corrects is answered", async () => {
    const acc = await account();
    const invented = "The refund window for annual plans is 45 days from purchase. [1]";
    useScene(acc, {
      chat: new ScriptedChat("test-chat", (call) => (call === 1 ? invented : ANSWER_SENTENCE + " [1]")),
    });
    const stream = await readStream(acc, QUESTION);

    expect(scene.chat.streamRequests).toHaveLength(2);
    expect(lastVerdict(stream.events)).toEqual({ status: "answered" });
    expect(namesOf(stream.events).at(-1)).toBe("done");
  });

  it("a NOT_FOUND reply is refused, and the sentinel never reaches a token", async () => {
    const acc = await account();
    useScene(acc, { chat: new ScriptedChat("test-chat", alwaysSay("NOT_FOUND")) });
    const stream = await readStream(acc, QUESTION);

    expect(scene.chat.streamRequests).toHaveLength(1);
    const verdict = lastVerdict(stream.events);
    expect(verdict).toMatchObject({ status: "refused", content: GATE_TEXT });
    expect(verdict.reason).toBeUndefined();
    const tokens = stream.events.filter((e) => e.event === "token");
    expect(tokens.every((e) => e.event === "token" && !e.data.text.includes("NOT_"))).toBe(true);
    expect(namesOf(stream.events).at(-1)).toBe("done");
    const messages = await messagesOf(acc);
    expect(messages.find((m) => m.role === "assistant")).toMatchObject({ status: "refused", content: GATE_TEXT });
  });
});

describe("POST /api/chat/:id/messages, gate refusal", () => {
  it("never calls a chat model, returns at most three passages, and finishes in under two seconds", async () => {
    const acc = await account();
    // Every passage scores 0.15: above RERANK_MIN, below T_REFUSE, so the gate refuses.
    useScene(acc, { reranker: new FixedReranker(0.15) });
    const chatStream = vi.spyOn(scene.chat, "stream");
    const chatComplete = vi.spyOn(scene.chat, "complete");
    const fallbackStream = vi.spyOn(scene.fallback, "stream");
    const fallbackComplete = vi.spyOn(scene.fallback, "complete");

    const result = await readStream(acc, "What is the warranty period for the blue widget?");

    expect(chatStream).not.toHaveBeenCalled();
    expect(chatComplete).not.toHaveBeenCalled();
    expect(fallbackStream).not.toHaveBeenCalled();
    expect(fallbackComplete).not.toHaveBeenCalled();
    const verdict = lastVerdict(result.events);
    expect(verdict).toMatchObject({ status: "refused", content: GATE_TEXT });
    const citations = result.events.find((e) => e.event === "citations");
    if (!citations || citations.event !== "citations") throw new Error("no citations");
    expect(citations.data.citations.length).toBeGreaterThan(0);
    expect(citations.data.citations.length).toBeLessThanOrEqual(3);
    expect(result.elapsedMs).toBeLessThanOrEqual(2000);
  });
});

describe("POST /api/chat/:id/messages, model failures", () => {
  it("a first model that stalls is retried once on the fallback, which answers", async () => {
    const acc = await account();
    useScene(acc, {
      chat: new ScriptedChat("test-chat", () => "stall"),
      fallback: new ScriptedChat("test-fallback", () => ANSWER_SENTENCE + " [1]"),
      timing: { firstTokenMs: 50 },
    });
    const stream = await readStream(acc, QUESTION);

    expect(scene.chat.streamRequests).toHaveLength(1);
    expect(scene.fallback.streamRequests).toHaveLength(1);
    expect(lastVerdict(stream.events)).toEqual({ status: "answered" });
    expect(namesOf(stream.events).at(-1)).toBe("done");
  });

  it("a first model that throws is retried on the fallback", async () => {
    const acc = await account();
    useScene(acc, {
      chat: new ScriptedChat("test-chat", () => "throw"),
      fallback: new ScriptedChat("test-fallback", () => ANSWER_SENTENCE + " [1]"),
    });
    const stream = await readStream(acc, QUESTION);

    expect(lastVerdict(stream.events)).toEqual({ status: "answered" });
  });

  it("when the fallback fails too, the stream ends with an error event and no done", async () => {
    const acc = await account();
    useScene(acc, {
      chat: new ScriptedChat("test-chat", () => "throw"),
      fallback: new ScriptedChat("test-fallback", () => "throw"),
    });
    const stream = await readStream(acc, QUESTION);

    const names = namesOf(stream.events);
    expect(names).not.toContain("done");
    const error = stream.events.find((e) => e.event === "error");
    if (!error || error.event !== "error") throw new Error("no error event");
    expect(error.data.error).toMatchObject({
      code: "LLM_FAILED",
      message: "The answer could not be generated. Try again.",
    });
    const messages = await messagesOf(acc);
    expect(messages.find((m) => m.role === "assistant")).toMatchObject({ status: "error", content: "" });
  });
});

describe("POST /api/chat/:id/messages, follow-ups", () => {
  it("a follow-up rewrites the query with the fallback model and stores it, but the prompt keeps the question as asked", async () => {
    const acc = await account();
    useScene(acc);
    await readStream(acc, QUESTION);
    expect(scene.fallback.completeRequests).toHaveLength(0);

    const follow = "And what about monthly plans?";
    const stream = await readStream(acc, follow);

    expect(scene.fallback.completeRequests).toHaveLength(1);
    expect(lastVerdict(stream.events).status).toBe("answered");
    const prompt = scene.chat.streamRequests[1]?.messages.find((m) => m.role === "user")?.content ?? "";
    expect(prompt).toContain(`Question: ${follow}`);

    const messages = await messagesOf(acc);
    const userMessage = messages.find((m) => m.role === "user" && m.content === follow);
    expect(userMessage).toBeDefined();
    const row = await env.DB.prepare(
      "SELECT rewritten_query FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1",
    )
      .bind(acc.conversationId)
      .first<{ rewritten_query: string | null }>();
    expect(row?.rewritten_query).toBe("refund window annual plans");
  });
});

describe("POST /api/chat/:id/messages, requests", () => {
  it("rejects an empty question and one over 2000 characters with 400", async () => {
    const acc = await account();
    useScene(acc);
    for (const question of ["", "a".repeat(2001)]) {
      const res = await ask(acc, question);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("VALIDATION");
    }
  });

  it("rejects a body that is not JSON with 400", async () => {
    const acc = await account();
    useScene(acc);
    const res = await acc.client.call("POST", `/api/chat/${acc.conversationId}/messages`, {
      cookie: acc.cookie,
      raw: "{not json",
    });
    expect(res.status).toBe(400);
  });

  it("returns 404 for an unknown conversation and for another workspace's conversation", async () => {
    const acc = await account();
    const other = await account();
    useScene(acc);

    const missing = await ask(acc, QUESTION, newId());
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("NOT_FOUND");

    const foreign = await ask(acc, QUESTION, other.conversationId);
    expect(foreign.status).toBe(404);
  });

  it("returns 400 when a document in the conversation's scope has been deleted", async () => {
    const acc = await account();
    useScene(acc);
    const created = await acc.client.call("POST", "/api/conversations", {
      body: { scope: { documentIds: [acc.documentId] } },
      cookie: acc.cookie,
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    await documents.updateDocument(acc.ctx, acc.documentId, { state: "deleting" });

    const res = await ask(acc, QUESTION, id);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("INVALID_SCOPE");
  });

  it("returns 429 when the chat limit is reached, and saves nothing", async () => {
    const acc = await account();
    useScene(acc);
    vi.spyOn(env.RL_CHAT, "limit").mockResolvedValueOnce({ success: false });

    const res = await ask(acc, QUESTION);
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");
    expect(await messagesOf(acc)).toHaveLength(0);
  });
});

const SHIPPING = "Shipping times apply to all orders within the continental region.";

/** The number the answer prompt gives the source whose text starts with `start`. */
function sourceNumber(request: ChatRequest, start: string): number {
  const user = request.messages.find((m) => m.role === "user")?.content ?? "";
  for (const match of user.matchAll(/^\[(\d+)\] \(.*?\) (.*)$/gm)) {
    if (match[2]?.startsWith(start)) return Number(match[1]);
  }
  throw new Error(`no prompt source starts with ${start}`);
}

describe("POST /api/chat/:id/messages, verified citations", () => {
  it("drops a marker that points at no source from a non-factual sentence, and still answers", async () => {
    const acc = await account();
    const reply = `${ANSWER_SENTENCE} [1] The sources do not state the fee [9].`;
    useScene(acc, { chat: new ScriptedChat("test-chat", alwaysSay(reply)) });
    const stream = await readStream(acc, QUESTION);

    expect(namesOf(stream.events).at(-1)).toBe("done");
    const verdict = lastVerdict(stream.events);
    expect(verdict.status).toBe("answered");
    expect(verdict.content).not.toContain("[9]");
    const messages = await messagesOf(acc);
    const assistant = messages.find((m) => m.role === "assistant");
    expect(assistant).toMatchObject({ status: "answered" });
    expect(assistant?.content).not.toContain("[9]");
    expect(assistant?.content).toBe(`${ANSWER_SENTENCE} [1] The sources do not state the fee.`);
  });

  it("a partial answer renumbers citations by first use and reports the failed sentence", async () => {
    const acc = await account();
    // Ranking decides the source numbers, so the reply cites whatever numbers this prompt gives the two passages.
    const reply = (_call: number, request: ChatRequest): string => {
      const shipping = sourceNumber(request, SHIPPING);
      const refund = sourceNumber(request, ANSWER_SENTENCE);
      return `${SHIPPING} [${shipping}] ${ANSWER_SENTENCE} [${refund}] Quantum flux capacitors are refundable entirely. [${refund}]`;
    };
    useScene(acc, { chat: new ScriptedChat("test-chat", reply) });
    const stream = await readStream(acc, QUESTION);

    expect(scene.chat.streamRequests).toHaveLength(1);
    const verdict = lastVerdict(stream.events);
    expect(verdict.status).toBe("partial");
    expect(verdict.unsupportedSentences).toEqual([2]);
    // The failed sentence keeps its marker, renumbered with the rest, so the reader sees what it cited.
    const final = `${SHIPPING} [1] ${ANSWER_SENTENCE} [2] Quantum flux capacitors are refundable entirely. [2]`;
    expect(verdict.content).toBe(final);

    const citationEvent = stream.events.find((e) => e.event === "citations");
    if (!citationEvent || citationEvent.event !== "citations") throw new Error("no citations");
    expect(citationEvent.data.citations.map((c) => [c.n, c.chunkId])).toEqual([
      [1, acc.chunkIds[1]],
      [2, acc.chunkIds[0]],
    ]);

    const messages = await messagesOf(acc);
    expect(messages.find((m) => m.role === "assistant")).toMatchObject({
      status: "partial",
      content: final,
      citations: citationEvent.data.citations,
    });
  });

  it("a number invented inside a not-covered sentence is never answered, and at most two calls are made", async () => {
    const acc = await account();
    const reply = `${ANSWER_SENTENCE} [1] A fee of 950 euros applies, but the due date is not specified.`;
    useScene(acc, { chat: new ScriptedChat("test-chat", alwaysSay(reply)) });
    const stream = await readStream(acc, QUESTION);

    expect(lastVerdict(stream.events).status).not.toBe("answered");
    expect(lastVerdict(stream.events)).toMatchObject({ status: "refused", reason: "unverified" });
    expect(scene.chat.streamRequests.length).toBeLessThanOrEqual(2);
  });

  it("a follow-up that the gate refuses calls no answering model, only the rewrite", async () => {
    const acc = await account();
    useScene(acc);
    await readStream(acc, QUESTION);

    // Every passage now scores below T_REFUSE, so the gate refuses the follow-up.
    scene.reranker = new FixedReranker(0.15);
    const chatStream = vi.spyOn(scene.chat, "stream");
    const chatComplete = vi.spyOn(scene.chat, "complete");
    const fallbackStream = vi.spyOn(scene.fallback, "stream");
    const fallbackComplete = vi.spyOn(scene.fallback, "complete");
    const stream = await readStream(acc, "And what about monthly plans?");

    expect(fallbackComplete).toHaveBeenCalledTimes(1);
    expect(chatStream).not.toHaveBeenCalled();
    expect(chatComplete).not.toHaveBeenCalled();
    expect(fallbackStream).not.toHaveBeenCalled();
    expect(lastVerdict(stream.events)).toMatchObject({ status: "refused", content: GATE_TEXT });
  });
});

describe("POST /api/chat/:id/messages, logging", () => {
  it("never logs the question or the answer", async () => {
    const acc = await account();
    useScene(acc);
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });

    await readStream(acc, QUESTION);

    expect(logged.some((line) => line.includes("chat.answer"))).toBe(true);
    for (const line of logged) {
      expect(line).not.toContain(QUESTION);
      expect(line).not.toContain("refund window for annual plans");
    }
  });
});
