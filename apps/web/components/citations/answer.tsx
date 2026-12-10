"use client";

import { useMemo } from "react";
import Markdown, { type Components } from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { splitSentences, type Citation } from "@/components/chat/events";
import { CitationChip } from "./chip";
import { markAnswer } from "./mark-answer";

const STYLES =
  "break-words [&_p]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_pre]:overflow-x-auto [&_table]:border-collapse [&_td]:border [&_td]:px-2 [&_th]:border [&_th]:px-2";

export function Answer({
  content,
  citations,
  unsupported,
}: {
  content: string;
  citations: Citation[];
  unsupported: number[];
}) {
  const sentences = splitSentences(content);
  const ranges = unsupported.flatMap((i) => sentences[i] ?? []);
  const cited = new Set(citations.map((c) => c.n));
  // Stable renderers: a new function each render would remount the chips and close an open preview.
  const components = useMemo<Components>(
    () => ({
      // Links from the model are shown as their text only.
      a: ({ children }) => <>{children}</>,
      span: ({ node, children }) => {
        const { dataCite, dataUnverified, className } = node?.properties ?? {};
        const citation = citations.find((c) => c.n === dataCite);
        if (citation) return <CitationChip citation={citation} />;
        if (dataUnverified) {
          return (
            <span title="not verified" className="underline decoration-dotted underline-offset-4">
              {children}
            </span>
          );
        }
        return (
          <span className={Array.isArray(className) ? className.join(" ") : undefined}>
            {children}
          </span>
        );
      },
    }),
    [citations],
  );

  return (
    <div className={STYLES}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        // Sanitise first; markAnswer only adds spans of its own.
        rehypePlugins={[rehypeSanitize, [markAnswer, { unsupported: ranges, cited }]]}
        // A remote image in an answer could leak data.
        disallowedElements={["img"]}
        components={components}
      >
        {content}
      </Markdown>
    </div>
  );
}
