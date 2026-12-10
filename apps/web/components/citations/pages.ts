import type { Citation } from "@/components/chat/events";

export function pageLabel({ pageStart, pageEnd }: Citation): string | null {
  if (pageStart === null) return null;
  return pageEnd === null || pageEnd === pageStart
    ? `p. ${pageStart}`
    : `pp. ${pageStart}–${pageEnd}`;
}
