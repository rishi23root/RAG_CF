import {
  ApiErrorSchema,
  ConversationDetailResponseSchema,
  ConversationListResponseSchema,
  ConversationSchema,
  type Conversation,
  type ConversationDetailResponse,
  type Scope,
} from "@docchat/shared";
import { z } from "zod";

export class ChatFailure extends Error {
  readonly status: number;
  readonly requestId: string | null;

  constructor(message: string, status = 0, requestId: string | null = null) {
    super(message);
    this.status = status;
    this.requestId = requestId;
  }
}

const NETWORK_MESSAGE = "Could not reach the server. Check your connection.";

async function failureOf(res: Response): Promise<ChatFailure> {
  const body: unknown = await res.json().catch(() => null);
  const parsed = ApiErrorSchema.safeParse(body);
  if (parsed.success) {
    return new ChatFailure(parsed.data.error.message, res.status, parsed.data.error.requestId);
  }
  const message =
    res.status === 429
      ? "Too many questions. Wait a minute and try again."
      : "Something went wrong.";
  return new ChatFailure(message, res.status);
}

/** A same-origin request that throws ChatFailure, and leaves for sign-in on 401. */
export async function send(input: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(input, { credentials: "same-origin", cache: "no-store", ...init });
  } catch {
    throw new ChatFailure(NETWORK_MESSAGE);
  }
  if (res.status === 401) window.location.assign("/sign-in");
  if (!res.ok) throw await failureOf(res);
  return res;
}

export const jsonRequest = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const url = (id: string) => `/api/conversations/${encodeURIComponent(id)}`;

export async function listConversations(): Promise<Conversation[]> {
  const res = await send("/api/conversations");
  return ConversationListResponseSchema.parse(await res.json()).items;
}

export async function getConversation(id: string): Promise<ConversationDetailResponse> {
  const res = await send(url(id));
  return ConversationDetailResponseSchema.parse(await res.json());
}

export async function createConversation(scope: Scope): Promise<Conversation> {
  const res = await send("/api/conversations", jsonRequest("POST", { scope }));
  return ConversationSchema.parse(await res.json());
}

export async function updateConversation(
  id: string,
  patch: { title?: string; scope?: Scope },
): Promise<void> {
  await send(url(id), jsonRequest("PATCH", patch));
}

export async function deleteConversation(id: string): Promise<void> {
  await send(url(id), { method: "DELETE" });
}

// The documents API has no insights yet, so the field is optional and read leniently.
const InsightsSchema = z.object({
  insights: z.object({ questions: z.array(z.string()).optional() }).optional(),
});

export async function suggestedQuestions(documentId: string): Promise<string[]> {
  const res = await send(`/api/documents/${encodeURIComponent(documentId)}`);
  const body: unknown = await res.json();
  const parsed = InsightsSchema.safeParse(body);
  return parsed.success ? (parsed.data.insights?.questions ?? []) : [];
}

export const messageOf = (err: unknown): string =>
  err instanceof Error ? err.message : "Something went wrong.";
