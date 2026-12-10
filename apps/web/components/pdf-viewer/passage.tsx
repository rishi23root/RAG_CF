"use client";

import { useEffect, useRef } from "react";
import Markdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import type { Element, Root, Text } from "hast";
import { locate } from "./locate";

const STYLES =
  "break-words text-sm [&_p]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_pre]:overflow-x-auto [&_table]:border-collapse [&_td]:border [&_td]:px-2 [&_th]:border [&_th]:px-2 [&_mark]:bg-yellow-200 [&_mark]:text-inherit";

/** Wraps the matched ranges of each text node in a mark element. Runs after sanitising. */
function highlightPassage(options: { snippet: string }) {
  return (tree: Root) => {
    const texts: Text[] = [];
    const collect = (parent: Root | Element) => {
      for (const child of parent.children) {
        if (child.type === "text") texts.push(child);
        else if (child.type === "element") collect(child);
      }
    };
    collect(tree);
    const ranges = locate(
      texts.map((text) => text.value),
      options.snippet,
    );
    const byNode = new Map<Text, [number, number][]>();
    texts.forEach((text, i) => {
      if (ranges[i]?.length) byNode.set(text, ranges[i]!);
    });

    const split = (node: Text, marked: [number, number][]): (Text | Element)[] => {
      const out: (Text | Element)[] = [];
      let at = 0;
      for (const [start, end] of marked) {
        if (start > at) out.push({ type: "text", value: node.value.slice(at, start) });
        out.push({
          type: "element",
          tagName: "mark",
          properties: {},
          children: [{ type: "text", value: node.value.slice(start, end) }],
        });
        at = end;
      }
      if (at < node.value.length) out.push({ type: "text", value: node.value.slice(at) });
      return out;
    };

    // Markdown without raw HTML has no comments or doctypes, so only elements and text are kept.
    const rewrite = (parent: Root | Element) => {
      const children: (Text | Element)[] = [];
      for (const child of parent.children) {
        if (child.type === "text") {
          const marked = byNode.get(child);
          children.push(...(marked ? split(child, marked) : [child]));
        } else if (child.type === "element") {
          rewrite(child);
          children.push(child);
        }
      }
      parent.children = children as Root["children"];
    };
    rewrite(tree);
  };
}

/** The chunk's Markdown with the snippet highlighted. No raw HTML, images or links. */
export function Passage({ text, snippet }: { text: string; snippet: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector("mark")?.scrollIntoView({ block: "center" });
  }, [text, snippet]);
  return (
    <div ref={ref} className={STYLES}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        // Sanitise first; the highlight only adds mark elements of its own.
        rehypePlugins={[rehypeSanitize, [highlightPassage, { snippet }]]}
        disallowedElements={["img"]}
        components={{ a: ({ children }) => <>{children}</> }}
      >
        {text}
      </Markdown>
    </div>
  );
}
