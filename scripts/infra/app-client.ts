// HTTP client for the operator scripts (seed-demo, smoke). It calls a running RAG Chat over its public API with plain
// fetch, keeps its own cookie jar and checks every response against the shared zod schemas. A failure names the step,
// the HTTP status and, when there is one, the API error code. It never prints a body, an email, a password or a cookie.
import { z } from "zod";
import {
  createSseParser,
  type ChatEvent,
  type Citation,
} from "../../packages/shared/src/chat-events";
import {
  ApiErrorSchema,
  ConversationSchema,
  DeleteDocumentResponseSchema,
  DeletionReceiptSchema,
  DocumentDetailSchema,
  DocumentListResponseSchema,
  MeResponseSchema,
  UploadResponseSchema,
  type Conversation,
  type DocumentDetail,
  type DocumentSummary,
  type MeResponse,
  type UploadResponse,
} from "../../packages/shared/src/api";

/** The part of fetch the client uses. Narrow on purpose, so a test can fake it with a plain function. */
export type FetchLike = (input: URL | string, init?: RequestInit) => Promise<Response>;
export type SleepLike = (ms: number) => Promise<void>;

/** SRS: a document may take ten minutes to reach ready. */
export const READY_TIMEOUT_MS = 10 * 60 * 1000;
/** SRS 7.6: a deletion receipt is verified within ten minutes. */
export const RECEIPT_TIMEOUT_MS = 10 * 60 * 1000;
const POLL_MS = 3_000;
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** True for the hostnames `pnpm dev` serves: localhost, 127.0.0.1 and [::1] (as URL.hostname spells it). */
export function isLocalHost(hostname: string): boolean {
  return LOCAL_HOSTS.includes(hostname);
}

/** A failed call. `step` names the call; `code` is the API error code when the body had one, never the body. */
export class ApiCallError extends Error {
  readonly step: string;
  readonly status: number;
  readonly code: string | null;

  constructor(step: string, status: number, code: string | null) {
    super(`${step} failed with HTTP ${status}${code ? ` (${code})` : ""}`);
    this.name = "ApiCallError";
    this.step = step;
    this.status = status;
    this.code = code;
  }
}

/** Better Auth's password rules (apps/api/src/routes/auth.ts: minPasswordLength 10, maxPasswordLength 128). */
const demoSchema = z.object({
  DEMO_SEED_EMAIL: z.email("DEMO_SEED_EMAIL must be an email address"),
  DEMO_SEED_PASSWORD: z
    .string()
    .min(10, "DEMO_SEED_PASSWORD must be 10 to 128 characters")
    .max(128, "DEMO_SEED_PASSWORD must be 10 to 128 characters"),
});

/**
 * The demo account's credentials from the environment. Throws naming the variable that is missing or invalid, never
 * its value. The email is lower-cased because Better Auth stores and matches emails in lower case.
 */
export function demoCredentials(env: Record<string, string | undefined>): {
  email: string;
  password: string;
} {
  const parsed = demoSchema.safeParse({
    DEMO_SEED_EMAIL: env.DEMO_SEED_EMAIL ?? "",
    DEMO_SEED_PASSWORD: env.DEMO_SEED_PASSWORD ?? "",
  });
  if (!parsed.success) {
    // Each message names its variable and never carries the value.
    throw new Error(
      parsed.error.issues[0]?.message ?? "DEMO_SEED_EMAIL or DEMO_SEED_PASSWORD is invalid",
    );
  }
  return {
    email: parsed.data.DEMO_SEED_EMAIL.toLowerCase(),
    password: parsed.data.DEMO_SEED_PASSWORD,
  };
}

export interface AskResult {
  status: "answered" | "partial" | "refused" | null;
  citations: Citation[];
}

export interface UploadOptions {
  replaceId?: string;
}

export interface AppClient {
  signIn(email: string, password: string): Promise<MeResponse>;
  /** A call with no body, for a status check. The body is read and dropped. */
  status(method: string, path: string): Promise<number>;
  listDocuments(): Promise<DocumentSummary[]>;
  getDocument(documentId: string): Promise<DocumentDetail>;
  upload(filename: string, bytes: Uint8Array, options?: UploadOptions): Promise<UploadResponse>;
  waitForActiveVersion(
    documentId: string,
    versionNo: number,
    timeoutMs: number,
  ): Promise<DocumentDetail>;
  createConversation(): Promise<Conversation>;
  deleteConversation(conversationId: string): Promise<void>;
  ask(conversationId: string, question: string): Promise<AskResult>;
  /** Returns the receipt id. */
  deleteDocument(documentId: string): Promise<string>;
  waitForReceipt(receiptId: string, timeoutMs: number): Promise<void>;
}

const defaultSleep: SleepLike = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `origin` is the app's origin. Every request carries it as Origin, because the API refuses unsafe requests without
 * one. `fetchImpl` and `sleepImpl` are injectable so tests can fake them.
 */
