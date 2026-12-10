import { describe, expect, it } from "vitest";
import type { Block } from "../parse/types";
import { type Chunk, type ChunkPage, chunkBlocks } from "./chunk";

const MAX = 700;
const bbox = { x: 0, y: 0, width: 0, height: 0 };
const tokens = (s: string): number => Math.ceil(s.length / 4);

const para = (text: string): Block => ({ type: "para", text, bbox });
const heading = (level: number, text: string): Block => ({ type: "heading", level, text, bbox });
const table = (rows: string[][], caption: string, page = 1): Block => ({
  type: "table",
  rows,
  caption,
  page_start: page,
  page_end: page,
  bbox,
});
const page = (n: number, blocks: Block[], scanned = false): ChunkPage => ({
  page: n,
  blocks,
  scanned,
});

/** Sentences of about 16 tokens each, numbered so each is unique. */
function sentences(count: number, from = 1): string {
  return Array.from(
    { length: count },
    (_, i) => `Sentence ${from + i} describes one fact about the fund in plain words.`,
  ).join(" ");
}

const FEE_ROWS: string[][] = [
  ["Plan", "Monthly fee", "Setup fee"],
  ...Array.from({ length: 212 }, (_, i) => [`Plan ${i + 1}`, `$${i + 1}.00`, `$${i + 10}.00`]),
];

describe("chunkBlocks: sizes", () => {
  it("never produces a text chunk over 700 tokens", () => {
    const chunks = chunkBlocks([page(1, [para(sentences(300))])], { title: "Guide" });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.tokenCount).toBeLessThanOrEqual(MAX);
      expect(tokens(c.text)).toBeLessThanOrEqual(MAX);
    }
  });

  it("keeps chunks under 700 tokens when a sentence has no punctuation", () => {
    const longWords = "word ".repeat(1000).trim();
    const hardCut = "x".repeat(5000);
    const chunks = chunkBlocks([page(1, [para(longWords), para(hardCut)])], { title: "Guide" });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(tokens(c.text)).toBeLessThanOrEqual(MAX);
  });

  it("keeps overlap plus a carried heading under 700 tokens", () => {
    const sentence = (i: number): string => `S${i} ${"fact ".repeat(45)}end. `;
    const body = Array.from({ length: 8 }, (_, i) => sentence(i + 1)).join("");
    const chunks = chunkBlocks(
      [
        page(1, [
          para(body),
          heading(3, "Sub heading here"),
          para(`A${" word".repeat(462)}.`),
        ]),
      ],
      { title: "Guide" },
    );
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(MAX);
  });
});

/** The longest suffix of `prev` that `next` starts with. */
function sharedTail(prev: string, next: string): string {
  let best = "";
  for (let n = 1; n <= Math.min(prev.length, next.length); n += 1) {
    const suffix = prev.slice(prev.length - n);
    if (next.startsWith(suffix)) best = suffix;
  }
  return best;
}

describe("chunkBlocks: a last sentence too long to overlap", () => {
  const sentenceOf = (i: number, tokensEach: number): string =>
    `S${i} ${"fact ".repeat(Math.round((4 * tokensEach - 8) / 5))}end. `;

  it.each([125, 150, 570])(
    "shares a word-aligned tail of about 60 tokens when each sentence is %i tokens",
    (tokensEach) => {
      const text = Array.from({ length: 12 }, (_, i) => sentenceOf(i + 1, tokensEach)).join("");
      const chunks = chunkBlocks([page(1, [para(text)])], { title: "Guide" });
      expect(chunks.length).toBeGreaterThan(1);
      for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(MAX);
      for (let i = 0; i + 1 < chunks.length; i += 1) {
        const prev = chunks[i]!.text;
        const shared = sharedTail(prev, chunks[i + 1]!.text);
        expect(tokens(shared)).toBeGreaterThanOrEqual(50);
        expect(tokens(shared)).toBeLessThanOrEqual(60);
        expect(/\s/.test(prev.charAt(prev.length - shared.length - 1))).toBe(true);
      }
    },
  );

  it("fills a short overlap with the tail of the sentence before", () => {
    const lengths = [118, 118, 93, 118, 5, 100, 100];
    const text = lengths.map((t, i) => `S${i + 1} ${"w ".repeat(2 * t - 2)}x. `).join("");
    const chunks = chunkBlocks([page(1, [para(text)])], { title: "Guide" });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(MAX);
    for (let i = 0; i + 1 < chunks.length; i += 1) {
      const prev = chunks[i]!.text;
      const shared = sharedTail(prev, chunks[i + 1]!.text);
      expect(tokens(shared)).toBeGreaterThanOrEqual(60);
      expect(tokens(shared)).toBeLessThanOrEqual(120);
      expect(/\s/.test(prev.charAt(prev.length - shared.length - 1))).toBe(true);
    }
  });

  it("shares a tail when the last sentence ends in a 600-character word", () => {
    const text = Array.from(
      { length: 4 },
      (_, i) => `S${i + 1} ${"fact ".repeat(100)}${"z".repeat(600)}. `,
    ).join("");
    const chunks = chunkBlocks([page(1, [para(text)])], { title: "Guide" });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(MAX);
    for (let i = 0; i + 1 < chunks.length; i += 1) {
      const shared = sharedTail(chunks[i]!.text, chunks[i + 1]!.text);
      expect(tokens(shared)).toBeGreaterThanOrEqual(50);
      expect(tokens(shared)).toBeLessThanOrEqual(60);
    }
  });
});

