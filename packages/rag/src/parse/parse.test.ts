/// <reference types="node" />
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildLayout } from "./layout";
import { parsePdf } from "./parse";
import type { Block, ParsedPage, RawPage, TextItem } from "./types";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const FIXTURES = resolve(REPO_ROOT, "fixtures/pdfs");

type TableBlock = Extract<Block, { type: "table" }>;

async function fixture(name: string): Promise<Uint8Array> {
  const buffer = await readFile(resolve(FIXTURES, `${name}.pdf`));
  return new Uint8Array(buffer);
}

function render(pages: ParsedPage[]): string {
  return pages
    .map((page) => {
      const header = page.scanned ? `<!-- page ${page.page} (scanned) -->` : `<!-- page ${page.page} -->`;
      return page.markdown === "" ? header : `${header}\n\n${page.markdown}`;
    })
    .join("\n\n");
}

function allBlocks(pages: ParsedPage[]): Block[] {
  return pages.flatMap((page) => page.blocks);
}

function tablesIn(blocks: Block[]): TableBlock[] {
  return blocks.filter((block): block is TableBlock => block.type === "table");
}

/** A text item whose width is 5 points per character, so char width is 5 on every page. */
function item(str: string, x: number, y: number, fontSize = 10, bold = false): TextItem {
  return { str, x, y, width: str.length * 5, height: fontSize, fontSize, bold };
}

describe("parsePdf fixtures", () => {
  it.each(["text-report", "ruled-table", "borderless-table", "multi-page-table", "two-column", "scanned"])(
    "renders %s to the committed markdown snapshot",
    async (name) => {
      const { pages } = await parsePdf(await fixture(name));

      await expect(render(pages)).toMatchFileSnapshot(resolve(FIXTURES, `${name}.md.snap`));
    },
  );

  it("builds one ruled table with its caption, header and rows", async () => {
    const { pages } = await parsePdf(await fixture("ruled-table"));
    const tables = tablesIn(allBlocks(pages));

    expect(tables).toHaveLength(1);
    const [table] = tables;
    expect(table).toBeDefined();
    expect(table?.rows).toHaveLength(7);
    for (const row of table?.rows ?? []) {
      expect(row).toHaveLength(4);
    }
    expect(table?.rows[0]).toEqual(["Item", "SKU", "Qty", "Unit price"]);
    expect(table?.rows[3]?.[0]).toBe("Industrial desk lamp with adjustable arm");
    expect(table?.rows[3]?.[1]).toBe("WX-1003");
    expect(table?.caption).toBe("Table: Inventory Summary (page 1)");
    expect(table?.page_start).toBe(1);
    expect(table?.page_end).toBe(1);

    const blocks = pages[0]?.blocks ?? [];
    expect(blocks.map((block) => block.type)).toEqual(["heading", "para", "table", "para"]);
    expect(blocks[0]).toMatchObject({ type: "heading", level: 1, text: "Inventory Summary" });
  });

  it("builds two borderless tables in reading order", async () => {
    const { pages } = await parsePdf(await fixture("borderless-table"));
    const blocks = pages[0]?.blocks ?? [];
    const tables = tablesIn(blocks);

    expect(tables).toHaveLength(2);
    const [first, second] = tables;

    expect(first?.rows.every((row) => row.length === 3)).toBe(true);
    expect(first?.rows[0]).toEqual(["Region", "Manager code", "Offices"]);
    expect(first?.rows).toHaveLength(5);
    expect(first?.caption).toBe("Table: Table 1 (page 1)");

    expect(second?.rows.every((row) => row.length === 5)).toBe(true);
    expect(second?.rows[0]).toEqual(["Region", "Q1", "Q2", "Q3", "Q4"]);
    expect(second?.rows).toHaveLength(7);
    expect(second?.rows[1]).toEqual(["North", "1,204", "1,318", "1,276", "1,402"]);
    expect(second?.caption).toBe("Table: Regional Sales by Quarter (page 1)");

    expect(blocks.map((block) => block.type)).toEqual(["para", "table", "heading", "table", "para"]);
  });

  it("joins a table that continues across three pages into one logical table", async () => {
    const { pages } = await parsePdf(await fixture("multi-page-table"));
    const tables = tablesIn(allBlocks(pages));

    expect(tables).toHaveLength(1);
    const [table] = tables;
    expect(pages[0]?.blocks).toContain(table);
    expect(table?.page_start).toBe(1);
    expect(table?.page_end).toBe(3);
    expect(table?.caption).toBe("Table: Transaction Ledger (pages 1-3)");
    expect(table?.rows).toHaveLength(83);
    expect(table?.rows[0]).toEqual(["Date", "Reference", "Description", "Amount"]);
    expect(table?.rows[1]?.[1]).toBe("TX-1001");
    expect(table?.rows[82]?.[1]).toBe("TX-1082");
    const header = table?.rows[0] ?? [];
    for (const row of table?.rows.slice(1) ?? []) {
      expect(row).not.toEqual(header);
      expect(row).toHaveLength(4);
    }

    expect(pages[1]?.blocks).toEqual([]);
    expect(pages[1]?.markdown).toBe("");
    expect(pages[2]?.blocks).toHaveLength(1);
    expect(pages[2]?.blocks[0]).toMatchObject({ type: "para", text: "End of ledger." });

    for (const block of allBlocks(pages)) {
      if (block.type !== "table") {
        expect(block.text).not.toMatch(/^\d$/);
      }
    }
  });

  it("keeps headings in order, drops running headers and footers, and finds no tables", async () => {
    const { pages } = await parsePdf(await fixture("text-report"));

    for (const page of pages) {
      expect(page.markdown).not.toContain("DocChat Quarterly Report");
      expect(page.markdown).not.toMatch(/Page \d of 4/);
    }

    const [first, second, third] = pages;
    expect(first?.blocks.map((block) => block.type)).toEqual(["heading", "heading", "para", "para", "heading", "para"]);
    expect(first?.blocks[0]).toMatchObject({ type: "heading", level: 1, text: "Quarterly Operations Report" });
    expect(first?.blocks[1]).toMatchObject({ type: "heading", level: 2, text: "1. Summary" });
    expect(first?.blocks[4]).toMatchObject({ type: "heading", level: 3, text: "Key risks" });
    expect(first?.blocks[5]?.type).toBe("para");

    expect(second?.blocks.map((block) => block.type)).toEqual(["heading", "para", "para", "para"]);
    expect(second?.blocks[0]).toMatchObject({ type: "heading", level: 2, text: "2. Operations" });

    expect(third?.blocks).toContainEqual(
      expect.objectContaining({ type: "heading", level: 3, text: "Open questions" }),
    );

    expect(tablesIn(allBlocks(pages))).toEqual([]);
    expect(pages.every((page) => page.scanned === false)).toBe(true);
  });

  it("keeps two-column prose as ordered paragraphs, not a table", async () => {
    const { pages } = await parsePdf(await fixture("two-column"));
    const blocks = allBlocks(pages);

    expect(blocks.map((block) => block.type)).toEqual([
      "heading",
      "heading",
      "para",
      "para",
      "heading",
      "para",
      "para",
    ]);
    expect(blocks[0]).toMatchObject({ type: "heading", level: 1, text: "Research Notes on Document Layout" });
    expect(blocks[1]).toMatchObject({ type: "heading", level: 2, text: "Background" });
    expect(blocks[2]).toMatchObject({ type: "para", text: expect.stringMatching(/^Layout analysis splits a page/) });
    expect(blocks[4]).toMatchObject({ type: "heading", level: 2, text: "Method" });
    expect(blocks[5]).toMatchObject({ type: "para", text: expect.stringMatching(/^We built a fixture set/) });
    expect(tablesIn(blocks)).toEqual([]);
  });

  it("marks a scanned page as scanned with no blocks and empty markdown", async () => {
    const { pages } = await parsePdf(await fixture("scanned"));

    expect(pages).toHaveLength(1);
    expect(pages[0]?.scanned).toBe(true);
    expect(pages[0]?.blocks).toEqual([]);
    expect(pages[0]?.markdown).toBe("");
  });
});

