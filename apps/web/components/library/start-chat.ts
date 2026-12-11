import { createConversation } from "@/components/chat/api";
import { setPendingQuestion } from "./pending-question";

// A repeat of the same request while it is in flight gets the same conversation, not a second one.
// Keyed by the documents and the question, so a click on another document starts its own chat.
const inFlight = new Map<string, Promise<string>>();

/** Creates a chat scoped to these documents and returns its id. A question is asked once the chat opens. */
export function startChat(documentIds: string[], question?: string): Promise<string> {
  const key = JSON.stringify([documentIds, question ?? null]);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const request = (async () => {
    try {
      const conversation = await createConversation({ documentIds });
      if (question) setPendingQuestion(conversation.id, question);
      return conversation.id;
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, request);
  return request;
}
