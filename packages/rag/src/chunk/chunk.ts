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
  tokenCount: number;
}

type TableBlock = Extract<Block, { type: "table" }>;
type Raw = Omit<Chunk, "ordinal" | "contextPrefix" | "tokenCount">;
type StackEntry = { level: number; text: string };

/** One piece of text in the buffer: a sentence, a heading, or a split piece of either. */
interface Unit {
  text: string;
  page: number;
  sep: string;
  isHeading: boolean;
  /** Set when the heading's whole text is its path entry, so the path keeps it while on the stack. */
  entry?: StackEntry;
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
const LABEL_MAX = OVERLAP * CHARS_PER_TOKEN;
const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });

const tokens = (s: string): number => Math.ceil(s.length / CHARS_PER_TOKEN);

/** Cuts a long sentence at whitespace into pieces of at most OVERLAP tokens; a longer word is cut by characters. */
function splitLong(s: string): string[] {
  const size = OVERLAP * CHARS_PER_TOKEN;
  const pieces: string[] = [];
  let current = "";
  for (const word of s.match(/\S+\s*|\s+/g) ?? []) {
    if (word.length > size) {
      for (const ch of word) {
        if (current.length + ch.length > size) {
          pieces.push(current);
          current = "";
        }
        current += ch;
      }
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

const fit = (s: string): string[] => (tokens(s) > SENTENCE_MAX ? splitLong(s) : [s]);

const TAIL_CHARS = OVERLAP * CHARS_PER_TOKEN;

/**
 * The end of a text that is too long to overlap whole: as many trailing words as fit in TAIL_CHARS,
 * or, when even the last word is longer, its last code points.
 */
function tailOf(text: string): string {
  let tail = "";
  for (const word of (text.match(/\S+\s*/g) ?? []).reverse()) {
    if (tail.length + word.length > TAIL_CHARS) break;
    tail = word + tail;
  }
  if (tail) return tail;
  let cut = "";
  for (const ch of Array.from(text).reverse()) {
    if (cut.length + ch.length > TAIL_CHARS) break;
    cut = ch + cut;
  }
  return cut;
}

/** The trailing units of an emitted chunk that start the next one; never the whole chunk. */
function overlapOf(units: Unit[]): Unit[] {
  const last = units.at(-1);
  if (last && tokens(last.text) > OVERLAP_MAX) return [{ ...last, sep: "", text: tailOf(last.text) }];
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
  };

  const whole = render(block.caption, 0, data.length);
  if (tokens(whole) <= MAX || data.length === 0) return [{ ...base, text: whole }];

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
  let stack: StackEntry[] = [];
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

  /**
   * Size flush: trailing headings move to the next chunk while they fit there with `next`, and the
   * chunk's tail becomes overlap.
   */
  function flushSize(next: Unit[] = []): void {
    const headings: Unit[] = [];
    let last = buffer.at(-1);
    while (hasBody() && last?.isHeading && tokens(join([last, ...headings, ...next])) <= MAX) {
      headings.unshift(last);
      buffer.pop();
      last = buffer.at(-1);
    }
    const overlap = overlapOf(buffer);
    emit(buffer, overlapCount);
    buffer = [...overlap, ...headings];
    overlapCount = overlap.length;
  }

  /**
   * A boundary: emit the buffer, then clear it. A run of headings with no body is dropped only when
   * it is not the end and each heading is still on the stack, so its text lives on in a headingPath.
   */
  function closeBuffer(atEnd: boolean): void {
    const fresh = buffer.slice(overlapCount);
    if (hasBody()) {
      emit(buffer, overlapCount);
    } else if (fresh.length > 0) {
      const kept = fresh.every((u) => u.entry !== undefined && stack.includes(u.entry));
      if (atEnd || !kept) emit(fresh, 0);
    }
    buffer = [];
    overlapCount = 0;
  }

  function add(unit: Unit): void {
    if (buffer.length > overlapCount && tokens(join([...buffer, unit])) > MAX) flushSize([unit]);
    while (overlapCount > 0 && tokens(join([...buffer, unit])) > MAX) {
      buffer.shift();
      overlapCount -= 1;
    }
    buffer.push(unit);
    if (!unit.isHeading && tokens(join(buffer)) >= TARGET) flushSize();
  }

  for (const page of pages) {
    for (const block of page.blocks) {
      if (block.type === "table") {
        closeBuffer(false);
        raw.push(...tableParts(block, currentPath()));
      } else {
        const isHeading = block.type === "heading";
        let entry: StackEntry | undefined;
        if (isHeading) {
          // A heading of any length is a boundary (level 1 or 2) and a path entry; a long one gets a
          // shortened label while its full text goes into the chunk text like any other text.
          const whole = block.text.length <= LABEL_MAX;
          const label = whole ? block.text : `${splitLong(block.text)[0]?.trimEnd() ?? ""}…`;
          const pushed: StackEntry = { level: block.level, text: label };
          stack = [...stack.filter((h) => h.level < block.level), pushed];
          if (whole) entry = pushed;
          if (block.level <= 2) closeBuffer(false);
        }
        const pieces = isHeading
          ? fit(blockMarkdown(block))
          : [...sentenceSegmenter.segment(block.text)]
              .flatMap((s) => fit(s.segment))
              .filter((s) => s.trim() !== "");
        pieces.forEach((text, i) =>
          add({
            text,
            page: page.page,
            sep: i === 0 ? "\n\n" : "",
            isHeading,
            entry,
            headingPath: currentPath(),
            ocr: page.scanned,
          }),
        );
      }
    }
  }
  closeBuffer(true);

  return raw.map((r, ordinal) => {
    const where = `(page ${r.pageStart})`;
    const contextPrefix = r.headingPath
      ? `${options.title} › ${r.headingPath} ${where}`
      : `${options.title} ${where}`;
    return { ordinal, ...r, contextPrefix, tokenCount: tokens(r.text) };
  });
}
