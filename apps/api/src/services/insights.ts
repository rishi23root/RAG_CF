// Document insights (SRS 6.9): one overview per version, made once the version is ready and checked before it is saved.
// The model sees only gated chunks, and nothing it wrote is kept unless it passes the same checks as an answer.

import { z } from "zod";
import type { ChatModel, EmbeddingProvider, Reranker } from "@docchat/providers";
import {
  INSIGHT_LIMITS,
  buildInsightMessages,
  parseGateThresholds,
  selectInsightChunks,
  supportsFact,
  type GateThresholds,
} from "@docchat/rag";
import {
  InsightKeyFactSchema,
  InsightOutlineItemSchema,
  splitSentences,
  type Insights,
} from "@docchat/shared";
import { createInsight, deleteInsight, getInsight, listChunks, loadGatedChunks, updateInsight } from "../db/repos/chunks";
import { getDocument } from "../db/repos/documents";
import type { ChunkRow, Ctx, InsightRow } from "../db/types";
import { appDeps } from "../lib/deps";
import { log } from "../lib/log";
import type { VectorStore } from "../lib/vectors";
import { retrieveEvidence } from "./retrieval";

const SUMMARY_SENTENCES = 5;
const MIN_SUMMARY_SENTENCES = 3;
const MAX_QUESTION_CHARS = 300;
const OUTPUT_TOKENS = 4000;
const MARKERS = /[ \t]*\[\d+(?:[ \t]*,[ \t]*\d+)*\]/g;

export interface InsightModels {
  chat: ChatModel;
  reranker: Reranker;
  thresholds: GateThresholds;
}

export type InsightDeps = InsightModels & { embedder: EmbeddingProvider; vectors: VectorStore };

export interface InsightTarget {
  documentId: string;
  versionId: string;
}

export type InsightOutcome = "ready" | "failed" | "skipped";

let override: ((env: CloudflareEnv) => InsightModels) | null = null;

/** Tests only: replaces the chat and reranker models. Pass null to restore. */
export function setInsightModelsForTests(factory: ((env: CloudflareEnv) => InsightModels) | null): void {
  override = factory;
}

export function insightModels(env: CloudflareEnv): InsightModels {
  if (override) return override(env);
  const providers = appDeps(env).providers;
  return { chat: providers.chat, reranker: providers.reranker, thresholds: parseGateThresholds(env) };
}

const nonEmpty = z.string().refine((s) => s.trim().length > 0);
const ModelOutputSchema = z.object({
  summary: nonEmpty.refine((s) => splitSentences(s).length >= MIN_SUMMARY_SENTENCES),
  outline: z.array(z.object({ title: nonEmpty, source: z.number().int() })),
  keyFacts: z.array(z.object({ text: nonEmpty, source: z.number().int() })),
  questions: z.array(nonEmpty),
});
type ModelOutput = z.output<typeof ModelOutputSchema>;

interface InsightContent {
  summary: string;
  outline: Insights["outline"];
  keyFacts: Insights["keyFacts"];
  questions: string[];
}

/** The chunk fields the selection needs, with the names it reads. The full row is kept. */
function toInsightChunk(row: ChunkRow) {
  return { ...row, pageStart: row.page_start, headingPath: row.heading_path, tokenCount: row.token_count };
}

function stripMarkers(text: string): string {
  return text.replace(MARKERS, "").trim();
}

/** The model's summary without citation markers, cut before its sixth sentence. */
function summaryText(raw: string): string {
  const text = stripMarkers(raw);
  const sentences = splitSentences(text);
  const cut = sentences[SUMMARY_SENTENCES];
  return cut ? text.slice(0, cut.start).trim() : text;
}

/** The first JSON object in the reply, checked against the expected shape. Null when either fails. */
function parseOutput(raw: string): ModelOutput | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  const parsed = ModelOutputSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

async function isCurrent(ctx: Ctx, target: InsightTarget): Promise<boolean> {
  const document = await getDocument(ctx, target.documentId);
  return document?.state === "active" && document.active_version_id === target.versionId;
}

/**
 * Asks the first candidate questions through retrieval and keeps the ones the document answers with
 * enough confidence. Stops at the limit; the threshold is the answer threshold, as for chat.
 */
async function answerableQuestions(
  ctx: Ctx,
  deps: InsightDeps,
  documentId: string,
  candidates: string[],
): Promise<string[]> {
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates.slice(0, INSIGHT_LIMITS.candidateQuestions)) {
    if (kept.length >= INSIGHT_LIMITS.maxQuestions) break;
    const question = candidate.trim();
    if (question.length === 0 || question.length > MAX_QUESTION_CHARS) continue;
    const key = question.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const evidence = await retrieveEvidence(ctx, deps, { question, documentIds: [documentId] });
    if (evidence.status !== "ok") continue;
    if ((evidence.sources[0]?.rerankScore ?? 0) >= deps.thresholds.answer) kept.push(question);
  }
  return kept;
}

