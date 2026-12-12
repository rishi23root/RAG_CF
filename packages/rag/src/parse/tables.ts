import { ANCHOR_TOL, countAligned, isMulti, lineFromSegments, type Line } from "./lines";

/** A multi line joins a table run only with this many segments at existing anchors. */
const MIN_ALIGNED_SEGMENTS = 2;
/** A table needs at least this many multi lines. */
const TABLE_MIN_MULTI = 3;
/** Column flow is only checked for runs with this many columns. */
const FLOW_COLUMNS = 2;
/** Column flow: a segment this share of the anchor gap wide is wide. */
const FLOW_WIDTH_SHARE = 0.6;
/** Column flow: this share of the multi lines must have both segments wide. */
const FLOW_LINE_SHARE = 0.6;
/** A continuation's font size may differ from the previous line's by at most this much. */
const CONTINUATION_FONT_TOL = 0.5;
/** A continuation's baseline sits at most this many font sizes below the previous line's. */
const CONTINUATION_GAP_EM = 1.5;

export interface TableDraft {
  /** `rows[0]` is the header row. Every row has one cell per column. */
  rows: string[][];
  /** Column anchors (x in points), sorted. Kept for joining tables across pages. */
  anchors: number[];
  /** The lines the table was built from, for its box. */
  lines: Line[];
}

/** One reading-order unit of a page: an ordinary line, or a table. */
export type Unit = { kind: "line"; line: Line } | { kind: "table"; table: TableDraft };

function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= ANCHOR_TOL;
}

function nearestIndex(x: number, anchors: number[]): number {
  let best = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  anchors.forEach((anchor, index) => {
    const distance = Math.abs(x - anchor);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  });
  return best;
}

function nearestAnchorWithin(x: number, anchors: number[]): number | undefined {
  const anchor = anchors[nearestIndex(x, anchors)];
  return anchor !== undefined && near(x, anchor) ? anchor : undefined;
}

/** Merges anchors closer than the tolerance into one column, at the mean of its members. */
function mergeAnchors(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const clusters: number[][] = [];
  for (const value of sorted) {
    const last = clusters.at(-1);
    const lastValue = last?.at(-1);
    if (last && lastValue !== undefined && value - lastValue < ANCHOR_TOL) {
      last.push(value);
    } else {
      clusters.push([value]);
    }
  }
  return clusters.map((cluster) => cluster.reduce((sum, value) => sum + value, 0) / cluster.length);
}

/** A multi line joins a run when at least two of its segments sit at existing anchors. */
function joinsRun(line: Line, anchors: number[]): boolean {
  return isMulti(line) && countAligned(line, anchors) >= MIN_ALIGNED_SEGMENTS;
}

/** A single-segment line that continues the previous line's cell in its column. */
function isContinuation(candidate: Line, previous: Line, anchors: number[]): boolean {
  if (candidate.segments.length !== 1) {
    return false;
  }
  const anchor = nearestAnchorWithin(candidate.x, anchors);
  if (anchor === undefined) {
    return false;
  }
  let next: number | undefined;
  for (const value of anchors) {
    if (value > anchor && (next === undefined || value < next)) {
      next = value;
    }
  }
  if (next !== undefined && candidate.right >= next) {
    return false;
  }
  if (Math.abs(candidate.fontSize - previous.fontSize) > CONTINUATION_FONT_TOL) {
    return false;
  }
  const drop = previous.y - candidate.y;
  return drop > 0 && drop <= CONTINUATION_GAP_EM * candidate.fontSize;
}

function isColumnFlow(run: Line[], columns: number[]): boolean {
  const [left = 0, right = 0] = columns;
  const minWidth = FLOW_WIDTH_SHARE * (right - left);
  const multi = run.filter(isMulti);
  const wide = multi.filter(
    (line) => line.segments.length === 2 && line.segments.every((segment) => segment.right - segment.x >= minWidth),
  );
  return multi.length > 0 && wide.length >= FLOW_LINE_SHARE * multi.length;
}

/** A line that continues column flow: two segments at both anchors, or one line within a column. */
function fitsFlow(line: Line, left: number, right: number): boolean {
  if (isMulti(line)) {
    const [first, second] = line.segments;
    return (
      line.segments.length === 2 &&
      first !== undefined &&
      second !== undefined &&
      near(first.x, left) &&
      near(second.x, right)
    );
  }
  if (line.segments.length !== 1) {
    return false;
  }
  if (near(line.x, left)) {
    return line.right < right;
  }
  return near(line.x, right);
}

/** Column flow output: every left segment top-down, then every right segment top-down. */
function flowUnits(lines: Line[], columns: number[]): Unit[] {
  const left: Line[] = [];
  const right: Line[] = [];
  for (const line of lines) {
    for (const segment of line.segments) {
      const piece = lineFromSegments(line.y, [segment]);
      (nearestIndex(segment.x, columns) === 0 ? left : right).push(piece);
    }
  }
  return [...left, ...right].map((line) => ({ kind: "line", line }));
}

