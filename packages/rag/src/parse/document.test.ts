/// <reference types="node" />
import { readFile } from "node:fs/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { crc32, inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { chunkBlocks } from "../chunk";
import { parseDocument, unreadablePagesWarning, type ParseProviders } from "./document";
import { PdfParseError } from "./errors";
import { preparePng } from "./image";
import { makeEncryptedPdf, makeGrayPng, makeImagePdf, makeInlineImagePdf } from "./testing/fixture-pdfs";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

async function fixture(path: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(new URL(`../../../../fixtures/${path}`, import.meta.url)));
}
const text = async (path: string): Promise<string> => new TextDecoder().decode(await fixture(path));

function fakes(reply: { markdown?: string; transcription?: string } = {}) {
  const converted: { bytes: Uint8Array; mimeType: string }[] = [];
  const images: { image: Uint8Array; mimeType: string | undefined }[] = [];
  const providers: ParseProviders = {
    converter: {
      toMarkdown: async (bytes, mimeType) => {
        converted.push({ bytes, mimeType });
        return reply.markdown ?? "";
      },
    },
    ocr: {
      transcribe: async (image, mimeType) => {
        images.push({ image, mimeType });
        return reply.transcription ?? "";
      },
    },
  };
  return { providers, converted, images };
}

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Reads the chunks of a PNG, checking each CRC. */
function decodePng(png: Uint8Array) {
  const data = Buffer.from(png);
  expect(data.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  const chunks = new Map<string, Buffer>();
  for (let at = 8; at < data.length; ) {
    const length = data.readUInt32BE(at);
    const body = data.subarray(at + 4, at + 8 + length);
    expect(data.readUInt32BE(at + 8 + length)).toBe(crc32(body));
    chunks.set(body.toString("latin1", 0, 4), body.subarray(4));
    at += 12 + length;
  }
  const header = chunks.get("IHDR")!;
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  expect([header[8], header[9]]).toEqual([8, 2]);
  expect(chunks.has("IEND")).toBe(true);
  const raw = inflateSync(chunks.get("IDAT")!);
  expect(raw.length).toBe(height * (1 + width * 3));
  const pixel = (x: number, y: number): number[] => {
    const at = y * (1 + width * 3) + 1 + x * 3;
    return [...raw.subarray(at, at + 3)];
  };
  return { width, height, pixel };
}

describe("parseDocument: converted formats", () => {
  it("gives DOCX heading and table blocks", async () => {
    const bytes = await fixture("formats/sample.docx");
    const { providers, converted } = fakes({ markdown: await text("formats/sample.docx.md") });

    const result = await parseDocument(bytes, DOCX, providers);

    expect(converted).toEqual([{ bytes, mimeType: DOCX }]);
    expect(result).toMatchObject({ totalPages: 1, pagesKnown: true, warnings: [] });
    expect(result.pages).toHaveLength(1);
    const [page] = result.pages;
    expect(page).toMatchObject({ page: 1, scanned: false });
    expect(page?.blocks.map((b) => b.type)).toEqual(["heading", "para", "heading", "table", "para"]);
    expect(page?.blocks[3]).toMatchObject({
      rows: [
        ["Plan", "Monthly fee", "Response time"],
        ["Basic", "10", "2 days"],
        ["Plus", "25", "4 hours"],
      ],
      caption: "Table: Plans (page 1)",
      page_start: 1,
      page_end: 1,
      bbox: { x: 0, y: 0, width: 0, height: 0 },
    });
    expect(page?.markdown).toContain("## Plans\n\nTable: Plans (page 1)\n\n| Plan | Monthly fee |");
  });

  it("makes each spreadsheet sheet a section", async () => {
    const { providers } = fakes({ markdown: await text("formats/sample.xlsx.md") });

    const result = await parseDocument(await fixture("formats/sample.xlsx"), XLSX, providers);
    const chunks = chunkBlocks(result.pages, { title: "Sample" });

    expect(chunks.map((c) => [c.kind, c.headingPath])).toEqual([
      ["table", "Budget"],
      ["table", "Staffing"],
    ]);
  });

  it.each([
    "application/vnd.ms-excel",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.oasis.opendocument.spreadsheet",
    "text/csv",
    "text/html",
  ])("sends %s to the converter", async (mimeType) => {
    const { providers, converted } = fakes({ markdown: "hello" });

    const result = await parseDocument(encode("x"), mimeType, providers);

    expect(converted.map((c) => c.mimeType)).toEqual([mimeType]);
    expect(result.pages[0]?.blocks).toMatchObject([{ type: "para", text: "hello" }]);
  });

  it("reads tables with escaped pipes and ignores markdown inside fences", async () => {
    const markdown = [
      "Intro",
      "| a \\| b | c |",
      "|:---|---:|",
      "| 1 \\| 2 |",
      "## After | the table",
      "```",
      "# not a heading",
      "| x | y |",
      "|---|---|",
      "```",
      "~~~",
      "## nor this",
      "~~~",
      "### Last ###",
    ].join("\r\n");
    const { providers } = fakes({ markdown });

    const blocks = (await parseDocument(encode("x"), "text/html", providers)).pages[0]!.blocks;

    expect(blocks.map((b) => b.type)).toEqual(["para", "table", "heading", "para", "heading"]);
    expect(blocks[1]).toMatchObject({ rows: [["a | b", "c"], ["1 | 2", ""]] });
    expect(blocks[3]).toMatchObject({ text: "```\n# not a heading\n| x | y |\n|---|---|\n```\n~~~\n## nor this\n~~~" });
    expect(blocks[4]).toMatchObject({ text: "Last", level: 3 });
  });
});

describe("parseDocument: plain text and markdown", () => {
  it("reads TXT without a BOM and does not treat # as a heading", async () => {
    const { providers, converted } = fakes();

    const result = await parseDocument(await fixture("formats/sample-bom.txt"), "text/plain", providers);

    expect(result.pages[0]?.blocks).toMatchObject([
      { type: "para", text: "Meeting notes" },
      { type: "para", text: "# not a heading in plain text\nsecond line of the same paragraph" },
      { type: "para", text: "Last paragraph." },
    ]);
    expect(result.pages[0]?.markdown).not.toContain("\uFEFF");
    expect(result.pages[0]?.page).toBe(1);
    expect(converted).toHaveLength(0);
  });

  it("keeps MD heading levels and drops the BOM", async () => {
    const source = await fixture("formats/sample.md");
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...source]);
    const { providers, converted } = fakes();

    const result = await parseDocument(withBom, "text/markdown", providers);

    const blocks = result.pages[0]!.blocks;
    expect(blocks.flatMap((b) => (b.type === "heading" ? [[b.level, b.text]] : []))).toEqual([
      [1, "Operations guide"],
      [2, "Backups"],
      [3, "Retention"],
    ]);
    expect(blocks.at(-1)).toMatchObject({ type: "table", caption: "Table: Retention (page 1)" });
    expect(converted).toHaveLength(0);
  });

  it("rejects any other mime type, naming only the type", async () => {
    const { providers } = fakes();

    await expect(parseDocument(encode("secret words"), "image/png", providers)).rejects.toThrow(
      /^unsupported mime type: image\/png$/,
    );
  });
});

