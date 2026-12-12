"use client";

import { useId, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { DocumentDetail } from "@docchat/shared";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { isProcessing } from "./document-table";
import { FailureText, toFailure, type Failure } from "./failure";
import { startChat } from "./start-chat";

interface Props {
  documentId: string;
  detail: DocumentDetail;
  /** True while the page is still polling for the summary. */
  waiting: boolean;
}

interface Status {
  text: string;
  /** Waiting texts are announced when they appear. */
  live: boolean;
}

/** What to say in place of the summary, or null when the ready summary is shown. */
function statusOf(detail: DocumentDetail, waiting: boolean): Status | null {
  if (!detail.hasActiveVersion) {
    const latest = detail.versions[0] ?? null;
    if (latest !== null && isProcessing(latest.status)) {
      return { text: "The summary appears once processing finishes.", live: true };
    }
    if (latest?.status === "failed") {
      return { text: "No summary: processing failed. Replace the file to try again.", live: false };
    }
    return {
      text: "No summary is available for this document. Replace the file, or ask once a version is ready.",
      live: false,
    };
  }
  const { insights } = detail;
  if (insights?.status === "ready") return null;
  if (insights?.status === "failed") {
    return {
      text: "We could not summarise this document. Re-index it, or replace the file.",
      live: false,
    };
  }
  if (waiting) return { text: "The summary is being prepared…", live: true };
  if (insights === null) {
    return {
      text: "No summary is available for this document. Ask about it, or replace the file.",
      live: false,
    };
  }
  return {
    text: "The summary is taking longer than usual. Reload the page to check again.",
    live: false,
  };
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-3">
      <h3 id={headingId} className="text-base font-medium">
        {title}
      </h3>
      {children}
    </section>
  );
}

/** The document's overview: summary, outline, key facts and suggested questions, or the reason there are none. */
export function DocumentInsights({ documentId, detail, waiting }: Props) {
  const router = useRouter();
  const headingId = useId();
  const [failure, setFailure] = useState<Failure | null>(null);
  const status = statusOf(detail, waiting);
  const ready =
    detail.hasActiveVersion && detail.insights?.status === "ready" ? detail.insights : null;

  // A suggested question starts a chat scoped to this document, and asks it once the chat opens.
  async function ask(question: string) {
    try {
      const id = await startChat([documentId], question);
      router.push(`/chat/${encodeURIComponent(id)}`);
    } catch (err) {
      setFailure(toFailure(err));
    }
  }

  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-6">
      {/* The heading and the status share a block, so an empty status takes no space. */}
      <div>
        <h2 id={headingId} className="text-lg font-semibold tracking-tight">
          Overview
        </h2>
        {/* One status element, always mounted, so a waiting text is announced when it appears. */}
        <p
          role="status"
          aria-live="polite"
          aria-label="Summary status"
          className="text-sm text-muted-foreground not-empty:mt-2"
        >
          {status?.live ? status.text : null}
        </p>
        {status !== null && !status.live && (
          <p className="mt-2 text-sm text-muted-foreground">{status.text}</p>
        )}
      </div>

      {ready !== null && ready.summary && (
        <Section title="Summary">
          <p className="text-sm leading-6 break-words">{ready.summary}</p>
        </Section>
      )}

      {ready !== null && ready.outline.length > 0 && (
        <Section title="Outline">
          <ul className="flex flex-col gap-2 text-sm">
            {ready.outline.map((item, i) => (
              <li key={`${i}:${item.title}`} className="break-words">
                {item.title}
                {item.page !== null && (
                  <span className="ml-2 text-muted-foreground">p. {item.page}</span>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {ready !== null && ready.keyFacts.length > 0 && (
        <Section title="Key facts">
          <ul className="flex flex-col gap-2 text-sm">
            {ready.keyFacts.map((fact, i) => (
              <li key={`${i}:${fact.chunkId}`} className="break-words">
                {fact.text}
                {fact.page !== null && (
                  <span className="ml-2 text-muted-foreground">p. {fact.page}</span>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {ready !== null && ready.questions.length > 0 && (
        <Section title="Suggested questions">
          <ul className="flex flex-wrap gap-2">
            {ready.questions.map((question, i) => (
              <li key={`${i}:${question}`}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-auto whitespace-normal py-1.5 text-left"
                  onClick={() => void ask(question)}
                >
                  {question}
                </Button>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {failure !== null && (
        <Alert variant="destructive">
          <AlertDescription>
            <FailureText failure={failure} />
          </AlertDescription>
        </Alert>
      )}
    </section>
  );
}
