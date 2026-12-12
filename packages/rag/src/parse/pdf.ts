import { LIMITS } from "@docchat/shared";
import { getDocumentProxy, getMeta, inspectPages } from "unpdf";
import { PdfParseError } from "./errors";
import { MAX_PAGE_IMAGE_PIXELS, pageImagePixels } from "./page-images";
import type { RawPage, TextItem } from "./types";

/** A page with fewer text characters than this, and enough image cover, is a scan. */
export const SCANNED_MAX_TEXT_CHARS = 30;
/** Fraction of the page covered by images at or above which a sparse page is a scan. */
export const SCANNED_MIN_IMAGE_COVERAGE = 0.5;
export interface ReadPdfOptions {
  /** 1-based page numbers to read, in the order given. Default: every page. */
  pages?: number[];
}

type PdfDocument = Awaited<ReturnType<typeof getDocumentProxy>>;
type PdfPage = Awaited<ReturnType<PdfDocument["getPage"]>>;

function isPasswordException(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "PasswordException";
}

async function openDocument(bytes: Uint8Array): Promise<PdfDocument> {
  try {
    return await getDocumentProxy(bytes, { verbosity: 0, maxImageSize: MAX_PAGE_IMAGE_PIXELS });
  } catch (error) {
    if (isPasswordException(error)) {
      throw new PdfParseError("ENCRYPTED_PDF", "The PDF is encrypted or password-protected.");
    }
    throw error;
  }
}

/** Reads one font's bold flag. pdf.js only fills commonObjs once the page's operator list has run. */
function isBoldFont(page: PdfPage, fontName: string): boolean {
  if (!page.commonObjs.has(fontName)) {
    return false;
  }
  const font: unknown = page.commonObjs.get(fontName);
  return typeof font === "object" && font !== null && "bold" in font && font.bold === true;
}

async function readTextItems(page: PdfPage): Promise<TextItem[]> {
  const content = await page.getTextContent();
  const boldByFont = new Map<string, boolean>();
  const items: TextItem[] = [];

  for (const item of content.items) {
    if (!("str" in item) || typeof item.str !== "string" || item.str.trim() === "") {
      continue;
    }
    let bold = boldByFont.get(item.fontName);
    if (bold === undefined) {
      bold = isBoldFont(page, item.fontName);
      boldByFont.set(item.fontName, bold);
    }
    const [, , c = 0, d = 0, e = 0, f = 0] = item.transform;
    items.push({
      str: item.str,
      x: e,
      y: f,
      width: item.width,
      height: item.height,
      fontSize: Math.hypot(c, d),
      bold,
    });
  }
  return items;
}

async function readPage(pdf: PdfDocument, pageNumber: number): Promise<RawPage> {
  const imagesSkipped = (await pageImagePixels(pdf, pageNumber)) > MAX_PAGE_IMAGE_PIXELS;
  // Inspecting reads the page's operator list, which is what decodes its images.
  const info = imagesSkipped ? undefined : (await inspectPages(pdf, { pages: [pageNumber] })).pages[0];
  const scanned =
    info !== undefined &&
    info.textLength < SCANNED_MAX_TEXT_CHARS &&
    info.imageCoverage >= SCANNED_MIN_IMAGE_COVERAGE;

  const page = await pdf.getPage(pageNumber);
  try {
    const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = page.view;
    return {
      page: pageNumber,
      width: x1 - x0,
      height: y1 - y0,
      scanned,
      ...(imagesSkipped && { imagesSkipped }),
      items: scanned ? [] : await readTextItems(page),
    };
  } finally {
    page.cleanup();
  }
}

/**
 * Reads raw text items and scan flags from PDF bytes. pdf.js takes ownership of `bytes`
 * and detaches the buffer, so pass a fresh copy for every call.
 *
 * @throws PdfParseError with code ENCRYPTED_PDF or TOO_MANY_PAGES.
 */
export async function readPdfPages(
  bytes: Uint8Array,
  options: ReadPdfOptions = {},
): Promise<{ totalPages: number; pages: RawPage[] }> {
  const pdf = await openDocument(bytes);
  try {
    const meta = await getMeta(pdf);
    const encryptFilter: unknown = meta.info.EncryptFilterName;
    if (encryptFilter !== null && encryptFilter !== undefined) {
      throw new PdfParseError("ENCRYPTED_PDF", "The PDF is encrypted or password-protected.");
    }
    if (pdf.numPages > LIMITS.maxPdfPages) {
      throw new PdfParseError(
        "TOO_MANY_PAGES",
        `The PDF has more than ${LIMITS.maxPdfPages} pages.`,
      );
    }

    const requested = options.pages ?? Array.from({ length: pdf.numPages }, (_, index) => index + 1);
    const pages: RawPage[] = [];
    for (const pageNumber of requested) {
      if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pdf.numPages) {
        continue;
      }
      pages.push(await readPage(pdf, pageNumber));
    }
    return { totalPages: pdf.numPages, pages };
  } finally {
    await pdf.loadingTask.destroy();
  }
}
