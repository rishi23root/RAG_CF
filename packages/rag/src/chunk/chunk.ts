import { blockMarkdown } from "../parse/markdown";
import type { Block, ParsedPage } from "../parse/types";

export type ChunkPage = Pick<ParsedPage, "page" | "blocks" | "scanned">;

export interface Chunk {
  ordinal: number;
  kind: "text" | "table" | "ocr";
  text: string;
  headingPath: string;
  pageStart: number;
  pageEnd: number;
  contextPrefix: string;
  description?: string;
  tokenCount: number;
}

type TableBlock = Extract<Block, { type: "table" }>;
type Raw = Omit<Chunk, "ordinal" | "contextPrefix" | "tokenCount">;

/** One piece of text in the buffer: a sentence, a split piece of one, or a heading. */
interface Unit {
  text: string;
  page: number;
  sep: string;
  isHeading: boolean;
  level: number;
  headingPath: string;
  ocr: boolean;
}

const TARGET = 450;
const MAX = 700;
const OVERLAP = 60;
const OVERLAP_MAX = 120;
const TABLE_GROUP_MAX = 600;
const SENTENCE_MAX = MAX - OVERLAP_MAX;
const CHARS_PER_TOKEN = 4;
const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });

const tokens = (s: string): number => Math.ceil(s.length / CHARS_PER_TOKEN);

/** Cuts a long sentence at whitespace into pieces of at most OVERLAP tokens; a longer word is cut by characters. */
function splitLong(s: string): string[] {
  const size = OVERLAP * CHARS_PER_TOKEN;
  const pieces: string[] = [];
  let current = "";
  for (const word of s.match(/\S+\s*|\s+/g) ?? []) {
    if (word.length > size) {
      if (current) pieces.push(current);
      current = "";
      for (let i = 0; i < word.length; i += size) pieces.push(word.slice(i, i + size));
      continue;
    }
    if (current.length + word.length > size) {
      pieces.push(current);
      current = "";
    }
    current += word;
  }
  if (current) pieces.push(current);
  return pieces;
}

/** The trailing units of an emitted chunk that start the next one; never the whole chunk. */
function overlapOf(units: Unit[]): Unit[] {
  const taken: Unit[] = [];
  let total = 0;
  for (const unit of units.slice(1).reverse()) {
    if (total >= OVERLAP) break;
    const size = tokens(unit.text);
    if (total + size > OVERLAP_MAX) break;
    total += size;
    taken.unshift(unit);
  }
  return taken;
}

function tableParts(block: TableBlock, headingPath: string): Raw[] {
  if (block.rows.length === 0) return [];
  const [header = [], ...data] = block.rows;
  const name = block.caption.replace(/^Table: /, "").replace(/ \(pages? [\d-]+\)$/, "");
  const description = `Table '${name}' columns: ${header.join(", ")}`;
  const render = (caption: string, from: number, to: number): string =>
    `${blockMarkdown({ ...block, caption, rows: [header, ...data.slice(from, to)] })}\n\n${description}`;
  const base: Omit<Raw, "text"> = {
    kind: "table",
    headingPath,
    pageStart: block.page_start,
    pageEnd: block.page_end,
    description,
  };

  const whole = render(block.caption, 0, data.length);
  if (tokens(whole) <= MAX) return [{ ...base, text: whole }];

  const note = (from: number, to: number): string =>
    `${block.caption} (rows ${from + 1}-${to} of ${data.length})`;
  const parts: Raw[] = [];
  for (let from = 0; from < data.length; ) {
    let to = from + 1;
    while (to < data.length && tokens(render(note(from, to + 1), from, to + 1)) <= TABLE_GROUP_MAX) {
      to += 1;
    }
    parts.push({ ...base, text: render(note(from, to), from, to) });
    from = to;
  }
  return parts;
}

/**
 * Splits parsed pages into retrieval chunks. Text keeps sentence overlap inside a section and
 * never crosses a level 1 or 2 heading or a table; tables are kept whole or split by row groups.
 */
