import { parsePdf, PdfParseError } from "../index";

/**
 * Test-only Worker. POST a PDF body with `?from=<page>&count=<n>` (1-based pages) and get a
 * JSON summary of the parsed pages back. Used by worker.test.ts under the Workers runtime.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const from = readPositiveInt(url.searchParams.get("from"), 1);
    const count = readPositiveInt(url.searchParams.get("count"), 25);
    const bytes = new Uint8Array(await request.arrayBuffer());
    const pages = Array.from({ length: count }, (_, index) => from + index);

    try {
      const { totalPages, pages: parsed } = await parsePdf(bytes, { pages });
      return Response.json({
        totalPages,
        pages: parsed.map((page) => ({
          page: page.page,
          scanned: page.scanned,
          blockCount: page.blocks.length,
          firstLine: page.markdown.split("\n")[0] ?? "",
        })),
      });
    } catch (error) {
      if (error instanceof PdfParseError) {
        return Response.json({ code: error.code }, { status: 422 });
      }
      throw error;
    }
  },
};

function readPositiveInt(raw: string | null, fallback: number): number {
  if (raw === null) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 ? value : fallback;
}
