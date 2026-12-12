// Hand-run client for the remote suites (ADR-028). It calls a deployed RAG Chat over its public API with Playwright's
// request context, and checks every response against the shared zod schemas. It never prints an email, a password,
// a cookie or document text: a failure names the step, the HTTP status and, when there is one, the error code.
import { request, type APIRequestContext, type APIResponse } from "@playwright/test";
import {
  createSseParser,
  type ChatEvent,
  type Citation,
} from "../../packages/shared/src/chat-events";
import {
  ApiErrorSchema,
  ChunkResponseSchema,
  ConversationDetailResponseSchema,
  ConversationSchema,
  DeleteDocumentResponseSchema,
  DeletionReceiptSchema,
  DocumentDetailSchema,
  MeResponseSchema,
  SourceListResponseSchema,
  UploadResponseSchema,
  type ChunkResponse,
  type Conversation,
  type ConversationDetailResponse,
  type DeletionReceipt,
  type DocumentDetail,
  type Source,
  type UploadResponse,
} from "../../packages/shared/src/api";

/** How long an upload may take to become the active, ready version. */
export const READY_TIMEOUT_MS = 10 * 60 * 1000;
/** SRS 7.6: a deletion receipt is verified within ten minutes. */
export const RECEIPT_TIMEOUT_MS = 10 * 60 * 1000;
const POLL_MS = 3_000;

export interface RemoteClient {
  readonly label: "A" | "B";
  readonly api: APIRequestContext;
  /** The Origin header every unsafe request sends: the deployed base URL's origin. */
  readonly origin: string;
}

export interface Answer {
  /** The streamed tokens, joined. */
  text: string;
  /** The verdict's content when it is given, else the streamed text. */
  content: string;
  status: "answered" | "partial" | "refused" | null;
  citations: Citation[];
}

/** Documents this run created and has not yet seen deleted, with the client that owns each. */
const tracked = new Map<string, RemoteClient>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `step` until it returns a value, or fails once `timeoutMs` has passed. */
async function poll<T>(
  label: string,
  timeoutMs: number,
  step: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await step();
    if (value !== undefined) return value;
    if (Date.now() >= deadline)
      throw new Error(`timed out after ${Math.round(timeoutMs / 60_000)} minutes: ${label}`);
    await sleep(POLL_MS);
  }
}

/** The error code of a failed response, or "unknown". Never the message: that is server text. */
async function errorCodeOf(res: APIResponse): Promise<string> {
  try {
    const parsed = ApiErrorSchema.safeParse(await res.json());
    return parsed.success ? parsed.data.error.code : "unknown";
  } catch {
    return "unknown";
  }
}

async function failure(step: string, res: APIResponse): Promise<Error> {
  return new Error(`${step} failed with HTTP ${res.status()} (${await errorCodeOf(res)})`);
}

/** One call as the client, with its Origin. `data` is a raw body or a JSON string. */
function send(
  client: RemoteClient,
  method: string,
  path: string,
  options: { data?: string | Buffer; headers?: Record<string, string> } = {},
): Promise<APIResponse> {
  return client.api.fetch(path, { method, headers: options.headers, data: options.data });
}

function json(body: unknown): { data: string; headers: Record<string, string> } {
  return { data: JSON.stringify(body), headers: { "Content-Type": "application/json" } };
}

/**
 * Signs in with the account's own request context (its own cookie jar). Sign-in has no Turnstile step unless
 * there were three failures, so a wrong password here blocks later sign-ins: check the values first.
 */
export async function signIn(
  label: "A" | "B",
  email: string,
  password: string,
): Promise<RemoteClient> {
  const base = process.env.E2E_BASE_URL ?? "";
  const origin = new URL(base).origin;
  const api = await request.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
  const client: RemoteClient = { label, api, origin };
  const res = await send(client, "POST", "/api/auth/sign-in/email", json({ email, password }));
  if (!res.ok()) {
    await api.dispose();
    throw await failure(`sign-in for account ${label}`, res);
  }
  const me = await send(client, "GET", "/api/me");
  if (!me.ok()) throw await failure(`session check for account ${label}`, me);
  MeResponseSchema.parse(await me.json());
  return client;
}

