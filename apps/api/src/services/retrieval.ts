// Hybrid retrieval (SRS 6.5). Vectorize and FTS only propose candidates; D1 decides what may be used.

import {
  RETRIEVAL_LIMITS,
  decideEvidence,
  reciprocalRankFusion,
  rareTermsMatch,
  sanitizeFtsQuery,
  selectEvidence,
  selectNeighbours,
  type GateDecision,
  type GateThresholds,
  type RankedItem,
} from "@docchat/rag";
import type { EmbeddingProvider, Reranker } from "@docchat/providers";
import * as chunkRepo from "../db/repos/chunks";
import type { GateReason } from "../db/repos/chunks";
import * as documentRepo from "../db/repos/documents";
import type { ScopeVersion } from "../db/repos/documents";
import type { ChunkRow, Ctx } from "../db/types";
import { AppError } from "../middleware/error";
import { log } from "../lib/log";
import type { VectorStore } from "../lib/vectors";

export type DropReason = GateReason | "changed";

export interface RetrievedChunk {
  id: string;
  documentId: string;
  versionId: string;
  ordinal: number;
  kind: "text" | "table" | "ocr";
  pageStart: number | null;
  pageEnd: number | null;
  headingPath: string | null;
  text: string;
  contextPrefix: string | null;
  tokenCount: number;
  score: number;
  vectorRank: number | null;
  ftsRank: number | null;
}

export interface RetrievalDeps {
  embedder: EmbeddingProvider;
  vectors: VectorStore;
}

export interface RetrievalInput {
  question: string;
  /** undefined means all documents in the workspace. */
  documentIds?: string[];
}

export type RetrievalResult =
  | { status: "empty_scope" }
  | {
      status: "ok";
      chunks: RetrievedChunk[];
      dropped: Record<DropReason, number>;
      counts: { scopeVersions: number; vectorVersions: number; vector: number; fts: number };
    };

function emptyDropped(): Record<DropReason, number> {
  return { not_found: 0, deleting: 0, superseded: 0, out_of_scope: 0, embed_model: 0, changed: 0 };
}

function toChunk(row: ChunkRow, score = 0, vectorRank: number | null = null, ftsRank: number | null = null): RetrievedChunk {
  return {
    id: row.id,
    documentId: row.document_id,
    versionId: row.version_id,
    ordinal: row.ordinal,
    kind: row.kind,
    pageStart: row.page_start,
    pageEnd: row.page_end,
    headingPath: row.heading_path,
    text: row.text,
    contextPrefix: row.context_prefix,
    tokenCount: row.token_count,
    score,
    vectorRank,
    ftsRank,
  };
}

function rankOrNull(rank: number | undefined): number | null {
  return rank !== undefined && rank > 0 ? rank : null;
}

/** Embeds the question and returns the distinct candidate ids the store proposes, best first. */
async function vectorCandidateIds(
  ctx: Ctx,
  deps: RetrievalDeps,
  question: string,
  versions: ScopeVersion[],
): Promise<string[]> {
  if (versions.length === 0) return [];
  const [vector] = await deps.embedder.embed([question]);
  if (!vector) throw new AppError("embed_failed", 502, "Search is unavailable right now. Try again.");

  const matches =
    versions.length <= RETRIEVAL_LIMITS.maxFilterVersions
      ? await deps.vectors.query(ctx.workspaceId, vector, {
          topK: RETRIEVAL_LIMITS.vectorTopK,
          versionIds: versions.map((v) => v.versionId),
        })
      : await deps.vectors.query(ctx.workspaceId, vector, { topK: RETRIEVAL_LIMITS.vectorTopKWide });
  return [...new Set(matches.map((m) => m.id))];
}

