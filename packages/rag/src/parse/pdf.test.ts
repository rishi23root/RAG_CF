/// <reference types="node" />
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PdfParseError } from "./errors";
import { readPdfPages } from "./pdf";
import { makeEncryptedPdf, makePagedPdf } from "./testing/fixture-pdfs";

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../fixtures/pdfs");

async function fixture(name: string): Promise<Uint8Array> {
  const buffer = await readFile(resolve(FIXTURES, `${name}.pdf`));
  return new Uint8Array(buffer);
}

describe("readPdfPages", () => {
  it("flags a scanned page and returns no text items", async () => {
    const result = await readPdfPages(await fixture("scanned"));

    expect(result.totalPages).toBe(1);
    expect(result.pages[0]?.scanned).toBe(true);
    expect(result.pages[0]?.items).toEqual([]);
  });

  it("reads text items with position, size and bold flags from a text report", async () => {
    const result = await readPdfPages(await fixture("text-report"));
    const [first] = result.pages;

    expect(result.totalPages).toBe(4);
    expect(result.pages.every((page) => page.scanned === false)).toBe(true);
    expect(first).toBeDefined();
    expect(first?.width).toBeCloseTo(595.28, 1);
    expect(first?.height).toBeCloseTo(841.89, 1);

    const title = first?.items.find((item) => item.str === "Quarterly Operations Report");
    expect(title?.bold).toBe(true);
    expect(title?.fontSize).toBeCloseTo(20, 0);
    expect(title?.x).toBeCloseTo(50, 0);

    const body = first?.items.find((item) => item.str.startsWith("Ticket volumes"));
    expect(body?.bold).toBe(false);
    expect(body?.fontSize).toBeCloseTo(10, 0);

    const risks = first?.items.find((item) => item.str === "Key risks");
    expect(risks?.bold).toBe(true);
    expect(risks?.fontSize).toBeCloseTo(10, 0);

    for (const page of result.pages) {
      for (const item of page.items) {
        expect(item.str.trim()).not.toBe("");
      }
    }
  });

  it("reads only the requested pages, in the order given", async () => {
    const result = await readPdfPages(await fixture("text-report"), { pages: [3, 1, 9] });

    expect(result.totalPages).toBe(4);
    expect(result.pages.map((page) => page.page)).toEqual([3, 1]);
  });

  it("rejects a PDF with a user password with ENCRYPTED_PDF", async () => {
    const error = await readPdfPages(await makeEncryptedPdf("user")).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(PdfParseError);
    expect((error as PdfParseError).code).toBe("ENCRYPTED_PDF");
  });

  it("rejects a PDF with only an owner password with ENCRYPTED_PDF", async () => {
    const error = await readPdfPages(await makeEncryptedPdf("owner")).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(PdfParseError);
    expect((error as PdfParseError).code).toBe("ENCRYPTED_PDF");
  });

  it(
    "rejects a PDF over the page limit with TOO_MANY_PAGES",
    async () => {
      const error = await readPdfPages(await makePagedPdf(301)).then(
        () => undefined,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(PdfParseError);
      expect((error as PdfParseError).code).toBe("TOO_MANY_PAGES");
    },
    30_000,
  );

  it(
    "reads the last page of a PDF exactly at the page limit",
    async () => {
      const result = await readPdfPages(await makePagedPdf(300), { pages: [300] });

      expect(result.totalPages).toBe(300);
      expect(result.pages).toHaveLength(1);
      expect(result.pages[0]?.page).toBe(300);
      expect(result.pages[0]?.items[0]?.str).toBe("Section 300");
    },
    30_000,
  );

  it("rejects bytes that are not a PDF with an error that is not a PdfParseError", async () => {
    const bytes = new TextEncoder().encode("hello");
    const error = await readPdfPages(bytes).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PdfParseError);
  });
});
