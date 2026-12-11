"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { DeletionReceipt } from "@docchat/shared";
import { getReceipt } from "./api";
import { Card } from "@/components/ui/card";
import { FAILED_RECEIPT_POLL_MS, POLL_MS } from "./format";

export interface DeletedSource {
  key: number;
  name: string;
  receiptIds: string[];
}

interface DeletionReceiptsProps {
  deleted: DeletedSource[];
  /** Each change moves focus to the heading. The page bumps it after every confirmed delete. */
  focusToken: number;
}

export function DeletionReceipts({ deleted, focusToken }: DeletionReceiptsProps) {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (focusToken > 0) headingRef.current?.focus();
  }, [focusToken]);

  if (deleted.length === 0) return null;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
        className="text-base font-semibold tracking-tight"
      >
        Deletion receipts
      </h2>
      <ul className="flex flex-col gap-3">
        {deleted.map((item) => (
          <li key={item.key}>
            <Card className="gap-2 p-4 text-sm shadow-none">
              <p className="font-medium break-words">{item.name}</p>
              {item.receiptIds.length === 0 ? (
                <p className="text-muted-foreground">
                  The source was deleted. It had no documents, so there is no receipt.
                </p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {item.receiptIds.map((id) => (
                    <ReceiptLine key={id} id={id} />
                  ))}
                </ul>
              )}
            </Card>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * One receipt. It polls until it is verified: every 2 s while it is not loaded or running, every 10 s
 * while it is failed (the server will retry it), and after a failed fetch on the 2 s tick.
 */
function ReceiptLine({ id }: { id: string }) {
  const [receipt, setReceipt] = useState<DeletionReceipt | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function load() {
      let delay = POLL_MS;
      try {
        const next = await getReceipt(id);
        if (cancelled) return;
        setReceipt(next);
        if (next.status === "verified") return;
        if (next.status === "failed") delay = FAILED_RECEIPT_POLL_MS;
      } catch {
        if (cancelled) return;
      }
      timer = setTimeout(() => void load(), delay);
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
