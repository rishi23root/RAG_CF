// Answers one question from the user's documents and reports progress as chat events (SRS 6.8, FR-33..42).
// Nothing reaches the client that did not pass the evidence gate and the verifier.

import { CitationSchema, type ChatEvent, type Citation } from "@docchat/shared";
import {
  buildAnswerMessages,
  buildRewriteMessages,
  cleanRewrite,
  isNotFound,
  mayBeNotFound,
  renumberCitations,
  verifyAnswer,
  type GateThresholds,
  type PromptSource,
} from "@docchat/rag";
import type { ChatModel, ChatRequest, Providers, Reranker } from "@docchat/providers";
import { newId } from "../lib/ids";
import { log } from "../lib/log";
import type { VectorStore } from "../lib/vectors";
import * as conversations from "../db/repos/conversations";
import * as messagesRepo from "../db/repos/messages";
import { citationMeta, type CitationMeta } from "../db/repos/messages";
import type { Ctx, MessageRow } from "../db/types";
import { expandNeighbours, retrieveEvidence, type RetrievedChunk } from "./retrieval";

export const ANSWER_TIMING = { firstTokenMs: 20_000, rewriteMs: 5_000 };

export interface AnswerDeps {
  providers: Pick<Providers, "chat" | "fallbackChat" | "reranker" | "embedder">;
  vectors: VectorStore;
  thresholds: GateThresholds;
  timing?: Partial<typeof ANSWER_TIMING>;
}

export interface AnswerInput {
  conversationId: string;
  question: string;
  /** undefined means every active document in the workspace. */
  documentIds?: string[];
  /** Sent as the error event's requestId. Generated when omitted. */
  requestId?: string;
}

type Emit = (event: ChatEvent) => void;
type Status = MessageRow["status"];

const GATE_TEXT = "I couldn't find this in your documents.";
const UNVERIFIED_TEXT = "I found related passages but couldn't verify an answer.";
const LLM_FAILED_TEXT = "The answer could not be generated. Try again.";
const CLOSEST_PASSAGES = 3;
/** Earlier messages the follow-up rewrite may read; the rewrite prompt itself keeps the last 8. */
const HISTORY_MESSAGES = 8;
const SNIPPET_CHARS = 300;
/** The longest heading path a citation carries (CitationSchema headingPath max). */
const HEADING_PATH_MAX = 300;

/** A retrieved chunk with the title and version number that its citation shows. */
interface Passage {
  chunk: RetrievedChunk;
  meta: CitationMeta;
}

class AnswerFailure extends Error {
  constructor() {
    super("LLM_FAILED");
    this.name = "AnswerFailure";
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** The first delta of a stream, or a timeout error when none arrives in time. The stalled stream is left behind. */
async function firstDelta(iterator: AsyncIterator<string>, ms: number): Promise<IteratorResult<string>> {
  return withTimeout(Promise.resolve(iterator.next()), ms);
}

/**
 * The first SNIPPET_CHARS UTF-16 units of the collapsed text: CitationSchema counts units, not code points.
 * The cut may split a surrogate pair, so a trailing lone high surrogate is dropped.
 */
function snippetOf(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, SNIPPET_CHARS)
    .replace(/[\uD800-\uDBFF]$/, "");
}

/**
 * A heading path of at most 300 characters. A longer one keeps its end, the nearest heading, behind an ellipsis.
 * The cut may split a surrogate pair, so a leading low surrogate is dropped.
 */
function headingPathOf(path: string): string {
  if (path.length <= HEADING_PATH_MAX) return path;
  const tail = path.slice(-(HEADING_PATH_MAX - 1)).replace(/^[\uDC00-\uDFFF]/, "");
  return `…${tail}`;
}

function citationOf(passage: Passage, n: number): Citation {
  const { chunk, meta } = passage;
  return {
    n,
    documentId: chunk.documentId,
    versionId: chunk.versionId,
    versionNo: meta.versionNo,
    title: meta.title,
    pageStart: chunk.pageStart,
    pageEnd: chunk.pageEnd,
    chunkId: chunk.id,
    kind: chunk.kind === "table" ? "table" : "text",
    snippet: snippetOf(chunk.text),
    source: chunk.kind === "ocr" ? "ocr" : "text",
    // A web page's citation names the page and the section it sits under (FR-62). Uploads get neither field.
    // A stored address the schema refuses is left out: the chat route rejects a whole citations event otherwise.
    ...(meta.url && CitationSchema.shape.url.safeParse(meta.url).success
      ? {
          url: meta.url,
          ...(chunk.headingPath ? { headingPath: headingPathOf(chunk.headingPath) } : {}),
        }
      : {}),
  };
}

function promptSourceOf(passage: Passage, n: number): PromptSource {
  const { chunk, meta } = passage;
  return {
    n,
    title: meta.title,
    versionNo: meta.versionNo,
    pageStart: chunk.pageStart,
    pageEnd: chunk.pageEnd,
    kind: chunk.kind,
    text: chunk.text,
  };
}

/** Keeps the chunks whose version is in this workspace, in their order. */
async function resolvePassages(ctx: Ctx, chunks: RetrievedChunk[]): Promise<Passage[]> {
  const meta = await citationMeta(ctx, [...new Set(chunks.map((c) => c.versionId))]);
  const passages: Passage[] = [];
  for (const chunk of chunks) {
    const found = meta.get(chunk.versionId);
    if (found) passages.push({ chunk, meta: found });
  }
  return passages;
}

/**
 * Streams the text of one model. Deltas are held back while the text could still turn out to be NOT_FOUND,
 * so the sentinel never reaches the client.
 */
class Draft {
  text = "";
  private flushed = false;

