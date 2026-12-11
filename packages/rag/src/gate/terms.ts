// Rare terms (numbers, codes, acronyms, proper nouns) in a question. Each one must appear in the evidence before a
// weak top score may be answered (the keyword escape of the evidence gate, FR-39).

import { RETRIEVAL_LIMITS } from "../retrieve/limits";
import { sanitizeFtsQuery } from "../retrieve/sanitize";

const WHITESPACE = /\s+/u;
const EDGE_NON_WORD = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const POSSESSIVE = /['’]s$/iu;
const WORD_CHAR = /[\p{L}\p{N}]/u;
const LETTER = /\p{L}/gu;
const UPPER = /\p{Lu}/u;
const LOWERCASE = /\p{Ll}/u;
const NUMBER = /\p{N}/u;
const STARTS_UPPER = /^\p{Lu}/u;
const SENTENCE_END = /[.!?]$/u;
const PRONOUN_I = /^I(?:['’]\p{L}+)?$/u;
const CONTRACTION_END = /n['’]t$|['’](?:re|ve|ll|d|m)$/iu;
const MIN_CAPS_LETTERS = 2;

/** Words that may open a sentence without being a proper noun: question words, auxiliaries, pronouns, prepositions, request words. */
const COMMON_OPENERS = new Set(
  (
    "what who whom whose which when where why how " +
    "is are am was were be do does did has have had can could will would shall should may might must " +
    "a an the this that these those any all each every some no my our your his her their its we you he she it they there here " +
    "in on at for from of to with without by about after before during under over between if and or but so " +
    "please tell show list give find explain summarise summarize compare describe name define check confirm count calculate " +
    "according also then now just hi hello thanks yes ok"
  ).split(" "),
);

/** The word with edge punctuation and a possessive 's removed, or null when nothing is left to match. */
function stripWord(raw: string): string | null {
  const word = raw.replace(EDGE_NON_WORD, "").replace(POSSESSIVE, "");
  return WORD_CHAR.test(word) ? word : null;
}

/**
 * Rare unless it is the pronoun I, or it opens a sentence with a common opener or a contraction.
 * Rule: a number; or two or more letters with an uppercase letter and no lowercase (caseless scripts have neither);
 * or a capital that is not the pronoun I and not a common sentence opener (a mid-sentence capital is always rare).
 */
function isRare(word: string, atSentenceStart: boolean): boolean {
  if (NUMBER.test(word)) return true;
  const letters = word.match(LETTER)?.length ?? 0;
  if (letters >= MIN_CAPS_LETTERS && UPPER.test(word) && !LOWERCASE.test(word)) return true;
  if (!STARTS_UPPER.test(word) || PRONOUN_I.test(word)) return false;
  if (!atSentenceStart) return true;
  return !(COMMON_OPENERS.has(word.toLowerCase()) || CONTRACTION_END.test(word));
}

/**
 * The question's rare terms, in order, first spelling kept, deduplicated case-insensitively. See isRare for the rule.
 */
export function rareTerms(question: string): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  let sentenceStart = true;

  for (const raw of question.normalize("NFKC").split(WHITESPACE)) {
    const word = stripWord(raw);
    if (word === null) {
      if (SENTENCE_END.test(raw)) sentenceStart = true;
      continue;
    }
    const atSentenceStart = sentenceStart;
    sentenceStart = SENTENCE_END.test(raw);
    if (!isRare(word, atSentenceStart)) continue;

    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(word);
  }
  return terms;
}

/**
 * An FTS5 expression that requires every rare term, or null when there are none or more than maxQueryTerms.
 * Each term goes through sanitizeFtsQuery, so no FTS syntax reaches the query parser.
 */
export function rareTermsMatch(question: string): string | null {
  const terms = rareTerms(question);
  if (terms.length === 0 || terms.length > RETRIEVAL_LIMITS.maxQueryTerms) return null;
  const phrases = terms.map((term) => sanitizeFtsQuery(term)).filter((p): p is string => p !== null);
  return phrases.length === 0 ? null : phrases.join(" AND ");
}
