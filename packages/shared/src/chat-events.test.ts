import { describe, expect, it } from "vitest";
import {
  AskRequestSchema,
  CitationSchema,
  createSseParser,
  parseChatEvent,
  splitSentences,
  type ChatEvent,
} from "./chat-events";

const texts = (markdown: string) => splitSentences(markdown).map((s) => s.text);

describe("splitSentences", () => {
  it("keeps markers with their sentence, before or after the full stop", () => {
    expect(texts("The fee is 20 [1]. It is due monthly.[2][3] Late fees apply [1].")).toEqual([
      "The fee is 20 [1].",
      "It is due monthly.[2][3]",
      "Late fees apply [1].",
    ]);
    expect(texts('He said "stop." [1] Then left!')).toEqual(['He said "stop." [1]', "Then left!"]);
  });

  it("does not split inside a decimal", () => {
    expect(texts("The rate is 5.5 percent [1].")).toEqual(["The rate is 5.5 percent [1]."]);
  });

  it("drops headings, list and quote prefixes, blank lines and fences", () => {
    const markdown = "## Terms\n\n- First item. Second one.\n2. Third\n> Quoted?\n```\n```\n";
    expect(texts(markdown)).toEqual(["Terms", "First item.", "Second one.", "Third", "Quoted?"]);
  });

  it("treats a table row as one sentence and skips the separator row", () => {
    expect(texts("| Plan | Fee |\n| --- | :-: |\n| A. B | 5 [1] |")).toEqual([
      "Plan | Fee |",
      "A. B | 5 [1] |",
    ]);
  });

  it("returns offsets into the input", () => {
    const markdown = "Intro.\n\n- One. Two [1].\r\n";
    for (const s of splitSentences(markdown)) {
      expect(markdown.slice(s.start, s.end)).toBe(s.text);
    }
  });
});

const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

describe("createSseParser", () => {
  const stream =
    ": keep-alive\r\n\r\n" +
    'event: status\r\ndata: {"stage":"retrieving"}\r\n\r\n' +
    frame("token", { text: "a\n\nb" }) +
    frame("done", { messageId: "m1" });

  it.each([1, 3, 7, 1000])("reads a stream cut every %i characters", (size) => {
    const events: ChatEvent[] = [];
    const push = createSseParser((e) => events.push(e));
    for (let i = 0; i < stream.length; i += size) push(stream.slice(i, i + size));
    expect(events).toEqual([
      { event: "status", data: { stage: "retrieving" } },
      { event: "token", data: { text: "a\n\nb" } },
      { event: "done", data: { messageId: "m1" } },
    ]);
  });

  it("ignores unknown names, bad JSON and bad shapes", () => {
    expect(parseChatEvent("other", "{}")).toBeNull();
    expect(parseChatEvent("toString", "{}")).toBeNull();
    expect(parseChatEvent("token", "{")).toBeNull();
    expect(parseChatEvent("token", '{"text":1}')).toBeNull();
    expect(parseChatEvent("verdict", '{"status":"maybe"}')).toBeNull();
  });
});

describe("AskRequestSchema", () => {
  it("trims and bounds the question", () => {
    expect(AskRequestSchema.parse({ question: "  hi " })).toEqual({ question: "hi" });
    expect(AskRequestSchema.safeParse({ question: "   " }).success).toBe(false);
    expect(AskRequestSchema.safeParse({ question: "x".repeat(2001) }).success).toBe(false);
    expect(AskRequestSchema.safeParse({ question: "hi", extra: 1 }).success).toBe(false);
  });
});

describe("CitationSchema", () => {
  const base = {
    n: 1,
    documentId: "doc-1",
    versionId: "ver-1",
    versionNo: 1,
    title: "Guide",
    pageStart: null,
    pageEnd: null,
    chunkId: "chunk-1",
    kind: "text" as const,
    snippet: "The fee is 42.",
    source: "text" as const,
  };

  it("parses a citation of a web page with its URL and section heading", () => {
    const citation = { ...base, url: "https://docs.example.com/guide", headingPath: "Guide > Fees" };
    expect(CitationSchema.safeParse(citation).success).toBe(true);
  });

  it("refuses a URL that is not http or https", () => {
    const citation = { ...base, url: "javascript:alert(1)" };
    expect(CitationSchema.safeParse(citation).success).toBe(false);
  });

  it("still parses a citation without the optional URL and heading", () => {
    expect(CitationSchema.safeParse(base).success).toBe(true);
  });
});
