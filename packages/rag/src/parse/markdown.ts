import type { Block } from "./types";

type TableBlock = Extract<Block, { type: "table" }>;

function escapeCell(cell: string): string {
  return cell.replace(/\|/g, "\\|");
}

function tableMarkdown(table: TableBlock): string {
  const [header = [], ...body] = table.rows;
  const rowLine = (cells: string[]): string => `| ${cells.map(escapeCell).join(" | ")} |`;
  const separator = `| ${header.map(() => "---").join(" | ")} |`;
  return [table.caption, "", rowLine(header), separator, ...body.map(rowLine)].join("\n");
}

/** Step 7: the Markdown of one block. Text is kept as read; only `|` in table cells is escaped. */
export function blockMarkdown(block: Block): string {
  switch (block.type) {
    case "heading":
      return `${"#".repeat(block.level)} ${block.text}`;
    case "para":
    case "list":
      return block.text;
    case "table":
      return tableMarkdown(block);
  }
}

/**
 * Step 7: sets each table's caption, in document order. The nearest preceding heading names
 * the table; with none, the table is numbered over all tables of the layout run.
 */
export function assignCaptions(pages: { blocks: Block[] }[]): void {
  let heading: string | undefined;
  let tableNumber = 0;
  for (const page of pages) {
    for (const block of page.blocks) {
      if (block.type === "heading") {
        heading = block.text;
      } else if (block.type === "table") {
        tableNumber += 1;
        const where =
          block.page_start === block.page_end
            ? `page ${block.page_start}`
            : `pages ${block.page_start}-${block.page_end}`;
        block.caption = `Table: ${heading ?? `Table ${tableNumber}`} (${where})`;
      }
    }
  }
}