export function createClient(
  origin: string,
  fetchImpl: FetchLike = fetch,
  sleepImpl: SleepLike = defaultSleep,
): AppClient {
  const base = new URL(origin).origin;
  const cookies = new Map<string, string>();

  function storeCookies(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const pair = header.split(";")[0] ?? "";
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      // Better Auth clears a cookie by sending it empty, so an empty value drops it from the jar.
      if (value === "") cookies.delete(name);
      else cookies.set(name, value);
    }
  }

  async function send(
    method: string,
    path: string,
    options: { json?: unknown; bytes?: Uint8Array; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { Origin: base, ...options.headers };
    if (cookies.size > 0) {
      headers.Cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    }
    let body: string | Uint8Array | undefined;
    if (options.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.json);
    } else if (options.bytes !== undefined) {
      body = options.bytes;
    }
    const res = await fetchImpl(new URL(path, base), { method, headers, body });
    storeCookies(res);
    return res;
  }

  /** Throws an ApiCallError with the status and the error code only. The body is read and dropped. */
  async function expectStatus(step: string, res: Response, ok: (status: number) => boolean) {
    if (ok(res.status)) return;
    let code: string | null = null;
    try {
      const parsed = ApiErrorSchema.safeParse(JSON.parse(await res.text()));
      if (parsed.success) code = parsed.data.error.code;
    } catch {
      code = null;
    }
    throw new ApiCallError(step, res.status, code);
  }

  async function readJson<T>(res: Response, parse: (value: unknown) => T): Promise<T> {
    return parse(await res.json());
  }

  async function getDocument(documentId: string): Promise<DocumentDetail> {
    const res = await send("GET", `/api/documents/${documentId}`);
    await expectStatus("read document", res, (s) => s === 200);
    return readJson(res, (v) => DocumentDetailSchema.parse(v));
  }

  /** Calls `step` until it returns a value. Fails once `timeoutMs` has passed by the clock. */
  async function poll<T>(
    label: string,
    timeoutMs: number,
    step: () => Promise<T | undefined>,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await step();
      if (value !== undefined) return value;
      if (Date.now() >= deadline) {
        throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} seconds: ${label}`);
      }
      await sleepImpl(POLL_MS);
    }
  }

  return {
    async signIn(email, password) {
      const res = await send("POST", "/api/auth/sign-in/email", { json: { email, password } });
      await expectStatus("sign-in", res, (s) => s === 200);
      await res.text(); // the session is in the cookie jar; the body is not needed
      const me = await send("GET", "/api/me");
      await expectStatus("session check", me, (s) => s === 200);
      return readJson(me, (v) => MeResponseSchema.parse(v));
    },

    async status(method, path) {
      const res = await send(method, path);
      await res.body?.cancel();
      return res.status;
    },

    async listDocuments() {
      const res = await send("GET", "/api/documents");
      await expectStatus("list documents", res, (s) => s === 200);
      const list = await readJson(res, (v) => DocumentListResponseSchema.parse(v));
      return list.items;
    },

    getDocument,

    async upload(filename, bytes, options = {}) {
      const headers: Record<string, string> = {
        "Content-Type": "application/octet-stream",
        "X-Filename": encodeURIComponent(filename),
      };
      if (options.replaceId) headers["X-Replace-Document-Id"] = options.replaceId;
      const res = await send("POST", "/api/documents", { bytes, headers });
      await expectStatus("upload", res, (s) => s === 202);
      return readJson(res, (v) => UploadResponseSchema.parse(v));
    },

    async waitForActiveVersion(documentId, versionNo, timeoutMs) {
      return poll(`version ${versionNo} to become ready`, timeoutMs, async () => {
        const detail = await getDocument(documentId);
        const version = detail.versions.find((v) => v.versionNo === versionNo);
        if (version?.status === "failed") {
          throw new Error(
            `version ${versionNo} failed with error code ${version.errorCode ?? "unknown"}`,
          );
        }
        return version?.status === "ready" && detail.versionNo === versionNo ? detail : undefined;
      });
    },

    async createConversation() {
      const res = await send("POST", "/api/conversations", { json: {} });
      await expectStatus("create conversation", res, (s) => s === 201);
      return readJson(res, (v) => ConversationSchema.parse(v));
    },

    async deleteConversation(conversationId) {
      const res = await send("DELETE", `/api/conversations/${conversationId}`);
      await expectStatus("delete conversation", res, (s) => s === 204 || s === 200);
    },

    async ask(conversationId, question) {
      const res = await send("POST", `/api/chat/${conversationId}/messages`, {
        json: { question },
      });
      await expectStatus("question", res, (s) => s === 200);
      // The stream ends with a blank line after its last event, so every event is parsed by now.
      const events: ChatEvent[] = [];
      createSseParser((event) => events.push(event))(await res.text());
      const error = events.find((e) => e.event === "error");
      if (error?.event === "error") {
        throw new Error(`question ended with error code ${error.data.error.code}`);
      }
      const verdict = events.flatMap((e) => (e.event === "verdict" ? [e.data] : [])).at(-1);
      const citations = events.flatMap((e) => (e.event === "citations" ? e.data.citations : []));
      return { status: verdict?.status ?? null, citations };
    },

    async deleteDocument(documentId) {
      const res = await send("DELETE", `/api/documents/${documentId}`);
      await expectStatus("delete document", res, (s) => s === 202);
      const body = await readJson(res, (v) => DeleteDocumentResponseSchema.parse(v));
      return body.receiptId;
    },

    async waitForReceipt(receiptId, timeoutMs) {
      await poll("deletion receipt to verify", timeoutMs, async () => {
        const res = await send("GET", `/api/receipts/${receiptId}`);
        await expectStatus("read receipt", res, (s) => s === 200);
        const receipt = await readJson(res, (v) => DeletionReceiptSchema.parse(v));
        if (receipt.status === "failed") throw new Error("deletion receipt reports failed");
        return receipt.status === "verified" ? true : undefined;
      });
    },
  };
}
