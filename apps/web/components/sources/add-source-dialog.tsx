"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { CreateSourceRequestSchema } from "@docchat/shared";
import { messageOf } from "@/components/chat/api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { addUrlSource } from "./api";

interface AddSourceDialogProps {
  open: boolean;
  onClose: () => void;
  onAdded: () => void;
}

export function AddSourceDialog({ open, onClose, onAdded }: AddSourceDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const urlId = useId();
  const groupName = useId();
  const [url, setUrl] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      urlRef.current?.focus();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  // Every close (Escape, Cancel, success) comes through here, so the field and the error reset each time.
  function handleClose() {
    setUrl("");
    setError(null);
    onClose();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    // The same rule the server applies, checked first, so a bad URL is never sent and the message is readable.
    const trimmed = url.trim();
    if (!CreateSourceRequestSchema.safeParse({ type: "url", url: trimmed }).success) {
      setError(
        trimmed === "" ? "Enter a page URL." : "This address is too long. Use a shorter one.",
      );
      return;
    }
    setPending(true);
    setError(null);
    try {
      await addUrlSource(trimmed);
      ref.current?.close();
      onAdded();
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
        // Escape waits for the request, so the dialog cannot close with a request in flight.
        if (pending) event.preventDefault();
      }}
      className="m-auto w-[min(90vw,28rem)] rounded-xl border bg-card p-6 text-card-foreground shadow-lg backdrop:bg-black/50"
    >
      <h2 id={headingId} className="text-lg font-semibold tracking-tight">
        Add source
      </h2>
      <form noValidate onSubmit={submit} className="mt-4 flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <Label htmlFor={urlId}>Page URL</Label>
          <Input
            ref={urlRef}
            id={urlId}
            type="url"
            inputMode="url"
            autoComplete="off"
            placeholder="https://example.com/page"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </div>

        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm font-medium">Import type</legend>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name={groupName} defaultChecked className="size-4" />
            Single page
          </label>
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <input type="radio" name={groupName} disabled className="size-4" />
            Crawl website <span>Coming later</span>
          </label>
        </fieldset>

        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <div className="flex flex-wrap justify-end gap-2">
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
            type="submit"
            aria-disabled={pending || undefined}
            className="aria-disabled:opacity-50"
          >
            {pending ? "Adding…" : "Add source"}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
