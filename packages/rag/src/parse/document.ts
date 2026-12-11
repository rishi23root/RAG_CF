import { extractImages, getDocumentProxy } from "unpdf";
import { markdownBlocks, textBlocks } from "./blocks";
import { PdfParseError } from "./errors";
import { preparePng } from "./image";
import { buildLayout } from "./layout";
import { assignCaptions, blockMarkdown } from "./markdown";
import { MAX_PAGE_IMAGE_PIXELS } from "./page-images";
import { readPdfPages, SCANNED_MAX_TEXT_CHARS, type ReadPdfOptions } from "./pdf";
import type { Block, ParsedPage, RawPage } from "./types";

/** The models the parser needs. `Providers` from `@docchat/providers` satisfies it. */
export interface ParseProviders {
  ocr: { transcribe(image: Uint8Array, mimeType?: string): Promise<string> };
  converter: { toMarkdown(bytes: Uint8Array, mimeType: string): Promise<string> };
}

export interface ParsedDocument {
  /**
   * Pages in the whole document, also when only some were asked for. 1 for formats without pages.
   * 0 when `pagesKnown` is false.
   */
  totalPages: number;
  /** `page` is 1-based; 0 means there is no page number (store a null page). */
  pages: ParsedPage[];
  /** False when a malformed PDF was converted as one whole, whatever pages were asked for. */
  pagesKnown: boolean;
  warnings: string[];
}

const PAGE_UNKNOWN_WARNING =
  "page unknown: this PDF could not be read page by page, so citations have no page number";

/** Formats the converter turns into Markdown, as stored by the upload's type sniffing. */
const CONVERTED_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "text/csv",
  "text/html",
]);

export function unreadablePagesWarning(count: number): string {
  return `${count} ${count === 1 ? "page" : "pages"} had no readable text`;
}

const toPage = (page: number, blocks: Block[], scanned = false): ParsedPage => ({
  page,
  scanned,
  blocks,
  markdown: blocks.map(blockMarkdown).join("\n\n"),
});

/** A document without real pages: everything sits on one. */
function singlePage(page: number, blocks: Block[]): ParsedPage[] {
  assignCaptions([{ blocks }]);
  // Page 0 is "no page number", so a caption must not print it.
  if (page === 0) {
    for (const block of blocks) {
      if (block.type === "table") block.caption = block.caption.replace(/ \(page 0\)$/, "");
    }
  }
  return [toPage(page, blocks)];
}

/**
 * Frees decoded pixels at once. Left to the collector, the pixels of several pages stay alive together
 * and pass the Worker's 128 MB limit. Safe because `extractImages` returns a copy of its own.
 */
function release({ data }: { data: ArrayBufferView }): void {
  (data.buffer as ArrayBuffer & { transfer(length: number): ArrayBuffer }).transfer(0);
}

/** Replaces each scanned page with the transcription of its largest image. */
async function transcribeScans(
  bytes: Uint8Array,
  pages: ParsedPage[],
  ocr: ParseProviders["ocr"],
): Promise<ParsedPage[]> {
  if (!pages.some((page) => page.scanned)) return pages;
  // Both flags make pdf.js hand out pixels, not bitmaps, which `extractImages` would skip.
  const pdf = await getDocumentProxy(new Uint8Array(bytes), {
    verbosity: 0,
    maxImageSize: MAX_PAGE_IMAGE_PIXELS,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
  });
  try {
    const result: ParsedPage[] = [];
    for (const page of pages) {
      if (!page.scanned) {
        result.push(page);
        continue;
      }
      const images = await extractImages(pdf, page.page, { format: "rgba" });
      // pdf.js keeps a page's decoded images until the page is released.
      const loaded = await pdf.getPage(page.page);
      for (const { key } of images) {
        if (typeof key !== "string" || key.startsWith("g_") || !loaded.objs.has(key)) continue;
        const original = loaded.objs.get(key) as { data?: ArrayBufferView };
        if (original.data && original.data.byteLength > 0) release({ data: original.data });
      }
      loaded.cleanup();
      const [largest, ...others] = images.sort((a, b) => b.width * b.height - a.width * a.height);
      others.forEach(release);
      let text = "";
      if (largest) {
        const png = await preparePng(largest.data, largest.width, largest.height);
        release(largest);
        text = await ocr.transcribe(png, "image/png");
      }
      // Tables stay as text, so the chunker keeps every chunk of the page as `ocr`.
      const blocks = markdownBlocks(text, page.page, { tables: false });
      result.push(toPage(page.page, blocks, true));
    }
    return result;
  } finally {
    await pdf.loadingTask.destroy();
  }
}

/** A page whose images were skipped and that has little text was probably a scan. */
function isUnreadScan(page: RawPage): boolean {
  const text = page.items.map((item) => item.str).join("").replace(/\s/g, "");
  return page.imagesSkipped === true && text.length < SCANNED_MAX_TEXT_CHARS;
}

async function parsePdfDocument(
  bytes: Uint8Array,
  providers: ParseProviders,
  options: ReadPdfOptions,
): Promise<ParsedDocument> {
  let read: { totalPages: number; pages: RawPage[] };
  try {
    read = await readPdfPages(new Uint8Array(bytes), options);
  } catch (error) {
    if (error instanceof PdfParseError) throw error;
    const markdown = await providers.converter.toMarkdown(new Uint8Array(bytes), "application/pdf");
    return {
      totalPages: 0,
      pages: singlePage(0, markdownBlocks(markdown, 0)),
      pagesKnown: false,
      warnings: [PAGE_UNKNOWN_WARNING],
    };
  }

  const transcribed = await transcribeScans(bytes, buildLayout(read.pages), providers.ocr);
  const unread = new Set(read.pages.filter(isUnreadScan).map((page) => page.page));
  const pages = transcribed.map((page) =>
    page.blocks.length === 0 || unread.has(page.page) ? { ...page, empty: true } : page,
  );
  const unreadable = pages.filter((page) => page.empty).length;
  return {
    totalPages: read.totalPages,
    pages,
    pagesKnown: true,
    warnings: unreadable > 0 ? [unreadablePagesWarning(unreadable)] : [],
  };
}

/**
 * Parses a stored document into the pages `chunkBlocks` takes. The caller's buffer is left intact.
 * `options.pages` applies to PDFs only.
 *
 * @throws PdfParseError for an encrypted PDF or one with too many pages.
 */
export async function parseDocument(
  bytes: Uint8Array,
  mimeType: string,
  providers: ParseProviders,
  options: ReadPdfOptions = {},
): Promise<ParsedDocument> {
  if (mimeType === "application/pdf") return parsePdfDocument(bytes, providers, options);

  let blocks: Block[];
  if (mimeType === "text/plain") {
    blocks = textBlocks(new TextDecoder().decode(bytes));
  } else if (mimeType === "text/markdown") {
    blocks = markdownBlocks(new TextDecoder().decode(bytes), 1);
  } else if (CONVERTED_TYPES.has(mimeType)) {
    blocks = markdownBlocks(await providers.converter.toMarkdown(new Uint8Array(bytes), mimeType), 1);
  } else {
    throw new Error(`unsupported mime type: ${mimeType}`);
  }
  return { totalPages: 1, pages: singlePage(1, blocks), pagesKnown: true, warnings: [] };
}
