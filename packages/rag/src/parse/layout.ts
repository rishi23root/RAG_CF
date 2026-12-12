import { assignCaptions, blockMarkdown } from "./markdown";
import {
  ANCHOR_TOL,
  buildLines,
  dropPageNumbers,
  findRunningLines,
  median,
  unionBox,
  type Line,
  type PageLines,
} from "./lines";
import { dropRunningLines, splitUnits, type TableDraft, type Unit } from "./tables";
import type { Block, ParsedPage, RawPage } from "./types";

/** A heading candidate passes the size test at this multiple of the body size. */
const HEADING_SIZE_RATIO = 1.15;
/** A heading candidate is shorter than this many characters. */
const HEADING_MAX_CHARS = 120;
/** Heading sizes are compared after rounding to this step. */
const SIZE_STEP = 0.5;
/** Consecutive heading lines are one heading when their baselines are at most this many font sizes apart. */
const HEADING_GAP_EM = 1.5;
/** Heading levels stop at this level. */
const MAX_HEADING_LEVEL = 6;
/** A paragraph breaks when its baseline gap exceeds this many pitches. */
const PARAGRAPH_GAP_PITCH = 1.4;
/** Gaps above this many body sizes are left out of the pitch. */
const PITCH_MAX_GAP_BODY = 3;
/** The pitch when a page has no counted gap, in body sizes. */
const PITCH_DEFAULT_BODY = 1.2;

interface HeadingDraft {
  kind: "heading";
  lines: Line[];
  /** Font size rounded to SIZE_STEP. */
  size: number;
  /** True when the heading passes the size test; otherwise it passed only the bold test. */
  sizeTest: boolean;
}

interface ParaDraft {
  kind: "para";
  lines: Line[];
}

interface TableUnitDraft {
  kind: "table";
  table: TableDraft;
}

type Draft = HeadingDraft | ParaDraft | TableUnitDraft;

/** A page's blocks before captions and joins, with the anchors of each table block. */
interface BuiltPage {
  page: number;
  scanned: boolean;
  blocks: Block[];
}

function roundSize(size: number): number {
  return Math.round(size / SIZE_STEP) * SIZE_STEP;
}

function isHeadingCandidate(line: Line, body: number): boolean {
  return (
    (line.fontSize >= HEADING_SIZE_RATIO * body || line.bold) &&
    line.text.length < HEADING_MAX_CHARS &&
    !line.text.endsWith(".")
  );
}

function continuesHeading(previous: Line, next: Line): boolean {
  return (
    roundSize(previous.fontSize) === roundSize(next.fontSize) &&
    previous.bold === next.bold &&
    Math.abs(previous.y - next.y) <= HEADING_GAP_EM * previous.fontSize
  );
}

function pitchOf(units: Unit[], body: number): number {
  const ordinary = units.flatMap((unit) => (unit.kind === "line" ? [unit.line] : []));
  const gaps: number[] = [];
  for (let index = 1; index < ordinary.length; index++) {
    const previous = ordinary[index - 1];
    const current = ordinary[index];
    if (!previous || !current) {
      continue;
    }
    const gap = previous.y - current.y;
    if (gap > 0 && gap <= PITCH_MAX_GAP_BODY * body) {
      gaps.push(gap);
    }
  }
  return gaps.length > 0 ? median(gaps) : PITCH_DEFAULT_BODY * body;
}

function breaksParagraph(previous: Line, current: Line, pitch: number): boolean {
  return current.y > previous.y || previous.y - current.y > PARAGRAPH_GAP_PITCH * pitch;
}

/** Step 4: groups one page's units into heading, paragraph and table drafts, in reading order. */
function draftPage(units: Unit[], body: number): Draft[] {
  const pitch = pitchOf(units, body);
  const drafts: Draft[] = [];
  let previous: Line | undefined;
  let index = 0;
  while (index < units.length) {
    const unit = units[index];
    if (!unit) {
      break;
    }
    index += 1;
    if (unit.kind === "table") {
      drafts.push({ kind: "table", table: unit.table });
      previous = undefined;
      continue;
    }

    const line = unit.line;
    if (isHeadingCandidate(line, body)) {
      const lines = [line];
      let last = line;
      for (let next = units[index]; next?.kind === "line" && isHeadingCandidate(next.line, body); next = units[index]) {
        if (!continuesHeading(last, next.line)) {
          break;
        }
        lines.push(next.line);
        last = next.line;
        index += 1;
      }
      drafts.push({
        kind: "heading",
        lines,
        size: roundSize(line.fontSize),
        sizeTest: line.fontSize >= HEADING_SIZE_RATIO * body,
      });
      previous = undefined;
      continue;
    }

    const open = drafts.at(-1);
    if (previous && open?.kind === "para" && !breaksParagraph(previous, line, pitch)) {
      open.lines.push(line);
    } else {
      drafts.push({ kind: "para", lines: [line] });
    }
    previous = line;
  }
  return drafts;
}

