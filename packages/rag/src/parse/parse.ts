import { buildLayout } from "./layout";
import { readPdfPages, type ReadPdfOptions } from "./pdf";
import type { ParsedPage } from "./types";

/** Reads a PDF and lays out its pages. The bytes are taken over by pdf.js: pass a fresh copy. */
export async function parsePdf(
  bytes: Uint8Array,
  options: ReadPdfOptions = {},
): Promise<{ totalPages: number; pages: ParsedPage[] }> {
  const { totalPages, pages } = await readPdfPages(bytes, options);
  return { totalPages, pages: buildLayout(pages) };
}
