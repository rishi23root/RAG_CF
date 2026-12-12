import { Alert, AlertDescription } from "@/components/ui/alert";
import { Answer } from "@/components/citations/answer";
import { RefusalCard } from "@/components/citations/refusal-card";
import type { ChatMessage } from "./types";

export function MessageList({ messages }: { messages: ChatMessage[] }) {
  return (
    <div role="log" aria-live="polite" aria-label="Conversation" className="flex flex-col gap-4">
      {messages.map((message) =>
        message.role === "user" ? (
          <p
            key={message.key}
            className="max-w-[85%] self-end rounded-lg bg-primary px-3 py-2 text-sm whitespace-pre-wrap text-primary-foreground"
          >
            <span className="sr-only">You asked: </span>
            {message.content}
          </p>
        ) : (
          <AssistantMessage key={message.key} message={message} />
        ),
      )}
    </div>
  );
}

function AssistantMessage({ message }: { message: ChatMessage }) {
  const { status, citations, failure } = message;
  // A confidence label is never shown without a citation (FR-42).
  const label =
    citations.length === 0
      ? null
      : status === "answered"
        ? "Supported"
        : status === "partial"
          ? "Partially supported"
          : null;

  return (
    <article
      aria-busy={message.busy}
      className="flex max-w-[90%] flex-col gap-2 rounded-lg border bg-background px-3 py-2 text-sm"
    >
      {message.stage && <p className="text-muted-foreground">{message.stage}</p>}
      {status === "refused" ? (
        <RefusalCard
          citations={citations}
          unverified={message.unverified}
          stored={message.content}
        />
      ) : status === "redacted" || status === "error" ? (
        <p className="whitespace-pre-wrap">{message.content}</p>
      ) : (
        <Answer content={message.content} citations={citations} unsupported={message.unsupported} />
      )}
      {label && (
        <p className="self-start rounded-full border px-2 py-0.5 text-xs font-medium">{label}</p>
      )}
      {message.lowConfidence && status !== "refused" && (
        <p className="text-muted-foreground">Based on weak matches; check the sources.</p>
      )}
      {failure && (
        <Alert variant="destructive">
          <AlertDescription>
            <p>{failure.message}</p>
            {failure.requestId && <p>Request id: {failure.requestId}</p>}
          </AlertDescription>
        </Alert>
      )}
    </article>
  );
}