describe("chunkBlocks: heading budget and text", () => {
  it("keeps a run of headings under 700 tokens", () => {
    const headings = Array.from({ length: 200 }, (_, i) => heading(3, `Heading ${i}`));
    const chunks = chunkBlocks([page(1, [...headings, para("Body text.")])], { title: "Guide" });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(MAX);
  });

  it("keeps a very long heading as a heading with a short label and all its words", () => {
    const words = Array.from({ length: 500 }, (_, i) => `term${i}`);
    const chunks = chunkBlocks([page(1, [heading(2, words.join(" "))])], { title: "Guide" });
    for (const c of chunks) {
      expect(c.tokenCount).toBeLessThanOrEqual(MAX);
      expect(c.headingPath.startsWith("term0 term1")).toBe(true);
      expect(tokens(c.headingPath)).toBeLessThanOrEqual(61);
    }
    const seen = new Set(chunks.flatMap((c) => c.text.split(/\s+/)));
    for (const w of words) expect(seen.has(w)).toBe(true);
  });

  it("budgets headings carried into the next chunk", () => {
    const headings = Array.from({ length: 40 }, (_, i) => heading(3, `Heading ${i}`));
    const long = `A${" word".repeat(455)}.`;
    const chunks = chunkBlocks([page(1, [para("Short opening."), ...headings, para(long)])], {
      title: "Guide",
    });
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(MAX);
    const all = chunks.map((c) => c.text).join("\n");
    for (let i = 0; i < 40; i += 1) expect(all).toContain(`### Heading ${i}\n`);
  });

  it("treats a long level 1 heading as a boundary and a path entry", () => {
    const title = `Terms ${"and conditions of the plan ".repeat(9)}apply`;
    expect(title.length).toBeGreaterThan(240);
    const chunks = chunkBlocks(
      [
        page(1, [
          heading(1, "Benefits"),
          para("Benefits body text."),
          heading(1, title),
          para("Terms body text."),
          table(FEE_ROWS.slice(0, 3), "Table: Fee schedule (page 1)"),
        ]),
      ],
      { title: "Guide" },
    );
    const benefits = chunks.find((c) => c.text.includes("Benefits body"));
    const terms = chunks.find((c) => c.text.includes("Terms body"));
    expect(benefits).toBeDefined();
    expect(benefits!.text).not.toContain("Terms");
    expect(terms!.text).toContain(`# ${title}`);
    expect(terms!.headingPath.startsWith("Terms and conditions")).toBe(true);
    expect(terms!.headingPath.length).toBeLessThan(title.length);
    const tableChunk = chunks.find((c) => c.kind === "table");
    expect(tableChunk!.headingPath).toBe(terms!.headingPath);
  });

  it("never splits a surrogate pair in a long word", () => {
    const chunks = chunkBlocks([page(1, [para(`a${"😀".repeat(3000)}`)])], { title: "Guide" });
    expect(chunks.length).toBeGreaterThan(1);
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    for (const c of chunks) {
      expect(lone.test(c.text)).toBe(false);
      expect(c.tokenCount).toBeLessThanOrEqual(MAX);
    }
  });
});

describe("chunkBlocks: overlap", () => {
  it("overlaps consecutive text chunks by 60 to 120 tokens, starting on a sentence", () => {
    const chunks = chunkBlocks([page(1, [para(sentences(200))])], { title: "Guide" });
    expect(chunks.length).toBeGreaterThan(2);
    for (let i = 0; i + 1 < chunks.length; i += 1) {
      const current = chunks[i]!.text;
      const next = chunks[i + 1]!.text;
      expect(next.startsWith("Sentence ")).toBe(true);
      const start = current.indexOf(next.slice(0, 20));
      expect(start).toBeGreaterThan(0);
      const shared = current.slice(start);
      expect(next.startsWith(shared)).toBe(true);
      expect(tokens(shared)).toBeGreaterThanOrEqual(60);
      expect(tokens(shared)).toBeLessThanOrEqual(120);
    }
  });
});

