"use client";

import { useEffect, useId, useState } from "react";
import type { DeletionReceipt } from "@docchat/shared";
import { getReceipt } from "./api";
import { POLL_MS } from "./format";

export interface DeletedSource {
  key: number;
  name: string;
  receiptIds: string[];
}

interface DeletionReceiptsProps {
  deleted: DeletedSource[];
}

export function DeletionReceipts({ deleted }: DeletionReceiptsProps) {
  const headingId = useId();
  if (deleted.length === 0) return null;

  return (
    <section aria-labelledby={headingId} aria-live="polite" className="flex flex-col gap-3">
      <h2 id={headingId} className="text-base font-semibold tracking-tight">
        Deletion receipts
      </h2>
      <ul className="flex flex-col gap-3">
        {deleted.map((item) => (
          <li key={item.key} className="rounded-xl border p-4 text-sm">
            <p className="font-medium break-words">{item.name}</p>
            {item.receiptIds.length === 0 ? (
              <p className="mt-1 text-muted-foreground">
                The source was deleted. It had no documents, so there is no receipt.
              </p>
            ) : (
              <ul className="mt-2 flex flex-col gap-2">
                {item.receiptIds.map((id) => (
                  <ReceiptLine key={id} id={id} />
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** One receipt. It polls while it is not loaded or still running; a failed fetch is retried on the next tick. */
function ReceiptLine({ id }: { id: string }) {
  const [receipt, setReceipt] = useState<DeletionReceipt | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function load() {
      try {
        const next = await getReceipt(id);
        if (cancelled) return;
        setReceipt(next);
        if (next.status !== "running") return;
      } catch {
        if (cancelled) return;
      }
      timer = setTimeout(() => void load(), POLL_MS);
    }

    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [id]);

  return (
    <li>
      <p className="text-xs break-all text-muted-foreground">{id}</p>
      <p>{receipt ? receipt.summary : "Loading receipt…"}</p>
    </li>
  );
}