export async function disposeClient(client: RemoteClient): Promise<void> {
  await client.api.dispose();
}

// ---- documents ---------------------------------------------------------------------------------

export interface UploadOptions {
  replaceId?: string;
  /** Skips the duplicate check (FR-14). Only for a fixture whose bytes cannot change between runs. */
  allowDuplicate?: boolean;
}

/** Uploads one file through POST /api/documents. The document is tracked until its deletion is verified. */
export async function upload(
  client: RemoteClient,
  filename: string,
  bytes: Buffer,
  options: UploadOptions = {},
): Promise<UploadResponse> {
  const headers: Record<string, string> = {
    "Content-Type": "application/octet-stream",
    "X-Filename": encodeURIComponent(filename),
  };
  if (options.replaceId) headers["X-Replace-Document-Id"] = options.replaceId;
  if (options.allowDuplicate) headers["X-Allow-Duplicate"] = "1";
  const res = await send(client, "POST", "/api/documents", { data: bytes, headers });
  if (res.status() !== 202) throw await failure(`upload by account ${client.label}`, res);
  const parsed = UploadResponseSchema.parse(await res.json());
  if (!options.replaceId) tracked.set(parsed.documentId, client);
  return parsed;
}

export async function getDocument(
  client: RemoteClient,
  documentId: string,
): Promise<DocumentDetail> {
  const res = await send(client, "GET", `/api/documents/${documentId}`);
  if (!res.ok()) throw await failure(`read document by account ${client.label}`, res);
  return DocumentDetailSchema.parse(await res.json());
}

/**
 * Waits until version `versionNo` is ready and is the one the document shows (so it is active). Throws at once
 * when the version fails, with its error code.
 */
export function waitForActiveVersion(
  client: RemoteClient,
  documentId: string,
  versionNo: number,
  timeoutMs = READY_TIMEOUT_MS,
): Promise<DocumentDetail> {
  return poll(`version ${versionNo} of a document to become active`, timeoutMs, async () => {
    const detail = await getDocument(client, documentId);
    const version = detail.versions.find((v) => v.versionNo === versionNo);
    if (version?.status === "failed") {
      throw new Error(
        `version ${versionNo} failed with error code ${version.errorCode ?? "unknown"}`,
      );
    }
    return version?.status === "ready" && detail.versionNo === versionNo ? detail : undefined;
  });
}

/** Chunk text and page range, through the chunk route (the citation's own ids). */
export async function chunkOf(
  client: RemoteClient,
  documentId: string,
  chunkId: string,
): Promise<ChunkResponse["chunk"]> {
  const res = await send(client, "GET", `/api/documents/${documentId}/chunks/${chunkId}`);
  if (!res.ok()) throw await failure(`read chunk by account ${client.label}`, res);
  return ChunkResponseSchema.parse(await res.json()).chunk;
}

/** Deletes a document, then polls its receipt until it is verified (SRS 7.6: within ten minutes). */
export async function deleteAndVerify(
  client: RemoteClient,
  documentId: string,
): Promise<DeletionReceipt> {
  const res = await send(client, "DELETE", `/api/documents/${documentId}`);
  if (res.status() !== 202) throw await failure(`delete by account ${client.label}`, res);
  const { receiptId } = DeleteDocumentResponseSchema.parse(await res.json());
  tracked.delete(documentId);
  return waitForReceipt(client, receiptId);
}

export function waitForReceipt(client: RemoteClient, receiptId: string): Promise<DeletionReceipt> {
  return poll(`receipt ${receiptId} to verify`, RECEIPT_TIMEOUT_MS, async () => {
    const res = await send(client, "GET", `/api/receipts/${receiptId}`);
    if (!res.ok()) throw await failure(`read receipt by account ${client.label}`, res);
    const receipt = DeletionReceiptSchema.parse(await res.json());
    return receipt.status === "verified" ? receipt : undefined;
  });
}

