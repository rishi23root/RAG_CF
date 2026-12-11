import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CORPUS, textPathFor, type CorpusDoc } from "./corpus";
import { containsTerm } from "./metrics";
import { GoldenItemSchema, parseGolden } from "./schema";

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(EVAL_DIR, "..");

const items = parseGolden(readFileSync(join(EVAL_DIR, "golden.jsonl"), "utf8"));

function read(path: string): string {
  return readFileSync(join(REPO_ROOT, path), "utf8");
}

function docOf(key: string): CorpusDoc {
  const doc = CORPUS.find((d) => d.key === key);
  if (!doc) throw new Error(`unknown corpus key ${key}`);
  return doc;
}

function latestText(key: string): string {
  const versions = docOf(key).versions;
  const last = versions[versions.length - 1];
  if (last === undefined) throw new Error(`corpus key ${key} has no versions`);
  return read(textPathFor(last));
}

// Text of one page of a parser snapshot, between its `<!-- page N -->` marker and the next marker.
function pageText(snapshot: string, page: number): string {
  const marker = `<!-- page ${page} -->`;
  const start = snapshot.indexOf(marker);
  if (start < 0) return "";
  const from = start + marker.length;
  const next = snapshot.indexOf("<!-- page ", from);
  return snapshot.slice(from, next < 0 ? undefined : next);
}

