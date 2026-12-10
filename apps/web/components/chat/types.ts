import type { Message } from "@docchat/shared";
import { CitationSchema, type Citation } from "./events";

export interface ChatMessage {
  key: string;
  role: "user" | "assistant";
  content: string;
  /** "pending" until a verdict arrives. */
  status: Message["status"] | "pending";
  citations: Citation[];
  /** Indexes into splitSentences(content). */
  unsupported: number[];
  lowConfidence: boolean;
  unverified: boolean;
  /** Still streaming. */
  busy: boolean;
  stage: string | null;
  failure: { message: string; requestId: string | null } | null;
}

export function newMessage(
  fields: Pick<ChatMessage, "key" | "role"> & Partial<ChatMessage>,
): ChatMessage {
  return {
    content: "",
    status: "pending",
    citations: [],
    unsupported: [],
    lowConfidence: false,
    unverified: false,
    busy: false,
    stage: null,
    failure: null,
    ...fields,
  };
}

export function fromHistory(message: Message): ChatMessage {
  return newMessage({
    key: message.id,
    role: message.role,
    content: message.content,
    status: message.status,
    citations: message.citations.flatMap((raw) => {
      const parsed = CitationSchema.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    }),
  });
}
