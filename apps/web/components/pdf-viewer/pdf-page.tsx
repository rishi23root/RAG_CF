"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import type { PDFDocumentProxy } from "pdfjs-dist";
import "react-pdf/dist/Page/TextLayer.css";
import "./highlight.css";
import { highlightHtml } from "./highlight-html";
import { locate } from "./locate";

// The worker comes from this app's own origin, never a CDN.
pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

/** How many pages from the cited start are searched for the passage. */
const SCAN_PAGES = 10;

type Ranges = [start: number, end: number][][];

const hasMatch = (ranges: Ranges) => ranges.some((item) => item.length > 0);

export function PdfPage({
  file,
  pageStart,
  pageEnd,
  snippet,
}: {
  file: string;
  pageStart: number;
  pageEnd: number;
  snippet: string;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [numPages, setNumPages] = useState(0);
  const [chosen, setChosen] = useState<{ page: number; ranges: Ranges } | null>(null);
  const [failed, setFailed] = useState(false);

  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Picks the page with the most matched characters; ties go to the earlier page.
  async function onLoadSuccess(pdf: PDFDocumentProxy) {
    setNumPages(pdf.numPages);
    const first = Math.min(pageStart, pdf.numPages);
    const last = Math.min(Math.max(pageEnd, first), first + SCAN_PAGES - 1, pdf.numPages);
    let best: { page: number; ranges: Ranges; matched: number } = {
      page: first,
      ranges: [],
      matched: 0,
    };
    for (let n = first; n <= last; n++) {
      const content = await (await pdf.getPage(n)).getTextContent();
      const ranges = locate(
        content.items.map((item) => ("str" in item ? item.str : "")),
        snippet,
      );
      const matched = ranges.flat().reduce((sum, [start, end]) => sum + end - start, 0);
      if (matched > best.matched) best = { page: n, ranges, matched };
    }
    setChosen({ page: best.page, ranges: best.ranges });
  }

  // Indexed like the items of page.getTextContent(), which react-pdf also uses.
  const ranges = chosen?.ranges ?? [];
  const renderText = useCallback(
    ({ str, itemIndex }: { str: string; itemIndex: number }) =>
      highlightHtml(str, ranges[itemIndex]),
    [ranges],
  );

  const notice = (
    <div className="flex flex-col gap-2 text-sm">
      <p>Could not show this PDF.</p>
      <blockquote className="border-l-2 pl-3 whitespace-pre-wrap">{snippet}</blockquote>
    </div>
  );
  if (failed) return notice;

  return (
    <div ref={wrap} className="flex flex-col gap-2">
      <Document
        file={file}
        suspense={false}
        onLoadSuccess={onLoadSuccess}
        onLoadError={() => setFailed(true)}
        loading={
          <p role="status" className="text-sm">
            Loading the page…
          </p>
        }
      >
        {chosen && width > 0 && (
          <Page
            pageNumber={chosen.page}
            width={width}
            suspense={false}
            renderAnnotationLayer={false}
            customTextRenderer={renderText}
            onRenderTextLayerSuccess={() =>
              wrap.current?.querySelector("mark")?.scrollIntoView({ block: "center" })
            }
          />
        )}
      </Document>
      {chosen && (
        <p className="text-xs text-muted-foreground">
          Page {chosen.page} of {numPages}
        </p>
      )}
      {chosen && !hasMatch(chosen.ranges) && (
        <div className="flex flex-col gap-2 text-sm">
          <p>Couldn&apos;t find the exact passage on this page.</p>
          <blockquote className="border-l-2 pl-3 whitespace-pre-wrap">{snippet}</blockquote>
        </div>
      )}
    </div>
  );
}