function squash(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

function hasPlain(haystack: string, needle: string): boolean {
  return squash(haystack).includes(squash(needle));
}

describe("corpus", () => {
  it("has the six documents, each resolving to existing files", () => {
    expect(CORPUS.map((d) => d.key).sort()).toEqual(
      ["handbook", "inventory", "ledger", "report", "research", "sales"],
    );
    for (const doc of CORPUS) {
      for (const path of doc.versions) {
        expect(existsSync(join(REPO_ROOT, path)), path).toBe(true);
        expect(existsSync(join(REPO_ROOT, textPathFor(path))), textPathFor(path)).toBe(true);
      }
    }
  });

  it("maps a PDF to its committed snapshot and leaves other paths alone", () => {
    expect(textPathFor("fixtures/pdfs/text-report.pdf")).toBe("fixtures/pdfs/text-report.md.snap");
    expect(textPathFor("fixtures/eval/handbook-v2.md")).toBe("fixtures/eval/handbook-v2.md");
  });

  it("holds the two handbook versions, which differ on exactly four lines", () => {
    const [v1, v2] = docOf("handbook").versions.map((p) => read(p).split("\n"));
    expect(v1).toBeDefined();
    expect(v2).toBeDefined();
    expect(v1?.length).toBe(v2?.length);
    const changed = (v1 ?? []).filter((line, i) => line !== v2?.[i]);
    expect(changed).toHaveLength(4);
  });
});

describe("golden.jsonl", () => {
  it("has 40 items in the required category counts", () => {
    const counts: Record<string, number> = {};
    for (const item of items) counts[item.category] = (counts[item.category] ?? 0) + 1;
    expect(items).toHaveLength(40);
    expect(counts).toEqual({ text: 15, table: 10, multi: 5, unanswerable: 6, version: 4 });
  });

  it("has unique ids", () => {
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
  });

  it("names only corpus documents in gold", () => {
    const keys = new Set(CORPUS.map((d) => d.key));
    for (const item of items) {
      for (const g of item.gold) expect(keys.has(g.doc), `${item.id}: ${g.doc}`).toBe(true);
    }
  });

  it.each(items.map((item) => [item.id, item] as const))(
    "%s: every gold passage is in its document (and on its page)",
    (_id, item) => {
      for (const g of item.gold) {
        const text = g.page === undefined ? latestText(g.doc) : pageText(latestText(g.doc), g.page);
        expect(hasPlain(text, g.contains), `${g.doc} page ${g.page ?? "-"}: ${g.contains}`).toBe(true);
      }
    },
  );

  it.each(items.filter((i) => i.category !== "unanswerable").map((item) => [item.id, item] as const))(
    "%s: every expect value is in the latest text of a gold document",
    (_id, item) => {
      const docs = [...new Set(item.gold.map((g) => g.doc))];
      for (const value of item.expect) {
        const found = docs.some((key) => containsTerm(latestText(key), value));
        expect(found, value).toBe(true);
      }
    },
  );

  it.each(items.filter((i) => i.category === "version").map((item) => [item.id, item] as const))(
    "%s: expect is only in v2 and reject is only in v1 of the handbook",
    (_id, item) => {
      const [v1Path, v2Path] = docOf("handbook").versions;
      const v1 = read(v1Path ?? "");
      const v2 = read(v2Path ?? "");
      for (const value of item.expect) {
        expect(containsTerm(v2, value), `expect in v2: ${value}`).toBe(true);
        expect(containsTerm(v1, value), `expect not in v1: ${value}`).toBe(false);
      }
      for (const value of item.reject) {
        expect(containsTerm(v1, value), `reject in v1: ${value}`).toBe(true);
        expect(containsTerm(v2, value), `reject not in v2: ${value}`).toBe(false);
      }
    },
  );
});

describe("schema rules", () => {
  const base = {
    id: "x-1",
    category: "text",
    question: "What is the pick accuracy?",
    gold: [{ doc: "report", page: 2, contains: "Pick accuracy improved to 99.2 percent" }],
    expect: ["99.2"],
  };
  const passes = (obj: unknown) => GoldenItemSchema.safeParse(obj).success;

  it("accepts a valid answerable item and a valid unanswerable item", () => {
    expect(passes(base)).toBe(true);
    expect(passes({ ...base, category: "unanswerable", gold: [], expect: [] })).toBe(true);
  });

  it("rejects an unanswerable item with gold or expect", () => {
    expect(passes({ ...base, category: "unanswerable", expect: [] })).toBe(false);
    expect(passes({ ...base, category: "unanswerable", gold: [], expect: ["99.2"] })).toBe(false);
  });

  it("rejects an answerable item without gold or without expect", () => {
    expect(passes({ ...base, gold: [] })).toBe(false);
    expect(passes({ ...base, expect: [] })).toBe(false);
  });

  it("rejects a multi item with fewer than two gold entries", () => {
    expect(passes({ ...base, category: "multi" })).toBe(false);
    const two = [...base.gold, { doc: "research", contains: "six synthetic documents" }];
    expect(passes({ ...base, category: "multi", gold: two })).toBe(true);
  });

  it("rejects a version item without reject values", () => {
    expect(passes({ ...base, category: "version" })).toBe(false);
    expect(passes({ ...base, category: "version", reject: ["20 days"] })).toBe(true);
  });

  it("rejects a bad question length, a bad page, a blank contains and an unknown key", () => {
    expect(passes({ ...base, question: "" })).toBe(false);
    expect(passes({ ...base, question: "x".repeat(2001) })).toBe(false);
    expect(passes({ ...base, gold: [{ ...base.gold[0], page: 0 }] })).toBe(false);
    expect(passes({ ...base, gold: [{ doc: "report", contains: "" }] })).toBe(false);
    expect(passes({ ...base, extra: true })).toBe(false);
  });
});

describe("parseGolden", () => {
  const line = JSON.stringify({
    id: "x-1",
    category: "text",
    question: "What is the pick accuracy?",
    gold: [{ doc: "report", page: 2, contains: "Pick accuracy improved to 99.2 percent" }],
    expect: ["99.2"],
  });

  it("ignores blank lines", () => {
    expect(parseGolden(`${line}\n\n   \n${line}\n`)).toHaveLength(2);
  });

  it("names the line number of bad JSON", () => {
    expect(() => parseGolden(`${line}\n{not json\n`)).toThrow(/line 2/);
  });

  it("names the line number of a bad item", () => {
    const bad = JSON.stringify({ id: "x-2", category: "text", question: "q", gold: [], expect: [] });
    expect(() => parseGolden(`${line}\n\n${bad}\n`)).toThrow(/line 3/);
  });
});

describe("parseGolden with no items", () => {
  it("throws when the file holds no items, rather than returning an empty set", () => {
    expect(() => parseGolden("")).toThrow(/no items/);
    expect(() => parseGolden("\n   \n")).toThrow(/no items/);
  });
});
