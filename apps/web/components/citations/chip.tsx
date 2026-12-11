"use client";

import { useId, useState } from "react";
import type { Citation } from "@/components/chat/events";
import { useSourcePanel } from "@/components/pdf-viewer/source-panel";
import { pageLabel } from "./pages";

export function CitationChip({ citation }: { citation: Citation }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const pages = pageLabel(citation);
  const openSource = useSourcePanel();

  return (
    <span
      className="relative inline-block"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") setOpen(false);
      }}
    >
      <button
        type="button"
        aria-label={`Source ${citation.n}: ${citation.title}, version ${citation.versionNo}`}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        className="mx-0.5 rounded border bg-secondary px-1 text-xs font-medium focus-visible:ring-[3px] focus-visible:ring-ring/50"
        onClick={(event) => {
          setOpen(false);
          openSource(citation, event.currentTarget);
        }}
      >
        [{citation.n}]
        <span className="ml-1 text-[0.7rem] font-normal text-muted-foreground">
          v{citation.versionNo}
        </span>
      </button>
      {open && (
        // Spans only: the chip sits inside paragraphs and table cells.
        <span
          id={id}
          role="group"
          aria-label={`Preview of source ${citation.n}`}
          className="absolute top-full left-0 z-10 block w-72 max-w-[70vw] pt-1"
        >
          <span className="flex flex-col gap-1 rounded-md border bg-popover p-3 text-left text-xs font-normal text-popover-foreground shadow-md">
            <span className="font-semibold break-words">{citation.title}</span>
            {citation.headingPath && (
              <span className="text-muted-foreground break-words">{citation.headingPath}</span>
            )}
            {citation.url && (
              // The schema allows only http and https here.
              <a
                href={citation.url}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="break-all underline"
              >
                {citation.url}
              </a>
            )}
            <span className="text-muted-foreground">
              v{citation.versionNo}
              {pages && ` · ${pages}`}
              {citation.source === "ocr" && (
                <span className="ml-2 rounded border px-1 font-medium">OCR</span>
              )}
            </span>
            <span className="whitespace-pre-wrap">{citation.snippet}</span>
          </span>
        </span>
      )}
    </span>
  );
}
