# ADR-019: Verified document delete

**Status:** Accepted, 11 Dec 2026. T-21. SRS 7.6, FR-72, FR-77.

## Context

Deleting a document must leave nothing behind: R2 objects, vectors, chunk rows and FTS rows, insights, versions, and the chat answers that cited it (CLAUDE.md, rule 7). Vectorize deletes are asynchronous, so a delete can be accepted and still not applied. A receipt must therefore say "verified" only once the removal has been checked.

## Decision

1. **The receipt and the `deleting` mark are one D1 batch.** Its instance id is the receipt id, so a repeat DELETE finds the same receipt and starts nothing new.
2. **Vector ids are rebuilt, not stored.** They are `{versionId}-{ordinal}`, with the count taken from `chunk_count` and the highest chunk ordinal. Version and document rows are removed only after verification, so a restarted run can always rebuild the id list.
3. **Counts are written once.** The first run's counts are kept on restart, so a retried run reports what it removed the first time.
4. **Verification.** Vector ids are checked with `getByIds` in groups of 20; any survivor is deleted again and the check fails. Then D1 must hold no chunk or insight rows for the document, and R2 must list no object under its prefix. The check is polled on the visibility schedule (10 minutes in all). When it runs out, the receipt is `failed` and the document stays `deleting`, to be retried by the cron sweeper. Only the `finish` step writes `verified`.
5. **Titles (FR-72).** A conversation's title returns to "Untitled" only when it is still the title generated from its first question. A title the user set stays.
6. **The sweeper's cross-workspace query returns ids only.** `listStuckDeletions` is the one read that is not scoped to a workspace. Every later step runs the scoped repository functions with a context built from the pair. The sweeper runs every 15 minutes, for documents stuck for over 15 minutes, 50 at most per run. It starts a run that has no instance, and restarts one that finished without verifying.
7. **Ingestion re-checks the document.** `insert-chunks` and each vector upsert refuse a document that is not active (`DOCUMENT_DELETED`, non-retryable). The delete terminates any ingest instance still running for the document before it removes the vectors.
8. **Consequence for the spike.** The spike's `delete` kind is removed from both spike routes (`apps/api/src/routes/spike.ts` and `apps/web/app/spike/wf/route.ts`), because the delete Workflow now takes real params and refuses the spike's `{ key }` params (`INVALID_PARAMS`). The `sync` spike stays until the M-gate, when the spike is removed.

## Turned down

- **Storing the vector id list in R2 or D1:** it would be one more copy that could fall out of step with the chunk rows. Rebuilding it from the rows gives the same ids.
- **Marking the receipt verified from the delete step itself:** a delete that lost its vectors could then report success. Only the final check writes it.

## Consequences

- A document whose vector store never confirms the delete stays `deleting` until the store works again. It is hidden from the list in the meantime.
- Counts describe the first run. A later run that removes something the first run missed does not change them.
- The sweeper's query is the single place where a workspace id is read without a session.
