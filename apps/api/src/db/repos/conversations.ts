import { titleFromQuestion } from "@docchat/shared";
import { newId } from "../../lib/ids";
import { deleteScoped, getScoped, insertScoped, listScoped, updateScoped } from "../scoped";
import type { ConversationRow, Ctx, MessageRow } from "../types";

export async function createConversation(
  ctx: Ctx,
  input?: { title?: string; scope_json?: string },
): Promise<ConversationRow> {
  const now = Date.now();
  const row: ConversationRow = {
    id: newId(),
    workspace_id: ctx.workspaceId,
    user_id: ctx.userId,
    title: input?.title ?? "Untitled",
    scope_json: input?.scope_json ?? '{"all":true}',
    created_at: now,
    updated_at: now,
  };
  const { workspace_id: _workspaceId, ...values } = row;
  await insertScoped(ctx, "conversations", values);
  return row;
}

export function getConversation(ctx: Ctx, id: string): Promise<ConversationRow | null> {
  return getScoped<ConversationRow>(ctx, "conversations", id);
}

export function listConversations(ctx: Ctx): Promise<ConversationRow[]> {
  return listScoped<ConversationRow>(ctx, "conversations", {}, "updated_at DESC, id DESC");
}

const CONVERSATION_PATCH = ["title", "scope_json"] as const;

export function updateConversation(
  ctx: Ctx,
  id: string,
  patch: Partial<Pick<ConversationRow, (typeof CONVERSATION_PATCH)[number]>>,
): Promise<boolean> {
  return updateScoped(ctx, "conversations", id, { ...patch, updated_at: Date.now() }, [
    ...CONVERSATION_PATCH,
    "updated_at",
  ]);
}

export function deleteConversation(ctx: Ctx, id: string): Promise<boolean> {
  return deleteScoped(ctx, "conversations", { id });
}

export async function createMessage(
  ctx: Ctx,
  input: {
    conversation_id: string;
    role: MessageRow["role"];
    content: string;
    status?: MessageRow["status"];
    citations_json?: string;
    cited_document_ids?: string;
    rewritten_query?: string;
    top_score?: number;
    model?: string;
    latency_ms?: number;
  },
): Promise<MessageRow | null> {
  const row: MessageRow = {
    id: newId(),
    workspace_id: ctx.workspaceId,
    conversation_id: input.conversation_id,
    role: input.role,
    content: input.content,
    status: input.status ?? "answered",
    citations_json: input.citations_json ?? null,
    cited_document_ids: input.cited_document_ids ?? null,
    rewritten_query: input.rewritten_query ?? null,
    top_score: input.top_score ?? null,
    model: input.model ?? null,
    latency_ms: input.latency_ms ?? null,
    feedback: null,
    created_at: Date.now(),
  };
  const { workspace_id: _workspaceId, ...values } = row;
  const inserted = await insertScoped(ctx, "messages", values, {
    table: "conversations",
    id: input.conversation_id,
  });
  if (!inserted) return null;
  // Every saved message bumps updated_at. The first user message names an "Untitled" conversation.
  const patch: Partial<Pick<ConversationRow, "title">> = {};
  if (input.role === "user") {
    const conversation = await getConversation(ctx, input.conversation_id);
    if (conversation?.title === "Untitled") {
      const messages = await listMessages(ctx, input.conversation_id);
      if (messages[0]?.id === row.id) patch.title = titleFromQuestion(input.content);
    }
  }
  await updateConversation(ctx, input.conversation_id, patch);
  return row;
}

export function getMessage(ctx: Ctx, id: string): Promise<MessageRow | null> {
  return getScoped<MessageRow>(ctx, "messages", id);
}

export function listMessages(ctx: Ctx, conversationId: string): Promise<MessageRow[]> {
  return listScoped<MessageRow>(
    ctx,
    "messages",
    { conversation_id: conversationId },
    "created_at, id",
  );
}

const MESSAGE_PATCH = [
  "content",
  "status",
  "citations_json",
  "cited_document_ids",
  "rewritten_query",
  "top_score",
  "model",
  "latency_ms",
  "feedback",
] as const;

export function updateMessage(
  ctx: Ctx,
  id: string,
  patch: Partial<Pick<MessageRow, (typeof MESSAGE_PATCH)[number]>>,
): Promise<boolean> {
  return updateScoped(ctx, "messages", id, patch, MESSAGE_PATCH);
}

export function deleteMessage(ctx: Ctx, id: string): Promise<boolean> {
  return deleteScoped(ctx, "messages", { id });
}
