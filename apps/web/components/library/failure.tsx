import type { ReactNode } from "react";
import { ChatFailure } from "@/components/chat/api";
import { ApiFailure } from "./api";

export type Failure = { message: string; requestId: string | null };

/** The message and request id of any error. Client-side messages have no request id. */
export function toFailure(err: unknown): Failure {
  if (err instanceof ApiFailure || err instanceof ChatFailure) {
    return { message: err.message, requestId: err.requestId };
  }
  return { message: err instanceof Error ? err.message : "Something went wrong.", requestId: null };
}

/** Same shape as the chat view: the message in one paragraph, then the request id when there is one. */
export function FailureText({ failure, children }: { failure: Failure; children?: ReactNode }) {
  return (
    <>
      <p>
        {failure.message}
        {children}
      </p>
      {failure.requestId && <p>Request id: {failure.requestId}</p>}
    </>
  );
}
