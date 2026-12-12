# ADR-020: Answer stream and citation verifier

**Status:** Proposed, 11 Dec 2026. T-16, FR-32 to FR-42, SRS 6.6 and 6.8.

## Decision

1. **One pipeline per question.** `answerQuestion` (`apps/api/src/services/answer.ts`) does the following in order:
   - saves the user message
   - rewrites a follow-up
   - runs the evidence gate (ADR-018)
   - generates, then verifies
   - saves the assistant message.

   `POST /api/chat/:conversationId/messages` (`routes/chat.ts`) handles session, rate limit, body, conversation and scope as plain JSON errors before the first SSE byte. Every event is checked against `packages/shared/src/chat-events.ts` before it is written. When the client disconnects, the pipeline keeps running, so the answer is still saved.
2. **Status stages.** `retrieving` comes first. `reranking` is emitted when the reranker is first called, through a wrapper, so `retrieval.ts` stays unchanged. `answering` is emitted before each generation. A repeated `answering` tells the client to clear its draft.
3. **Follow-up rewrite.** It runs only when the conversation already has messages, on `LLM_FALLBACK_MODEL` (gemma-4) as SRS 6.6 says. The input is the last 8 messages (4 turns), with a 5 s limit. The budget is 256 tokens, not 64: gemma-4 thinks by default and `ChatRequest` cannot turn that off, so 64 tokens can return no text. An empty reply, an error or a timeout uses the question as asked. The rewrite is used only for retrieval and is stored in `rewritten_query`; it is never logged.
4. **Generation.** `LLM_MODEL` streams with temperature 0.1 and a 700-token cap (reasoning effort `low` is set by the provider). An error before the first token, or no first token within 20 s, retries once on `LLM_FALLBACK_MODEL`. An error after the first token ends with an `error` event and an `error` message. Streamed text is held back while it could still be `NOT_FOUND`, so the sentinel never reaches the client.
5. **Verifier** (`packages/rag/src/verify/`, pure). Sentences come from `splitSentences`, the same split the UI indexes. A sentence is non-factual when it is a heading, a table header row, a "not covered" statement, or has no content words and no numbers. Every factual sentence needs a valid marker. Its numbers (thousands separators, Unicode minus, currency, percent, dates normalised) and double-quoted spans must appear in a cited source. At least 40 % of its content-word stems must appear in its cited sources.
6. **Verdict.** All factual sentences pass → `answered`. Some fail → `partial`. Any of these → one regeneration with a stricter system prompt:
   - more than 50 % fail;
   - any number mismatch;
   - no factual sentence at all.

   If the regeneration fails again, the answer becomes the refusal "I found related passages but couldn't verify an answer." (`reason: "unverified"`). SRS 6.8 asks to regenerate only for "a numeric mismatch in a sentence that answers the question". The verifier cannot tell which sentence answers the question, so any number mismatch triggers it.
7. **Citations.** Only markers of sentences that passed are kept. All others are removed from the final text, and the kept ones are renumbered by first use. That way every marker in the answer matches a delivered citation. When the text changed, the final text goes out in `verdict.content`. If no citation survives, the answer is refused (FR-42). Snippets are cut to 300 code points.
8. **Refusals.** A gate refusal, or an empty scope, does not call the answer model (a gate refusal has already embedded and reranked). A refusal shows up to 3 closest passages as citations and saves the refusal wording as the message content. `cited_document_ids` lists the documents of every delivered citation, passages included, so redaction on delete covers them.
9. **Rate limit.** `RL_CHAT` is keyed by user and lives in `routes/chat.ts`, next to the route it guards.
10. **Local fakes.** `LocalSourceChatModel` answers with the first prose sentence of source [1] plus `[1]`, so `wrangler dev --local` shows a cited answer without Workers AI.

## Consequences and limits

- The lexical check has no LLM entailment fallback yet (T-47). A correct paraphrase can therefore be marked unsupported.
- Month names are not matched to numeric dates ("1 March 2026" does not match `2026-03-01`).
- A stored message keeps no unsupported-sentence indexes and no low-confidence flag: `MessageSchema` and the table have no field for them. After a reload, a partial answer shows its status without the per-sentence marks.
- The stalled first stream is abandoned, not cancelled: `ChatModel` has no cancel.
- NFR-20 timings (first token at most 3.5 s, full answer at most 12 s) need the deployed Worker and Workers AI, and were not measured.