describe("parseDocument: scanned PDF pages", () => {
  it("transcribes a scanned page into ocr chunks, tables left as text", async () => {
    const bytes = await fixture("pdfs/scanned.pdf");
    const length = bytes.byteLength;
    const { providers, images, converted } = fakes({
      transcription: "# Receipt\n\nTotal due is 40.\n\n| Item | Cost |\n|---|---|\n| Pen | 40 |",
    });

    const result = await parseDocument(bytes, "application/pdf", providers);

    expect(bytes.byteLength).toBe(length);
    expect(converted).toHaveLength(0);
    expect(images).toHaveLength(1);
    expect(images[0]?.mimeType).toBe("image/png");
    const png = decodePng(images[0]!.image);
    expect(Math.max(png.width, png.height)).toBeLessThanOrEqual(1600);
    expect(result).toMatchObject({ totalPages: 1, pagesKnown: true, warnings: [] });
    expect(result.pages[0]).toMatchObject({ page: 1, scanned: true });
    expect(result.pages[0]?.empty).toBeUndefined();
    expect(result.pages[0]?.blocks.map((b) => b.type)).toEqual(["heading", "para", "para"]);
    expect(result.pages[0]?.markdown).toContain("| Pen | 40 |");
    const chunks = chunkBlocks(result.pages, { title: "Scan" });
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((c) => c.kind === "ocr")).toBe(true);
  });

  it("marks a page with a blank transcription empty and warns", async () => {
    const { providers } = fakes({ transcription: " \n " });

    const result = await parseDocument(await fixture("pdfs/scanned.pdf"), "application/pdf", providers);

    expect(result.pages[0]).toMatchObject({ scanned: true, empty: true, blocks: [], markdown: "" });
    expect(result.warnings).toEqual(["1 page had no readable text"]);
    expect(unreadablePagesWarning(3)).toBe("3 pages had no readable text");
  });

  it.each([
    [3000, 3900, 1, undefined],
    [3000, 3900, 1, "Scan 001"],
    [4000, 3100, 0, undefined],
    [4000, 3100, 0, "Scan 001"],
  ])("reads a %i x %i scan only under the pixel limit (stamp %#: %s)", async (width, height, ocrCalls, stamp) => {
    const bytes = await makeImagePdf([[makeGrayPng(width, height)]], stamp);
    const { providers, images, converted } = fakes({ transcription: "Scanned words." });

    const result = await parseDocument(bytes, "application/pdf", providers);

    expect(images).toHaveLength(ocrCalls);
    expect(converted).toHaveLength(0);
    expect(result.pages[0]?.empty).toBe(ocrCalls === 0 ? true : undefined);
    expect(result.warnings).toEqual(ocrCalls === 0 ? ["1 page had no readable text"] : []);
  });

  it.each([
    ["image objects", () => makeImagePdf([[0, 1, 2].map(() => makeGrayPng(3000, 3900))])],
    ["inline images", async () => makeInlineImagePdf(3, 3000, 3900)],
  ])("does not decode a page whose %s together pass the limit", async (_kind, make) => {
    const bytes = await make();
    const { providers, images, converted } = fakes({ transcription: "Scanned words." });
    const base = process.memoryUsage().arrayBuffers;
    let peak = base;
    const sample = (): void => void (peak = Math.max(peak, process.memoryUsage().arrayBuffers));
    const timer = setInterval(sample, 1);

    const result = await parseDocument(bytes, "application/pdf", providers).finally(() => clearInterval(timer));
    sample();

    expect(peak - base).toBeLessThan(64 * 1024 * 1024);
    expect(images).toHaveLength(0);
    expect(converted).toHaveLength(0);
    expect(result.pages[0]).toMatchObject({ scanned: false, empty: true });
    expect(result.warnings).toEqual(["1 page had no readable text"]);
  });

  it("reads two images on one page that together stay under the limit", async () => {
    const bytes = await makeImagePdf([[makeGrayPng(2000, 2500), makeGrayPng(2000, 2500)]]);
    const { providers, images } = fakes({ transcription: "Scanned words." });

    const result = await parseDocument(bytes, "application/pdf", providers);

    expect(images).toHaveLength(1);
    expect(result.warnings).toEqual([]);
  });

  it("counts the limit per page, not per document", async () => {
    const bytes = await makeImagePdf([1, 2, 3].map(() => [makeGrayPng(3000, 2500)]));
    const { providers, images } = fakes({ transcription: "Scanned words." });

    const result = await parseDocument(bytes, "application/pdf", providers);

    expect(images).toHaveLength(3);
    expect(result.warnings).toEqual([]);
  });

  it("releases each scanned page's images before the next page", async () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    const bytes = await makeImagePdf([0, 1, 2, 3, 4, 5].map((i) => [makeGrayPng(2480, 3500 - i)]));
    const live: number[] = [];
    const { providers } = fakes();
    providers.ocr.transcribe = async () => {
      collect();
      live.push(process.memoryUsage().arrayBuffers);
      return "Scanned words.";
    };

    await parseDocument(bytes, "application/pdf", providers);

    // One decoded page is over 25 MB.
    expect(live).toHaveLength(6);
    expect(live[5]! - live[0]!).toBeLessThan(32 * 1024 * 1024);
  }, 30_000);

  it("frees each page's decoded pixels before it asks for the transcription", async () => {
    // Measuring memory in use depends on when the collector runs, so this watches the frees themselves.
    const proto = ArrayBuffer.prototype as unknown as { transfer(this: ArrayBuffer, length: number): ArrayBuffer };
    const original = proto.transfer;
    let freed = 0;
    const spy = vi.spyOn(proto, "transfer").mockImplementation(function (this: ArrayBuffer, length: number) {
      // Only whole page images: one byte per pixel or more.
      if (length === 0 && this.byteLength >= 2480 * 3495) freed += 1;
      return original.call(this, length);
    });
    const bytes = await makeImagePdf([0, 1, 2, 3, 4, 5].map((i) => [makeGrayPng(2480, 3500 - i)]));
    const freedAtCall: number[] = [];
    const { providers } = fakes();
    providers.ocr.transcribe = async () => {
      freedAtCall.push(freed);
      return "Scanned words.";
    };

    await parseDocument(bytes, "application/pdf", providers).finally(() => spy.mockRestore());

    // Two per page: pdf.js's decoded image and the RGBA copy made from it.
    expect(freedAtCall).toEqual([2, 4, 6, 8, 10, 12]);
  }, 30_000);

  it("transcribes an image that several pages share", async () => {
    const shared = `data:image/png;base64,${makeGrayPng(1200, 1700).toString("base64")}`;
    const bytes = await makeImagePdf([[shared], [shared], [shared], [shared]]);
    const { providers, images } = fakes({ transcription: "Scanned words." });

    const result = await parseDocument(bytes, "application/pdf", providers);

    expect(images).toHaveLength(4);
    for (const { image } of images) expect(image).toEqual(images[0]!.image);
    expect(decodePng(images[0]!.image).width).toBeGreaterThan(0);
    expect(result.pages.map((page) => page.scanned)).toEqual([true, true, true, true]);
  }, 30_000);

  it("keeps the text of a page whose images are over the limit, without a warning", async () => {
    const line = "This page has a long line of text of its own.";
    const bytes = await makeImagePdf([[makeGrayPng(3000, 3900), makeGrayPng(3000, 3900)]], line);
    const { providers, images } = fakes();

    const result = await parseDocument(bytes, "application/pdf", providers);

    expect(images).toHaveLength(0);
    expect(result.pages[0]?.markdown).toContain(line);
    expect(result.pages[0]?.empty).toBeUndefined();
    expect(result.warnings).toEqual([]);
  });

  it("lets an OCR failure through without falling back", async () => {
    const { providers, converted } = fakes({ markdown: "fallback" });
    providers.ocr.transcribe = async () => {
      throw new Error("model down");
    };

    await expect(
      parseDocument(await fixture("pdfs/scanned.pdf"), "application/pdf", providers),
    ).rejects.toThrow("model down");
    expect(converted).toHaveLength(0);
  });
});

