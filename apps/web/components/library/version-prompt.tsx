"use client";

import { useEffect, useId, useRef } from "react";
import { Button } from "@/components/ui/button";

export type VersionChoice = "new" | "separate" | "skip";

interface VersionPromptProps {
  open: boolean;
  title: string;
  fileName: string;
  onAnswer: (choice: VersionChoice) => void;
}

export function VersionPrompt({ open, title, fileName, onAnswer }: VersionPromptProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={headingId}
      onClose={() => onAnswer("skip")}
      className="m-auto w-[min(90vw,28rem)] rounded-xl border bg-card p-6 text-card-foreground shadow-lg backdrop:bg-black/50"
    >
      <h2 id={headingId} className="text-lg font-semibold tracking-tight">
        New version of &quot;{title}&quot;?
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">
        You already have a document with the name of &quot;{fileName}&quot;. Add it as a new version
        of that document, or keep it as a separate document.
      </p>
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" onClick={() => onAnswer("skip")}>
          Skip this file
        </Button>
        <Button type="button" variant="secondary" onClick={() => onAnswer("separate")}>
          Separate document
        </Button>
        <Button type="button" onClick={() => onAnswer("new")}>
          New version
        </Button>
      </div>
    </dialog>
  );
}
