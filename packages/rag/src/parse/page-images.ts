import type { getDocumentProxy } from "unpdf";

/**
 * pdf.js decodes every image on a page as it reads the page, at several bytes per pixel, and keeps
 * them all. A page whose images add up to more than this would pass the Worker's 128 MB limit.
 */
export const MAX_PAGE_IMAGE_PIXELS = 12_000_000;
/** A page's content that inflates past this is not read on, and the page counts as over the limit. */
const MAX_INFLATED_BYTES = 32 * 1024 * 1024;
const STREAM_START = ">> stream\n";

type PdfDocument = Awaited<ReturnType<typeof getDocumentProxy>>;

/** One character per byte, so offsets and `/Length` agree. */
function latin1(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let at = 0; at < bytes.length; at += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(at, at + 0x8000)));
  }
  return parts.join("");
}

/** What can be inflated of a stream, cut short past MAX_INFLATED_BYTES. */
async function inflate(data: string): Promise<{ text: string; tooLong: boolean }> {
  const bytes = Uint8Array.from(data, (character) => character.charCodeAt(0));
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
  const chunks: string[] = [];
  let length = 0;
  try {
    while (length <= MAX_INFLATED_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      chunks.push(latin1(value));
    }
  } catch {
    // Damaged data: pdf.js reads what comes before the damage, and so does this.
  }
  await reader.cancel().catch(() => {});
  return { text: chunks.join(""), tooLong: length > MAX_INFLATED_BYTES };
}

/** Width times height; 0 when either is missing, and no limit when either is a reference. */
function area(dictionary: string, width: RegExp, height: RegExp): number {
  const [w, h] = [width.exec(dictionary), height.exec(dictionary)];
  if (w?.[2] || h?.[2]) return Infinity;
  return Number(w?.[1] ?? 0) * Number(h?.[1] ?? 0);
}

/** Pixels of the inline images (`BI … ID`) in a content stream. */
function inlinePixels(content: string): number {
  let total = 0;
  let begin: number | undefined;
  for (const { 0: operator, index } of content.matchAll(/\b(?:BI|ID)\b/g)) {
    if (operator === "BI") {
      begin = index;
    } else if (begin !== undefined) {
      total += area(content.slice(begin, index), /\/W(?:idth)?\s+(\d+)(\s+\d+\s+R)?/, /\/H(?:eight)?\s+(\d+)(\s+\d+\s+R)?/);
      begin = undefined;
    }
  }
  return total;
}

/**
 * The declared pixels of every image a page carries, found without decoding any: pdf.js writes the
 * page out alone, with only what it uses, in one fixed syntax. No limit when that fails.
 */
export async function pageImagePixels(pdf: PdfDocument, pageNumber: number): Promise<number> {
  let source: string;
  try {
    const alone: unknown = await pdf.extractPages([{ document: null, includePages: [pageNumber - 1] }]);
    if (!(alone instanceof Uint8Array)) return Infinity;
    source = latin1(alone);
  } catch {
    return Infinity;
  }

  let total = 0;
  let at = source.indexOf(STREAM_START);
  while (at >= 0 && total <= MAX_PAGE_IMAGE_PIXELS) {
    const dictionary = source.slice(source.lastIndexOf(" obj\n", at), at);
    const start = at + STREAM_START.length;
    const end = start + Number(/\/Length (\d+)/.exec(dictionary)?.[1] ?? 0);

    if (/\/Subtype \/Image\b/.test(dictionary)) {
      total += area(dictionary, /\/Width (\d+)( \d+ R)?/, /\/Height (\d+)( \d+ R)?/);
    } else if (!dictionary.includes("/Filter")) {
      total += inlinePixels(source.slice(start, end));
    } else if (/\/Filter (?:\/FlateDecode\b|\[\s*\/FlateDecode\s*\])/.test(dictionary)) {
      const { text, tooLong } = await inflate(source.slice(start, end));
      total += tooLong ? Infinity : inlinePixels(text);
    }
    at = source.indexOf(STREAM_START, end);
  }
  return total;
}
