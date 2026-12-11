# ADR-004: Refuse first, using an evidence gate before the answer model is called

**Status:** Accepted.
**Date:** 11 Dec 2026 (recorded after the fact from SRS 9.1 and the code)

## Context

The project requirements say a wrong answer is worse than no answer, and that every answer must show where it came from (C1). A model asked a question with no support in the documents will still write something plausible. Checking that after generation is not enough on its own: the model has already produced the wrong text, and it costs a model call either way.

## Decision

Retrieval ends with a deterministic gate, before the answer model is called. The question is embedded and its candidates are reranked before the gate runs; those are the embedding and rerank models, not the answer model. `retrieveEvidence` is in `apps/api/src/services/retrieval.ts`; `decideEvidence` is in `packages/rag/src/gate/gate.ts`.

1. The fused candidates (at most 24) are reranked with `RERANK_MODEL`. Sources with a rerank score at or above `RERANK_MIN` are kept, at most 8, best first.
2. The decision is made in this order:
   - no sources: `refuse`;
   - top score below `T_REFUSE` and no rare-term hit: `refuse`;
   - top score at or above `T_ANSWER`: `answer`;
   - top score at or above `T_REFUSE` with at least two sources at or above `T_REFUSE`: `answer`;
   - otherwise: `low` (the answer is given with a low-confidence banner).
3. A `refuse` decision does not call the answer model. The question was still embedded and reranked to reach the gate, and a follow-up question may first be rewritten on `LLM_FALLBACK_MODEL`. The reply is the refusal text, and up to 3 closest passages are shown as citations (`apps/api/src/services/answer.ts`).
4. The thresholds come from env vars (`T_REFUSE` 0.20, `T_ANSWER` 0.45, `RERANK_MIN` 0.10 in `wrangler.jsonc`). A missing or out-of-range value stops the request, so a NaN cannot switch refusals off.
5. The gate is followed by a citation verifier after generation (ADR-020). The verifier can also turn an answer into a refusal.

Rare terms get a keyword escape through full-text search when the top score is below `T_REFUSE` (ADR-018, rules 3 to 5). In `packages/rag/src/gate/terms.ts` (`isRare`), a word is rare when it contains a number; when it is a code (at least two letters, at least one capital, no lowercase letter); or when it starts with a capital and is not the pronoun I. A capitalised word at the start of a sentence is rare only if it is not a common opener (`COMMON_OPENERS`) and not a contraction. So a capitalised word that is not at a sentence start counts as rare, including ordinary nouns.

## Options turned down

- **Let the model decide when to refuse.** The model's own refusal is not reliable, and each question would still cost a model call. Turned down.
- **Refuse only after the verifier fails.** The verifier runs after generation, so a refusal from it would cost a model call first. The gate is kept as the first check and the verifier as the second.
- **Always answer with a banner.** Gives the user an answer with no evidence. Turned down (the `low` tier is the only case where a weak answer is shown).

## Consequences and trade-off

- The thresholds are not calibrated on real models. The eval run used fake models, and its threshold sweep was not eligible: unanswerable questions refused were 0.0% and no setting reached the 90% target. The defaults are unchanged. See `eval/report.md`. Calibration is the main open risk (README, risks).
- Gate decisions depend on the rerank score range (0 to 1), which is assumed and not yet verified on the live model (ADR-018).
- A question whose rare term appears in no chunk gets no keyword escape. It is refused only when its top score is below `T_REFUSE`. The escape is not consulted at or above `T_REFUSE`, so a strong top score is not refused for this reason.

Related: ADR-018 (evidence gate rules), ADR-020 (answer stream and verifier), ADR-025 (golden-set evaluation).