/**
 * Deletes every document this run still holds, with its receipt verified. Call from afterAll: it also runs
 * after a failed test. A document already gone is skipped.
 */
export async function cleanupTracked(): Promise<void> {
  const failures: string[] = [];
  for (const [documentId, client] of [...tracked]) {
    try {
      const res = await send(client, "DELETE", `/api/documents/${documentId}`);
      if (res.status() === 404) {
        tracked.delete(documentId);
        continue;
      }
      if (res.status() !== 202)
        throw await failure(`cleanup delete by account ${client.label}`, res);
      const { receiptId } = DeleteDocumentResponseSchema.parse(await res.json());
      await waitForReceipt(client, receiptId);
      tracked.delete(documentId);
    } catch (err) {
      failures.push(`${documentId}: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `cleanup left ${failures.length} document(s) behind; delete them by hand. ${failures.join("; ")}`,
    );
  }
}

// ---- sources -----------------------------------------------------------------------------------

/** The account's built-in Uploads source (its id is the workspace id). */
export async function uploadsSourceOf(client: RemoteClient): Promise<Source> {
  const res = await send(client, "GET", "/api/sources");
  if (!res.ok()) throw await failure(`list sources by account ${client.label}`, res);
  const list = SourceListResponseSchema.parse(await res.json());
  const source = list.items.find((s) => s.type === "upload");
  if (!source) throw new Error(`account ${client.label} has no Uploads source`);
  return source;
}

// ---- conversations and answers -----------------------------------------------------------------

export async function createConversation(client: RemoteClient): Promise<Conversation> {
  const res = await send(client, "POST", "/api/conversations", json({}));
  if (res.status() !== 201)
    throw await failure(`create conversation by account ${client.label}`, res);
  return ConversationSchema.parse(await res.json());
}

export async function getConversation(
  client: RemoteClient,
  conversationId: string,
): Promise<ConversationDetailResponse> {
  const res = await send(client, "GET", `/api/conversations/${conversationId}`);
  if (!res.ok()) throw await failure(`read conversation by account ${client.label}`, res);
  return ConversationDetailResponseSchema.parse(await res.json());
}

/**
 * Asks one question in a conversation and reads the whole SSE stream. Fails on an error event (by its code) and on
 * any status other than 200. The stream is complete once the response body ends.
 */
export async function ask(
  client: RemoteClient,
  conversationId: string,
  question: string,
): Promise<Answer> {
  const res = await send(
    client,
    "POST",
    `/api/chat/${conversationId}/messages`,
    json({ question }),
  );
  if (!res.ok()) throw await failure(`question by account ${client.label}`, res);
  const events: ChatEvent[] = [];
  createSseParser((event) => events.push(event))(await res.text());
  const error = events.find((e) => e.event === "error");
  if (error?.event === "error") {
    throw new Error(
      `answer by account ${client.label} ended with error code ${error.data.error.code}`,
    );
  }
  const text = events.map((e) => (e.event === "token" ? e.data.text : "")).join("");
  const citations = events.flatMap((e) => (e.event === "citations" ? e.data.citations : []));
  const verdict = events.flatMap((e) => (e.event === "verdict" ? [e.data] : [])).at(-1);
  return { text, content: verdict?.content ?? text, status: verdict?.status ?? null, citations };
}

/** The raw response of any call, for the cross-workspace 404 checks. A JSON `body` or a raw `data` buffer. */
export function rawCall(
  client: RemoteClient,
  method: string,
  path: string,
  options: { body?: unknown; data?: Buffer; headers?: Record<string, string> } = {},
): Promise<APIResponse> {
  const jsonPart = options.body === undefined ? undefined : json(options.body);
  return send(client, method, path, {
    data: options.data ?? jsonPart?.data,
    headers: { ...jsonPart?.headers, ...options.headers },
  });
}
