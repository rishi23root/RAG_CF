import { RETRIEVAL_LIMITS } from "./limits";

export interface ExpandableChunk {
  id: string;
  versionId: string;
  ordinal: number;
  kind: "text" | "table" | "ocr";
  headingPath: string | null;
  tokenCount: number;
}

/**
 * Picks neighbouring chunks (previous and next ordinal) to add around the top
 * hits, within a token budget. A neighbour is added only when either:
 * - both are tables under the same heading path (a split table repeats its
 *   caption under that heading; a null heading equals null), or
 * - the anchor has a heading path and the neighbour shares it.
 */
export function selectNeighbours<T extends ExpandableChunk>(
  top: T[],
  adjacent: T[],
  budgetTokens: number = RETRIEVAL_LIMITS.contextTokens,
): Array<{ anchorId: string; chunk: T }> {
  let remaining = budgetTokens - top.reduce((sum, chunk) => sum + chunk.tokenCount, 0);
  const taken = new Set<string>(top.map((chunk) => chunk.id));
  const out: Array<{ anchorId: string; chunk: T }> = [];

  for (const anchor of top) {
    for (const targetOrdinal of [anchor.ordinal - 1, anchor.ordinal + 1]) {
      for (const candidate of adjacent) {
        if (candidate.versionId !== anchor.versionId) continue;
        if (candidate.ordinal !== targetOrdinal) continue;
        if (taken.has(candidate.id)) continue;

        const continuesTable =
          anchor.kind === "table" &&
          candidate.kind === "table" &&
          anchor.headingPath === candidate.headingPath;
        const sharesHeading =
          anchor.headingPath !== null && anchor.headingPath === candidate.headingPath;
        if (!continuesTable && !sharesHeading) continue;
        if (candidate.tokenCount > remaining) continue;

        remaining -= candidate.tokenCount;
        taken.add(candidate.id);
        out.push({ anchorId: anchor.id, chunk: candidate });
      }
    }
  }
  return out;
}
