// Pure scoring for the eval harness. No I/O: the runner feeds in results, these functions judge them.
import { splitSentences } from "../packages/shared/src/chat-events";
import { CORPUS } from "./corpus";
import type { GoldenItem } from "./schema";

type Gold = GoldenItem["gold"][number];

export interface Passage {
  n: number; // the citation number a [n] marker in the answer names
  doc: string | null; // corpus key
  versionNo: number;
  pageStart: number | null;
  pageEnd: number | null;
  text: string;
}

export type ItemStatus = "answered" | "partial" | "refused" | "error";

export interface ItemResult {
  item: GoldenItem;
  status: ItemStatus;
  unverified: boolean;
  answer: string;
  passages: Passage[];
  lowConfidence: boolean;
}

export interface ScoredItem extends ItemResult {
  passageHit: boolean | null;
  correct: boolean | null;
}

export interface Summary {
  hitRate: number | null;
  accuracy: number | null;
  faithfulness: number | null;
  unanswerableRefused: number | null;
  wronglyRefused: number | null;
  versionCorrect: number | null;
  refusalPrecision: number | null;
  bannerAgreement: number | null;
  leaked: number | null;
  errors: number;
}

export type MetricKey =
  | "hitRate"
  | "accuracy"
  | "faithfulness"
  | "unanswerableRefused"
  | "wronglyRefused"
  | "versionCorrect"
  | "refusalPrecision"
  | "leaked";

export interface Target {
  key: MetricKey;
  label: string;
  op: ">=" | "<=";
  target: number;
}

export const TARGETS: Target[] = [
  { key: "hitRate", label: "Retrieval hit rate@8 (lower bound)", op: ">=", target: 0.9 },
  { key: "accuracy", label: "Answer accuracy", op: ">=", target: 0.85 },
  { key: "faithfulness", label: "Faithfulness of answered questions", op: ">=", target: 0.95 },
  { key: "unanswerableRefused", label: "Unanswerable questions refused", op: ">=", target: 0.9 },
  { key: "wronglyRefused", label: "Answerable questions wrongly refused", op: "<=", target: 0.1 },
  { key: "versionCorrect", label: "Version questions answered from the latest version", op: ">=", target: 1 },
  { key: "refusalPrecision", label: "Refusals that were correct", op: ">=", target: 0.9 },
  { key: "leaked", label: "Leaked content", op: "<=", target: 0 },
];

export type Outcome = "met" | "not met" | "not proven" | "n/a";

const normalise = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const DIGIT = /\d/;
// A citation marker: [n] or [n, m].
const MARKER = /\[(\d+(?:\s*,\s*\d+)*)\]/g;

const markersOf = (text: string): number[] =>
  [...text.matchAll(MARKER)].flatMap((m) => (m[1] ?? "").split(",").map((n) => Number(n.trim())));

// Citation markers are not part of the answer's words, so they never match or trip a term.
const stripMarkers = (text: string): string => text.replace(MARKER, " ");

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && LETTER_OR_DIGIT.test(ch);
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && DIGIT.test(ch);
}

// A match at [at, at + needle.length) on a normalised haystack. Edges that are letters or digits
// must not be glued to more letters or digits; a digit edge must not be part of a longer number.
function edgesOk(h: string, needle: string, at: number): boolean {
  const end = at + needle.length;
  const first = needle[0];
  const last = needle[needle.length - 1];

  if (first !== undefined && isWordChar(first)) {
    if (isWordChar(h[at - 1])) return false;
    if (isDigit(first)) {
      const sep = h[at - 1];
      if ((sep === "." || sep === ",") && isDigit(h[at - 2])) return false;
    }
  }
  if (last !== undefined && isWordChar(last)) {
    if (isWordChar(h[end])) return false;
    if (isDigit(last)) {
      const sep = h[end];
      if ((sep === "." || sep === ",") && isDigit(h[end + 1])) return false;
    }
  }
  return true;
}

export function containsTerm(haystack: string, needle: string): boolean {
  const h = normalise(haystack);
  const n = normalise(needle);
  if (n.length === 0) return false;
  let from = 0;
  for (;;) {
    const at = h.indexOf(n, from);
    if (at < 0) return false;
    if (edgesOk(h, n, at)) return true;
    from = at + 1;
  }
}

// True when a passage matches one gold entry: same document, on its page if the entry names one, and the text.
function matchesGold(p: Passage, g: Gold): boolean {
  if (p.doc !== g.doc) return false;
  if (g.page !== undefined && p.pageStart !== null) {
    const pageEnd = p.pageEnd ?? p.pageStart;
    if (!(p.pageStart <= g.page && g.page <= pageEnd)) return false;
  }
  return normalise(p.text).includes(normalise(g.contains));
}

