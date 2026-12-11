// HTTP client for the eval runner. It talks to the API only over HTTP: its own cookie jar, an Origin
// header on every request, and every response checked against the shared schemas. Nothing it throws
// or logs carries an email, a password, a cookie value or a document's text.
import { z } from "zod";
import {
  ApiErrorSchema,
  ChunkResponseSchema,
  ConversationSchema,
  DocumentDetailSchema,
  DocumentListResponseSchema,
  TurnstileResponseSchema,
  UploadResponseSchema,
  type Conversation,
  type DocumentDetail,
  type DocumentListResponse,
  type UploadResponse,
} from "../packages/shared/src/api";
import { createSseParser, type ChatEvent, type Citation } from "../packages/shared/src/chat-events";
import type { ItemStatus } from "./metrics";

// Cloudflare's public always-pass Turnstile test token: it works only where the server uses the test secret.
const TURNSTILE_TEST_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";
const RETRY_DELAY_MS = 5_000;
const MAX_RETRIES = 30;
const REQUEST_TIMEOUT_MS = 60_000;
const STREAM_TIMEOUT_MS = 180_000;
const INGEST_TIMEOUT_MS = 5 * 60_000;
const INGEST_POLL_MS = 2_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Cookies by name. Attributes are ignored; a cookie with an empty value or Max-Age=0 is removed. */
export class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(headers: Headers): void {
    for (const line of headers.getSetCookie()) {
      const [pair = "", ...attributes] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const cleared = attributes.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a));
      if (value === "" || cleared) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  get size(): number {
    return this.cookies.size;
  }
}

/** A failed call. The message holds the status and the API's error code, never the response body. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    context: string,
  ) {
    super(`${context}: HTTP ${status}${code === null ? "" : ` ${code}`}`);
    this.name = "ApiError";
  }
}

interface SendOptions {
  json?: unknown;
  bytes?: Uint8Array;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

type Verdict = Extract<ChatEvent, { event: "verdict" }>["data"];

export interface Folded {
  status: ItemStatus;
  answer: string;
  lowConfidence: boolean;
  unverified: boolean;
  citations: Citation[];
}

/**
 * Folds one answer's events into what the runner scores. A repeated `answering` stage means the answer
 * was regenerated, so the draft is cleared. The final text is the verdict's content when it has one.
 * An error event, or a stream that ends with no verdict, is an error.
 */
export function foldAnswer(events: readonly ChatEvent[]): Folded {
  let draft = "";
  let citations: Citation[] = [];
  let verdict: Verdict | null = null;
  let failed = false;
  for (const event of events) {
    switch (event.event) {
      case "status":
        if (event.data.stage === "answering") draft = "";
        break;
      case "token":
        draft += event.data.text;
        break;
      case "citations":
        citations = event.data.citations;
        break;
      case "verdict":
        verdict = event.data;
        break;
      case "error":
        failed = true;
        break;
      case "done":
        break;
    }
  }
  if (failed || verdict === null) {
    return { status: "error", answer: "", lowConfidence: false, unverified: false, citations: [] };
  }
  return {
    status: verdict.status,
    answer: verdict.content ?? draft,
    lowConfidence: verdict.lowConfidence === true,
    unverified: verdict.reason === "unverified",
    citations,
  };
}

export class ApiClient {
  private readonly jar = new CookieJar();
  private readonly origin: string;

  constructor(
    baseUrl: string,
    private readonly retryDelayMs: number = RETRY_DELAY_MS,
  ) {
    this.origin = new URL(baseUrl).origin;
  }

