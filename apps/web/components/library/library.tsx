"use client";

import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { useRouter } from "next/navigation";
import {
  ACCEPTED_EXTENSIONS,
  BULK_DELETE_MAX,
  LIMITS,
  fileProblem,
  type DocumentSummary,
} from "@docchat/shared";
import { DeletionReceipts, type DeletedSource } from "@/components/sources/deletion-receipts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ApiFailure, listDocuments, reindexDocument, uploadDocument } from "./api";
import { DeleteDialog, type DeletableDocument } from "./delete-dialog";
import { FailureText, toFailure, type Failure } from "./failure";
import { DocumentTable, isProcessing } from "./document-table";
import { LibraryToolbar, type DocumentFilters } from "./library-toolbar";
import { startChat } from "./start-chat";
import { SuggestedQuestions } from "./suggested-questions";
import { VersionPrompt, type VersionChoice } from "./version-prompt";

const POLL_MS = 2000;
const SEARCH_DEBOUNCE_MS = 250;
const ACCEPT = ACCEPTED_EXTENSIONS.map((ext) => `.${ext}`).join(",");

interface Notice {
  key: number;
  failure: Failure;
  documentId: string | null;
}

/** The documents a request returned, the filters it was made with, and whether they narrow the list. */
interface Listing {
  items: DocumentSummary[];
  query: DocumentFilters;
  filtered: boolean;
}

/** The sort is not a filter: it reorders the list but does not narrow it. */
const isFiltered = (filters: DocumentFilters) =>
  Boolean(filters.q || filters.status || filters.source);

const sameFilters = (a: DocumentFilters, b: DocumentFilters) =>
  a.q === b.q && a.status === b.status && a.source === b.source && a.sort === b.sort;

