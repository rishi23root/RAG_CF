import { describe, expect, it } from "vitest";
import { INSIGHT_LIMITS, INSIGHT_SYSTEM_PROMPT, buildInsightMessages, selectInsightChunks, type InsightChunk } from "./insights";

function chunk(ordinal: number, over: Partial<InsightChunk> = {}): InsightChunk {
  return {
    id: `c${ordinal}`,
    ordinal,
    kind: "text",
    pageStart: Math.floor(ordinal / 10) + 1,
    headingPath: null,
    text: `Excerpt ${ordinal} text.`,
    tokenCount: 500,
    ...over,
  };
}

const sumTokens = (chunks: InsightChunk[]) => chunks.reduce((sum, c) => sum + c.tokenCount, 0);

describe("selectInsightChunks", () => {
  it("keeps the token sum within 12000 for a long document of large chunks", () => {
    const picked = selectInsightChunks(Array.from({ length: 120 }, (_, i) => chunk(i)));
    expect(picked.length).toBeLessThan(INSIGHT_LIMITS.maxChunks);
    expect(sumTokens(picked)).toBeLessThanOrEqual(INSIGHT_LIMITS.maxPromptTokens);
  });

  it("sends at most 40 chunks when the chunks are small", () => {
    const picked = selectInsightChunks(Array.from({ length: 100 }, (_, i) => chunk(i, { tokenCount: 50 })));
    expect(picked.length).toBe(INSIGHT_LIMITS.maxChunks);
    expect(sumTokens(picked)).toBeLessThanOrEqual(INSIGHT_LIMITS.maxPromptTokens);
  });

  it("keeps the first chunk of every heading and every table", () => {
    const chunks = Array.from({ length: 120 }, (_, i) =>
      chunk(i, {
        headingPath: i % 10 === 0 ? `Section ${i}` : null,
        kind: i % 25 === 3 ? "table" : "text",
      }),
    );
    const ordinals = new Set(selectInsightChunks(chunks).map((c) => c.ordinal));
    for (let i = 0; i < 120; i += 10) expect(ordinals.has(i)).toBe(true);
    for (const i of [3, 28, 53, 78, 103]) expect(ordinals.has(i)).toBe(true);
  });

  it("returns the chunks in ordinal order", () => {
    const chunks = Array.from({ length: 120 }, (_, i) => chunk(119 - i));
    const ordinals = selectInsightChunks(chunks).map((c) => c.ordinal);
    expect(ordinals).toEqual([...ordinals].sort((a, b) => a - b));
  });

  it("sends a whole short document", () => {
    const chunks = Array.from({ length: 5 }, (_, i) => chunk(i, { tokenCount: 100, headingPath: i === 2 ? "Part" : null }));
    expect(selectInsightChunks(chunks).map((c) => c.id)).toEqual(chunks.map((c) => c.id));
  });

  it("returns nothing for no chunks", () => {
    expect(selectInsightChunks([])).toEqual([]);
  });
});

describe("selectInsightChunks, measured in the messages", () => {
  it("keeps the whole prompt within the token budget, counted in characters", () => {
    // Each chunk's text is four characters per token, and most chunks have a heading.
    const chunks = Array.from({ length: 120 }, (_, i) =>
      chunk(i, {
        tokenCount: 500,
        headingPath: `Section ${i} > Part ${i % 7}`,
        text: "x".repeat(500 * 4),
        kind: i % 25 === 3 ? "table" : "text",
      }),
    );
    const messages = buildInsightMessages(selectInsightChunks(chunks));
    const characters = messages.reduce((sum, m) => sum + m.content.length, 0);
    expect(Math.ceil(characters / 4)).toBeLessThanOrEqual(INSIGHT_LIMITS.maxPromptTokens);
  });
});

describe("buildInsightMessages", () => {
  it("labels each excerpt with its number, page, table kind and heading", () => {
    const messages = buildInsightMessages([
      chunk(0, { headingPath: "Intro > Scope", text: "First text." }),
      chunk(1, { kind: "table", pageStart: 2, text: "| a | b |" }),
      chunk(2, { pageStart: null, text: "No page." }),
    ]);
    expect(messages[0]).toEqual({ role: "system", content: INSIGHT_SYSTEM_PROMPT });
    expect(messages[1]?.role).toBe("user");
    expect(messages[1]?.content).toBe(
      "Excerpts:\n\n[1] (p. 1) Intro > Scope\nFirst text.\n\n[2] (p. 2, table)\n| a | b |\n\n[3] (p. -)\nNo page.",
    );
  });
});
