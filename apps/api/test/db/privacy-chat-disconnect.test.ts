import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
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

// Proves: an answer is saved and complete after the client cancels its read mid-stream.
// Does NOT prove waitUntil is needed: local workerd keeps the request's work running after a disconnect, so this
// passes with or without waitUntil in routes/chat.ts. waitUntil is kept because the Workers runtime does not
// promise that work continues after the client disconnects.

const BASE = "http://localhost:8787";
const MODEL = "test-embed";
const QUESTION = "How long is the refund window for annual plans?";
const ANSWER_SENTENCE = "The refund window for annual plans is 30 days from purchase.";
const ANSWER = ANSWER_SENTENCE + " [1]";
const FIXTURE = [
  `${ANSWER_SENTENCE} ${"Filler words describe the policy in more detail. ".repeat(12)}`,
  "Shipping times apply to all orders within the continental region.",
];

// Each file serves its own app on its own port: the node:http bridge listens on a fixed port per runtime.
const DISCONNECT_PORT = 8094;
const chatApp = createApp({ appDeps: () => currentDeps() });
chatApp.listen(DISCONNECT_PORT);
const handler = httpServerHandler({ port: DISCONNECT_PORT });

let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `10.4.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;
}

interface Client {
  call(method: string, path: string, opts?: { body?: unknown; cookie?: string }): Promise<Response>;
}

function client(): Client {
  const ip = nextIp();
  return {
    async call(method, path, opts = {}) {
      const headers: Record<string, string> = { "CF-Connecting-IP": ip, Origin: BASE };
      let body: string | undefined;
      if (opts.body !== undefined) {
        body = JSON.stringify(opts.body);
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = String(new TextEncoder().encode(body).byteLength);
      }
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
  if (res.status !== 200) throw new Error(`turnstile ${res.status}`);
  const pass = cookiePairs(res).find((p) => p.startsWith("docchat_turnstile="));
  if (!pass) throw new Error("no pass cookie");
  return pass;
}

let emailCounter = 0;

interface Account {
  client: Client;
  cookie: string;
  ctx: Ctx;
  chunkIds: string[];
  conversationId: string;
}

function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`seed failed: ${what}`);
  return value;
}

/** Signs up a user, puts one active document in their workspace, and opens a conversation. */
async function account(): Promise<Account> {
  const c = client();
  emailCounter += 1;
  const email = `disconnect${emailCounter}-${Date.now()}@example.test`;
  const pass = await passCookie(c);
  const signUp = await c.call("POST", "/api/auth/sign-up/email", {
    body: { email, password: "correct-horse-1", name: "Disconnect" },
    cookie: pass,
  });
  if (signUp.status !== 200) throw new Error(`sign-up ${signUp.status}`);
  const session = cookiePairs(signUp).find((p) => p.includes("session_token"));
  if (!session) throw new Error("no session cookie");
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
  if (conversation.status !== 201) throw new Error(`conversation ${conversation.status}`);
  const created = (await conversation.json()) as { id: string };
  return { client: c, cookie: session, ctx, chunkIds, conversationId: created.id };
}

// ---- Fakes ---------------------------------------------------------------------

class CountingEmbedder implements EmbeddingProvider {
  readonly model = MODEL;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(() => new Array<number>(1024).fill(0));
  }
}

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

class FixedReranker implements Reranker {
  readonly model = "test-rerank";

  async rerank(_query: string, passages: string[]): Promise<Array<{ index: number; score: number }>> {
    return passages.map((_, index) => ({ index, score: 0.9 - index * 0.001 }));
  }
}

/** Streams the answer in small pieces with a pause between each, so the client can leave mid-answer. */
class SlowChatModel implements ChatModel {
  readonly model = "test-chat";

  constructor(private readonly text: string, private readonly pauseMs: number) {}

  async complete(): Promise<string> {
    return "";
  }

  async *stream(_request: ChatRequest): AsyncGenerator<string> {
    for (let i = 0; i < this.text.length; i += 4) {
      await new Promise((resolve) => setTimeout(resolve, this.pauseMs));
      yield this.text.slice(i, i + 4);
    }
  }
}

interface Scene {
  vectors: FixedVectors;
  chat: SlowChatModel;
}

let scene: Scene;

function currentDeps(): ChatDeps {
  return {
    providers: {
      embedder: new CountingEmbedder(),
      reranker: new FixedReranker(),
      chat: scene.chat,
      fallbackChat: new SlowChatModel("", 0),
      ocr: new FakeOcrProvider(""),
      converter: new FakeMarkdownConverter(""),
    },
    vectors: scene.vectors,
    local: false,
  };
}

function useScene(acc: Account): void {
  const vectors = new FixedVectors();
  vectors.ids = acc.chunkIds;
  scene = { vectors, chat: new SlowChatModel(ANSWER, 40) };
}

async function messagesOf(acc: Account) {
  const res = await acc.client.call("GET", `/api/conversations/${acc.conversationId}`, { cookie: acc.cookie });
  if (res.status !== 200) throw new Error(`conversation read ${res.status}`);
  return ((await res.json()) as { messages: Array<{ role: string; content: string; status: string }> }).messages;
}

describe("POST /api/chat/:id/messages, client disconnects mid-answer", () => {
  it("still saves the full answer after the client cancels its read", async () => {
    const acc = await account();
    useScene(acc);

    const res = await acc.client.call("POST", `/api/chat/${acc.conversationId}/messages`, {
      body: { question: QUESTION },
      cookie: acc.cookie,
    });
    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    if (!reader) throw new Error("no body stream");
    const first = await reader.read();
    expect(first.done).toBe(false);
    // The client is gone: cancel the body while the answer is still streaming.
    await reader.cancel();

    // Poll D1 (through the same read the client uses) for up to five seconds until the assistant message is saved.
    const deadline = Date.now() + 5000;
    let saved: { role: string; content: string; status: string } | undefined;
    while (Date.now() < deadline) {
      saved = (await messagesOf(acc)).find((m) => m.role === "assistant" && m.status === "answered");
      if (saved) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(saved?.content).toBe(ANSWER);
  });

  it("GET /api/spike/sse is gone: the spike route is removed", async () => {
    const acc = await account();
    const res = await acc.client.call("GET", "/api/spike/sse", { cookie: acc.cookie });
    expect(res.status).toBe(404);
  });
});
