"use client";

import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { ACCEPTED_EXTENSIONS, LIMITS, fileProblem, type DocumentSummary } from "@docchat/shared";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ApiFailure, listDocuments, uploadDocument } from "./api";
import { DocumentTable, isProcessing } from "./document-table";
import { VersionPrompt, type VersionChoice } from "./version-prompt";

const POLL_MS = 2000;
const ACCEPT = ACCEPTED_EXTENSIONS.map((ext) => `.${ext}`).join(",");

interface Notice {
  key: number;
  text: string;
  documentId: string | null;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : "Something went wrong.";
}

export function Library() {
  const [docs, setDocs] = useState<DocumentSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [settled, setSettled] = useState(0);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [uploading, setUploading] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [prompt, setPrompt] = useState<{ title: string; fileName: string } | null>(null);
  const docsRef = useRef<DocumentSummary[] | null>(null);
  const requestSeq = useRef(0);
  const appliedSeq = useRef(0);
  const busyRef = useRef(false);
  const noticeKey = useRef(0);
  const answerRef = useRef<((choice: VersionChoice) => void) | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Newer responses win: a slow older reply is dropped instead of overwriting the list.
  const refresh = useCallback(async (): Promise<DocumentSummary[] | null> => {
    const id = ++requestSeq.current;
    let items: DocumentSummary[] | null = null;
    try {
      items = await listDocuments();
      if (id > appliedSeq.current) {
        appliedSeq.current = id;
        docsRef.current = items;
        setDocs(items);
        setLoadError(null);
      }
    } catch (err) {
      if (err instanceof ApiFailure && err.status === 401) {
        window.location.assign("/sign-in");
        return null;
      }
      if (docsRef.current === null) setLoadError(messageOf(err));
    } finally {
      setSettled((n) => n + 1);
    }
    return items;
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Chained timeouts: the next poll starts 2 s after the previous one settles, and only while something is processing.
  useEffect(() => {
    if (!docs?.some((d) => isProcessing(d.status))) return;
    const timer = setTimeout(() => void refresh(), POLL_MS);
    return () => clearTimeout(timer);
  }, [docs, settled, refresh]);

  function push(text: string, documentId: string | null = null) {
    setNotices((list) => [...list, { key: ++noticeKey.current, text, documentId }]);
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
      push(
        `Only ${LIMITS.maxUploadBatch} files upload at once. ${refused.length} not uploaded: ${refused.join(", ")}.`,
      );
    }
    try {
      for (const file of files) {
        const problem = fileProblem(file);
        if (problem) {
          push(problem);
          continue;
        }
        const current = (await refresh()) ?? docsRef.current ?? [];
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
          push(`${file.name}: ${messageOf(err)}`, documentId);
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
                {notice.text}
                {notice.documentId && (
                  <>
                    {" "}
                    <a href={`#document-${notice.documentId}`} className="font-medium underline">
                      Show the existing document
                    </a>
                  </>
                )}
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

      {docs === null && loadError === null && (
        <p className="text-muted-foreground">Loading your documents…</p>
      )}
      {docs === null && loadError !== null && (
        <Alert variant="destructive" className="flex flex-col items-start gap-3">
          <AlertDescription>{loadError}</AlertDescription>
          <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
            Try again
          </Button>
        </Alert>
      )}
      {docs !== null && docs.length === 0 && (
        <p className="text-muted-foreground">
          No documents yet. Drop files here or choose files to upload your first one.
        </p>
      )}
      {docs !== null && docs.length > 0 && <DocumentTable documents={docs} />}

      <VersionPrompt
        open={prompt !== null}
        title={prompt?.title ?? ""}
        fileName={prompt?.fileName ?? ""}
        onAnswer={answer}
      />
    </div>
  );
}
