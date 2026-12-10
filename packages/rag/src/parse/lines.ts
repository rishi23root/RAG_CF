import type { BBox, RawPage, TextItem } from "./types";

/** An item joins the current line when its baseline is within this many body sizes of the line's. */
const LINE_JOIN_BODY = 0.5;
/** A gap wider than this many character widths starts a new segment. */
const SEGMENT_GAP_CHARS = 1.5;
/** Inside a segment, a gap wider than this many font sizes is a word space. */
const WORD_GAP_EM = 0.15;
/** A line on more than this share of the non-scanned pages is a running header or footer. */
const RUNNING_SHARE = 0.5;
/** Running lines match when their baselines fall in the same band this many points tall. */
const RUNNING_Y_BAND = 4;
/** A page-number line sits in the top or bottom share of the page height. */
const EDGE_SHARE = 0.1;
const PAGE_NUMBER_PATTERNS: readonly RegExp[] = [
  /^(page\s+)?\d+(\s*(of|\/)\s*\d+)?$/i,
  /^[-–—]\s*\d+\s*[-–—]$/,
];
const BOX_DECIMALS = 100;
/** Column anchors closer than this many points are one column. */
export const ANCHOR_TOL = 6;

/** Text that sits at one x run. A line with 2 or more segments is a multi line. */
export interface Segment {
  x: number;
  right: number;
  text: string;
  fontSize: number;
  bold: boolean;
}

export interface Line {
  /** Baseline of the line's first item, in PDF points. */
  y: number;
  x: number;
  right: number;
  fontSize: number;
  bold: boolean;
  text: string;
  segments: Segment[];
}

/** A page's lines after step 1, with the sizes they were measured against. */
export interface PageLines {
  page: number;
  height: number;
  scanned: boolean;
  body: number;
  lines: Line[];
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** The first value, in order, whose cumulative weight reaches half the total weight. */
function weightedMedian(pairs: { value: number; weight: number }[]): number {
  const sorted = [...pairs].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, pair) => sum + pair.weight, 0);
  let cumulative = 0;
  for (const pair of sorted) {
    cumulative += pair.weight;
    if (cumulative * 2 >= total) {
      return pair.value;
    }
  }
  return sorted[sorted.length - 1]?.value ?? 0;
}

export function isMulti(line: Line): boolean {
  return line.segments.length >= 2;
}

/** How many of a line's segments have an x within the tolerance of one of `xs`. */
export function countAligned(line: Line, xs: number[]): number {
  return line.segments.filter((segment) => xs.some((x) => Math.abs(segment.x - x) <= ANCHOR_TOL)).length;
}

export function lineFromSegments(y: number, segments: Segment[]): Line {
  return {
    y,
    x: Math.min(...segments.map((segment) => segment.x)),
    right: Math.max(...segments.map((segment) => segment.right)),
    fontSize: Math.max(...segments.map((segment) => segment.fontSize)),
    bold: segments.every((segment) => segment.bold),
    text: segments.map((segment) => segment.text).join(" "),
    segments,
  };
}

function roundBox(value: number): number {
  return Math.round(value * BOX_DECIMALS) / BOX_DECIMALS;
}

/** The box of a block's lines: lowest baseline, and the highest baseline plus its font size. */
export function unionBox(lines: Line[]): BBox {
  const x = Math.min(...lines.map((line) => line.x));
  const right = Math.max(...lines.map((line) => line.right));
  const lowest = Math.min(...lines.map((line) => line.y));
  const highest = lines.reduce((best, line) => (line.y > best.y ? line : best));
  return {
    x: roundBox(x),
    y: roundBox(lowest),
    width: roundBox(right - x),
    height: roundBox(highest.y + highest.fontSize - lowest),
  };
}