  /** One request. A 429 waits and retries, up to MAX_RETRIES times; every response updates the cookie jar. */
  private async send(method: string, path: string, options: SendOptions = {}): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { Origin: this.origin, ...options.headers };
      const cookie = this.jar.header();
      if (cookie !== "") headers.Cookie = cookie;
      let body: Uint8Array | string | undefined;
      if (options.json !== undefined) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(options.json);
      } else if (options.bytes !== undefined) {
        body = options.bytes;
      }
      const res = await fetch(this.origin + path, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
      this.jar.absorb(res.headers);
      if (res.status !== 429 || attempt >= MAX_RETRIES) return res;
      await res.body?.cancel();
      await sleep(this.retryDelayMs);
    }
  }

  private async failure(res: Response, context: string): Promise<ApiError> {
    const parsed = ApiErrorSchema.safeParse(await res.json().catch(() => null));
    return new ApiError(res.status, parsed.success ? parsed.data.error.code : null, context);
  }

  private async parsed<S extends z.ZodType>(res: Response, schema: S, context: string): Promise<z.output<S>> {
    if (!res.ok) throw await this.failure(res, context);
    const result = schema.safeParse(await res.json().catch(() => null));
    if (!result.success) throw new Error(`${context}: unexpected response`);
    return result.data;
  }

  /** The cookie jar holds a session after a successful sign-in or sign-up. */
  get hasSession(): boolean {
    return this.jar.size > 0;
  }

  async signIn(email: string, password: string): Promise<void> {
    const res = await this.send("POST", "/api/auth/sign-in/email", { json: { email, password } });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ApiError(res.status, null, "sign-in");
    }
    await res.body?.cancel();
  }

  /** Sign-up needs a Turnstile pass cookie first. The pass is single-use and lasts five minutes. */
  async signUp(email: string, password: string, name: string): Promise<void> {
    const check = await this.send("POST", "/api/auth-ext/turnstile", { json: { token: TURNSTILE_TEST_TOKEN } });
    await this.parsed(check, TurnstileResponseSchema, "turnstile");
    const res = await this.send("POST", "/api/auth/sign-up/email", { json: { email, password, name } });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ApiError(res.status, null, "sign-up");
    }
    await res.body?.cancel();
  }

  async listDocuments(): Promise<DocumentListResponse> {
    const res = await this.send("GET", "/api/documents");
    return this.parsed(res, DocumentListResponseSchema, "list documents");
  }

  async documentDetail(documentId: string): Promise<DocumentDetail> {
    const res = await this.send("GET", `/api/documents/${encodeURIComponent(documentId)}`);
    return this.parsed(res, DocumentDetailSchema, "document");
  }

  /** Uploads one file; `replaceId` adds a new version to that document. Does not wait for processing. */
  async upload(bytes: Uint8Array, filename: string, replaceId?: string): Promise<UploadResponse> {
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      "X-Filename": encodeURIComponent(filename),
    };
    if (replaceId !== undefined) headers["X-Replace-Document-Id"] = replaceId;
    const res = await this.send("POST", "/api/documents", { bytes, headers, timeoutMs: INGEST_TIMEOUT_MS });
    return this.parsed(res, UploadResponseSchema, "upload");
  }

  /** Polls the document until the version is ready. A failed version throws with its error code. */
  async waitReady(documentId: string, versionId: string): Promise<void> {
    const deadline = Date.now() + INGEST_TIMEOUT_MS;
    for (;;) {
      const detail = await this.documentDetail(documentId);
      const version = detail.versions.find((v) => v.id === versionId);
      if (version?.status === "ready") return;
      if (version?.status === "failed") {
        throw new Error(`processing failed: ${version.errorCode ?? "no error code"}`);
      }
      if (Date.now() > deadline) throw new Error("processing did not finish within 5 minutes");
      await sleep(INGEST_POLL_MS);
    }
  }

  /** The chunk's text, or null when the API says the chunk is not there (404). */
  async chunkText(documentId: string, chunkId: string): Promise<string | null> {
    const res = await this.send(
      "GET",
      `/api/documents/${encodeURIComponent(documentId)}/chunks/${encodeURIComponent(chunkId)}`,
    );
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    const body = await this.parsed(res, ChunkResponseSchema, "chunk");
    return body.chunk.text;
  }

  /** The HTTP status of a request, for checks that expect a refusal. The body is not read. */
  async status(method: string, path: string, json?: unknown): Promise<number> {
    const res = await this.send(method, path, json === undefined ? {} : { json });
    await res.body?.cancel();
    return res.status;
  }

  /** The status of a request and, for an error, the API's error code. For checks that expect a refusal. */
  async statusWithCode(method: string, path: string, json?: unknown): Promise<{ status: number; code: string | null }> {
    const res = await this.send(method, path, json === undefined ? {} : { json });
    if (res.ok) {
      await res.body?.cancel();
      return { status: res.status, code: null };
    }
    const parsed = ApiErrorSchema.safeParse(await res.json().catch(() => null));
    return { status: res.status, code: parsed.success ? parsed.data.error.code : null };
  }

  async createConversation(): Promise<Conversation> {
    const res = await this.send("POST", "/api/conversations", { json: {} });
    return this.parsed(res, ConversationSchema, "create conversation");
  }

  /** Asks one question and reads the answer's Server-Sent Events to the end. A cut stream keeps its events. */
  async ask(conversationId: string, question: string): Promise<ChatEvent[]> {
    const res = await this.send("POST", `/api/chat/${encodeURIComponent(conversationId)}/messages`, {
      json: { question },
      headers: { Accept: "text/event-stream" },
      timeoutMs: STREAM_TIMEOUT_MS,
    });
    if (!res.ok || res.body === null) {
      await res.body?.cancel();
      throw new ApiError(res.status, null, "ask");
    }
    const events: ChatEvent[] = [];
    const parse = createSseParser((event) => events.push(event));
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parse(decoder.decode(value, { stream: true }));
      }
      parse(decoder.decode());
    } catch {
      // The stream was cut. Whatever arrived is kept; without a verdict the answer folds to an error.
    }
    return events;
  }
}
