# ADR-018: Evidence gate

**Status:** Proposed, 11 Dec 2026. T-15, FR-39.

## Decision

1. **Rerank, then gate, before the LLM.** `retrieveEvidence` reranks the fused candidates (at most 24), keeps the ones whose rerank score is at or above `RERANK_MIN` (at most 8, best first), and returns `refuse`, `answer` or `low`. No LLM is called in this step. Thresholds come from `T_REFUSE`, `T_ANSWER` and `RERANK_MIN`. A missing, blank, non-finite or out-of-range value is a startup error, because a NaN threshold would silently stop refusals.
2. **Decision order.** No sources -> `refuse`. Top below `T_REFUSE` with no rare-term hit -> `refuse`. Top at or above `T_ANSWER` -> `answer`. Top at or above `T_REFUSE` with at least two sources at or above `T_REFUSE` -> `answer`. Otherwise `low`.
3. **Rare terms.** A token of the question is rare when it contains a number, or has two or more letters and no lowercase letter (codes, acronyms), or it starts with a capital, is not the first word of a sentence and is not the pronoun I. A trailing possessive `'s` is removed first.
4. **Keyword escape.** Only when there are sources and the top score is below `T_REFUSE` does a second full-text query run. It requires all rare terms (each through `sanitizeFtsQuery`, joined with AND). It uses the same workspace, active-version and scope filters as the normal full-text search, so it cannot see a superseded version, a deleted document or another workspace.
5. **No rare terms, no escape.** A question without rare terms gets no keyword escape. Otherwise any common-word hit would make every refusal impossible.
6. **Nothing at or above `RERANK_MIN` means `refuse`,** even with a rare-term hit, because there is nothing to answer from.
7. **No neighbour expansion here.** Sources are returned as ranked. The answer step expands neighbours within its own budget.

## Consequences and limits

- A proper noun that starts a sentence, or is typed in lowercase, is not a rare term, so the escape misses it. A single capital letter in mid-sentence (for example a stray "A") is rare under rule 3, and the escape then requires it.
- The escape requires every rare term. A question that names one term the documents do not contain is refused, even when the rest of the evidence is strong.
- Not verified: whether the live reranker returns scores in 0..1. The thresholds assume that range. This ADR does not tune the threshold values.
- Tests use fake rerankers. The gate's behaviour on the live model is unproven until the eval runs.