  constructor(private readonly send: (text: string) => void) {}

  push(delta: string): void {
    this.text += delta;
    if (this.flushed) {
      this.send(delta);
      return;
    }
    if (mayBeNotFound(this.text)) return;
    this.flushed = true;
    this.send(this.text);
  }

  finish(): void {
    if (!this.flushed && this.text.length > 0 && !isNotFound(this.text)) this.send(this.text);
    this.flushed = true;
  }
}

/** Answers `input` for `ctx`, emitting events as it goes. Resolves with the id of the saved assistant message. */
export async function answerQuestion(
  ctx: Ctx,
  deps: AnswerDeps,
  input: AnswerInput,
  emit: Emit,
): Promise<{ messageId: string }> {
  const started = Date.now();
  const timing = { ...ANSWER_TIMING, ...deps.timing };
  const requestId = input.requestId ?? newId();
  const { question } = input;

  const prior = await messagesRepo.listRecentMessages(ctx, input.conversationId, HISTORY_MESSAGES);
  const saved = await conversations.createMessage(ctx, {
    conversation_id: input.conversationId,
    role: "user",
    content: question,
  });
  if (!saved) throw new Error("the question could not be saved");
  emit({ event: "status", data: { stage: "retrieving" } });

  // Follow-up rewrite (FR-40): only with earlier messages, and only for retrieval. The prompt keeps the question as asked.
  const history = prior
    .filter((m) => m.status !== "error" && m.status !== "redacted")
    .map((m) => ({ role: m.role, content: m.content }));
  let rewritten: string | null = null;
  if (history.length > 0) {
    try {
      const raw = await withTimeout(
        deps.providers.fallbackChat.complete({
          messages: buildRewriteMessages(history, question),
          maxTokens: 256,
          temperature: 0,
        }),
        timing.rewriteMs,
      );
      rewritten = cleanRewrite(raw, question);
    } catch {
      rewritten = null;
    }
  }
  const query = rewritten ?? question;

  const stats = { status: "error" as Status, model: null as string | null, topScore: null as number | null, refused: 0, attempt: 0, count: 0 };
  let savedId = "";

  const save = async (fields: {
    content: string;
    status: Status;
    citations: Citation[];
    model: string | null;
    topScore: number | null;
  }): Promise<void> => {
    const message = await conversations.createMessage(ctx, {
      conversation_id: input.conversationId,
      role: "assistant",
      content: fields.content,
      status: fields.status,
      citations_json: JSON.stringify(fields.citations),
      cited_document_ids: JSON.stringify([...new Set(fields.citations.map((c) => c.documentId))]),
      rewritten_query: rewritten ?? undefined,
      top_score: fields.topScore ?? undefined,
      model: fields.model ?? undefined,
      latency_ms: Date.now() - started,
    });
    if (!message) throw new Error("the answer could not be saved");
    savedId = message.id;
  };

  /** A refusal shows the closest passages and saves the refusal wording as the content. */
  const refuse = async (text: string, passages: Passage[], reason: "unverified" | undefined, model: string | null) => {
    const citations = passages.slice(0, CLOSEST_PASSAGES).map((p, i) => citationOf(p, i + 1));
    emit({ event: "citations", data: { citations } });
    emit({ event: "verdict", data: { status: "refused", content: text, ...(reason ? { reason } : {}) } });
    await save({ content: text, status: "refused", citations, model, topScore: stats.topScore });
    stats.status = "refused";
    stats.refused = 1;
    stats.model = model;
    stats.count = citations.length;
    emit({ event: "done", data: { messageId: savedId } });
  };

  try {
    // Evidence: retrieve, rerank, gate. Nothing below runs for a refusal.
    let reranking = false;
    const reranker: Reranker = {
      model: deps.providers.reranker.model,
      async rerank(q, passages) {
        if (!reranking) {
          reranking = true;
          emit({ event: "status", data: { stage: "reranking" } });
        }
        return deps.providers.reranker.rerank(q, passages);
      },
    };
    const evidence = await retrieveEvidence(
      ctx,
      { embedder: deps.providers.embedder, vectors: deps.vectors, reranker, thresholds: deps.thresholds },
      { question: query, documentIds: input.documentIds },
    );

    if (evidence.status === "empty_scope") {
      await refuse(GATE_TEXT, [], undefined, null);
      return { messageId: savedId };
    }
    stats.topScore = evidence.sources[0]?.rerankScore ?? null;
    if (evidence.decision === "refuse") {
      await refuse(GATE_TEXT, await resolvePassages(ctx, evidence.sources), undefined, null);
      return { messageId: savedId };
    }

    // The answer context: ranked sources, then their neighbours. Numbered 1..N, the numbers the model cites.
    const neighbours = (await expandNeighbours(ctx, evidence.sources)).map((n) => n.chunk);
    const passages = await resolvePassages(ctx, [...evidence.sources, ...neighbours]);
    const promptSources = passages.map((p, i) => promptSourceOf(p, i + 1));
    // The closest passages: the ranked sources among the passages, in their order.
    const sourceIds = new Set(evidence.sources.map((s) => s.id));
    const topPassages = passages.filter((p) => sourceIds.has(p.chunk.id));

    /** Streams one generation. Tokens are emitted as they arrive, outside the failure handling. */
    const generate = async (strict: boolean): Promise<{ text: string; model: string }> => {
      stats.attempt += 1;
      emit({ event: "status", data: { stage: "answering" } });
      const request: ChatRequest = {
        messages: buildAnswerMessages(question, promptSources, { strict }),
        maxTokens: 700,
        temperature: 0.1,
      };
      let model: ChatModel = deps.providers.chat;
      let iterator: AsyncIterator<string>;
      let first: IteratorResult<string>;
      try {
        iterator = model.stream(request)[Symbol.asyncIterator]();
        first = await firstDelta(iterator, timing.firstTokenMs);
      } catch {
        // Failed or stalled before the first token: one retry on the fallback model.
        model = deps.providers.fallbackChat;
        try {
          iterator = model.stream(request)[Symbol.asyncIterator]();
          first = await firstDelta(iterator, timing.firstTokenMs);
        } catch {
          throw new AnswerFailure();
        }
      }
      const draft = new Draft((text) => emit({ event: "token", data: { text } }));
      let next = first;
      while (!next.done) {
        draft.push(next.value);
        next = await pullOrFail(iterator);
      }
      draft.finish();
      return { text: draft.text, model: model.model };
    };

    let answer = await generate(false);
    if (isNotFound(answer.text)) {
      await refuse(GATE_TEXT, topPassages, undefined, answer.model);
      return { messageId: savedId };
    }
    let verdict = verifyAnswer(answer.text, promptSources.map((s) => ({ n: s.n, text: s.text })));
    if (verdict.verdict === "regenerate") {
      answer = await generate(true);
      if (isNotFound(answer.text)) {
        await refuse(GATE_TEXT, topPassages, undefined, answer.model);
        return { messageId: savedId };
      }
      verdict = verifyAnswer(answer.text, promptSources.map((s) => ({ n: s.n, text: s.text })));
      if (verdict.verdict === "regenerate") {
        await refuse(UNVERIFIED_TEXT, topPassages, "unverified", answer.model);
        return { messageId: savedId };
      }
    }

    // Keep only the markers the verifier accepted (sentences that passed); renumber them 1..k by first use.
    const { text: final, order } = renumberCitations(answer.text, new Set(verdict.kept));
    if (order.length === 0) {
      await refuse(UNVERIFIED_TEXT, topPassages, "unverified", answer.model);
      return { messageId: savedId };
    }
    const citations = order.map((orig, i) => {
      const passage = passages[orig - 1];
      if (!passage) throw new Error("a citation points at no source");
      return citationOf(passage, i + 1);
    });
    const renumbered = order.map((orig, i) => ({ n: i + 1, text: promptSources[orig - 1]?.text ?? "" }));
    const unsupported = verifyAnswer(final, renumbered).failed;
    const status: "answered" | "partial" = unsupported.length === 0 ? "answered" : "partial";

    emit({ event: "citations", data: { citations } });
    emit({
      event: "verdict",
      data: {
        status,
        ...(status === "partial" ? { unsupportedSentences: unsupported } : {}),
        ...(final !== answer.text ? { content: final } : {}),
        ...(evidence.decision === "low" ? { lowConfidence: true } : {}),
      },
    });
    await save({ content: final, status, citations, model: answer.model, topScore: stats.topScore });
    stats.status = status;
    stats.refused = 0;
    stats.model = answer.model;
    stats.count = citations.length;
    emit({ event: "done", data: { messageId: savedId } });
    return { messageId: savedId };
  } catch (err) {
    if (!(err instanceof AnswerFailure)) throw err;
    emit({
      event: "error",
      data: { error: { code: "LLM_FAILED", message: LLM_FAILED_TEXT, requestId } },
    });
    await save({ content: "", status: "error", citations: [], model: null, topScore: stats.topScore });
    stats.status = "error";
    return { messageId: savedId };
  } finally {
    log("chat.answer", {
      workspaceId: ctx.workspaceId,
      status: stats.status,
      model: stats.model,
      refused: stats.refused,
      topScore: stats.topScore,
      count: stats.count,
      attempt: stats.attempt,
      durationMs: Date.now() - started,
    });
  }
}

/** Pulls the next delta after the first token. A failure here is an answer failure: the caller ends with an error event. */
async function pullOrFail(iterator: AsyncIterator<string>): Promise<IteratorResult<string>> {
  try {
    return await iterator.next();
  } catch {
    throw new AnswerFailure();
  }
}