export function Library() {
  const router = useRouter();
  const [listing, setListing] = useState<Listing | null>(null);
  const [loadError, setLoadError] = useState<Failure | null>(null);
  // A failed request for filters other than the ones on screen. Cleared by the next request that succeeds.
  const [filterError, setFilterError] = useState<Failure | null>(null);
  const [settled, setSettled] = useState(0);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [uploading, setUploading] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [prompt, setPrompt] = useState<{ title: string; fileName: string } | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [deleting, setDeleting] = useState<DeletableDocument[] | null>(null);
  const [deleted, setDeleted] = useState<DeletedSource[]>([]);
  const [focusToken, setFocusToken] = useState(0);
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<DocumentFilters>({});
  const filtersRef = useRef<DocumentFilters>({});
  const listingRef = useRef<Listing | null>(null);
  const requestSeq = useRef(0);
  const appliedSeq = useRef(0);
  const busyRef = useRef(false);
  const noticeKey = useRef(0);
  const deletedKey = useRef(0);
  const answerRef = useRef<((choice: VersionChoice) => void) | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const replaceTarget = useRef<DocumentSummary | null>(null);
  // The document an "already have this file" notice points at, scrolled to once a filter clears.
  const revealTarget = useRef<string | null>(null);

  // Newer responses win: a slow older reply is dropped instead of overwriting the list.
  // Every request sends the filters as they are at the moment it starts.
  const refresh = useCallback(async (): Promise<void> => {
    const query = filtersRef.current;
    const id = ++requestSeq.current;
    try {
      const items = await listDocuments(query);
      if (id > appliedSeq.current) {
        appliedSeq.current = id;
        const next: Listing = { items, query, filtered: isFiltered(query) };
        listingRef.current = next;
        setListing(next);
        setLoadError(null);
        setFilterError(null);
      }
    } catch (err) {
      if (err instanceof ApiFailure && err.status === 401) {
        window.location.assign("/sign-in");
        return;
      }
      const shown = listingRef.current;
      if (shown === null) {
        setLoadError(toFailure(err));
      } else if (id === requestSeq.current && !sameFilters(query, shown.query)) {
        // The rows on screen are for other filters: say so. A failed poll for the same filters stays silent.
        setFilterError(toFailure(err));
      }
    } finally {
      setSettled((n) => n + 1);
    }
  }, []);

  const changeFilters = useCallback(
    (change: Partial<DocumentFilters>) => {
      const next = { ...filtersRef.current, ...change };
      filtersRef.current = next;
      setFilters(next);
      void refresh();
    },
    [refresh],
  );

  const clearFilters = useCallback(() => {
    setSearch("");
    changeFilters({ q: undefined, status: undefined, source: undefined });
  }, [changeFilters]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Chained timeouts: the next poll starts 2 s after the previous one settles, and only while something is processing.
  useEffect(() => {
    if (!listing?.items.some((d) => isProcessing(d.status))) return;
    const timer = setTimeout(() => void refresh(), POLL_MS);
    return () => clearTimeout(timer);
  }, [listing, settled, refresh]);

  // The search box is applied 250 ms after the last keystroke.
  useEffect(() => {
    const q = search.trim() || undefined;
    if (q === filtersRef.current.q) return;
    const timer = setTimeout(() => changeFilters({ q }), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search, changeFilters]);

  // After "Show the existing document" clears the filters, the row arrives in a later reply: scroll to it then.
  useEffect(() => {
    const id = revealTarget.current;
    if (!id || !listing) return;
    const row = document.getElementById(`document-${id}`);
    if (row) {
      revealTarget.current = null;
      row.scrollIntoView({ block: "center" });
    }
  }, [listing]);

  function push(failure: Failure, documentId: string | null = null) {
    setNotices((list) => [...list, { key: ++noticeKey.current, failure, documentId }]);
  }

  /** A row action's failure, named after its document. A 401 leaves for sign-in. */
  function actionFailed(err: unknown, title: string) {
    if (err instanceof ApiFailure && err.status === 401) {
      window.location.assign("/sign-in");
      return;
    }
    const failure = toFailure(err);
    push({ message: `${title}: ${failure.message}`, requestId: failure.requestId });
  }

  function askVersion(fileName: string, title: string): Promise<VersionChoice> {
    return new Promise((resolve) => {
      answerRef.current = resolve;
      setPrompt({ title, fileName });
    });
  }

  function answer(choice: VersionChoice) {
    const resolve = answerRef.current;
    answerRef.current = null;
    setPrompt(null);
    resolve?.(choice);
  }

  async function handleFiles(picked: File[]) {
    if (busyRef.current || picked.length === 0) return;
    busyRef.current = true;
    setBusy(true);
    setNotices([]);
    let files = picked;
    if (files.length > LIMITS.maxUploadBatch) {
      const refused = files.slice(LIMITS.maxUploadBatch).map((f) => f.name);
      files = files.slice(0, LIMITS.maxUploadBatch);
      push({
        message: `Only ${LIMITS.maxUploadBatch} files upload at once. ${refused.length} not uploaded: ${refused.join(", ")}.`,
        requestId: null,
      });
    }
    try {
      for (const file of files) {
        const problem = fileProblem(file);
        if (problem) {
          push({ message: problem, requestId: null });
          continue;
        }
        // The same-name check looks at every document, not at the filtered list on screen.
        const current = await listDocuments().catch(() => listingRef.current?.items ?? []);
        const name = file.name.toLowerCase();
        const match = current.find(
          (d) => d.title.toLowerCase() === name || d.filename.toLowerCase() === name,
        );
        let replaceId: string | undefined;
        if (match) {
          const choice = await askVersion(file.name, match.title);
          if (choice === "skip") continue;
          if (choice === "new") replaceId = match.id;
        }
        setUploading(file.name);
        try {
          await uploadDocument(file, replaceId);
          await refresh();
        } catch (err) {
          if (err instanceof ApiFailure && err.status === 401) {
            window.location.assign("/sign-in");
            return;
          }
          const documentId =
            err instanceof ApiFailure && err.status === 409 ? err.documentId : null;
          const failure = toFailure(err);
          push(
            { message: `${file.name}: ${failure.message}`, requestId: failure.requestId },
            documentId,
          );
        } finally {
          setUploading(null);
        }
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function onPick(list: FileList | null) {
    const files = Array.from(list ?? []);
    if (inputRef.current) inputRef.current.value = "";
    void handleFiles(files);
  }

  function onDrop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    if (busyRef.current) return;
    void handleFiles(Array.from(event.dataTransfer.files));
  }

  function startReplace(doc: DocumentSummary) {
    if (busyRef.current) return;
    replaceTarget.current = doc;
    replaceInputRef.current?.click();
  }

  async function replaceWith(doc: DocumentSummary, file: File) {
    if (busyRef.current) return;
    setNotices([]);
    const problem = fileProblem(file);
    if (problem) {
      push({ message: `${doc.title}: ${problem}`, requestId: null });
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setUploading(file.name);
    try {
      await uploadDocument(file, doc.id);
      await refresh();
    } catch (err) {
      actionFailed(err, doc.title);
    } finally {
      setUploading(null);
      busyRef.current = false;
      setBusy(false);
    }
  }

  function onPickReplacement(list: FileList | null) {
    const doc = replaceTarget.current;
    replaceTarget.current = null;
    const file = list?.[0];
    if (replaceInputRef.current) replaceInputRef.current.value = "";
    if (doc && file) void replaceWith(doc, file);
  }

  async function reindex(doc: DocumentSummary) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNotices([]);
    try {
      await reindexDocument(doc.id);
      await refresh();
    } catch (err) {
      actionFailed(err, doc.title);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function ask(doc: DocumentSummary) {
    setNotices([]);
    try {
      const id = await startChat([doc.id]);
      router.push(`/chat/${encodeURIComponent(id)}`);
    } catch (err) {
      actionFailed(err, doc.title);
    }
  }

  async function askSelected(documents: DocumentSummary[]) {
    setNotices([]);
    try {
      const id = await startChat(documents.map((doc) => doc.id));
      router.push(`/chat/${encodeURIComponent(id)}`);
    } catch (err) {
      actionFailed(err, "Ask about selected");
    }
  }

  function toggleSelected(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /** Selects or clears only the documents on screen; selections of filtered-out documents stay. */
  function toggleAll(shown: DocumentSummary[], checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const doc of shown) {
        if (checked) next.add(doc.id);
        else next.delete(doc.id);
      }
      return next;
    });
  }

  function onDeleted(documents: DeletableDocument[], receiptIds: string[]) {
    setDeleting(null);
    setSelected((prev) => {
      const next = new Set(prev);
      for (const doc of documents) next.delete(doc.id);
      return next;
    });
    const [only] = documents;
    const name = only && documents.length === 1 ? only.title : `${documents.length} documents`;
    setDeleted((list) => [{ key: ++deletedKey.current, name, receiptIds }, ...list]);
    setFocusToken((n) => n + 1);
    void refresh();
  }

  function revealDocument(id: string | null) {
    if (!id) return;
    revealTarget.current = id;
    clearFilters();
  }

  const items = listing?.items ?? null;
  const emptyAndUnfiltered = items !== null && items.length === 0 && listing?.filtered === false;
  // Suggestions come from the whole library, so they show only when neither the list nor the request is filtered.
  const suggestionSource =
    listing && !listing.filtered && !isFiltered(filters) ? listing.items : null;
  // What counts as selected is the selection within the documents on screen now.
  const selectedDocs = items?.filter((doc) => selected.has(doc.id)) ?? [];
  const askReason =
    selectedDocs.length > LIMITS.maxScopeDocuments
      ? `You can ask about up to ${LIMITS.maxScopeDocuments} documents at once.`
      : selectedDocs.some((doc) => !doc.hasActiveVersion)
        ? "Some selected documents are not ready to ask about yet."
        : null;
  const deleteReason =
    selectedDocs.length > BULK_DELETE_MAX
      ? `You can delete up to ${BULK_DELETE_MAX} documents at once.`
      : null;

  return (
    <div className="flex flex-col gap-6">
      {/* One flex item, so the empty live regions take no space. */}
      <div>
        <section
          aria-labelledby="upload-heading"
          onDragOver={(event) => event.preventDefault()}
          onDrop={onDrop}
          className="flex flex-col items-start gap-3 rounded-xl border border-dashed p-6"
        >
          <h2 id="upload-heading" className="text-base font-medium">
            Add documents
          </h2>
          <p id="upload-hint" className="text-sm text-muted-foreground">
            PDF, DOCX, XLSX, XLS, TXT, MD, CSV or HTML. Up to 25 MB per file and 10 files at a time.
          </p>
          <Button
            type="button"
            aria-disabled={busy || undefined}
            aria-describedby="upload-hint"
            onClick={() => {
              if (!busyRef.current) inputRef.current?.click();
            }}
            className="aria-disabled:opacity-50"
          >
            Choose files
          </Button>
          <input
            ref={inputRef}
            type="file"
            multiple
            hidden
            accept={ACCEPT}
            aria-label="Files to upload"
            onChange={(event) => onPick(event.target.files)}
          />
        </section>
        <div aria-live="polite">
          {notices.map((notice) => (
            <Alert key={notice.key} variant="destructive" className="mt-3">
              <AlertDescription>
                <FailureText failure={notice.failure}>
                  {notice.documentId && (
                    <>
                      {" "}
                      <a
                        href={`#document-${notice.documentId}`}
                        className="font-medium underline"
                        onClick={() => revealDocument(notice.documentId)}
                      >
                        Show the existing document
                      </a>
                    </>
                  )}
                </FailureText>
              </AlertDescription>
            </Alert>
          ))}
        </div>
        <p
          role="status"
          aria-live="polite"
          className="text-sm text-muted-foreground not-empty:mt-3"
        >
          {uploading ? `Uploading ${uploading}…` : ""}
        </p>
      </div>

      {!emptyAndUnfiltered && (
        <LibraryToolbar
          search={search}
          onSearch={setSearch}
          status={filters.status}
          source={filters.source}
          sort={filters.sort}
          onChange={changeFilters}
        />
      )}
      {suggestionSource && <SuggestedQuestions documents={suggestionSource} />}

      {filterError && (
        <Alert variant="destructive" className="flex flex-col items-start gap-3">
          <AlertDescription>
            <FailureText failure={filterError} />
          </AlertDescription>
          <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
            Try again
          </Button>
        </Alert>
      )}
      {items === null && loadError === null && (
        <p className="text-muted-foreground">Loading your documents…</p>
      )}
      {items === null && loadError !== null && (
        <Alert variant="destructive" className="flex flex-col items-start gap-3">
          <AlertDescription>
            <FailureText failure={loadError} />
          </AlertDescription>
          <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
            Try again
          </Button>
        </Alert>
      )}
      {emptyAndUnfiltered && (
        <p className="text-muted-foreground">
          No documents yet. Drop files here or choose files to upload your first one.
        </p>
      )}
      {items !== null && items.length === 0 && listing?.filtered === true && (
        <div className="flex flex-col items-start gap-3">
          <p className="text-muted-foreground">No documents match.</p>
          <Button type="button" variant="outline" size="sm" onClick={clearFilters}>
            Clear filters
          </Button>
        </div>
      )}
      <DeletionReceipts deleted={deleted} focusToken={focusToken} />
      {selectedDocs.length > 0 && (
        <section
          aria-label="Selected documents"
          className="flex flex-col items-start gap-2 rounded-xl border bg-card p-4"
        >
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-medium tabular-nums">{selectedDocs.length} selected</p>
            <Button
              type="button"
              size="sm"
              disabled={askReason !== null}
              aria-describedby={askReason ? "ask-selected-reason" : undefined}
              onClick={() => void askSelected(selectedDocs)}
            >
              Ask about selected
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={deleteReason !== null}
              aria-describedby={deleteReason ? "delete-selected-reason" : undefined}
              onClick={() => setDeleting(selectedDocs)}
            >
              Delete selected
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
              Clear selection
            </Button>
          </div>
          {askReason && (
            <p id="ask-selected-reason" className="text-sm text-muted-foreground">
              {askReason}
            </p>
          )}
          {deleteReason && (
            <p id="delete-selected-reason" className="text-sm text-muted-foreground">
              {deleteReason}
            </p>
          )}
        </section>
      )}
      {items !== null && items.length > 0 && (
        <DocumentTable
          documents={items}
          selected={selected}
          onToggle={toggleSelected}
          onToggleAll={(checked) => toggleAll(items, checked)}
          onAsk={(doc) => void ask(doc)}
          onReplace={startReplace}
          onReindex={(doc) => void reindex(doc)}
          onDelete={(doc) => setDeleting([doc])}
        />
      )}
      <DeleteDialog documents={deleting} onClose={() => setDeleting(null)} onDeleted={onDeleted} />

      <input
        ref={replaceInputRef}
        type="file"
        hidden
        accept={ACCEPT}
        aria-label="Replacement file"
        onChange={(event) => onPickReplacement(event.target.files)}
      />
      <VersionPrompt
        open={prompt !== null}
        title={prompt?.title ?? ""}
        fileName={prompt?.fileName ?? ""}
        onAnswer={answer}
      />
    </div>
  );
}
