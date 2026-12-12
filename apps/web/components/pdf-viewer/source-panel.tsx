"use client";

import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChunkResponseSchema, DocumentDetailSchema, type DocumentDetail } from "@docchat/shared";
import { send, ChatFailure } from "@/components/chat/api";
import type { Citation } from "@/components/chat/events";
import { pageLabel } from "@/components/citations/pages";
import { WebSource } from "@/components/citations/web-source";
import { Button } from "@/components/ui/button";
import { Passage } from "./passage";
import "./source-panel.css";

const PdfPage = dynamic(() => import("./pdf-page").then((m) => m.PdfPage), {
  ssr: false,
  loading: () => (
    <p role="status" className="text-sm">
      Loading the page…
    </p>
  ),
});

type Open = (citation: Citation, opener: HTMLElement) => void;
const SourcePanelContext = createContext<Open>(() => {});
export const useSourcePanel = () => useContext(SourcePanelContext);

type Active = { id: number; citation: Citation; opener: HTMLElement };

export function SourcePanelProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<Active | null>(null);
  const counter = useRef(0);
  const open = useCallback<Open>((citation, opener) => {
    counter.current += 1;
    setActive({ id: counter.current, citation, opener });
  }, []);
  const close = useCallback(() => setActive(null), []);
  // A new page closes the panel, so it never shows a source from another screen.
  const pathname = usePathname();
  useEffect(() => setActive(null), [pathname]);

  return (
    <SourcePanelContext.Provider value={open}>
      {children}
      {active && (
        <SourcePanel
          key={active.id}
          citation={active.citation}
          opener={active.opener}
          onClose={close}
        />
      )}
    </SourcePanelContext.Provider>
  );
}

function SourcePanel({
  citation,
  opener,
  onClose,
}: {
  citation: Citation;
  opener: HTMLElement;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    // Below the desktop width the source is a modal sheet; on desktop the chat stays usable.
    if (window.matchMedia("(max-width: 1023px)").matches) el.showModal();
    else el.show();
    closeButton.current?.focus();
    // Runs after the dialog is removed, so the opener (inert while a modal is open) can take focus.
    return () => {
      if (opener.isConnected) opener.focus();
    };
  }, [opener]);

  return (
    <dialog
      ref={dialog}
      data-source-panel
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        onClose();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="fixed inset-y-0 right-0 left-auto z-50 m-0 flex h-dvh max-h-none w-full max-w-full flex-col overflow-y-auto border-l bg-background p-4 text-foreground shadow-lg lg:w-[min(36rem,45vw)]"
    >
      <header className="mb-3 flex items-start justify-between gap-3">
        <h2 id={titleId} className="text-base font-semibold break-words">
          {citation.title}
        </h2>
        <Button ref={closeButton} variant="outline" size="sm" onClick={onClose}>
          Close source
        </Button>
      </header>
      <SourceBody key={citation.chunkId} citation={citation} />
    </dialog>
  );
}

type Loaded =
  | { state: "gone" }
  | { state: "replaced" }
  | { state: "passage-gone" }
  | { state: "error" }
  | {
      state: "ready";
      detail: DocumentDetail;
      chunk: { text: string; kind: string; pageStart: number | null; pageEnd: number | null };
    };

const notFoundOr = (err: unknown, state: "gone" | "passage-gone"): Loaded =>
  err instanceof ChatFailure && err.status === 404 ? { state } : { state: "error" };

async function load(citation: Citation): Promise<Loaded> {
  const doc = `/api/documents/${encodeURIComponent(citation.documentId)}`;
  let detail: DocumentDetail;
  try {
    detail = DocumentDetailSchema.parse(await (await send(doc)).json());
  } catch (err) {
    return notFoundOr(err, "gone");
  }
  // Only the version the citation came from is shown; a newer file is never opened for it.
  const current = detail.versions.find((v) => v.versionNo === detail.versionNo)?.id;
  if (current !== citation.versionId) return { state: "replaced" };
  try {
    const res = await send(`${doc}/chunks/${encodeURIComponent(citation.chunkId)}`);
    const { chunk } = ChunkResponseSchema.parse(await res.json());
    return { state: "ready", detail, chunk };
  } catch (err) {
    return notFoundOr(err, "passage-gone");
  }
}

function SourceBody({ citation }: { citation: Citation }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect(() => {
    let cancelled = false;
    void load(citation).then((result) => {
      if (!cancelled) setLoaded(result);
    });
    return () => {
      cancelled = true;
    };
  }, [citation]);

  if (!loaded)
    return (
      <p role="status" className="text-sm">
        Loading the source…
      </p>
    );
  if (loaded.state === "gone") {
    return <p className="text-sm">This document is no longer available.</p>;
  }
  if (loaded.state === "error") return <p className="text-sm">Could not load this source.</p>;

  const pages = pageLabel(citation);
  const meta = (
    <>
      <p className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        v{citation.versionNo}
        {pages && <span>· {pages}</span>}
        {(citation.source === "ocr" || (loaded.state === "ready" && loaded.chunk.kind === "ocr")) && (
          <span className="rounded border px-1 font-medium">OCR</span>
        )}
      </p>
      <WebSource citation={citation} className="mb-3 text-sm" />
    </>
  );
  const quote = (
    <blockquote className="border-l-2 pl-3 text-sm whitespace-pre-wrap">
      {citation.snippet}
    </blockquote>
  );

  if (loaded.state === "replaced") {
    return (
      <>
        {meta}
        <p className="mb-3 text-sm">This version has been replaced.</p>
        {quote}
      </>
    );
  }
  if (loaded.state === "passage-gone") {
    return (
      <>
        {meta}
        <p className="mb-3 text-sm">This passage is no longer available.</p>
        {quote}
      </>
    );
  }

  const { detail, chunk } = loaded;
  const isPdf = detail.mime === "application/pdf";
  const pageStart = chunk.pageStart ?? citation.pageStart ?? 1;
  const href = `/api/documents/${encodeURIComponent(detail.id)}/file${isPdf ? `#page=${pageStart}` : ""}`;
  return (
    <>
      {meta}
      <div className="flex flex-col gap-4">
        {(!isPdf || chunk.kind === "table") && (
          <Passage text={chunk.text} snippet={citation.snippet} />
        )}
        {isPdf && (
          <PdfPage
            file={`/api/documents/${encodeURIComponent(detail.id)}/file`}
            pageStart={pageStart}
            pageEnd={Math.max(chunk.pageEnd ?? pageStart, pageStart)}
            snippet={citation.snippet}
          />
        )}
      </div>
      <p className="mt-4 text-sm">
        <a
          className="underline underline-offset-4"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
        >
          Open document
        </a>
      </p>
    </>
  );
}