export async function retrieve(ctx: Ctx, deps: RetrievalDeps, input: RetrievalInput): Promise<RetrievalResult> {
  const started = Date.now();
  const scopeIds = input.documentIds ?? null;

  const scope = await documentRepo.resolveScope(ctx, scopeIds);
  if (scope.length === 0) return { status: "empty_scope" };

  // Versions embedded with another model are not searched by vector (SRS 6.4).
  const vectorVersions = scope.filter((s) => s.embedModel === deps.embedder.model);
  const match = sanitizeFtsQuery(input.question);

  const [vectorIds, ftsHits] = await Promise.all([
    vectorCandidateIds(ctx, deps, input.question, vectorVersions),
    match ? chunkRepo.ftsSearch(ctx, match, scopeIds, RETRIEVAL_LIMITS.ftsLimit) : Promise.resolve([]),
  ]);

  const counts = {
    scopeVersions: scope.length,
    vectorVersions: vectorVersions.length,
    vector: vectorIds.length,
    fts: ftsHits.length,
  };

  // D1 is the authority: every vector candidate must pass the gate before it can be used.
  const dropped = emptyDropped();
  const gated = await chunkRepo.gateVectorCandidates(ctx, vectorIds, scopeIds, deps.embedder.model);
  const vectorList: RankedItem[] = [];
  for (const row of gated) {
    if (row.reason !== null) {
      dropped[row.reason] += 1;
      continue;
    }
    if (row.documentId !== null) vectorList.push({ id: row.id, documentId: row.documentId });
  }

  const ftsList: RankedItem[] = ftsHits.map((h) => ({ id: h.id, documentId: h.documentId }));
  const fused = reciprocalRankFusion([vectorList, ftsList]);

  const rows = await chunkRepo.loadGatedChunks(
    ctx,
    fused.map((f) => f.id),
    scopeIds,
  );
  const rowById = new Map(rows.map((r) => [r.id, r] as const));

  const chunks: RetrievedChunk[] = [];
  for (const item of fused) {
    const row = rowById.get(item.id);
    if (!row) {
      dropped.changed += 1;
      continue;
    }
    chunks.push(toChunk(row, item.score, rankOrNull(item.ranks[0]), rankOrNull(item.ranks[1])));
  }

  log("retrieval.done", {
    workspaceId: ctx.workspaceId,
    count: chunks.length,
    vectors: counts.vector,
    durationMs: Date.now() - started,
  });
  for (const reason of Object.keys(dropped) as DropReason[]) {
    if (dropped[reason] > 0) {
      log("retrieval.dropped", { workspaceId: ctx.workspaceId, status: reason, count: dropped[reason] });
    }
  }

  return { status: "ok", chunks, dropped, counts };
}

export interface EvidenceDeps extends RetrievalDeps {
  reranker: Reranker;
  thresholds: GateThresholds;
}

export interface EvidenceSource extends RetrievedChunk {
  rerankScore: number;
}

export type EvidenceResult =
  | { status: "empty_scope" }
  | { status: "ok"; decision: GateDecision; sources: EvidenceSource[] };

/** The text the reranker scores: the form ingestion embeds, the context prefix then the text. */
function passageOf(chunk: RetrievedChunk): string {
  return chunk.contextPrefix ? `${chunk.contextPrefix}\n\n${chunk.text}` : chunk.text;
}

/**
 * Retrieves candidates, reranks them, keeps the best and decides whether the evidence may be answered (FR-39).
 * Nothing here calls the LLM. On `refuse` the caller must not call it; `low` is still generated, with a low-confidence banner.
 */
export async function retrieveEvidence(ctx: Ctx, deps: EvidenceDeps, input: RetrievalInput): Promise<EvidenceResult> {
  const started = Date.now();
  const retrieved = await retrieve(ctx, deps, input);
  if (retrieved.status === "empty_scope") return { status: "empty_scope" };

  const scored: EvidenceSource[] = [];
  if (retrieved.chunks.length > 0) {
    const ranked = await deps.reranker.rerank(input.question, retrieved.chunks.map(passageOf));
    for (const hit of ranked) {
      const chunk = retrieved.chunks[hit.index];
      if (chunk) scored.push({ ...chunk, rerankScore: hit.score });
    }
  }
  const topScore = scored.length > 0 ? Math.max(...scored.map((s) => s.rerankScore)) : 0;
  const sources = selectEvidence(scored, deps.thresholds.rerankMin);

  // Keyword escape: a weak top score is answerable only when every rare term of the question is in an active chunk.
  let rareTermHit = false;
  if (sources.length > 0 && topScore < deps.thresholds.refuse) {
    const match = rareTermsMatch(input.question);
    if (match !== null) {
      const hits = await chunkRepo.ftsSearch(ctx, match, input.documentIds ?? null, 1);
      rareTermHit = hits.length > 0;
    }
  }

  const decision = decideEvidence({ scores: sources.map((s) => s.rerankScore), rareTermHit }, deps.thresholds);
  log("retrieval.gate", {
    workspaceId: ctx.workspaceId,
    topScore,
    refused: decision === "refuse" ? 1 : 0,
    count: sources.length,
    durationMs: Date.now() - started,
  });
  return { status: "ok", decision, sources };
}

/** Neighbours (ordinal -1 and +1) of the top hits that continue a table or share a heading, within the budget. */
export async function expandNeighbours(
  ctx: Ctx,
  top: RetrievedChunk[],
  budgetTokens?: number,
): Promise<Array<{ anchorId: string; chunk: RetrievedChunk }>> {
  const rows = await chunkRepo.listAdjacentChunks(
    ctx,
    top.map((c) => ({ versionId: c.versionId, ordinal: c.ordinal })),
  );
  return selectNeighbours(top, rows.map((r) => toChunk(r)), budgetTokens);
}
