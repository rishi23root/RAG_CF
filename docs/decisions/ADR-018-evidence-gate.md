# ADR-018: Evidence gate

**Status:** Proposed, 11 Dec 2026. T-15, FR-39.

## Decision

1. **Rerank, then gate, before the LLM.** `retrieveEvidence` reranks the fused candidates (at most 24), keeps the ones whose rerank score is at or above `RERANK_MIN` (at most 8, best first), and returns `refuse`, `answer` or `low`. No LLM is called in this step. Thresholds come from `T_REFUSE`, `T_ANSWER` and `RERANK_MIN`. `parseGateThresholds` throws on a missing, blank, non-finite or out-of-range value, because a NaN threshold would silently stop refusals.
2. **Decision order.** No sources -> `refuse`. Top below `T_REFUSE` with no rare-term hit -> `refuse`. Top at or above `T_ANSWER` -> `answer`. Top at or above `T_REFUSE` with at least two sources at or above `T_REFUSE` -> `answer`. Otherwise `low`.
3. **Rare terms.** A trailing possessive `'s` is removed first. A token of the question is rare when:
   - it contains a number; or
   - it has two or more letters, at least one uppercase letter and no lowercase letter (codes, acronyms; caseless scripts such as Arabic or Hebrew never match); or
   - it starts with a capital and is not the pronoun I, and either it is not at the start of a sentence, or it is at the start of a sentence and is not a common opener (the list in `terms.ts`: question words, auxiliaries, determiners and pronouns, prepositions and conjunctions, request words) and does not end in a contraction (`n't`, `'re`, `'ve`, `'ll`, `'d`, `'m`, straight or curly apostrophe).
4. **Keyword escape.** Only when there are sources and the top score is below `T_REFUSE` does a second full-text query run. It requires all rare terms (each through `sanitizeFtsQuery`, joined with AND). It uses the same workspace, active-version and scope filters as the normal full-text search, so it cannot see a superseded version, a deleted document or another workspace.
5. **No rare terms, no escape.** A question without rare terms gets no keyword escape. Otherwise any common-word hit would make every refusal impossible.
6. **Nothing at or above `RERANK_MIN` means `refuse`,** even with a rare-term hit, because there is nothing to answer from.
7. **No neighbour expansion here.** Sources are returned as ranked. The answer step expands neighbours within its own budget.

## Consequences and limits

- A proper noun typed in lowercase is still missed.
- An ordinary word that opens a sentence and is not in the common-opener list (for example "Revenue") is treated as a proper noun. The escape then requires it, or, if it is the only rare term, the escape reduces to a single-word match.
- A single capital letter in mid-sentence (for example a stray "A") is rare under rule 3, and the escape then requires it.
- Rule 6 departs from the ticket's second acceptance check, and rule 5 departs from a literal reading of SRS 6.7. Both await the owner's decision.
- The order of the three thresholds is not validated: `T_REFUSE` above `T_ANSWER` is accepted. Calibration (T-27) sets the three together.
- When the top score is below `T_REFUSE`, all rare terms must be in one chunk. One term that is in no chunk (a typo, or `4200` for `4,200`) removes the escape, and the question is refused. A strong top score is never refused for this reason, because the escape is not consulted at or above `T_REFUSE`.
- The chunk that holds the rare terms need not be among the returned sources, so a `low` answer may not see it. SRS 6.7 asks only for a keyword hit.
- Not verified: whether the live reranker returns scores in 0..1. The thresholds assume that range. This ADR does not tune the threshold values.
- Tests use fake rerankers. The gate's behaviour on the live model is unproven until the eval runs.
