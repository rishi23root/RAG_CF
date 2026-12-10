import { REDACTED_ANSWER, titleFromQuestion } from "@docchat/shared";
import { newId } from "../../lib/ids";
import { db } from "../client";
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

const UNTITLED = "Untitled";
// A message cites the document when its stored id list names it. Invalid JSON never matches (CASE skips json_each).
const CITES_DOCUMENT = `workspace_id = ? AND status != 'redacted' AND cited_document_ids IS NOT NULL
  AND CASE WHEN json_valid(cited_document_ids)
    THEN EXISTS (SELECT 1 FROM json_each(messages.cited_document_ids) WHERE json_each.value = ?)
    ELSE 0 END`;
const REDACT_BATCH = 50;

/** How many saved answers in this workspace cite the document and are not redacted yet. */
export async function countMessagesCiting(ctx: Ctx, documentId: string): Promise<number> {
  const row = await db()
    .prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${CITES_DOCUMENT}`)
    .bind(ctx.workspaceId, documentId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Redacts every answer that cites the document: the text becomes REDACTED_ANSWER and the citations go.
 * A conversation whose title was generated from its first question goes back to "Untitled"; a title the
 * user set stays. Returns how many answers were redacted.
 */
export async function redactMessagesCiting(ctx: Ctx, documentId: string): Promise<number> {
  const conversationIds = new Set<string>();
  let redacted = 0;
  // Batch by batch: a redacted row leaves the WHERE clause, so each select finds the next batch.
  for (;;) {
    const matches = await db()
      .prepare(`SELECT id, conversation_id FROM messages WHERE ${CITES_DOCUMENT} LIMIT ?`)
      .bind(ctx.workspaceId, documentId, REDACT_BATCH)
      .all<{ id: string; conversation_id: string }>();
    if (matches.results.length === 0) break;
    await db().batch(
      matches.results.map((row) =>
        db()
          .prepare(
            "UPDATE messages SET content = ?, status = 'redacted', citations_json = NULL WHERE id = ? AND workspace_id = ?",
          )
          .bind(REDACTED_ANSWER, row.id, ctx.workspaceId),
      ),
    );
    for (const row of matches.results) conversationIds.add(row.conversation_id);
    redacted += matches.results.length;
  }

  for (const conversationId of conversationIds) {
    const conversation = await getConversation(ctx, conversationId);
    if (!conversation || conversation.title === UNTITLED) continue;
    const firstUser = (await listMessages(ctx, conversationId)).find((m) => m.role === "user");
    if (firstUser && conversation.title === titleFromQuestion(firstUser.content)) {
      await updateConversation(ctx, conversationId, { title: UNTITLED });
    }
  }
  return redacted;
}
