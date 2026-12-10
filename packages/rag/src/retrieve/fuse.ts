import { RETRIEVAL_LIMITS } from "./limits";

export interface RankedItem {
  id: string;
  documentId: string;
}

export interface FusedItem {
  id: string;
  documentId: string;
  score: number;
  /** 1-based rank in each input list, 0 when absent, same order as the lists. */
  ranks: number[];
}

export interface FusionOptions {
  k?: number;
  keep?: number;
  perDocumentCap?: number;
}

function bestRank(ranks: number[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const rank of ranks) {
    if (rank > 0 && rank < best) best = rank;
  }
  return best;
}

/**
 * Reciprocal Rank Fusion over several ranked lists, with a cap on how many
 * items one document may contribute to the output.
 */
export function reciprocalRankFusion(
  lists: RankedItem[][],
  opts: FusionOptions = {},
): FusedItem[] {
  const k = opts.k ?? RETRIEVAL_LIMITS.rrfK;
  const keep = opts.keep ?? RETRIEVAL_LIMITS.fusedKeep;
  const perDocumentCap = opts.perDocumentCap ?? RETRIEVAL_LIMITS.perDocumentCap;

  const byId = new Map<string, FusedItem>();

  lists.forEach((list, listIndex) => {
    const seenInList = new Set<string>();
    list.forEach((item, index) => {
      if (seenInList.has(item.id)) return;
      seenInList.add(item.id);

      const rank = index + 1;
      let fused = byId.get(item.id);
      if (!fused) {
        fused = {
          id: item.id,
          documentId: item.documentId,
          score: 0,
          ranks: lists.map(() => 0),
        };
        byId.set(item.id, fused);
      }
      fused.score += 1 / (k + rank);
      fused.ranks[listIndex] = rank;
    });
  });

  const sorted = [...byId.values()].sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    const rankDiff = bestRank(a.ranks) - bestRank(b.ranks);
    if (rankDiff !== 0) return rankDiff;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });

  const perDocument = new Map<string, number>();
  const out: FusedItem[] = [];
  for (const item of sorted) {
    if (out.length >= keep) break;
    const count = perDocument.get(item.documentId) ?? 0;
    if (count >= perDocumentCap) continue;
    perDocument.set(item.documentId, count + 1);
    out.push(item);
  }
  return out;
}