describe("chunkBlocks: headings", () => {
  it("never puts content from both sides of a level 1 or 2 heading in one chunk", () => {
    const chunks = chunkBlocks(
      [
        page(1, [
          heading(1, "Alpha section"),
          para("Alpha body text."),
          heading(2, "Beta part"),
          para("Beta body text."),
        ]),
      ],
      { title: "Guide" },
    );
    const withAlpha = chunks.filter((c) => c.text.includes("Alpha body"));
    expect(withAlpha).toHaveLength(1);
    expect(withAlpha[0]!.text).not.toContain("Beta");
    expect(chunks.some((c) => c.text.includes("Beta body"))).toBe(true);
  });

  it("does not split at a level 3 heading", () => {
    const chunks = chunkBlocks(
      [page(1, [heading(1, "Top"), para("First point."), heading(3, "Deep"), para("Second point.")])],
      { title: "Guide" },
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toContain("First point.");
    expect(chunks[0]!.text).toContain("Second point.");
  });

  it("keeps a heading-only final section", () => {
    const chunks = chunkBlocks(
      [page(1, [heading(1, "Intro"), para("Some text."), heading(2, "Final Section")])],
      { title: "Guide" },
    );
    expect(chunks.some((c) => c.text.includes("## Final Section"))).toBe(true);
  });

  it("gives contextPrefix in the exact form", () => {
    const chunks = chunkBlocks(
      [page(1, [heading(1, "Section 4"), heading(2, "4.2 Fees"), para("Fees apply.")])],
      { title: "Fee Guide" },
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.headingPath).toBe("Section 4 > 4.2 Fees");
    expect(chunks[0]!.contextPrefix).toBe("Fee Guide › Section 4 > 4.2 Fees (page 1)");
  });

  it("uses the title and page alone when there is no heading yet", () => {
    const chunks = chunkBlocks([page(2, [para("Plain opening.")])], { title: "Guide" });
    expect(chunks[0]!.headingPath).toBe("");
    expect(chunks[0]!.contextPrefix).toBe("Guide (page 2)");
  });
});

describe("chunkBlocks: pages and kinds", () => {
  it("gives the page start and end of a text chunk spanning two pages", () => {
    const chunks = chunkBlocks(
      [page(1, [para("Page one sentence.")]), page(2, [para("Page two sentence.")])],
      { title: "Guide" },
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.pageStart).toBe(1);
    expect(chunks[0]!.pageEnd).toBe(2);
  });

  it("marks text from a scanned page as ocr", () => {
    const chunks = chunkBlocks([page(1, [para("Scanned words.")], true)], { title: "Guide" });
    expect(chunks[0]!.kind).toBe("ocr");
  });
});

describe("chunkBlocks: tables", () => {
  it("splits a 212 row table into parts that repeat the caption and header", () => {
    const caption = "Table: Fee schedule (page 3)";
    const chunks = chunkBlocks([page(3, [table(FEE_ROWS, caption, 3)])], { title: "Guide" });
    expect(chunks.length).toBeGreaterThan(1);

    let expectedFirst = 1;
    for (const c of chunks) {
      expect(c.kind).toBe("table");
      expect(c.tokenCount).toBeLessThanOrEqual(600);
      const [firstLine = ""] = c.text.split("\n");
      const match = /^Table: Fee schedule \(page 3\) \(rows (\d+)-(\d+) of 212\)$/.exec(firstLine);
      expect(match).not.toBeNull();
      expect(c.text).toContain("| Plan | Monthly fee | Setup fee |");
      const first = Number(match![1]);
      const last = Number(match![2]);
      expect(first).toBe(expectedFirst);
      expect(last).toBeGreaterThanOrEqual(first);
      expectedFirst = last + 1;
    }
    expect(expectedFirst - 1).toBe(212);
  });

  it("writes the column description line in table chunks", () => {
    const chunks = chunkBlocks(
      [page(1, [table(FEE_ROWS.slice(0, 3), "Table: Fee schedule (page 1)")])],
      { title: "Guide" },
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).not.toHaveProperty("description");
    expect(chunks[0]!.text.split("\n")).toContain(
      "Table 'Fee schedule' columns: Plan, Monthly fee, Setup fee",
    );
  });

  it("keeps paragraph text out of table chunks", () => {
    const chunks = chunkBlocks(
      [
        page(1, [
          para("Before paragraph text."),
          table(FEE_ROWS.slice(0, 3), "Table: Fee schedule (page 1)"),
          para("After paragraph text."),
        ]),
      ],
      { title: "Guide" },
    );
    const tableChunks = chunks.filter((c) => c.kind === "table");
    expect(tableChunks).toHaveLength(1);
    expect(tableChunks[0]!.text).not.toContain("paragraph text");
  });

  it("keeps a header-only table wider than 700 tokens as one chunk", () => {
    const header = Array.from({ length: 300 }, (_, i) => `Column ${i}`);
    const chunks = chunkBlocks([page(1, [table([header], "Table: Wide (page 1)")])], {
      title: "Guide",
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.kind).toBe("table");
    expect(chunks[0]!.text.startsWith("Table: Wide (page 1)\n\n| Column 0 |")).toBe(true);
    expect(chunks[0]!.text).toContain("Column 299");
  });

  it("emits nothing for a table with no rows", () => {
    expect(chunkBlocks([page(1, [table([], "Table: Empty (page 1)")])], { title: "Guide" })).toEqual(
      [],
    );
  });
});

describe("chunkBlocks: headings before tables", () => {
  it("keeps the text of a heading run that a table follows", () => {
    const chunks = chunkBlocks(
      [
        page(1, [
          heading(2, "Fees"),
          heading(3, "Total due: 4,200 USD"),
          heading(3, "Charges"),
          table(FEE_ROWS.slice(0, 3), "Table: Fee schedule (page 1)"),
        ]),
      ],
      { title: "Guide" },
    );
    expect(chunks.some((c) => c.text.includes("4,200"))).toBe(true);
  });

  it("adds no extra chunk for a heading right before its table", () => {
    const chunks = chunkBlocks(
      [page(1, [heading(2, "Fees"), table(FEE_ROWS.slice(0, 3), "Table: Fee schedule (page 1)")])],
      { title: "Guide" },
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.kind).toBe("table");
    expect(chunks[0]!.headingPath).toBe("Fees");
  });
});

describe("chunkBlocks: ordering", () => {
  it("numbers chunks from 0 in reading order across text, table and text", () => {
    const chunks: Chunk[] = chunkBlocks(
      [
        page(1, [
          para("First text."),
          table(FEE_ROWS.slice(0, 3), "Table: Fee schedule (page 1)"),
          para("Last text."),
        ]),
      ],
      { title: "Guide" },
    );
    expect(chunks.map((c) => c.ordinal)).toEqual([0, 1, 2]);
    expect(chunks.map((c) => c.kind)).toEqual(["text", "table", "text"]);
    expect(chunks[0]!.text).toContain("First text.");
    expect(chunks[2]!.text).toContain("Last text.");
  });
});

describe("chunkBlocks: generated documents", () => {
  /** Small seeded generator (mulberry32) so every run sees the same documents. */
  function rng(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("keeps budgets, every word and level 1 and 2 boundaries over many mixes", () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const rand = rng(seed);
      const int = (lo: number, hi: number): number => lo + Math.floor(rand() * (hi - lo + 1));
      let counter = 0;
      let sectionNo = 0;
      const sectionOf = new Map<string, number>();
      const words = (prefix: string, n: number): string =>
        Array.from({ length: n }, () => {
          const w = `${prefix}${counter++}`;
          sectionOf.set(w, sectionNo);
          return w;
        }).join(" ");

      const pages: ChunkPage[] = [];
      for (let p = 1; p <= int(1, 3); p += 1) {
        const blocks: Block[] = [];
        for (let b = int(1, 20); b > 0; b -= 1) {
          const pick = rand();
          if (pick < 0.4) {
            const level = int(1, 4);
            if (level <= 2) sectionNo += 1;
            blocks.push(heading(level, words("h", rand() < 0.7 ? int(1, 6) : int(40, 400))));
          } else if (pick < 0.85) {
            const count = int(1, 30);
            const sentencesText = Array.from(
              { length: count },
              () => `${words("s", rand() < 0.9 ? int(3, 40) : int(100, 500))}.`,
            );
            blocks.push(para(sentencesText.join(" ")));
          } else {
            const rows = Array.from({ length: int(1, 8) }, () => [words("t", 1), words("t", 1)]);
            blocks.push(table(rows, `Table: ${words("t", 2)} (page ${p})`, p));
          }
        }
        pages.push(page(p, blocks));
      }

      const chunks = chunkBlocks(pages, { title: "Guide" });
      expect(chunks.map((c) => c.ordinal)).toEqual(chunks.map((_, i) => i));
      const seen = new Set<string>();
      const mixed: number[] = [];
      for (const c of chunks) {
        if (c.kind !== "table") expect(c.tokenCount, `seed ${seed}`).toBeLessThanOrEqual(MAX);
        const inText = c.text.match(/[hst]\d+/g) ?? [];
        for (const w of [...inText, ...(c.headingPath.match(/[hst]\d+/g) ?? [])]) seen.add(w);
        if (new Set(inText.map((w) => sectionOf.get(w))).size > 1) mixed.push(c.ordinal);
      }
      expect(mixed, `seed ${seed}: chunks mixing level 1 or 2 sections`).toEqual([]);
      const missing = [...sectionOf.keys()].filter((w) => !seen.has(w));
      expect(missing, `seed ${seed}`).toEqual([]);
    }
  });
});
