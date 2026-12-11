// Shared by the cross-cutting suites (suite-isolation, suite-version-swap). Everything here is a fake or a thin
// route helper; the routes under test are the real ones.
import { env, exports } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { httpServerHandler } from "cloudflare:node";
import { expect } from "vitest";
import { createSseParser, type ChatEvent, type Citation } from "@docchat/shared";
import type { ChatModel, ChatRequest, EmbeddingProvider, Reranker } from "@docchat/providers";
import { FakeMarkdownConverter, FakeOcrProvider } from "@docchat/providers/fakes";
import { createApp } from "../../src/app";
import type { ChatDeps } from "../../src/routes/chat";
import { LocalSourceChatModel } from "../../src/lib/local-fakes";
import type { VectorStore } from "../../src/lib/vectors";
import { FakeVectorStore, TestEmbedder, type User } from "./ingest-helpers";

export const BASE = "http://localhost:8787";

/** An /api call through the Worker entry. `path` is relative to /api. */
export function api(user: User, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { Origin: BASE, "CF-Connecting-IP": user.ip, Cookie: user.cookie };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return exports.default.fetch(
    new Request(BASE + "/api" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
}

// ---- lexical reranker -----------------------------------------------------------------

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

/** Scores a passage by the share of the question's words it holds, and keeps every passage it was given. */
export class LexicalReranker implements Reranker {
  readonly model = "test-rerank";
  /** Every passage sent to rerank, in call order. */
  readonly passages: string[] = [];

  async rerank(query: string, passages: string[]): Promise<Array<{ index: number; score: number }>> {
    this.passages.push(...passages);
    return passages.map((passage, index) => ({ index, score: shareOfWords(query, passage) }));
  }
}

// ---- recording chat model -------------------------------------------------------------

function promptText(request: ChatRequest): string {
  return request.messages.map((m) => m.content).join("\n");
}

/** The local source-answer model, with every request's text kept. Counts both complete and stream calls. */
export class RecordingChat extends LocalSourceChatModel {
  /** The text of every request this model was sent, in call order. */
  readonly prompts: string[] = [];

  override async complete(request: ChatRequest): Promise<string> {
    this.prompts.push(promptText(request));
    return super.complete(request);
  }

  override async *stream(request: ChatRequest): AsyncGenerator<string> {
    this.prompts.push(promptText(request));
    yield* super.stream(request);
  }
}

// ---- vector store that offers every stored vector --------------------------------------

/**
 * A candidate generator that proposes every stored vector with score 0.9, so the D1 gate alone decides what
 * reaches the answer. The flags turn off the namespace and version filters: a hostile or stale index.
 */
export class CandidateStore extends FakeVectorStore {
  ignoreNamespace = false;
  ignoreVersions = false;
  /** Every query made, with the namespace asked and the ids returned. */
  readonly queries: Array<{ namespace: string; returnedIds: string[] }> = [];

  override async query(
    namespace: string,
    _vector: number[],
    opts: { topK: number; versionIds?: string[] },
  ): Promise<Array<{ id: string; score: number }>> {
    const wanted = opts.versionIds && !this.ignoreVersions ? new Set(opts.versionIds) : null;
    const hits = [...this.vectors.entries()].filter(
      ([, v]) =>
        (this.ignoreNamespace || v.namespace === namespace) && (wanted === null || wanted.has(v.metadata.version_id)),
    );
    const returnedIds = hits.map(([id]) => id);
    this.queries.push({ namespace, returnedIds });
    return hits.map(([id]) => ({ id, score: 0.9 }));
  }
}

// ---- gated embedder ----------------------------------------------------------------------

/** An embedder the test can hold: each call counts as `waiting` until the gate is released. */
export class GatedEmbedder extends TestEmbedder {
  waiting = 0;
  private gate: Promise<void> | null = null;
  private open: (() => void) | null = null;

  hold(): void {
    this.gate = new Promise<void>((resolve) => {
      this.open = resolve;
    });
  }

  release(): void {
    this.open?.();
    this.gate = null;
    this.open = null;
  }

  override async embed(texts: string[]): Promise<number[][]> {
    this.waiting += 1;
    if (this.gate) await this.gate;
    return super.embed(texts);
  }
}

// ---- chat app -----------------------------------------------------------------------------

export interface AskResult {
  /** The streamed tokens, joined. */
  text: string;
  /** The final answer: the verdict's content when it is given, else the streamed text. */
  content: string;
  citations: Citation[];
  status: "answered" | "partial" | "refused" | null;
}

export interface ChatApp {
  call(user: User, method: string, path: string, body?: unknown): Promise<Response>;
  newConversation(user: User): Promise<string>;
  ask(user: User, conversationId: string, question: string): Promise<AskResult>;
}

export interface ChatProviders {
  embedder: EmbeddingProvider;
  reranker: Reranker;
  chat: ChatModel;
  vectors: VectorStore;
}

/**
 * Starts an app with the given providers on `port`, for the chat route only (the Worker's own app reads Workers AI,
 * which tests do not have). The same model serves the answer and the follow-up rewrite.
 */
export function startChatApp(port: number, deps: ChatProviders): ChatApp {
  createApp({
    appDeps: (): ChatDeps => ({
      providers: {
        embedder: deps.embedder,
        reranker: deps.reranker,
        chat: deps.chat,
        fallbackChat: deps.chat,
        ocr: new FakeOcrProvider(""),
        converter: new FakeMarkdownConverter(""),
      },
      vectors: deps.vectors,
      local: false,
    }),
  }).listen(port);
  const handler = httpServerHandler({ port });

  async function call(user: User, method: string, path: string, body?: unknown): Promise<Response> {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { Origin: BASE, "CF-Connecting-IP": user.ip, Cookie: user.cookie };
    if (text !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(new TextEncoder().encode(text).byteLength);
    }
    if (!handler.fetch) throw new Error("node:http bridge has no fetch handler");
    return handler.fetch(new Request(BASE + "/api" + path, { method, headers, body: text }), env, createExecutionContext());
  }

  return {
    call,

    async newConversation(user) {
      const res = await call(user, "POST", "/conversations", {});
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    },

    async ask(user, conversationId, question) {
      const res = await call(user, "POST", `/chat/${conversationId}/messages`, { question });
      expect(res.status).toBe(200);
      const events: ChatEvent[] = [];
      createSseParser((event) => events.push(event))(await res.text());
      const text = events.map((e) => (e.event === "token" ? e.data.text : "")).join("");
      const citations = events.flatMap((e) => (e.event === "citations" ? e.data.citations : []));
      const verdict = events.flatMap((e) => (e.event === "verdict" ? [e.data] : [])).at(-1);
      return { text, content: verdict?.content ?? text, citations, status: verdict?.status ?? null };
    },
  };
}
