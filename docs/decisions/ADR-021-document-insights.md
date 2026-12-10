# ADR-021: Document insights

**Status:** Proposed, 11 Dec 2026. T-13, FR-50, SRS 6.9.

## Decision

1. **Excerpts.** `selectInsightChunks` (`packages/rag/src/prompts/insights.ts`) sends at most 40 chunks within 12,000 tokens less 600 reserved. A chunk costs its stored token count plus its label, the label estimated at 4 characters per token. The first chunk, the first chunk of each heading and every table chunk come first. If those do not all fit, the largest even spread of them that fits is taken, first and last included. Other chunks follow in document order, so a short or heading-less document is sent whole.
2. **Sources by number.** The model names a source by its excerpt number. The page and chunk id come from D1, never from the model.
3. **Key facts.** A fact is kept only when every one of its sentences passes the number and quote check and the word-support check (`supportsFact`, `packages/rag/src/verify/verify.ts`) against the one excerpt it names. No model judges entailment.
4. **Summary and outline.** Not verified, because SRS 6.9 asks it of key facts only. The summary needs at least 3 sentences, and sentences after the fifth are cut. An outline page comes from the excerpt the model names.
5. **Questions.** The prompt asks for 10, and the code checks only the first 10 the model returns, deduplicated and at most 300 characters. Each is asked through retrieval scoped to the document, and kept when its top rerank score is at least `T_ANSWER`. At most 5 are kept; fewer is allowed.
6. **One try per run.** The model is called once. The provider already retries 429 and 5xx (`packages/providers/src/run.ts`). Invalid output or a failure sets `failed`. There is no fallback model and no regeneration. Any error while producing the content, a database read included, sets `failed`. Only errors outside that, while reading the document or writing the insight row, reach the workflow, which retries the step.
7. **Active version only.** Nothing is saved for a version that is not the document's active one. The check runs before the model call and again before saving a ready or a failed row. If the version stops being active during the call, its row is deleted.
8. **Re-run.** A re-run resets the row to `pending` with all four content columns null, so a pending row never shows old content.
9. **Repository.** The insight functions stay in `apps/api/src/db/repos/chunks.ts`. No new repository file.

## Consequences and limits

- Word support is the lexical check from ADR-020, with no entailment fallback. A correct paraphrase can be rejected.
- The summary and outline titles are not checked, so the UI must present them as an overview, not as cited facts.
- A failed run leaves no partial content; the version stays ready and chat keeps working.
