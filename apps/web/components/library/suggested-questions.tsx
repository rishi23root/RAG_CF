"use client";

import { useEffect, useId, useState } from "react";
import { useRouter } from "next/navigation";
import type { DocumentSummary } from "@docchat/shared";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { getDocumentDetail } from "./api";
import { FailureText, toFailure, type Failure } from "./failure";
import { startChat } from "./start-chat";

const MAX_DOCUMENTS = 3;
const MAX_QUESTIONS = 4;
// Insights are written a few seconds after a document turns ready.
const RETRY_MS = 2000;
const MAX_RETRIES = 15;

interface Suggestion {
  documentId: string;
  question: string;
}

/** The newest documents that can be asked about, as a comma-joined id list (ids never contain commas). */
function pickIds(documents: DocumentSummary[]): string {
  return documents
    .filter((doc) => doc.hasActiveVersion)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_DOCUMENTS)
    .map((doc) => doc.id)
    .join(",");
}

function distinct(list: Suggestion[]): Suggestion[] {
  const seen = new Set<string>();
  return list.filter((item) => {
    if (seen.has(item.question)) return false;
    seen.add(item.question);
    return true;
  });
}

export function SuggestedQuestions({ documents }: { documents: DocumentSummary[] }) {
  const router = useRouter();
  const headingId = useId();
  const key = pickIds(documents);
  const [items, setItems] = useState<Suggestion[]>([]);
  const [failure, setFailure] = useState<Failure | null>(null);

  useEffect(() => {
    if (!key) return;
    const ids = key.split(",");
    let cancelled = false;
    let retries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function load() {
      // A failed lookup is ignored: suggestions are optional.
      const details = await Promise.all(
        ids.map((documentId) =>
          getDocumentDetail(documentId).then(
            (detail) => ({ documentId, detail }),
            () => null,
          ),
        ),
      );
      if (cancelled) return;
      const found: Suggestion[] = [];
      let waiting = false;
      for (const entry of details) {
        if (entry === null) continue;
        const { insights } = entry.detail;
        if (insights?.status === "ready") {
          for (const question of insights.questions) {
            found.push({ documentId: entry.documentId, question });
          }
        } else if (insights === null || insights.status === "pending") {
          waiting = true;
        }
      }
      setItems(distinct(found).slice(0, MAX_QUESTIONS));
      if (waiting && retries < MAX_RETRIES) {
        retries += 1;
        timer = setTimeout(() => void load(), RETRY_MS);
      }
    }

    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key]);

  async function open(item: Suggestion) {
    try {
      const id = await startChat([item.documentId], item.question);
      router.push(`/chat/${encodeURIComponent(id)}`);
    } catch (err) {
      setFailure(toFailure(err));
    }
  }

  // A question belongs to its document: once that document leaves the picked set (deleted, or no longer ready), its questions go at once.
  const picked = new Set(key ? key.split(",") : []);
  const shown = items.filter((item) => picked.has(item.documentId));
  if (shown.length === 0) return null;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} className="text-base font-medium">
        Suggested questions
      </h2>
      <ul className="flex flex-wrap gap-2">
        {shown.map((item) => (
          <li key={`${item.documentId}:${item.question}`}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-auto whitespace-normal py-1.5 text-left"
              onClick={() => void open(item)}
            >
              {item.question}
            </Button>
          </li>
        ))}
      </ul>
      {failure && (
        <Alert variant="destructive">
          <AlertDescription>
            <FailureText failure={failure} />
          </AlertDescription>
        </Alert>
      )}
    </section>
  );
}
