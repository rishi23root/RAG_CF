# ADR-002: Vectorize proposes candidates, D1 decides

**Status:** Accepted.
**Date:** 11 Dec 2026 (recorded after the fact from SRS 9.1 and the code)

## Context

Vectorize stores the chunk vectors. It is asynchronous: an upsert or delete is not visible at once (SRS 6.4, risk R2), and it is a second copy of each document's data. SRS 1.2 names the concerns this decision serves: C2 (a user's documents never reach another user), C3 (a superseded version never answers) and C6 (a deleted document is gone). CLAUDE.md states the rules that follow from them.

If the vector store decided ownership and the live version, a stale or misfiled vector could leak an answer. So the decision is where the authority lives.

## Decision

- Each workspace is a Vectorize namespace: the query passes `namespace: ctx.workspaceId` (`apps/api/src/services/retrieval.ts`). The vector store is asked for candidates only.
- Vectorize metadata holds `version_id`, `document_id`, `kind` and `page_start`. Metadata indexes exist for `version_id`, `document_id` and `kind` only (string type); `page_start` has none and is not used as a filter. It holds no chunk text (CLAUDE.md, rule 5).
- Every candidate goes through `gateVectorCandidates` (`apps/api/src/db/repos/chunks.ts`) before use. In D1 the candidate's chunk must be in the same workspace. Its document must be `state = 'active'`. The chunk's `version_id` must equal `documents.active_version_id`. The document must be in the requested scope. The version's `embed_model` must match the current model. Candidates that fail are counted by reason and dropped (`not_found`, `deleting`, `superseded`, `out_of_scope`, `embed_model`).
- Chunk text is loaded from D1 after the gate (`loadGatedChunks`), with the same workspace, active-version and scope checks. A candidate that changed between the two reads is counted as `changed` and dropped.

## Options turned down

- **Trust the vector metadata for ownership and version.** A missing or late delete would then show old answers. Turned down.
- **Store chunk text in Vectorize metadata.** It would be another copy of the text that must be deleted with the vectors. Turned down by CLAUDE.md rule 5.
- **One Vectorize index per user.** The index count and the per-index limits make this unworkable at scale. Namespaces (50,000 per index, SRS NFR-33) are used instead.

## Consequences and trade-off

- Every question costs one extra D1 query for the gate, and a second one to load chunks.
- Vector recall is limited by the candidate count, and a candidate removed by the gate is simply lost. The D1 full-text search (FTS5) adds candidates that do not depend on Vectorize.
- The isolation suites (ADR-028, `apps/api/test/db/suite-isolation.test.ts`) test that another workspace's candidates are dropped. They use a fake vector store, so they prove the gate, not Vectorize's own behaviour.

Related: ADR-010 (workspace-scoped DB layer), ADR-006 (purge superseded versions), ADR-019 (verified delete), ADR-001 (one Worker).
