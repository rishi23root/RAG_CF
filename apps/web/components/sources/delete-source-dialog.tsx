"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { Source } from "@docchat/shared";
import { messageOf } from "@/components/chat/api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { deleteSource } from "./api";
import { documentsText } from "./format";

interface DeleteSourceDialogProps {
  open: boolean;
  source: Source | null;
  onClose: () => void;
  onDeleted: (source: Source, receiptIds: string[]) => void;
}

export function DeleteSourceDialog({ open, source, onClose, onDeleted }: DeleteSourceDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  // Every close comes through here, so a failure from one opening does not show in the next.
  function handleClose() {
    setError(null);
    onClose();
  }

  async function confirm() {
    if (!source || pending) return;
    setPending(true);
    setError(null);
    try {
      const receiptIds = await deleteSource(source.id);
      ref.current?.close();
      onDeleted(source, receiptIds);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setPending(false);
    }
  }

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
        Delete {source?.name ?? "source"}?
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">
        This removes this source and its {documentsText(source?.documentCount ?? 0)}, with their
        stored files and passages. Answers that cite them are redacted. This cannot be undone.
      </p>
      {source?.status === "syncing" && (
        <p className="mt-2 text-sm text-muted-foreground">
          A sync is running; a page it adds is removed too.
        </p>
      )}
      {error && (
        <Alert variant="destructive" className="mt-4">
          <AlertDescription>{error}</AlertDescription>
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
          {pending ? "Deleting…" : "Delete source"}
        </Button>
      </div>
    </dialog>
  );
}