export function chunkBlocks(pages: ChunkPage[], options: { title: string }): Chunk[] {
  const raw: Raw[] = [];
  let stack: { level: number; text: string }[] = [];
  let buffer: Unit[] = [];
  let overlapCount = 0;

  const currentPath = (): string => stack.map((h) => h.text).join(" > ");
  const join = (units: Unit[]): string => units.map((u) => u.sep + u.text).join("").trim();
  const hasBody = (): boolean => buffer.slice(overlapCount).some((u) => !u.isHeading);

  function emit(units: Unit[], skip: number): void {
    const fresh = units.slice(skip);
    const first = fresh.find((u) => !u.isHeading) ?? fresh.at(-1);
    const pages = units.map((u) => u.page);
    raw.push({
      kind: units.some((u) => u.ocr) ? "ocr" : "text",
      text: join(units),
      headingPath: first?.headingPath ?? "",
      pageStart: Math.min(...pages),
      pageEnd: Math.max(...pages),
    });
  }

  /** Size flush: the trailing headings move to the next chunk, and the chunk's tail becomes overlap. */
  function flushSize(): void {
    const headings: Unit[] = [];
    let last = buffer.at(-1);
    while (buffer.length > overlapCount && last?.isHeading) {
      headings.unshift(last);
      buffer.pop();
      last = buffer.at(-1);
    }
    const overlap = overlapOf(buffer);
    emit(buffer, overlapCount);
    buffer = [...overlap, ...headings];
    overlapCount = overlap.length;
  }

  /** A boundary: emit the buffer, then clear it. `next` is the level of the incoming heading, a table, or the end. */
  function closeBuffer(next: number | "table" | "end"): void {
    const last = buffer.slice(overlapCount).at(-1);
    if (hasBody()) {
      emit(buffer, overlapCount);
    } else if (last) {
      const drop = next === "table" || (typeof next === "number" && next > last.level);
      if (!drop) emit(buffer.slice(overlapCount), 0);
    }
    buffer = [];
    overlapCount = 0;
  }

  function add(unit: Unit): void {
    if (hasBody() && tokens(join([...buffer, unit])) > MAX) {
      flushSize();
      while (overlapCount > 0 && tokens(join([...buffer, unit])) > MAX) {
        buffer.shift();
        overlapCount -= 1;
      }
    }
    buffer.push(unit);
    if (!unit.isHeading && tokens(join(buffer)) >= TARGET) flushSize();
  }

  for (const page of pages) {
    for (const block of page.blocks) {
      if (block.type === "heading") {
        stack = [...stack.filter((h) => h.level < block.level), { level: block.level, text: block.text }];
        const unit: Unit = {
          text: blockMarkdown(block),
          page: page.page,
          sep: "\n\n",
          isHeading: true,
          level: block.level,
          headingPath: currentPath(),
          ocr: page.scanned,
        };
        if (block.level <= 2) {
          closeBuffer(block.level);
          buffer.push(unit);
        } else {
          add(unit);
        }
      } else if (block.type === "table") {
        closeBuffer("table");
        raw.push(...tableParts(block, currentPath()));
      } else {
        const pieces = [...sentenceSegmenter.segment(block.text)]
          .map((s) => s.segment)
          .flatMap((s) => (tokens(s) > SENTENCE_MAX ? splitLong(s) : [s]))
          .filter((s) => s.trim() !== "");
        pieces.forEach((text, i) =>
          add({
            text,
            page: page.page,
            sep: i === 0 ? "\n\n" : "",
            isHeading: false,
            level: 0,
            headingPath: currentPath(),
            ocr: page.scanned,
          }),
        );
      }
    }
  }
  closeBuffer("end");

  return raw.map((r, ordinal) => {
    const where = `(page ${r.pageStart})`;
    const contextPrefix = r.headingPath
      ? `${options.title} › ${r.headingPath} ${where}`
      : `${options.title} ${where}`;
    return { ordinal, ...r, contextPrefix, tokenCount: tokens(r.text) };
  });
}
