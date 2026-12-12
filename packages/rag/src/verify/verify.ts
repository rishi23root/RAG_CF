import { splitSentences } from "@docchat/shared";
import {
  contentStemList,
  contentStems,
  contentWords,
  extractNumbers,
  normaliseForQuote,
  numberKeys,
  quotedSpans,
} from "./text";

export type SentenceProblem = "uncited" | "bad_citation" | "number" | "quote" | "lexical";

export interface VerifySource {
  n: number;
  text: string;
}

export interface SentenceCheck {
  index: number;
  text: string;
  cited: number[];
  factual: boolean;
  problems: SentenceProblem[];
}

export interface VerifyResult {
  /** One per splitSentences(answer) entry, same order. */
  sentences: SentenceCheck[];
  /**
   * Indexes of sentences with at least one problem: every factual sentence that fails, and every
   * non-factual sentence whose number or quote does not match its sources.
   */
  failed: number[];
  /** True when any sentence (factual or not) has a "number" problem. */
  numberMismatch: boolean;
  verdict: "answered" | "partial" | "regenerate";
  /**
   * Distinct source ids (ids present in `sources`) cited by factual sentences with no problems,
   * in order of first appearance. A failed sentence's ids are left out unless a passing sentence
   * also cites them. This is the list of citations that survive verification.
   */
  kept: number[];
}