describe("buildLayout", () => {
  it("keeps both paragraph lines on a single page", () => {
    const page: RawPage = {
      page: 1,
      width: 595,
      height: 842,
      scanned: false,
      items: [item("First line of text.", 50, 700), item("Second line of text.", 50, 686)],
    };

    const [built] = buildLayout([page]);

    expect(built?.blocks).toHaveLength(1);
    expect(built?.blocks[0]).toMatchObject({ type: "para" });
    expect(built?.markdown).toContain("First line of text.");
    expect(built?.markdown).toContain("Second line of text.");
  });

  it("removes a line repeated at the same position on most pages, and keeps a line on one page", () => {
    const pages: RawPage[] = [1, 2, 3].map((page) => ({
      page,
      width: 595,
      height: 842,
      scanned: false,
      items: [
        item("Confidential draft", 50, 800),
        item(`Body text on page ${page}.`, 50, 600),
        ...(page === 1 ? [item("Only on page one.", 50, 580)] : []),
      ],
    }));

    const built = buildLayout(pages);

    for (const page of built) {
      expect(page.markdown).not.toContain("Confidential draft");
    }
    expect(built[0]?.markdown).toContain("Only on page one.");
  });

  it("removes a page-number line in the bottom margin only", () => {
    const bottom: RawPage = {
      page: 1,
      width: 595,
      height: 842,
      scanned: false,
      items: [item("Body paragraph.", 50, 700), item("- 7 -", 50, 30)],
    };
    const middle: RawPage = {
      page: 1,
      width: 595,
      height: 842,
      scanned: false,
      items: [item("Body paragraph.", 50, 700), item("- 7 -", 50, 400)],
    };

    expect(buildLayout([bottom])[0]?.markdown).not.toContain("- 7 -");
    expect(buildLayout([middle])[0]?.markdown).toContain("- 7 -");
  });

  it("keeps a table header that repeats on every page", () => {
    const header = ["Date", "Reference", "Description", "Amount"];
    const columns = [50, 140, 240, 450];
    const pages: RawPage[] = [1, 2, 3].map((page) => {
      const items: TextItem[] = header.map((text, column) => item(text, columns[column] ?? 0, 800));
      for (let row = 0; row < 5; row++) {
        const number = String((page - 1) * 5 + row + 1).padStart(2, "0");
        const cells = [`2026-01-${number}`, `TX-10${number}`, `Item ${number}`, `${number}.00`];
        cells.forEach((text, column) => items.push(item(text, columns[column] ?? 0, 784 - 16 * row)));
      }
      return { page, width: 595, height: 842, scanned: false, items };
    });

    const built = buildLayout(pages);
    const tables = tablesIn(allBlocks(built));

    expect(tables).toHaveLength(1);
    const [table] = tables;
    expect(built[0]?.blocks).toContain(table);
    expect(table?.page_start).toBe(1);
    expect(table?.page_end).toBe(3);
    expect(table?.rows).toHaveLength(16);
    expect(table?.rows[0]).toEqual(header);
    expect(table?.rows[1]?.[1]).toBe("TX-1001");
    expect(table?.rows[15]?.[1]).toBe("TX-1015");
    for (const row of table?.rows.slice(1) ?? []) {
      expect(row).not.toEqual(header);
    }
  });

  it("still removes a two-part running header", () => {
    const pages: RawPage[] = [1, 2, 3].map((page) => ({
      page,
      width: 595,
      height: 842,
      scanned: false,
      items: [
        item("Quarterly report", 50, 800),
        item("Internal", 450, 800),
        item(`Body text on page ${page}.`, 50, 600),
      ],
    }));

    const built = buildLayout(pages);

    built.forEach((page, index) => {
      expect(page.markdown).not.toContain("Quarterly report");
      expect(page.markdown).not.toContain("Internal");
      expect(page.markdown).toContain(`Body text on page ${index + 1}.`);
    });
  });

  it("removes a two-part running header that lines up with the outer columns of the table below it", () => {
    const header = ["Date", "Reference", "Description", "Amount"];
    const xs = [50, 140, 240, 450];
    const pages: RawPage[] = [1, 2, 3].map((page) => {
      const items: TextItem[] = [item("Project report", 50, 820), item("Confidential", 450, 820)];
      header.forEach((cell, column) => items.push(item(cell, xs[column] ?? 0, 780)));
      [1, 2, 3].forEach((row) => {
        const n = (page - 1) * 3 + row;
        const cells = [`2026-02-0${n}`, `TX-200${n}`, `Entry ${n}`, `${n}.00`];
        cells.forEach((cell, column) => items.push(item(cell, xs[column] ?? 0, 780 - row * 16)));
      });
      return { page, width: 595, height: 842, scanned: false, items };
    });

    const built = buildLayout(pages);
    const tables = tablesIn(allBlocks(built));

    for (const page of built) {
      expect(page.markdown).not.toContain("Project report");
      expect(page.markdown).not.toContain("Confidential");
    }
    expect(tables).toHaveLength(1);
    expect(tables[0]?.rows[0]).toEqual(header);
    expect(tables[0]?.rows).toHaveLength(10);
    expect(tables[0]?.page_end).toBe(3);
    for (const row of tables[0]?.rows.slice(1) ?? []) {
      expect(row).not.toEqual(header);
    }
  });

  it("keeps a repeated table header when the row below it has an empty cell", () => {
    const header = ["Date", "Reference", "Description", "Amount"];
    const xs = [50, 140, 240, 450];
    const pages: RawPage[] = [1, 2, 3].map((page) => {
      const items: TextItem[] = [];
      header.forEach((cell, column) => items.push(item(cell, xs[column] ?? 0, 800)));
      // The first row under the header has no Description cell.
      items.push(item(`2026-03-0${page}`, 50, 784), item(`TX-300${page}`, 140, 784), item(`${page}.00`, 450, 784));
      [2, 3].forEach((row) => {
        const cells = [`2026-03-1${row}`, `TX-30${page}${row}`, `Entry ${page}${row}`, `${row}.50`];
        cells.forEach((cell, column) => items.push(item(cell, xs[column] ?? 0, 800 - row * 16)));
      });
      return { page, width: 595, height: 842, scanned: false, items };
    });

    const tables = tablesIn(allBlocks(buildLayout(pages)));

    expect(tables).toHaveLength(1);
    expect(tables[0]?.rows[0]).toEqual(header);
    expect(tables[0]?.rows).toHaveLength(10);
    expect(tables[0]?.rows[1]).toEqual(["2026-03-01", "TX-3001", "", "1.00"]);
  });

  it("keeps a repeated table header whose amount column is right-aligned", () => {
    const right = (text: string, edge: number, y: number): TextItem => item(text, edge - text.length * 5, y);
    const header = ["Date", "Reference", "Description", "Amount"];
    const amounts = ["1.00", "12.50", "123.00", "7.25"];
    const pages: RawPage[] = [1, 2, 3].map((page) => {
      const items: TextItem[] = [item("Date", 50, 800), item("Reference", 140, 800), item("Description", 240, 800)];
      items.push(right("Amount", 520, 800));
      amounts.forEach((amount, row) => {
        const y = 784 - row * 16;
        items.push(item(`2026-04-${page}${row}`, 50, y), item(`TX-4${page}${row}`, 140, y), item(`Entry ${page}${row}`, 240, y));
        items.push(right(amount, 520, y));
      });
      return { page, width: 595, height: 842, scanned: false, items };
    });

    const tables = tablesIn(allBlocks(buildLayout(pages)));

    expect(tables).toHaveLength(1);
    // The amounts sit at two x positions, so the table has one column more than the header (SRS R1).
    expect(tables[0]?.rows[0]?.filter((cell) => cell !== "")).toEqual(header);
    expect(tables[0]?.rows).toHaveLength(13);
    expect(tables[0]?.page_end).toBe(3);
    expect(tables[0]?.rows[1]?.filter((cell) => cell !== "")).toEqual(["2026-04-10", "TX-410", "Entry 10", "1.00"]);
  });

  it("keeps a repeated table header that wraps in one column", () => {
    const pages: RawPage[] = [1, 2, 3].map((page) => {
      const items: TextItem[] = [item("Item", 50, 800), item("SKU", 200, 800), item("Unit", 320, 800), item("price", 320, 789)];
      [0, 1, 2].forEach((row) => {
        const y = 773 - row * 16;
        items.push(item(`Thing ${page}${row}`, 50, y), item(`SK-${page}${row}`, 200, y), item(`${row}.50`, 320, y));
      });
      return { page, width: 595, height: 842, scanned: false, items };
    });

    const tables = tablesIn(allBlocks(buildLayout(pages)));

    expect(tables).toHaveLength(1);
    expect(tables[0]?.rows[0]).toEqual(["Item", "SKU", "Unit price"]);
    expect(tables[0]?.rows).toHaveLength(10);
    expect(tables[0]?.rows[1]).toEqual(["Thing 10", "SK-10", "0.50"]);
  });

  it("keeps a repeated table header with a blank corner above the row labels", () => {
    const xs = [50, 200, 300, 400];
    const pages: RawPage[] = [1, 2, 3].map((page) => {
      const items: TextItem[] = ["Q1", "Q2", "Q3"].map((cell, column) => item(cell, xs[column + 1] ?? 0, 800));
      ["Revenue", "Costs", "Margin"].forEach((label, row) => {
        const y = 784 - row * 16;
        items.push(item(`${label} ${page}`, 50, y));
        [1, 2, 3].forEach((column) => items.push(item(`${page}${row}${column}`, xs[column] ?? 0, y)));
      });
      return { page, width: 595, height: 842, scanned: false, items };
    });

    const tables = tablesIn(allBlocks(buildLayout(pages)));

    expect(tables).toHaveLength(1);
    expect(tables[0]?.rows[0]).toEqual(["", "Q1", "Q2", "Q3"]);
    expect(tables[0]?.rows).toHaveLength(10);
  });

  it("does not join a line with one aligned cell into a table run", () => {
    const page: RawPage = {
      page: 1,
      width: 595,
      height: 842,
      scanned: false,
      items: [
        item("Alpha", 50, 700),
        item("10", 200, 700),
        item("Yes", 350, 700),
        item("Beta", 50, 684),
        item("20", 200, 684),
        item("No", 350, 684),
        item("Gamma", 50, 668),
        item("30", 200, 668),
        item("Yes", 350, 668),
        item("Note", 50, 652),
        item("see appendix", 120, 652),
      ],
    };

    const [built] = buildLayout([page]);
    const tables = tablesIn(built?.blocks ?? []);

    expect(tables).toHaveLength(1);
    expect(tables[0]?.rows).toHaveLength(3);
    for (const row of tables[0]?.rows ?? []) {
      expect(row).toHaveLength(3);
    }
    expect(built?.blocks.at(-1)).toMatchObject({ type: "para", text: "Note see appendix" });
  });
});
