import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { parseDocument } from "@docchat/rag/parse";
import { FakeOcrProvider } from "@docchat/providers/fakes";
import { appDeps, LOCAL_FAKES_VAR } from "../../src/lib/deps";
import { LocalMarkdownConverter } from "../../src/lib/local-fakes";

const LOCAL = "http://localhost:8787";
const localEnv = { ...env, APP_URL: LOCAL, [LOCAL_FAKES_VAR]: "1" } as unknown as typeof env;
const encode = (text: string) => new TextEncoder().encode(text);

function converter() {
  return appDeps(localEnv).providers.converter;
}

describe("local HTML conversion", () => {
  it("turns headings, paragraphs, lists, a table and entities into Markdown", async () => {
    const html =
      "<h1>Harbor &amp; Tides</h1><p>Lanterns &lt;glow&gt; &quot;bright&quot; &#65;&#x42; &amp;lt;</p>" +
      "<ul><li>one</li><li>two</li></ul>" +
      "<table><tr><th>Port</th><th>Tide</th></tr><tr><td>Lisbon | South</td><td>06:10</td></tr></table>";
    const markdown = await converter().toMarkdown(encode(html), "text/html");
    expect(markdown).toBe(
      [
        "# Harbor & Tides",
        "",
        'Lanterns <glow> "bright" AB &lt;',
        "",
        "- one\n- two",
        "",
        "| Port | Tide |",
        "| --- | --- |",
        "| Lisbon \\| South | 06:10 |",
      ].join("\n"),
    );
  });

  it("still converts list items and cells when the end tags are missing", async () => {
    const html = "<ul><li>a<li>b</ul><table><tr><td>x<td>y<tr><td>z";
    const markdown = await converter().toMarkdown(encode(html), "text/html");
    expect(markdown).toBe("- a\n- b\n\n| x | y |\n| --- | --- |\n| z |  |");
  });

  it("never emits script, style, template, title or svg text", async () => {
    const html =
      '<!doctype html><html><head><title>TITLETEXT</title><style>.x{color:red}</style>' +
      '<script type="application/ld+json">{"name":"JSONLDTEXT"}</script></head>' +
      '<body><svg><text>SVGTEXT</text></svg><script>var s = "</p>SCRIPTTEXT";</script>' +
      "<p>Visible text.</p><template>TEMPLATETEXT</template><style>STYLETEXT{}";
    const markdown = await converter().toMarkdown(encode(html), "text/html");
    expect(markdown).toBe("Visible text.");
    expect(markdown).not.toMatch(/TITLETEXT|STYLETEXT|JSONLDTEXT|SCRIPTTEXT|SVGTEXT|TEMPLATETEXT|color:red/);
  });
});

describe("local HTML raw-text and entity edges", () => {
  it.each([
    ["iframe", "<iframe><script>IFRAMESCRIPT()</script><style>IFRAMESTYLE{}</style></iframe>"],
    ["noembed", "<noembed><script>NOEMBEDSCRIPT()</script><style>NOEMBEDSTYLE{}</style></noembed>"],
    ["noframes", "<noframes><script>NOFRAMESSCRIPT()</script><style>NOFRAMESSTYLE{}</style></noframes>"],
  ])("drops script and style text inside %s", async (_tag, raw) => {
    const markdown = await converter().toMarkdown(encode(`<p>Before</p>${raw}`), "text/html");
    expect(markdown).toBe("Before");
    expect(markdown).not.toMatch(/SCRIPT|STYLE|<|>/);
  });

  it("keeps a code point that is zero, a surrogate or out of range exactly as written", async () => {
    const text = "&#0; &#xD800; &#xDFFF; &#55296; &#x110000;";
    const markdown = await converter().toMarkdown(encode(`<p>${text}</p>`), "text/html");
    expect(markdown).toBe(text);
  });

  it("does not emit a row whose cells are all empty", async () => {
    const html =
      "<table><tr><td><table><tr><td>in</td></tr></table></td><td>out</td></tr></table>";
    const markdown = await converter().toMarkdown(encode(html), "text/html");
    expect(markdown).toBe("| in | out |\n| --- | --- |");
  });
});

describe("local CSV conversion", () => {
  it("reads quoted cells, escapes, line breaks, pipes, CRLF, a BOM and ragged rows", async () => {
    const csv =
      '﻿Name,Note,Count\r\n"Harbor, North","Say ""hi""",3\r\n"Line one\nLine two",a | b,4\r\nshort\r\n\r\n';
    const markdown = await converter().toMarkdown(encode(csv), "text/csv");
    expect(markdown).toBe(
      [
        "| Name | Note | Count |",
        "| --- | --- | --- |",
        '| Harbor, North | Say "hi" | 3 |',
        "| Line one Line two | a \\| b | 4 |",
        "| short |  |  |",
      ].join("\n"),
    );
  });

  it("accepts CR-only line ends and returns nothing for an empty file", async () => {
    expect(await converter().toMarkdown(encode("a,b\rc,d"), "text/csv")).toBe(
      "| a | b |\n| --- | --- |\n| c | d |",
    );
    expect(await converter().toMarkdown(encode(""), "text/csv")).toBe("");
  });

  it("reads back as one table block with the right cells", async () => {
    const providers = { ocr: new FakeOcrProvider(), converter: converter() };
    const parsed = await parseDocument(encode('Name,Count\n"Harbor, North",3\n'), "text/csv", providers);
    const blocks = parsed.pages[0]?.blocks ?? [];
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "table",
      rows: [
        ["Name", "Count"],
        ["Harbor, North", "3"],
      ],
    });
  });
});

describe("local converter scope", () => {
  it("refuses PDF, DOCX, XLSX and ODF with the local-mode message", async () => {
    const types = [
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.oasis.opendocument.text",
    ];
    for (const type of types) {
      await expect(converter().toMarkdown(new Uint8Array(), type), type).rejects.toThrow(
        "converter unavailable in local mode",
      );
    }
  });

  it("is the local converter only with the switch, and the Workers AI converter without it", () => {
    expect(converter()).toBeInstanceOf(LocalMarkdownConverter);
    expect(appDeps(env).providers.converter).not.toBeInstanceOf(LocalMarkdownConverter);
  });
});
