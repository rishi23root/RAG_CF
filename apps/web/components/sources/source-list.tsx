"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Source } from "@docchat/shared";
import { messageOf } from "@/components/chat/api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { AddSourceDialog } from "./add-source-dialog";
import { listSources, syncSource } from "./api";
import { DeleteSourceDialog } from "./delete-source-dialog";
import { DeletionReceipts, type DeletedSource } from "./deletion-receipts";
import { POLL_MS, STATUS_LABEL, TYPE_LABEL, documentsText } from "./format";

/** Shown until the API creates the built-in Uploads source at the first upload. */
const UPLOADS: Source = {
  id: "uploads",
  type: "upload",
  name: "Uploads",
  url: null,
  status: "idle",
  autoSync: false,
  documentCount: 0,
  lastSyncedAt: null,
  lastError: null,
  createdAt: 0,
};

interface SyncState {
  pending: boolean;
  error: string | null;
}

export function SourceList() {
  const [sources, setSources] = useState<Source[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [settled, setSettled] = useState(0);
  const [syncState, setSyncState] = useState<Record<string, SyncState>>({});
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<Source | null>(null);
  const [deleted, setDeleted] = useState<DeletedSource[]>([]);
  const [receiptsFocus, setReceiptsFocus] = useState(0);
  const loaded = useRef(false);
  const requestSeq = useRef(0);
  const appliedSeq = useRef(0);
  const deletedKey = useRef(0);

  // Newer responses win: a slow older reply is dropped instead of overwriting the list.
  const refresh = useCallback(async () => {
    const id = ++requestSeq.current;
    try {
      const items = await listSources();
      if (id > appliedSeq.current) {
        appliedSeq.current = id;
        loaded.current = true;
        setSources(items);
        setLoadError(null);
      }
    } catch (err) {
      if (!loaded.current) setLoadError(messageOf(err));
    } finally {
      setSettled((n) => n + 1);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Chained timeouts: the next poll starts 2 s after the previous one settles, and only while a sync runs.
  useEffect(() => {
    if (!sources?.some((s) => s.status === "syncing")) return;
    const timer = setTimeout(() => void refresh(), POLL_MS);
    return () => clearTimeout(timer);
  }, [sources, settled, refresh]);

  async function syncNow(source: Source) {
    setSyncState((state) => ({ ...state, [source.id]: { pending: true, error: null } }));
    try {
      await syncSource(source.id);
      await refresh();
      setSyncState((state) => ({ ...state, [source.id]: { pending: false, error: null } }));
    } catch (err) {
      setSyncState((state) => ({
        ...state,
        [source.id]: { pending: false, error: messageOf(err) },
      }));
      // The failure may mean the source is gone (a 404), so reload the list to show its current state.
      await refresh();
    }
  }

  function openDelete(source: Source) {
    setDeleting(source);
    // The dialog states the count from the list, so refresh it now.
    void refresh();
  }

  // Closing the dialog refreshes the list, so a failed delete that the server applied shows the source gone.
  function onDeleteDialogClose() {
    setDeleting(null);
    void refresh();
  }

  function onDeleted(source: Source, receiptIds: string[]) {
    setDeleting(null);
    setDeleted((list) => [...list, { key: ++deletedKey.current, name: source.name, receiptIds }]);
    // The Delete button being confirmed is removed with its card, so focus moves to the receipts heading.
    setReceiptsFocus((n) => n + 1);
  }

  const uploads = sources?.find((s) => s.type === "upload") ?? UPLOADS;
  const imported = sources?.filter((s) => s.type !== "upload") ?? [];
  const deletingNow =
    deleting === null ? null : (sources?.find((s) => s.id === deleting.id) ?? deleting);

  // The live wrapper is always in the page, so a screen reader announces the receipts when they arrive.
  // It has no box until it has content (not-empty:), so with nothing deleted it adds no space.
  return (
    <div>
      <div className="flex justify-end">
        <Button type="button" onClick={() => setAdding(true)}>
          Add source
        </Button>
      </div>

      <div className="mt-6 flex flex-col gap-6">
        {sources === null && loadError === null && (
          <p className="text-muted-foreground">Loading your sources…</p>
        )}
        {sources === null && loadError !== null && (
          <Alert variant="destructive" className="flex flex-col items-start gap-3">
            <AlertDescription>{loadError}</AlertDescription>
            <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
              Try again
            </Button>
          </Alert>
        )}

        {sources !== null && (
          <>
            <ul className="flex flex-col gap-4">
              {[uploads, ...imported].map((source) => (
                <SourceCard
                  key={source.id}
                  source={source}
                  sync={syncState[source.id]}
                  onSync={() => void syncNow(source)}
                  onDelete={() => openDelete(source)}
                />
              ))}
            </ul>
            {imported.length === 0 && (
              <p className="text-muted-foreground">
                No imported sources yet. Add a URL to import a web page.
              </p>
            )}
          </>
        )}
      </div>

      <div aria-live="polite" className="not-empty:mt-6">
        <DeletionReceipts deleted={deleted} focusToken={receiptsFocus} />
      </div>

      <AddSourceDialog
        open={adding}
        onClose={() => setAdding(false)}
        onAdded={() => void refresh()}
      />
      <DeleteSourceDialog
        open={deleting !== null}
        source={deletingNow}
        onClose={onDeleteDialogClose}
        onDeleted={onDeleted}
      />
    </div>
  );
}

interface SourceCardProps {
  source: Source;
  sync: SyncState | undefined;
  onSync: () => void;
  onDelete: () => void;
}

function SourceCard({ source, sync, onSync, onDelete }: SourceCardProps) {
  const isUpload = source.type === "upload";
  const busy = source.status === "syncing" || sync?.pending === true;

  return (
    <li>
      <Card className="gap-4 p-4 shadow-none">
        <div className="flex flex-col gap-1">
          <h2 className="text-base font-semibold break-words">{source.name}</h2>
          <p className="text-sm text-muted-foreground">{TYPE_LABEL[source.type]}</p>
        </div>

        <dl className="flex flex-col gap-2 text-sm">
          <Row label="Target">
            {isUpload ? "Files you upload" : <span className="break-all">{source.url ?? "—"}</span>}
          </Row>
          <Row label="Documents">{documentsText(source.documentCount)}</Row>
          <Row label="Status">
            <span aria-live="polite">{STATUS_LABEL[source.status]}</span>
          </Row>
          {!isUpload && (
            <Row label="Last sync">
              {source.lastSyncedAt === null ? (
                "Never synced"
              ) : (
                <time dateTime={new Date(source.lastSyncedAt).toISOString()}>
                  {new Date(source.lastSyncedAt).toLocaleString()}
                </time>
              )}
            </Row>
          )}
        </dl>

        {source.lastError && (
          <p id={`source-error-${source.id}`} className="text-sm break-words text-destructive">
            {source.lastError}
          </p>
        )}

        {sync?.error && (
          <Alert variant="destructive">
            <AlertDescription>{sync.error}</AlertDescription>
          </Alert>
        )}

        {!isUpload && (
          <div className="flex flex-wrap gap-2">
            {/* aria-disabled, not disabled: a disabled button drops focus to the page body. */}
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-disabled={busy || undefined}
              className="aria-disabled:opacity-50"
              aria-label={`Sync ${source.name} now`}
              onClick={() => {
                if (!busy) onSync();
              }}
            >
              Sync now
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Delete ${source.name}`}
              onClick={onDelete}
            >
              Delete
            </Button>
          </div>
        )}
      </Card>
    </li>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col sm:flex-row sm:gap-2">
      <dt className="shrink-0 text-muted-foreground sm:w-28">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}
