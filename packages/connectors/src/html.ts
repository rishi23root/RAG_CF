// Strips page chrome from HTML before it is chunked. Runs in the Workers runtime (HTMLRewriter).

export const BOILERPLATE_SELECTORS = [
  "script",
  "style",
  "noscript",
  "template",
  "nav",
  "footer",
  "body > header",
  "aside",
  "input",
  "button",
  "select",
  "textarea",
  "iframe",
  "svg",
  "canvas",
  "object",
  "embed",
  "[role=navigation]",
  "[role=banner]",
  "[role=contentinfo]",
  "[aria-hidden=true]",
];

const removeElement = {
  element(el: Element): void {
    el.remove();
  },
};

export async function cleanHtml(html: string): Promise<{ html: string; title: string | null }> {
  let title = "";
  let rewriter = new HTMLRewriter();
  for (const selector of [...BOILERPLATE_SELECTORS, "link", "meta"]) {
    rewriter = rewriter.on(selector, removeElement);
  }
  rewriter = rewriter.on("title", {
    text(chunk) {
      title += chunk.text;
    },
  });
  const cleaned = await rewriter.transform(new Response(html)).text();
  const collapsed = title.replace(/\s+/g, " ").trim();
  return { html: cleaned, title: collapsed === "" ? null : collapsed };
}
