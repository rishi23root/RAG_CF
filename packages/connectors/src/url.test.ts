import { describe, expect, it } from "vitest";
import { urlConnector } from "./url";
import { SourceError } from "./types";

const URL_CONFIG = { url: "https://example.com/docs/guide/" };

/** A fetch that always answers with the given body and headers. */
function answer(body: BodyInit, headers: Record<string, string> = {}): typeof fetch {
  return (async () => new Response(body, { status: 200, headers })) as typeof fetch;
}

/** Removes <nav> blocks and returns the <title>, standing in for the HTMLRewriter cleaner. */
const fakeCleanHtml = async (html: string) => ({
  html: html.replace(/<nav>[\s\S]*?<\/nav>/g, ""),
  title: /<title>([^<]*)<\/title>/.exec(html)?.[1]?.trim() || null,
});

/** Returns the SourceError code thrown by fn synchronously, or "other" for any other failure. */
function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof SourceError ? err.code : "other";
  }
  return "none";
}

/** Awaits p and returns the SourceError code it rejects with, or "other" or "none". */
async function codeOfAsync(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return err instanceof SourceError ? err.code : "other";
  }
  return "none";
}

describe("urlConnector", () => {
  it("has type url and lists the configured URL as the one external id", async () => {
    const connector = urlConnector({ fetch: answer(""), cleanHtml: fakeCleanHtml });
    expect(connector.type).toBe("url");
    expect(await connector.listItems(URL_CONFIG)).toEqual({
      items: [{ externalId: URL_CONFIG.url }],
    });
  });

  it("cleans an HTML page through the injected cleaner and uses the title", async () => {
    const page =
      "<!doctype html><html><head><title> My  Page </title></head><body><nav>menu</nav><p>Hello</p></body></html>";
    const connector = urlConnector({
      fetch: answer(page, { "Content-Type": "text/html; charset=utf-8", ETag: '"v1"' }),
      cleanHtml: fakeCleanHtml,
    });
    const item = await connector.fetchItem(URL_CONFIG, { externalId: URL_CONFIG.url });
    const text = new TextDecoder().decode(item.bytes);
    expect(item.mime).toBe("text/html");
    expect(text).not.toContain("<nav>");
    expect(text).toContain("<p>Hello</p>");
    expect(item.title).toBe("My  Page");
    expect(item.externalId).toBe(URL_CONFIG.url);
    expect(item.etag).toBe('"v1"');
    expect(item.filename).toBe("guide.html");
  });

  it("falls back to hostname and path for the title when the page has none", async () => {
    const connector = urlConnector({
      fetch: answer("<html><body><p>No title</p></body></html>", { "Content-Type": "text/html" }),
      cleanHtml: fakeCleanHtml,
    });
    const item = await connector.fetchItem(URL_CONFIG, { externalId: URL_CONFIG.url });
    expect(item.title).toBe("example.com/docs/guide");
  });

  it("detects a PDF from its bytes even when the header says octet-stream", async () => {
    const body = new TextEncoder().encode("%PDF-1.4\n%fake\n");
    const connector = urlConnector({
      fetch: answer(body, { "Content-Type": "application/octet-stream" }),
      cleanHtml: fakeCleanHtml,
    });
    const item = await connector.fetchItem(
      { url: "https://example.com/files/report" },
      {
        externalId: "https://example.com/files/report",
      },
    );
    expect(item.mime).toBe("application/pdf");
    expect(item.filename).toBe("report.pdf");
    expect(item.bytes).toEqual(body);
  });

  it("detects a DOCX from its zip bytes", async () => {
    const body = new Uint8Array([
      0x50,
      0x4b,
      0x03,
      0x04,
      ...new TextEncoder().encode("xx word/document.xml yy"),
    ]);
    const connector = urlConnector({
      fetch: answer(body, { "Content-Type": "application/octet-stream" }),
      cleanHtml: fakeCleanHtml,
    });
    const item = await connector.fetchItem(
      { url: "https://example.com/files/memo.docx" },
      {
        externalId: "https://example.com/files/memo.docx",
      },
    );
    expect(item.mime).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(item.filename).toBe("memo.docx");
  });

  it("rejects an image as UNSUPPORTED_TYPE", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const connector = urlConnector({
      fetch: answer(png, { "Content-Type": "image/png" }),
      cleanHtml: fakeCleanHtml,
    });
    const code = await codeOfAsync(connector.fetchItem(URL_CONFIG, { externalId: URL_CONFIG.url }));
    expect(code).toBe("UNSUPPORTED_TYPE");
  });

  it("rejects a blocked configured URL in validateConfig", () => {
    const connector = urlConnector({ fetch: answer(""), cleanHtml: fakeCleanHtml });
    expect(codeOf(() => connector.validateConfig({ url: "http://127.0.0.1" }))).toBe("URL_BLOCKED");
  });

  it("rejects a config without a url as URL_INVALID", () => {
    const connector = urlConnector({ fetch: answer(""), cleanHtml: fakeCleanHtml });
    expect(codeOf(() => connector.validateConfig({}))).toBe("URL_INVALID");
  });

  it("returns the normalized URL from validateConfig", () => {
    const connector = urlConnector({ fetch: answer(""), cleanHtml: fakeCleanHtml });
    expect(connector.validateConfig({ url: "  https://Example.com/a  " })).toEqual({
      url: "https://example.com/a",
    });
  });
});