function buildSegment(items: TextItem[]): Segment {
  let text = "";
  let previous: TextItem | undefined;
  for (const item of items) {
    if (previous) {
      const gap = item.x - (previous.x + previous.width);
      const fontSize = Math.max(previous.fontSize, item.fontSize);
      if (gap > WORD_GAP_EM * fontSize && !/\s$/.test(text) && !/^\s/.test(item.str)) {
        text += " ";
      }
    }
    text += item.str;
    previous = item;
  }
  return {
    x: Math.min(...items.map((item) => item.x)),
    right: Math.max(...items.map((item) => item.x + item.width)),
    text: text.trim(),
    fontSize: Math.max(...items.map((item) => item.fontSize)),
    bold: items.every((item) => item.bold),
  };
}

/** Cuts one line's items, sorted by x, into segments at wide gaps. */
function buildSegments(items: TextItem[], charW: number): Segment[] {
  const groups: TextItem[][] = [];
  let previous: TextItem | undefined;
  for (const item of items) {
    const gap = previous ? item.x - (previous.x + previous.width) : 0;
    if (!previous || gap > SEGMENT_GAP_CHARS * charW) {
      groups.push([item]);
    } else {
      groups.at(-1)?.push(item);
    }
    previous = item;
  }
  return groups.map(buildSegment);
}

/** Step 1: groups one page's items into lines and segments, measured against its body size. */
export function buildLines(page: RawPage): { body: number; lines: Line[] } {
  const items = page.items.filter((item) => item.str.length > 0);
  if (items.length === 0) {
    return { body: 0, lines: [] };
  }

  const body = weightedMedian(items.map((item) => ({ value: item.fontSize, weight: item.str.length })));
  const charW = median(items.map((item) => item.width / item.str.length));
  const ordered = [...items].sort((a, b) => b.y - a.y || a.x - b.x);

  const groups: { y: number; items: TextItem[] }[] = [];
  for (const item of ordered) {
    const current = groups.at(-1);
    if (current && Math.abs(item.y - current.y) <= LINE_JOIN_BODY * body) {
      current.items.push(item);
    } else {
      groups.push({ y: item.y, items: [item] });
    }
  }

  const lines = groups.map((group) => {
    const sorted = [...group.items].sort((a, b) => a.x - b.x);
    return lineFromSegments(group.y, buildSegments(sorted, charW));
  });
  return { body, lines };
}

function lineKey(line: Line): string {
  const text = line.text.toLowerCase().replace(/\s+/g, " ").trim();
  return `${text}@${Math.round(line.y / RUNNING_Y_BAND)}`;
}

function isEdgePageNumber(line: Line, height: number): boolean {
  const inEdge = line.y > (1 - EDGE_SHARE) * height || line.y < EDGE_SHARE * height;
  return inEdge && PAGE_NUMBER_PATTERNS.some((pattern) => pattern.test(line.text));
}

/**
 * A running line that is a table row is kept, as a table header repeated on every page is.
 * It is one when every cell of the multi line directly before or after it sits under one of
 * its own cells. A page header that only shares some columns of the table below it is not:
 * that table's rows have cells it has none for. Neighbours are read from the page's lines
 * before step 2.
 */
function isTableRow(lines: Line[], index: number): boolean {
  const line = lines[index];
  if (!line || !isMulti(line)) {
    return false;
  }
  const xs = line.segments.map((segment) => segment.x);
  return [lines[index - 1], lines[index + 1]].some(
    (neighbour) =>
      neighbour !== undefined && isMulti(neighbour) && countAligned(neighbour, xs) === neighbour.segments.length,
  );
}

/** Step 2: drops running headers and footers (on most pages) and edge page numbers. */
export function dropPageFurniture(pages: PageLines[]): PageLines[] {
  const textPages = pages.filter((page) => !page.scanned);
  const counts = new Map<string, number>();
  if (textPages.length >= 2) {
    for (const page of textPages) {
      for (const key of new Set(page.lines.map(lineKey))) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  const running = new Set(
    [...counts].filter(([, count]) => count > textPages.length * RUNNING_SHARE).map(([key]) => key),
  );

  return pages.map((page) => {
    if (page.scanned) {
      return page;
    }
    return {
      ...page,
      lines: page.lines.filter(
        (line, index) =>
          !isEdgePageNumber(line, page.height) &&
          (!running.has(lineKey(line)) || isTableRow(page.lines, index)),
      ),
    };
  });
}
