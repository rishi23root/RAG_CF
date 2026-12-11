import type { Citation } from "@/components/chat/events";

/**
 * The heading path and address of a citation of a web page (FR-62). Nothing when the citation has neither.
 * Spans and links only, with block styling: it sits inside paragraphs and table cells.
 */
export function WebSource({ citation, className }: { citation: Citation; className?: string }) {
  if (!citation.headingPath && !citation.url) return null;
  return (
    <span className={`block ${className ?? ""}`.trim()}>
      {citation.headingPath && (
        <span className="block break-words text-muted-foreground">{citation.headingPath}</span>
      )}
      {citation.url && (
        // The schema allows only http and https here.
        <a
          href={citation.url}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className="block break-all underline"
        >
          {citation.url}
        </a>
      )}
    </span>
  );
}