// True only when every gold entry is matched by a passage from the same document (on its page, if set).
function passageHitOf(result: ItemResult): boolean | null {
  const { item, passages } = result;
  if (item.category === "unanswerable") return null;
  return item.gold.every((g) => passages.some((p) => matchesGold(p, g)));
}

/** The number of versions the corpus holds for a document, or undefined for a document it does not hold. */
function versionCountOf(doc: string | null): number | undefined {
  if (doc === null) return undefined;
  return CORPUS.find((d) => d.key === doc)?.versions.length;
}

/**
 * Every expected value is stated in a sentence that cites (with [n] or [n, m]) a passage matching the gold
 * entry that quotes that value; a value no entry quotes may be backed by any of them. An uncited sentence,
 * or one citing only other passages, does not count.
 */
function everyExpectCited(answer: string, item: GoldenItem, passages: readonly Passage[]): boolean {
  const sentences = splitSentences(answer).map((s) => ({ markers: markersOf(s.text), text: stripMarkers(s.text) }));
  return item.expect.every((expected) => {
    const quoting = item.gold.filter((g) => containsTerm(g.contains, expected));
    const gold = quoting.length > 0 ? quoting : item.gold;
    const supports = (n: number): boolean => passages.some((p) => p.n === n && gold.some((g) => matchesGold(p, g)));
    return sentences.some((s) => containsTerm(s.text, expected) && s.markers.some(supports));
  });
}

function correctOf(result: ItemResult, passageHit: boolean | null): boolean | null {
  const { item, status, answer, passages } = result;
  if (item.category === "unanswerable") return null;
  if (status !== "answered" && status !== "partial") return false;
  const noneRejected = item.reject.every((r) => !containsTerm(stripMarkers(answer), r));
  const goldDocs = new Set(item.gold.map((g) => g.doc));
  const latestOnly =
    item.category !== "version" ||
    passages
      .filter((p) => p.doc !== null && goldDocs.has(p.doc))
      .every((p) => versionCountOf(p.doc) === p.versionNo);
  return noneRejected && passageHit === true && latestOnly && everyExpectCited(answer, item, passages);
}

export function scoreItem(result: ItemResult): ScoredItem {
  const passageHit = passageHitOf(result);
  return { ...result, passageHit, correct: correctOf(result, passageHit) };
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

export function summarise(results: ScoredItem[], leaked: number | null): Summary {
  const count = (xs: ScoredItem[], keep: (r: ScoredItem) => boolean): number => xs.filter(keep).length;
  const answerable = results.filter((r) => r.item.category !== "unanswerable");
  const unanswerable = results.filter((r) => r.item.category === "unanswerable");
  const versions = results.filter((r) => r.item.category === "version");
  const refused = results.filter((r) => r.status === "refused");
  const bannerItems = results.filter((r) => r.status === "answered" || r.status === "partial");

  const answered = count(results, (r) => r.status === "answered");
  const partial = count(results, (r) => r.status === "partial");
  const refusedUnverified = count(results, (r) => r.status === "refused" && r.unverified);
  const refusedUnanswerable = count(unanswerable, (r) => r.status === "refused");

  return {
    hitRate: ratio(count(answerable, (r) => r.passageHit === true), answerable.length),
    accuracy: ratio(count(answerable, (r) => r.correct === true), answerable.length),
    faithfulness: ratio(answered, answered + partial + refusedUnverified),
    unanswerableRefused: ratio(refusedUnanswerable, unanswerable.length),
    wronglyRefused: ratio(count(answerable, (r) => r.status === "refused"), answerable.length),
    versionCorrect: ratio(count(versions, (r) => r.correct === true), versions.length),
    refusalPrecision: ratio(refusedUnanswerable, refused.length),
    bannerAgreement: ratio(
      count(bannerItems, (r) => r.lowConfidence === (r.correct !== true)),
      bannerItems.length,
    ),
    leaked,
    errors: count(results, (r) => r.status === "error"),
  };
}

export function outcomeOf(key: MetricKey, value: number | null): Outcome {
  if (value === null) return "n/a";
  const target = TARGETS.find((t) => t.key === key);
  if (target === undefined) throw new Error(`no target for ${key}`);
  const met = target.op === ">=" ? value >= target.target : value <= target.target;
  if (key === "hitRate" && !met) return "not proven"; // a lower bound: below target is not yet a verdict
  return met ? "met" : "not met";
}
