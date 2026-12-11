"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ApiFailure, deleteDocument, deleteDocuments } from "./api";
import { FailureText, toFailure, type Failure } from "./failure";

export interface DeletableDocument {
  id: string;
  title: string;
}

interface DeleteDialogProps {
  /** The documents to delete. The dialog is open while this is not null. */
  documents: DeletableDocument[] | null;
  onClose: () => void;
  onDeleted: (documents: DeletableDocument[], receiptIds: string[]) => void;
}

export function DeleteDialog({ documents, onClose, onDeleted }: DeleteDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const open = documents !== null;
  const count = documents?.length ?? 0;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  // Every close comes through here, so a failure from one opening does not show in the next.
  function handleClose() {
    setFailure(null);
    onClose();
  }

  async function confirm() {
    if (!documents || documents.length === 0 || pending) return;
    const [only] = documents;
    setPending(true);
    setFailure(null);
    try {
      const receiptIds =
        only && documents.length === 1
          ? [await deleteDocument(only.id)]
          : await deleteDocuments(documents.map((doc) => doc.id));
      ref.current?.close();
      onDeleted(documents, receiptIds);
    } catch (err) {
      if (err instanceof ApiFailure && err.status === 401) {
        window.location.assign("/sign-in");
        return;
      }
      setFailure(toFailure(err));
    } finally {
      setPending(false);
    }
  }

  const only = documents?.[0];
  const heading = count === 1 ? `Delete "${only?.title ?? ""}"?` : `Delete ${count} documents?`;
  const body =
    count === 1
      ? "This permanently removes the stored file and every version of it, its passages, and its summary and suggested questions. Chat answers that cite it are replaced with a notice. This cannot be undone."
      : "This permanently removes the stored files and every version of each, their passages, and their summaries and suggested questions. Chat answers that cite them are replaced with a notice. This cannot be undone.";

  return (
    <dialog
      ref={ref}
      aria-labelledby={headingId}
      onClose={handleClose}
      onCancel={(event) => {
        if (pending) event.preventDefault();
      }}
      className="m-auto w-[min(90vw,28rem)] rounded-xl border bg-card p-6 text-card-foreground shadow-lg backdrop:bg-black/50"
    >
      <h2 id={headingId} className="text-lg font-semibold tracking-tight break-words">
        {heading}
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">{body}</p>
      {count > 1 && (
        <ul className="mt-3 flex max-h-48 flex-col gap-1 overflow-y-auto rounded-md border p-3 text-sm">
          {documents?.map((doc) => (
            <li key={doc.id} className="break-words">
              {doc.title}
            </li>
          ))}
        </ul>
      )}
      {failure && (
        <Alert variant="destructive" className="mt-4">
          <AlertDescription>
            <FailureText failure={failure} />
          </AlertDescription>
        </Alert>
      )}
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        {/* Cancel comes first in the dialog, so the browser focuses it when the dialog opens. */}
        {/* aria-disabled, not disabled: a disabled button drops focus to the page body. */}
        <Button
          type="button"
          variant="outline"
          aria-disabled={pending || undefined}
          className="aria-disabled:opacity-50"
          onClick={() => {
            if (!pending) ref.current?.close();
          }}
        >
          Cancel
        </Button>
        <Button
          type="button"
          variant="destructive"
          aria-disabled={pending || undefined}
          className="aria-disabled:opacity-50"
          onClick={() => void confirm()}
        >
          {pending ? "Deleting…" : count === 1 ? "Delete document" : `Delete ${count} documents`}
        </Button>
      </div>
    </dialog>
  );
}
