import type { Element, ElementContent, Root, Text } from "hast";

export interface Range {
  start: number;
  end: number;
}

const MARKER = /\[(\d+)\]/g;

const span = (properties: Element["properties"], children: ElementContent[]): Element => ({
  type: "element",
  tagName: "span",
  properties,
  children,
});

/** Where each character of a text node sits in the source (quote prefixes and escapes shift it). */
function sourceOffsets(value: string, source: string, start: number): number[] {
  let next = start;
  return Array.from({ length: value.length }, (_, i) => {
    const found = source.indexOf(value.charAt(i), next);
    const at = found === -1 || found - next > 20 ? next : found;
    next = at + 1;
    return at;
  });
}

/**
 * Rehype plugin, run after sanitising: turns [n] markers with a known citation into
 * `span[data-cite]` and wraps the unsupported source ranges in `span[data-unverified]`.
 */
export function markAnswer(options: { unsupported: Range[]; cited: Set<number> }) {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value);
    const announced = new Set<Range>();

    function split(node: Text): ElementContent[] {
      const start = node.position?.start.offset;
      if (start === undefined) return [node];
      const offsets = sourceOffsets(node.value, source, start);
      const rangeAt = (i: number) =>
        options.unsupported.find((r) => offsets[i]! >= r.start && offsets[i]! < r.end);
      const markers = new Map<number, { n: number; end: number }>();
      for (const match of node.value.matchAll(MARKER)) {
        const n = Number(match[1]);
        if (options.cited.has(n))
          markers.set(match.index, { n, end: match.index + match[0].length });
      }

      const out: ElementContent[] = [];
      let from = 0;
      let range = rangeAt(0);
      const flush = (to: number) => {
        if (to <= from) return;
        const text: Text = { type: "text", value: node.value.slice(from, to) };
        from = to;
        if (!range) return void out.push(text);
        // Screen readers hear "not verified" once per sentence, not once per fragment.
        const first = !announced.has(range);
        announced.add(range);
        const note = span({ className: ["sr-only"] }, [{ type: "text", value: "not verified: " }]);
        out.push(span({ dataUnverified: true }, first ? [note, text] : [text]));
      };
      for (let i = 0; i < node.value.length;) {
        const marker = markers.get(i);
        const here = rangeAt(i);
        if (marker || here !== range) flush(i);
        range = here;
        if (marker) {
          out.push(span({ dataCite: marker.n }, []));
          i = from = marker.end;
        } else i += 1;
      }
      flush(node.value.length);
      return out;
    }

    function walk(parent: Root | Element) {
      parent.children = (parent.children as ElementContent[]).flatMap((child) => {
        if (child.type === "text") return split(child);
        if (child.type === "element" && child.tagName !== "code" && child.tagName !== "pre") {
          walk(child);
        }
        return [child];
      });
    }
    walk(tree);
  };
}
