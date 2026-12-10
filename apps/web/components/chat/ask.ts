import { ChatFailure, jsonRequest, send } from "./api";
import { createSseParser, type ChatEvent } from "./events";
import type { ChatMessage } from "./types";

const STAGES = {
  retrieving: "Searching your documents…",
  reranking: "Ranking passages…",
  answering: "Writing the answer…",
};

const CUT_OFF = "The answer was cut off. Check your connection and ask again.";

/** A failed answer keeps nothing that was never verified. */
export function failed(message: ChatMessage, err: unknown): ChatMessage {
  const failure =
    err instanceof ChatFailure
      ? { message: err.message, requestId: err.requestId }
      : { message: CUT_OFF, requestId: null };
  const content = message.status === "pending" ? "" : message.content;
  return { ...message, content, busy: false, stage: null, failure };
}

/** Sends the question and feeds each stream event into the answer message. */
export async function streamAnswer(
  conversationId: string,
  question: string,
  signal: AbortSignal,
  update: (change: (message: ChatMessage) => ChatMessage) => void,
): Promise<void> {
  const res = await send(`/api/chat/${encodeURIComponent(conversationId)}/messages`, {
    ...jsonRequest("POST", { question }),
    signal,
  });
  if (!res.body) throw new ChatFailure(CUT_OFF);

  let finished = false;
  let answering = false;
  const apply = (event: ChatEvent) => {
    if (finished) return;
    switch (event.event) {
      case "status": {
        const regenerating = event.data.stage === "answering" && answering;
        answering ||= event.data.stage === "answering";
        update((m) => ({
          ...m,
          stage: STAGES[event.data.stage],
          content: regenerating ? "" : m.content,
          citations: regenerating ? [] : m.citations,
        }));
        break;
      }
      case "token":
        update((m) => ({ ...m, content: m.content + event.data.text }));
        break;
      case "citations":
        update((m) => ({ ...m, citations: event.data.citations }));
        break;
      case "verdict":
        update((m) => ({
          ...m,
          status: event.data.status,
          content: event.data.status === "refused" ? "" : (event.data.content ?? m.content),
          unsupported: event.data.unsupportedSentences ?? [],
          lowConfidence: event.data.lowConfidence ?? false,
          unverified: event.data.reason === "unverified",
          stage: null,
        }));
        break;
      case "done":
        finished = true;
        update((m) => ({ ...m, busy: false, stage: null }));
        break;
      case "error": {
        finished = true;
        const { message, requestId } = event.data.error;
        update((m) => failed(m, new ChatFailure(message, 0, requestId)));
        break;
      }
    }
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const push = createSseParser(apply);
  while (!finished) {
    const { done, value } = await reader.read();
    if (done) break;
    push(decoder.decode(value, { stream: true }));
  }
  if (!finished) throw new ChatFailure(CUT_OFF);
  void reader.cancel().catch(() => undefined);
}
