# ADR-005: No answer cache

**Status:** Accepted.
**Date:** 11 Dec 2026 (recorded after the fact from SRS 9.1 and the code)

## Context

A cache of answers, or of any other derived content (chunks, embeddings, rerank scores, summaries), is one more copy of a user's document content. The project requirements ask that a deleted document is really gone (SRS 1.2, C2 and C6), and that answers never come from an old version (C3). Every cached copy would need to be found and purged on each delete, on each version activation, and on each chat redaction. SRS 1.4 lists answer caching as a non-goal for that reason.

## Decision

The app keeps no cache of answers or other derived content. Each question runs the full pipeline (retrieval, gate, generation, verification) against the live index.

Checked in code: no application cache API is used in `apps/api`, `apps/web` or `packages`. Only some GET handlers set `Cache-Control: private, no-store`: the document list, document detail, chunk, and file download (`apps/api/src/routes/documents.ts`), the source list (`routes/sources.ts`), and the receipt (`routes/receipts.ts`). When an AI gateway id is set (`AI_GATEWAY_ID`, optional, not in `wrangler.jsonc`), model calls pass `skipCache: true` and `collectLog: false` (`packages/providers/src/run.ts`).

## Options turned down

- **Cache answers by question and scope.** Faster repeat questions, but every delete and version activation would have to purge those entries too. Turned down because it adds a second copy that can go stale (see ADR-019 for the delete path that must not miss any copy).
- **Use the AI gateway cache.** Turned down: the gateway would keep model inputs and outputs. The app turns that cache off instead.

## Consequences and trade-off

- A repeated question runs the pipeline again: embedding, rerank, and an answer-model call unless the gate refuses. The cost estimate in the README assumes this.
- Latency for a repeated question is the same as for a new one. Latency has not been measured on the deployed Worker.
- Deletion has fewer places to check: the chunk rows, the vectors, the R2 objects and the insights.

Related: ADR-019 (verified delete), ADR-006 (purge superseded versions), ADR-002 (D1 as the source of truth).
