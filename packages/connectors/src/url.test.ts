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

  it("refuses a typed address under 2048 whose normalised form is over 2048", () => {
    const connector = urlConnector({ fetch: answer(""), cleanHtml: fakeCleanHtml });
    // Each of the 800 spaces is written as %20, three characters: 824 typed, 2424 normalised.
    const typed = `https://example.com/a?q=${" ".repeat(800)}x`;
    expect(typed.length).toBeLessThan(2048);
    expect(codeOf(() => connector.validateConfig({ url: typed }))).toBe("URL_INVALID");
    expect(() => connector.validateConfig({ url: typed })).toThrow(
      "This web address is too long. The limit is 2048 characters after special characters are encoded.",
    );
  });

  it("accepts a normalised address of exactly 2048 characters", () => {
    const connector = urlConnector({ fetch: answer(""), cleanHtml: fakeCleanHtml });
    const exact = `https://example.com/?q=${"a".repeat(2048 - "https://example.com/?q=".length)}`;
    expect(exact.length).toBe(2048);
    expect(connector.validateConfig({ url: exact })).toEqual({ url: exact });
  });

  describe("charset", () => {
    /** Bytes of an ISO-8859-1 page with one 0xF1 (n with tilde) in the text. */
    const latin1Bytes = (text: string): Uint8Array => {
      const out = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i);
      return out;
    };

    /** A cleaner that records the HTML it was given, then answers like the fake cleaner. */
    function recordingCleaner(seen: string[]) {
      return async (html: string) => {
        seen.push(html);
        return fakeCleanHtml(html);
      };
    }

    it("decodes the page with the charset of the Content-Type header", async () => {
      const seen: string[] = [];
      const connector = urlConnector({
        fetch: answer(latin1Bytes("<p>Pi\xf1a</p>"), {
          "Content-Type": "text/html; charset=iso-8859-1",
        }),
        cleanHtml: recordingCleaner(seen),
      });
      await connector.fetchItem(URL_CONFIG, { externalId: URL_CONFIG.url });
      expect(seen[0]).toContain("Piña");
    });

    it.each([
      ['<meta charset="iso-8859-1">'],
      ['<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">'],
    ])("decodes the page with the charset of %s when the header has none", async (meta) => {
      const seen: string[] = [];
      const connector = urlConnector({
        fetch: answer(latin1Bytes(`<html><head>${meta}</head><body><p>Pi\xf1a</p></body></html>`), {
          "Content-Type": "text/html",
        }),
        cleanHtml: recordingCleaner(seen),
      });
      await connector.fetchItem(URL_CONFIG, { externalId: URL_CONFIG.url });
      expect(seen[0]).toContain("Piña");
    });

    it("falls back to UTF-8 for an unknown charset label without throwing", async () => {
      const seen: string[] = [];
      const connector = urlConnector({
        fetch: answer(new TextEncoder().encode("<p>Piña</p>"), {
          "Content-Type": "text/html; charset=x-no-such-charset",
        }),
        cleanHtml: recordingCleaner(seen),
      });
      const item = await connector.fetchItem(URL_CONFIG, { externalId: URL_CONFIG.url });
      expect(seen[0]).toContain("Piña");
      expect(item.mime).toBe("text/html");
    });
  });

  it("refuses a page with no visible text as NO_TEXT", async () => {
    const connector = urlConnector({
      fetch: answer(
        "<html><head><title>T</title></head><body><div> </div></body></html>",
        { "Content-Type": "text/html" },
      ),
      cleanHtml: fakeCleanHtml,
    });
    const code = await codeOfAsync(connector.fetchItem(URL_CONFIG, { externalId: URL_CONFIG.url }));
    expect(code).toBe("NO_TEXT");
  });
});
