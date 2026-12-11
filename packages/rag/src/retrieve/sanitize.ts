import { RETRIEVAL_LIMITS } from "./limits";

const WHITESPACE = /\s+/u;
const TERM_RUN = /[\p{L}\p{N}]+/gu;

/**
 * Turns free user text into a safe FTS5 MATCH expression. Every term becomes a
 * double-quoted phrase of letter/number runs, so FTS5 operators and syntax
 * characters can never reach the query parser. Returns null when no term is left.
 */
export function sanitizeFtsQuery(input: string): string | null {
  const phrases: string[] = [];
  const seen = new Set<string>();

  for (const token of input.normalize("NFKC").toLowerCase().split(WHITESPACE)) {
    const runs = token.match(TERM_RUN);
    if (!runs) continue;
    const phrase = `"${runs.join(" ")}"`;
    if (seen.has(phrase)) continue;
    seen.add(phrase);
    phrases.push(phrase);
    if (phrases.length >= RETRIEVAL_LIMITS.maxQueryTerms) break;
  }

  return phrases.length === 0 ? null : phrases.join(" OR ");
}