/** Builds the checked content, or null when the model's reply is unusable or no excerpt passed the gate. */
async function produce(ctx: Ctx, deps: InsightDeps, target: InsightTarget): Promise<InsightContent | null> {
  const sample = selectInsightChunks((await listChunks(ctx, target.versionId)).map(toInsightChunk));
  const gated = new Set(
    (await loadGatedChunks(ctx, sample.map((c) => c.id), [target.documentId])).map((c) => c.id),
  );
  // Excerpt n is usable[n - 1]: only gated chunks are sent, so the numbers the model cites refer to them.
  const usable = sample.filter((c) => gated.has(c.id));
  if (usable.length === 0) return null;

  const raw = await deps.chat.complete({
    messages: buildInsightMessages(usable),
    maxTokens: OUTPUT_TOKENS,
    temperature: 0.1,
  });
  const output = parseOutput(raw);
  if (output === null) return null;

  const excerpt = (source: number) => usable[source - 1];
  const summary = summaryText(output.summary);
  if (summary.length === 0) return null;

  const outline = output.outline
    .flatMap((item) => {
      const chunk = excerpt(item.source);
      return chunk ? [{ title: item.title.trim(), page: chunk.pageStart }] : [];
    })
    .slice(0, INSIGHT_LIMITS.maxOutline);

  const keyFacts = output.keyFacts
    .flatMap((fact) => {
      const chunk = excerpt(fact.source);
      const text = stripMarkers(fact.text);
      if (!chunk || text.length === 0 || !supportsFact(text, chunk.text)) return [];
      return [{ text, page: chunk.pageStart, chunkId: chunk.id }];
    })
    .slice(0, INSIGHT_LIMITS.maxKeyFacts);

  const questions = await answerableQuestions(ctx, deps, target.documentId, output.questions);
  return { summary, outline, keyFacts, questions };
}

/** Records a failed run on the insight row. A version that is no longer the active one keeps no row. */
export async function markInsightsFailed(ctx: Ctx, target: InsightTarget): Promise<void> {
  if (!(await isCurrent(ctx, target))) {
    await deleteInsight(ctx, target.versionId);
    return;
  }
  await updateInsight(ctx, target.versionId, {
    status: "failed",
    summary: null,
    outline_json: null,
    key_facts_json: null,
    questions_json: null,
  });
}

async function run(ctx: Ctx, deps: InsightDeps, target: InsightTarget): Promise<{ outcome: InsightOutcome; facts: number }> {
  const skipped = { outcome: "skipped" as const, facts: 0 };
  if (!(await isCurrent(ctx, target))) return skipped;

  if ((await getInsight(ctx, target.versionId)) === null) {
    if ((await createInsight(ctx, target.versionId)) === null) return skipped;
  } else {
    // A pending row never shows the content of an earlier run.
    await updateInsight(ctx, target.versionId, {
      status: "pending",
      summary: null,
      outline_json: null,
      key_facts_json: null,
      questions_json: null,
    });
  }

  let content: InsightContent | null;
  try {
    content = await produce(ctx, deps, target);
  } catch {
    // The message of the error is never logged: it may carry document text.
    content = null;
  }

  // The version may have been replaced or deleted while the model ran. Then nothing is saved, not even a failure.
  if (!(await isCurrent(ctx, target))) {
    await deleteInsight(ctx, target.versionId);
    return skipped;
  }
  if (content === null) {
    await markInsightsFailed(ctx, target);
    return { outcome: "failed", facts: 0 };
  }
  await updateInsight(ctx, target.versionId, {
    status: "ready",
    summary: content.summary,
    outline_json: JSON.stringify(content.outline),
    key_facts_json: JSON.stringify(content.keyFacts),
    questions_json: JSON.stringify(content.questions),
  });
  return { outcome: "ready", facts: content.keyFacts.length };
}

/**
 * Creates or refreshes the insight row of a version and fills it. Skips a version that is not the document's
 * active one. Re-running for the same version keeps one row.
 */
export async function generateInsights(ctx: Ctx, deps: InsightDeps, target: InsightTarget): Promise<InsightOutcome> {
  const started = Date.now();
  const { outcome, facts } = await run(ctx, deps, target);
  log("insights.done", {
    documentId: target.documentId,
    versionId: target.versionId,
    status: outcome,
    count: facts,
    model: deps.chat.model,
    durationMs: Date.now() - started,
  });
  return outcome;
}

function listOf<S extends z.ZodType>(raw: string | null, item: S): z.output<S>[] {
  if (raw === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  const parsed = z.array(item).safeParse(value);
  return parsed.success ? parsed.data : [];
}

/** The API shape of a stored insight row. Bad or missing JSON reads as an empty list. */
export function presentInsights(row: InsightRow): Insights {
  return {
    status: row.status,
    summary: row.summary,
    outline: listOf(row.outline_json, InsightOutlineItemSchema),
    keyFacts: listOf(row.key_facts_json, InsightKeyFactSchema),
    questions: listOf(row.questions_json, z.string()),
  };
}
