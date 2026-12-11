import type { Ref } from "react";
import { Alert } from "@/components/ui/alert";
import { FailureText } from "../library/failure";

/** Always-mounted live region so screen readers announce the message when it appears. */
export function FormMessage({
  message,
  requestId = null,
  regionRef,
}: {
  message: string | null;
  requestId?: string | null;
  regionRef: Ref<HTMLDivElement>;
}) {
  return (
    <div ref={regionRef} tabIndex={-1} aria-live="polite" className="outline-none">
      {message ? (
        <Alert variant="destructive">
          <FailureText failure={{ message, requestId }} />
        </Alert>
      ) : null}
    </div>
  );
}