function joinCell(cell: string, text: string): string {
  return cell === "" ? text : `${cell} ${text}`;
}

function buildTable(run: Line[], columns: number[]): TableDraft {
  const rows: string[][] = [];
  for (const line of run) {
    if (isMulti(line)) {
      const row = columns.map(() => "");
      for (const segment of line.segments) {
        const column = nearestIndex(segment.x, columns);
        row[column] = joinCell(row[column] ?? "", segment.text);
      }
      rows.push(row);
      continue;
    }
    const row = rows.at(-1);
    const segment = line.segments[0];
    if (row && segment) {
      const column = nearestIndex(segment.x, columns);
      row[column] = joinCell(row[column] ?? "", segment.text);
    }
  }
  return { rows, anchors: columns, lines: run };
}

/** Reads the table run that starts at `start` (a multi line), then decides what it is. */
function readRun(lines: Line[], start: number, first: Line): { units: Unit[]; end: number } {
  const anchors = first.segments.map((segment) => segment.x);
  const run: Line[] = [first];
  let end = start + 1;
  let candidate = lines[end];
  while (candidate) {
    const previous = run.at(-1);
    if (!previous || !(joinsRun(candidate, anchors) || isContinuation(candidate, previous, anchors))) {
      break;
    }
    if (isMulti(candidate)) {
      for (const segment of candidate.segments) {
        if (!anchors.some((anchor) => near(segment.x, anchor))) {
          anchors.push(segment.x);
        }
      }
    }
    run.push(candidate);
    end += 1;
    candidate = lines[end];
  }

  const columns = mergeAnchors(anchors);
  if (columns.length === FLOW_COLUMNS && isColumnFlow(run, columns)) {
    const [left = 0, right = 0] = columns;
    const flow: Line[] = [];
    let flowCandidate = lines[end];
    while (flowCandidate && fitsFlow(flowCandidate, left, right)) {
      flow.push(flowCandidate);
      end += 1;
      flowCandidate = lines[end];
    }
    return { units: flowUnits([...run, ...flow], columns), end };
  }

  if (run.filter(isMulti).length >= TABLE_MIN_MULTI) {
    return { units: [{ kind: "table", table: buildTable(run, columns) }], end };
  }
  return { units: run.map((line) => ({ kind: "line", line })), end };
}

/** Step 3: splits one page's lines (top-down) into ordinary lines and tables, in reading order. */
export function splitUnits(lines: Line[]): Unit[] {
  const units: Unit[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line) {
      break;
    }
    if (!isMulti(line)) {
      units.push({ kind: "line", line });
      index += 1;
      continue;
    }
    const run = readRun(lines, index, line);
    units.push(...run.units);
    index = run.end;
  }
  return units;
}

/** The lines of a table's first row: its first line and the single-segment lines that continue it. */
function headerLines(table: TableDraft): Line[] {
  const [first, ...rest] = table.lines;
  if (!first) {
    return [];
  }
  const lines = [first];
  for (const line of rest) {
    if (isMulti(line)) {
      break;
    }
    lines.push(line);
  }
  return lines;
}

/** Filled cells of a row, leaving out the first column (row labels often have no header). */
function filledAfterFirst(row: string[] | undefined): number {
  return (row ?? []).slice(1).filter((cell) => cell !== "").length;
}

/**
 * A table's first row is its header when, leaving out the first column, it fills at least as
 * many cells as the row below it. A page header over only some of the table's columns does not.
 */
function hasHeaderRow(table: TableDraft): boolean {
  return table.rows.length >= 2 && filledAfterFirst(table.rows[0]) >= filledAfterFirst(table.rows[1]);
}

/**
 * Step 2b, after step 3 has found the page's tables: drops the page's running lines, except those
 * that make up the header row of a table, as a table header repeated on every page does. A
 * running line that opened a table run without being a header is dropped first and the page is
 * read again, so the run then starts at the table's own header.
 */
export function dropRunningLines(lines: Line[], running: Set<Line>): Line[] {
  let current = lines;
  for (;;) {
    if (!current.some((line) => running.has(line))) {
      return current;
    }
    const opened = new Set<Line>();
    const headers = new Set<Line>();
    for (const unit of splitUnits(current)) {
      if (unit.kind !== "table") {
        continue;
      }
      const header = headerLines(unit.table).filter((line) => running.has(line));
      for (const line of header) {
        (hasHeaderRow(unit.table) ? headers : opened).add(line);
      }
    }
    if (opened.size === 0) {
      return current.filter((line) => !running.has(line) || headers.has(line));
    }
    current = current.filter((line) => !opened.has(line));
  }
}
