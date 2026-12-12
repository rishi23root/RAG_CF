"use client";

import { useState } from "react";
import { LIMITS, type DocumentSummary } from "@docchat/shared";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

interface Props {
  /** Picked document ids; none means all documents. */
  selected: string[];
  documents: DocumentSummary[] | null;
  disabled: boolean;
  error: string | null;
  onChange: (ids: string[]) => void;
  onOpen: () => Promise<void>;
}

const CHIP = "flex items-center gap-1 rounded-full border bg-secondary px-3 py-1 text-xs";

export function ScopeSelector({ selected, documents, disabled, error, onChange, onOpen }: Props) {
  const [open, setOpen] = useState(false);
  const full = selected.length >= LIMITS.maxScopeDocuments;
  const titleOf = (id: string) =>
    documents === null
      ? "Loading…"
      : (documents.find((d) => d.id === id)?.title ?? "Unavailable document");

  return (
    <div className="flex flex-col gap-2">
      <ul aria-label="Documents searched" className="flex flex-wrap gap-2">
        {selected.length === 0 && <li className={CHIP}>All documents</li>}
        {selected.map((id) => (
          <li key={id} className={CHIP}>
            {titleOf(id)}
            <button
              type="button"
              disabled={disabled}
              aria-label={`Remove ${titleOf(id)}`}
              className="rounded px-1 focus-visible:ring-[3px] focus-visible:ring-ring/50"
              onClick={() => onChange(selected.filter((other) => other !== id))}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-start"
        aria-expanded={open}
        onClick={() => {
          if (!open) void onOpen();
          setOpen(!open);
        }}
      >
        Choose documents
      </Button>
      {open && (
        <fieldset disabled={disabled} className="flex flex-col gap-2 rounded-md border p-3 text-sm">
          <legend className="px-1 font-medium">Documents to search</legend>
          <Button
            type="button"
            variant="link"
            className="h-auto self-start p-0"
            onClick={() => onChange([])}
          >
            Use all documents
          </Button>
          {full && <p role="status">You can pick up to {LIMITS.maxScopeDocuments} documents.</p>}
          {documents?.length === 0 && <p>You have no documents yet.</p>}
          <div className="flex max-h-60 flex-col gap-1 overflow-y-auto p-1">
            {documents?.map((doc) => {
              const checked = selected.includes(doc.id);
              return (
                <label key={doc.id} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={full && !checked}
                    onChange={() =>
                      onChange(
                        checked ? selected.filter((id) => id !== doc.id) : [...selected, doc.id],
                      )
                    }
                  />
                  <span className="break-all">{doc.title}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