const MARKER_SOURCE = String.raw`\[\d+(?:[ \t]*,[ \t]*\d+)*\]`;
const MARKER = new RegExp(MARKER_SOURCE, "g");
const MARKER_ID = /\[(\d+(?:[ \t]*,[ \t]*\d+)*)\]/g;
const NOT_COVERED =
  /\b(?:not covered|(?:do|does)\s+not\s+(?:mention|say|state|cover|contain|include)|(?:don|doesn)['’]t\s+(?:mention|say|state|cover|contain|include)|no information|not (?:stated|specified|mentioned)|the sources do not)\b/i;
const SEPARATOR_ROW = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const MIN_LEXICAL_SHARE = 0.4;
const MAX_FAILED_SHARE = 0.5;

/** Distinct marker ids in order of first appearance, including ids no source has. */
function citedIds(text: string): number[] {
  const ids: number[] = [];
  for (const match of text.matchAll(MARKER_ID)) {
    for (const part of (match[1] ?? "").split(",")) {
      const id = Number(part.trim());
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

function withoutMarkers(text: string): string {
  return text.replace(MARKER, " ");
}

interface LineInfo {
  text: string;
  next: string | undefined;
}

/** The line holding `offset`, and the first non-blank line after it. */
function lineAt(answer: string, offset: number): LineInfo {
  const start = answer.lastIndexOf("\n", offset - 1) + 1;
  const end = answer.indexOf("\n", offset);
  const text = answer.slice(start, end === -1 ? answer.length : end);
  const rest = end === -1 ? "" : answer.slice(end + 1);
  const next = rest.split("\n").find((line) => line.trim().length > 0);
  return { text, next };
}

function isNonFactual(sentence: string, line: LineInfo): boolean {
  if (/^\s*#/.test(line.text)) return true;
  if (line.text.trim().startsWith("|") && line.next !== undefined && SEPARATOR_ROW.test(line.next)) return true;
  if (NOT_COVERED.test(sentence)) return true;
  const plain = withoutMarkers(sentence);
  return contentWords(plain).length === 0 && extractNumbers(plain).length === 0;
}

/** Number and quote problems of `plain` against `pool`: every number and quoted span must be in some source of the pool. */
function groundingProblems(plain: string, pool: VerifySource[]): SentenceProblem[] {
  const problems: SentenceProblem[] = [];
  const keySets = pool.map((source) => numberKeys(source.text));
  const numbersOk = extractNumbers(plain).every((token) =>
    keySets.some((keys) => (token.percent ? keys.has(`${token.key}%`) : keys.has(token.key))),
  );
  if (!numbersOk) problems.push("number");

  const normalisedSources = pool.map((source) => normaliseForQuote(source.text));
  const quotesOk = quotedSpans(plain).every((span) => normalisedSources.some((text) => text.includes(span)));
  if (!quotesOk) problems.push("quote");
  return problems;
}

/** Share of content-word occurrences (not distinct words) that the cited sources support. */
function lexicallyUnsupported(plain: string, valid: VerifySource[]): boolean {
  const tokens = contentStemList(plain);
  if (tokens.length === 0) return false;
  const supported = new Set<string>();
  for (const source of valid) for (const s of contentStems(source.text)) supported.add(s);
  const matched = tokens.filter((token) => supported.has(token)).length;
  return matched / tokens.length < MIN_LEXICAL_SHARE;
}

function sentenceProblems(
  text: string,
  cited: number[],
  sourceById: Map<number, VerifySource>,
  sources: VerifySource[],
  factual: boolean,
): SentenceProblem[] {
  const valid: VerifySource[] = [];
  for (const id of cited) {
    const source = sourceById.get(id);
    if (source) valid.push(source);
  }
  const plain = withoutMarkers(text);

  // Non-factual sentences need no marker and get no lexical check. Their numbers and quotes are
  // checked against the cited sources, or against every source when they cite none.
  if (!factual) return groundingProblems(plain, valid.length > 0 ? valid : sources);

  const problems: SentenceProblem[] = [];
  if (valid.length < cited.length) problems.push("bad_citation");
  if (valid.length === 0) {
    problems.push("uncited");
    return problems;
  }
  problems.push(...groundingProblems(plain, valid));
  if (lexicallyUnsupported(plain, valid)) problems.push("lexical");
  return problems;
}

export function verifyAnswer(answer: string, sources: VerifySource[]): VerifyResult {
  const sourceById = new Map(sources.map((source) => [source.n, source]));
  const sentences: SentenceCheck[] = splitSentences(answer).map((sentence, index) => {
    const cited = citedIds(sentence.text);
    const factual = !isNonFactual(sentence.text, lineAt(answer, sentence.start));
    const problems = sentenceProblems(sentence.text, cited, sourceById, sources, factual);
    return { index, text: sentence.text, cited, factual, problems };
  });

  const factual = sentences.filter((s) => s.factual);
  const failed = sentences.filter((s) => s.problems.length > 0).map((s) => s.index);
  const failedNonFactual = sentences.filter((s) => !s.factual && s.problems.length > 0).length;
  const numberMismatch = sentences.some((s) => s.problems.includes("number"));

  const kept: number[] = [];
  for (const s of sentences) {
    if (!s.factual || s.problems.length > 0) continue;
    for (const id of s.cited) {
      if (sourceById.has(id) && !kept.includes(id)) kept.push(id);
    }
  }

  // The share counts the factual sentences and any non-factual sentence that failed.
  const share = failed.length / (factual.length + failedNonFactual);
  let verdict: VerifyResult["verdict"];
  if (factual.length === 0 || numberMismatch || share > MAX_FAILED_SHARE) {
    verdict = "regenerate";
  } else if (failed.length === 0) {
    verdict = "answered";
  } else {
    verdict = "partial";
  }
  return { sentences, failed, numberMismatch, verdict, kept };
}

/**
 * True when `fact` is one or more sentences that the single source supports: every sentence has its
 * numbers and quotes in the source and enough of its content words there. Used to vet document insights.
 */
export function supportsFact(fact: string, sourceText: string): boolean {
  const sentences = splitSentences(fact);
  if (sentences.length === 0) return false;
  const source: VerifySource = { n: 1, text: sourceText };
  return sentences.every((sentence) => {
    const plain = withoutMarkers(sentence.text);
    return groundingProblems(plain, [source]).length === 0 && !lexicallyUnsupported(plain, [source]);
  });
}

// A run of adjacent markers such as [2][2] or [1, 4]; `[ \t]*` spacing is kept inside the run.
const RUN_WITH_SPACE = new RegExp(`([ \\t]*)(${MARKER_SOURCE}(?:[ \\t]*${MARKER_SOURCE})*)([ \\t]*)`, "g");

/**
 * Drops markers whose n is not in `keep`, renumbers the rest 1..k by first use,
 * merges duplicates in a run, and returns `order[i]`, the original n of new number i+1.
 */
export function renumberCitations(answer: string, keep: Set<number>): { text: string; order: number[] } {
  const newNumber = new Map<number, number>();
  const order: number[] = [];

  const text = answer.replace(RUN_WITH_SPACE, (_match, space: string, run: string, trailing: string, offset: number) => {
    const runIds: number[] = [];
    for (const id of citedIds(run)) {
      if (keep.has(id) && !runIds.includes(id)) runIds.push(id);
    }
    if (runIds.length > 0) {
      const markers = runIds.map((id) => {
        let mapped = newNumber.get(id);
        if (mapped === undefined) {
          mapped = newNumber.size + 1;
          newNumber.set(id, mapped);
          order.push(id);
        }
        return `[${mapped}]`;
      });
      return space + markers.join("") + trailing;
    }
    // Dropped run: keep the indentation of a line that starts with it, otherwise the space before it.
    const lineStart = answer.lastIndexOf("\n", offset - 1) + 1;
    const startsLine = /^[ \t]*$/.test(answer.slice(lineStart, offset));
    return startsLine ? space : trailing;
  });
  return { text, order };
}