describe("parseDocument: PDF fallback and errors", () => {
  it("returns the whole text of a malformed PDF without page numbers", async () => {
    const bytes = await fixture("formats/malformed.pdf");
    const length = bytes.byteLength;
    const { providers, converted } = fakes({
      markdown: "# Report\n\nWhole text.\n\n| a | b |\n|---|---|\n| 1 | 2 |",
    });

    const result = await parseDocument(bytes, "application/pdf", providers);

    expect(bytes.byteLength).toBe(length);
    expect(converted).toEqual([{ bytes, mimeType: "application/pdf" }]);
    expect(result.pagesKnown).toBe(false);
    expect(result.totalPages).toBe(0);
    expect(result.warnings).toEqual([
      "page unknown: this PDF could not be read page by page, so citations have no page number",
    ]);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]).toMatchObject({ page: 0, scanned: false });
    expect(result.pages[0]?.markdown).toContain("Whole text.");
    expect(result.pages[0]?.markdown).not.toContain("page 0");
    expect(result.pages[0]?.blocks.at(-1)).toMatchObject({ type: "table", caption: "Table: Report" });
  });

  it("propagates a converter failure in the fallback", async () => {
    const { providers } = fakes();
    providers.converter.toMarkdown = async () => {
      throw new Error("conversion failed");
    };

    await expect(
      parseDocument(await fixture("formats/malformed.pdf"), "application/pdf", providers),
    ).rejects.toThrow("conversion failed");
  });

  it("rejects an encrypted PDF without calling the converter or detaching the bytes", async () => {
    const bytes = new Uint8Array(await makeEncryptedPdf("user"));
    const length = bytes.byteLength;
    const { providers, converted } = fakes();

    await expect(parseDocument(bytes, "application/pdf", providers)).rejects.toBeInstanceOf(PdfParseError);

    expect(converted).toHaveLength(0);
    expect(bytes.byteLength).toBe(length);
  });

  it("reads only the requested pages", async () => {
    const bytes = await fixture("pdfs/text-report.pdf");
    const length = bytes.byteLength;
    const { providers } = fakes();

    const result = await parseDocument(bytes, "application/pdf", providers, { pages: [2] });

    expect(result.totalPages).toBe(4);
    expect(result.pages.map((p) => p.page)).toEqual([2]);
    expect(bytes.byteLength).toBe(length);
  });
});