/** Step 4: heading levels over all pages. Size headings take the sizes in order; bold-only takes the next. */
function headingSizes(drafts: Draft[][]): number[] {
  const sizes = new Set<number>();
  for (const draft of drafts.flat()) {
    if (draft.kind === "heading" && draft.sizeTest) {
      sizes.add(draft.size);
    }
  }
  return [...sizes].sort((a, b) => b - a);
}

function headingLevel(draft: HeadingDraft, sizes: number[]): number {
  const index = draft.sizeTest ? sizes.indexOf(draft.size) : sizes.length;
  return Math.min(MAX_HEADING_LEVEL, index + 1);
}

function joinText(lines: Line[]): string {
  return lines.map((line) => line.text).join(" ");
}

/** Step 5: turns drafts into blocks with boxes. Table anchors go to `anchorsOf`, not onto the block. */
function toBlock(draft: Draft, page: number, sizes: number[], anchorsOf: Map<Block, number[]>): Block {
  if (draft.kind === "heading") {
    return {
      type: "heading",
      text: joinText(draft.lines),
      level: headingLevel(draft, sizes),
      bbox: unionBox(draft.lines),
    };
  }
  if (draft.kind === "para") {
    return { type: "para", text: joinText(draft.lines), bbox: unionBox(draft.lines) };
  }
  const block: Block = {
    type: "table",
    rows: draft.table.rows,
    caption: "",
    page_start: page,
    page_end: page,
    bbox: unionBox(draft.table.lines),
  };
  anchorsOf.set(block, draft.table.anchors);
  return block;
}

function sameColumns(head: number[] | undefined, tail: number[] | undefined): boolean {
  if (!head || !tail || head.length !== tail.length) {
    return false;
  }
  return head.every((anchor, index) => Math.abs(anchor - (tail[index] ?? Number.NaN)) <= ANCHOR_TOL);
}

function sameRow(a: string[] | undefined, b: string[] | undefined): boolean {
  return a !== undefined && b !== undefined && a.length === b.length && a.every((cell, index) => cell === b[index]);
}

/**
 * Step 6: joins a table that runs off the foot of one page into the next page's first table.
 * The chain goes on only while the joined part was the whole of its page's blocks.
 */
function joinTables(built: BuiltPage[], anchorsOf: Map<Block, number[]>): void {
  for (let index = 0; index < built.length; index++) {
    const start = built[index];
    const head = start?.blocks.at(-1);
    if (!start || head?.type !== "table") {
      continue;
    }
    let last = index;
    while (last + 1 < built.length) {
      const current = built[last];
      const next = built[last + 1];
      const tail = next?.blocks[0];
      if (!current || !next || next.scanned || next.page !== current.page + 1 || tail?.type !== "table") {
        break;
      }
      if (!sameColumns(anchorsOf.get(head), anchorsOf.get(tail))) {
        break;
      }
      const dropHeader = sameRow(head.rows[0], tail.rows[0]);
      for (const row of dropHeader ? tail.rows.slice(1) : tail.rows) {
        head.rows.push(row);
      }
      head.page_end = next.page;
      const joinedWasWhole = next.blocks.length === 1;
      next.blocks.shift();
      if (!joinedWasWhole) {
        break;
      }
      last += 1;
    }
    index = last;
  }
}

/**
 * Turns the raw pages of one PDF into per-page Markdown and blocks. Pure: same input, same output.
 * Scanned pages come back empty and flagged.
 */
export function buildLayout(pages: RawPage[]): ParsedPage[] {
  const layouts: PageLines[] = pages.map((page) => {
    if (page.scanned) {
      return { page: page.page, height: page.height, scanned: true, body: 0, lines: [] };
    }
    const built = buildLines(page);
    return { page: page.page, height: page.height, scanned: false, body: built.body, lines: built.lines };
  });

  const running = findRunningLines(layouts);
  const kept = dropPageNumbers(layouts).map((layout) =>
    layout.scanned ? layout : { ...layout, lines: dropRunningLines(layout.lines, running) },
  );
  const drafts = kept.map((layout) =>
    layout.scanned ? [] : draftPage(splitUnits(layout.lines), layout.body),
  );
  const sizes = headingSizes(drafts);

  const anchorsOf = new Map<Block, number[]>();
  const built: BuiltPage[] = kept.map((layout, index) => ({
    page: layout.page,
    scanned: layout.scanned,
    blocks: (drafts[index] ?? []).map((draft) => toBlock(draft, layout.page, sizes, anchorsOf)),
  }));

  joinTables(built, anchorsOf);
  assignCaptions(built);

  return built.map((page) => ({
    page: page.page,
    scanned: page.scanned,
    blocks: page.blocks,
    markdown: page.blocks.map(blockMarkdown).join("\n\n"),
  }));
}
