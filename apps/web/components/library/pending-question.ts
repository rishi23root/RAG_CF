// The question a suggested-question click hands to its new chat. It lives in module memory only:
// a reload loses it, and a link can never carry it.
let pending: { conversationId: string; question: string } | null = null;

export function setPendingQuestion(conversationId: string, question: string): void {
  pending = { conversationId, question };
}

/** Returns the pending question for this conversation once, then clears it. */
export function takePendingQuestion(conversationId: string): string | null {
  if (pending?.conversationId !== conversationId) return null;
  const { question } = pending;
  pending = null;
  return question;
}
