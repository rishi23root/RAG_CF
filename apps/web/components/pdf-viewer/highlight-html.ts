// Text as HTML for the PDF text layer. Every piece is escaped, matched or not: the output is inserted as HTML.

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);

/** `text` with the [start, end) ranges wrapped in mark elements. Ranges must be sorted and not overlap. */
export function highlightHtml(text: string, ranges: [start: number, end: number][] = []): string {
  let html = "";
  let at = 0;
  for (const [start, end] of ranges) {
    html +=
      escapeHtml(text.slice(at, start)) + "<mark>" + escapeHtml(text.slice(start, end)) + "</mark>";
    at = end;
  }
  return html + escapeHtml(text.slice(at));
}
