import type { Ref } from "react";
import { Alert } from "@/components/ui/alert";

/** Always-mounted live region so screen readers announce the message when it appears. */
export function FormMessage({ message, regionRef }: { message: string | null; regionRef: Ref<HTMLDivElement> }) {
  return (
    <div ref={regionRef} tabIndex={-1} aria-live="polite" className="outline-none">
      {message ? <Alert variant="destructive">{message}</Alert> : null}
    </div>
  );
}
