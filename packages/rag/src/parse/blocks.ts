import type { BBox, Block } from "./types";

export interface MarkdownBlockOptions {
  /** False keeps pipe tables as paragraph text. Default true. */
  tables?: boolean;
}

const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*)$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const SEPARATOR_CELL = /^:?-+:?$/;

/** Markdown carries no layout, so every box is empty. */
const noBox = (): BBox => ({ x: 0, y: 0, width: 0, height: 0 });

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replace(/\\\|/g, "|").trim());
}

/** A table ends at a line without a pipe, or where a heading or a fence starts. */
const isRow = (line: string): boolean => line.includes("|") && !HEADING.test(line) && !FENCE.test(line);

/** The header cells when `line` and `next` open a GFM table. */
function tableHeader(line: string, next: string | undefined): string[] | undefined {
  if (!line.includes("|") || !next?.includes("|")) return undefined;
  const header = cells(line);
  const separator = cells(next);
  return separator.length === header.length && separator.every((cell) => SEPARATOR_CELL.test(cell))
    ? header
    : undefined;
}

/**
 * Reads ATX headings, GFM pipe tables and paragraphs. Nothing is interpreted inside code fences.
 * Table captions are left empty for `assignCaptions`.
 */
export function markdownBlocks(markdown: string, page: number, options: MarkdownBlockOptions = {}): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let fence: string | undefined;

  const flush = (): void => {
    const text = paragraph.join("\n").trim();
    if (text !== "") blocks.push({ type: "para", text, bbox: noBox() });
    paragraph = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "") {
      flush();
      continue;
    }
    const [, mark, info = ""] = FENCE.exec(line) ?? [];
    if (fence !== undefined) {
      if (mark?.startsWith(fence) && info.trim() === "") fence = undefined;
      paragraph.push(line);
      continue;
    }
    if (mark !== undefined) {
      fence = mark;
      paragraph.push(line);
      continue;
    }
    const heading = HEADING.exec(line);
    const title = heading?.[2]?.replace(/(^|[ \t])#+[ \t]*$/, "").trim();
    if (heading && title) {
      flush();
      blocks.push({ type: "heading", text: title, level: heading[1]!.length, bbox: noBox() });
      continue;
    }
    const header = options.tables === false ? undefined : tableHeader(line, lines[i + 1]);
    if (header) {
      flush();
      const rows = [header];
      for (i += 2; i < lines.length && isRow(lines[i]!); i += 1) {
        const row = cells(lines[i]!);
        while (row.length < header.length) row.push("");
        rows.push(row);
      }
      i -= 1;
      blocks.push({ type: "table", rows, caption: "", page_start: page, page_end: page, bbox: noBox() });
      continue;
    }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

/** Plain text: paragraphs split on blank lines, and nothing else is read into it. */
export function textBlocks(text: string): Block[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*(?=\n)/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "")
    .map((paragraph) => ({ type: "para", text: paragraph, bbox: noBox() }));
}
