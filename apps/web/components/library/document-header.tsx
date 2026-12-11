"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ACCEPTED_EXTENSIONS, LIMITS, fileProblem, type DocumentDetail } from "@docchat/shared";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ApiFailure, getDocumentDetail, reindexDocument, uploadDocument } from "./api";
import { isProcessing } from "./document-table";

const POLL_MS = 2000;
const ACCEPT = ACCEPTED_EXTENSIONS.map((ext) => `.${ext}`).join(",");

const FAILURE_REASONS = new Map<string, string>([
  ["ENCRYPTED_PDF", "the PDF is password-protected"],
  ["TOO_MANY_PAGES", `it has more than ${LIMITS.maxPdfPages} pages`],
  ["NO_TEXT", "no readable text was found"],
  ["PARSE_ERROR", "the file could not be read"],
  ["EMBED_ERROR", "we could not process its text"],
  ["INDEX_TIMEOUT", "indexing took too long"],
]);

function reasonOf(code: string | null): string {
  const reason = code === null ? undefined : FAILURE_REASONS.get(code);
  return reason ?? "processing did not finish";
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : "Something went wrong.";
}

const formatDate = (ms: number) => new Date(ms).toLocaleDateString();

export function DocumentHeader({ documentId }: { documentId: string }) {
  const [detail, setDetail] = useState<DocumentDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [settled, setSettled] = useState(0);
  const [busy, setBusy] = useState<"replace" | "reindex" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const detailRef = useRef<DocumentDetail | null>(null);
  const requestSeq = useRef(0);
  const appliedSeq = useRef(0);
  const busyRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  // Newer responses win: a slow older reply is dropped instead of overwriting the page.
  const refresh = useCallback(async () => {
    const id = ++requestSeq.current;
    try {
      const next = await getDocumentDetail(documentId);
      if (id > appliedSeq.current) {
        appliedSeq.current = id;
        detailRef.current = next;
        setDetail(next);
        setLoadError(null);
        setMissing(false);
      }
    } catch (err) {
      if (err instanceof ApiFailure && err.status === 401) {
        window.location.assign("/sign-in");
        return;
      }
      if (err instanceof ApiFailure && err.status === 404) {
        // Gone: drop the old detail too, so a processing version does not keep the poll going.
        detailRef.current = null;
        setDetail(null);
        setMissing(true);
      } else if (detailRef.current === null) {
        setLoadError(messageOf(err));
      }
    } finally {
      setSettled((n) => n + 1);
    }
  }, [documentId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Chained timeouts: the next poll starts 2 s after the previous one settles, and only while the newest version is processing.
  const latest = detail?.versions[0] ?? null;
  const processing = latest !== null && isProcessing(latest.status);
  useEffect(() => {
    if (!processing) return;
    const timer = setTimeout(() => void refresh(), POLL_MS);
    return () => clearTimeout(timer);
  }, [processing, detail, settled, refresh]);

  async function run(kind: "replace" | "reindex", action: () => Promise<unknown>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(kind);
    setActionError(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      if (err instanceof ApiFailure && err.status === 401) {
        window.location.assign("/sign-in");
        return;
      }
      setActionError(messageOf(err));
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  function onPick(list: FileList | null) {
    const file = list?.item(0) ?? null;
    if (inputRef.current) inputRef.current.value = "";
    if (file === null) return;
    const problem = fileProblem(file);
    if (problem) {
      setActionError(problem);
      return;
    }
    void run("replace", () => uploadDocument(file, documentId));
  }

  if (missing) {
    return (
      <Alert variant="destructive">
        <AlertDescription>This document is not available.</AlertDescription>
      </Alert>
    );
  }
  if (detail === null) {
    if (loadError === null) return <p className="text-muted-foreground">Loading document…</p>;
    return (
      <Alert variant="destructive" className="flex flex-col items-start gap-3">
        <AlertDescription>{loadError}</AlertDescription>
        <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
          Try again
        </Button>
      </Alert>
    );
  }

  const readyVersion = detail.versions.find((v) => v.status === "ready") ?? null;
  const locked = busy !== null || processing;
  const updatedAt =
    detail.versions.find((v) => v.versionNo === detail.versionNo)?.activatedAt ?? detail.updatedAt;
  const statusText =
    busy === "replace"
      ? "Uploading the new version…"
      : busy === "reindex"
        ? "Starting re-index…"
        : latest !== null && processing
          ? `Processing v${latest.versionNo}… ${latest.progress}%` +
            (readyVersion ? ` Still answering from v${readyVersion.versionNo}.` : "")
          : "";

  // No gap on the root: the status wrapper must take no space while it is empty.
  return (
    <div className="flex flex-col">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight break-words">{detail.title}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          v{detail.versionNo} · updated {formatDate(updatedAt)}
        </p>
      </div>

      <div className="mt-6 flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={locked}
          onClick={() => inputRef.current?.click()}
        >
          Replace
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={locked || readyVersion === null}
          onClick={() => void run("reindex", () => reindexDocument(documentId))}
        >
          Re-index
        </Button>
        <input
          ref={inputRef}
          type="file"
          hidden
          accept={ACCEPT}
          aria-label="New version file"
          onChange={(event) => onPick(event.target.files)}
        />
      </div>

      {/* One block, so the empty live regions take no space; each filled one gets its own top margin. */}
      <div>
        <div aria-live="polite" className="not-empty:mt-3">
          {actionError !== null && (
            <Alert variant="destructive">
              <AlertDescription>{actionError}</AlertDescription>
            </Alert>
          )}
        </div>

        <p
          role="status"
          aria-live="polite"
          className="text-sm text-muted-foreground not-empty:mt-3"
        >
          {statusText || null}
        </p>

        {latest !== null && latest.status === "failed" && (
          <Alert variant="destructive" className="mt-3">
            <AlertDescription>
              {readyVersion
                ? `New version failed: ${reasonOf(latest.errorCode)}. Still answering from v${readyVersion.versionNo}.`
                : `Processing failed: ${reasonOf(latest.errorCode)}.`}
            </AlertDescription>
          </Alert>
        )}
      </div>
    </div>
  );
}
