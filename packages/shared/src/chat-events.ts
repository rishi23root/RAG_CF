// Wire contract of POST /api/chat/:conversationId/messages (SRS FR-33..42), shared by the web app
// and the answer API. The response is a Server-Sent Events stream; each `data:` line is JSON.
import { z } from "zod";
import { ApiErrorSchema } from "./api";
import { LIMITS } from "./limits";

const positiveInt = z.number().int().positive();

export const CitationSchema = z.object({
  n: positiveInt,
  documentId: z.string(),
  versionId: z.string(),
  versionNo: positiveInt,
  title: z.string(),
  pageStart: z.number().nullable(),
  pageEnd: z.number().nullable(),
  chunkId: z.string(),
  kind: z.enum(["text", "table"]),
  snippet: z.string().max(300),
  source: z.enum(["text", "ocr"]),
  // Set for a citation of a web page (FR-62): its address, and the section heading the passage sits under.
  url: z.string().max(2048).regex(/^https?:\/\//).optional(),
  headingPath: z.string().max(300).optional(),
});
export type Citation = z.infer<typeof CitationSchema>;

export const AskRequestSchema = z.strictObject({
  question: z.string().trim().min(1).max(LIMITS.maxQuestionChars),
});
export type AskRequest = z.infer<typeof AskRequestSchema>;

const EVENT_SCHEMAS = {
  // A repeated `answering` stage means the answer is being regenerated: the client clears the draft.
  status: z.object({ stage: z.enum(["retrieving", "reranking", "answering"]) }),
  token: z.object({ text: z.string() }),
  // On a refusal these are the closest passages, not an answer.
  citations: z.object({ citations: z.array(CitationSchema) }),
  verdict: z.object({
    status: z.enum(["answered", "partial", "refused"]),
    // 0-based indexes into splitSentences(final answer text).
    unsupportedSentences: z.array(z.number().int().nonnegative()).optional(),
    // The final answer text, when it differs from the streamed draft (e.g. renumbered markers).
    content: z.string().optional(),
    lowConfidence: z.boolean().optional(),
    reason: z.literal("unverified").optional(),
  }),
  done: z.object({ messageId: z.string() }),
  error: ApiErrorSchema,
};

type EventName = keyof typeof EVENT_SCHEMAS;
export type ChatEvent = {
  [K in EventName]: { event: K; data: z.infer<(typeof EVENT_SCHEMAS)[K]> };
}[EventName];

/** Null for an unknown event name, bad JSON or a bad shape. */
export function parseChatEvent(event: string, data: string): ChatEvent | null {
  if (!Object.hasOwn(EVENT_SCHEMAS, event)) return null;
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return null;
  }
  const result = EVENT_SCHEMAS[event as EventName].safeParse(json);
  return result.success ? ({ event, data: result.data } as ChatEvent) : null;
}

/** Feed it decoded text in any chunk sizes; it calls onEvent once per complete, valid event. */
export function createSseParser(onEvent: (event: ChatEvent) => void): (chunk: string) => void {
  let buffer = "";
  return (chunk) => {
    const blocks = (buffer + chunk).split(/\r?\n\r?\n/);
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      let name = "message";
      const data: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        const field = /^(event|data):\s?(.*)$/.exec(line); // comment lines start with ":"
        if (field?.[1] === "event") name = field[2] ?? "";
        else if (field) data.push(field[2] ?? "");
      }
      const parsed = parseChatEvent(name, data.join("\n"));
      if (parsed) onEvent(parsed);
    }
  };
}

export interface Sentence {
  start: number;
  end: number;
  text: string;
}

const FENCE = /^\s*(```|~~~)/;
const SEPARATOR_ROW = /^[\s|:-]*$/; // also blank lines and thematic breaks
const LINE_PREFIX = /^(?:\s|>|#{1,6}\s|(?:[-*+]|\d+[.)])\s)*/;
// End punctuation, closing quotes, brackets or emphasis, then any citation markers.
const SENTENCE_END = /[.!?]+["'”’)\]*_]*(?:\s*\[\d+\])*(?=\s|$)/g;

/** The sentences `unsupportedSentences` indexes refer to. Offsets are into `markdown`. */
export function splitSentences(markdown: string): Sentence[] {
  const sentences: Sentence[] = [];
  const add = (from: number, to: number) => {
    const raw = markdown.slice(from, to);
    const text = raw.trim();
    if (!text) return;
    const start = from + raw.length - raw.trimStart().length;
    sentences.push({ start, end: start + text.length, text });
  };
  let offset = 0;
  for (const line of markdown.split("\n")) {
    const lineStart = offset;
    offset += line.length + 1;
    if (FENCE.test(line) || SEPARATOR_ROW.test(line)) continue;
    const prefix = LINE_PREFIX.exec(line)?.[0].length ?? 0;
    let from = prefix;
    if (line[from] === "|") {
      add(lineStart + from + 1, lineStart + line.length); // a table row is one sentence
      continue;
    }
    for (const match of line.slice(prefix).matchAll(SENTENCE_END)) {
      const to = prefix + match.index + match[0].length;
      add(lineStart + from, lineStart + to);
      from = to;
    }
    add(lineStart + from, lineStart + line.length);
  }
  return sentences;
}