describe("preparePng", () => {
  it("downscales the longest side to 1600 by area averaging", async () => {
    // 3200 x 4: columns alternate black and white, and the right half of the image is red.
    const width = 3200;
    const rgba = new Uint8Array(width * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < width; x++) {
        const value = x % 2 === 0 ? 0 : 255;
        rgba.set(x < 1600 ? [value, value, value, 255] : [200, 0, 0, 255], (y * width + x) * 4);
      }
    }

    const png = decodePng(await preparePng(rgba, width, 4));

    expect([png.width, png.height]).toEqual([1600, 2]);
    expect(png.pixel(0, 0)).toEqual([128, 128, 128]);
    expect(png.pixel(799, 1)).toEqual([128, 128, 128]);
    expect(png.pixel(800, 0)).toEqual([200, 0, 0]);
    expect(png.pixel(1599, 1)).toEqual([200, 0, 0]);
  });

  it("keeps a small image's size and flattens alpha over white", async () => {
    const rgba = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 255, 100, 0, 0, 128]);

    const png = decodePng(await preparePng(rgba, 3, 1));

    expect([png.width, png.height]).toEqual([3, 1]);
    expect(png.pixel(0, 0)).toEqual([255, 255, 255]);
    expect(png.pixel(1, 0)).toEqual([0, 0, 0]);
    expect(png.pixel(2, 0)).toEqual([177, 127, 127]);
  });
});
