# ADR-006: Purge superseded versions after activation

**Status:** Accepted.
**Date:** 11 Dec 2026 (recorded after the fact from SRS 9.1 and the code)

## Context

A document can be replaced by a newer upload, or re-indexed (ADR-023). Keeping every old version's file, chunks and vectors would mean an answer could still come from an old version, and every delete would have to reach all of them (C3, C6). SRS 9.1 item 6 chooses to purge old versions instead of keeping history, so each superseded version is removed.

## Decision

A version becomes the live version in one D1 batch (`activateVersion`, which moves `documents.active_version_id`). Only after that does `IngestVersionWorkflow` run the `purge-old` step (`apps/api/src/workflows/ingest.ts`, `purgeSuperseded`). For every other superseded version of the document it:

1. deletes that version's vectors;
2. deletes its chunk rows (`deleteChunksByVersion`, which also removes the FTS rows);
3. deletes its insight row;
4. deletes every R2 object under the version's prefix (the original and any `tmp/` objects);
5. clears the version's `r2_key`.

The version row itself stays, with status `superseded`. It holds no file and no chunks once its purge has succeeded. Before this, `cleanup-tmp` removes the new version's own `tmp/` objects, so that copy of the chunk text is gone even if `purge-old` fails. A superseded version's own data is removed only by its purge, in the order above.

The purge does not change earlier chat answers. Their `citations_json`, including the snippet of up to 300 characters kept with each citation, stays in the `messages` table. Only deleting the whole document redacts answers (ADR-019). The `purged` version status exists in the schema but nothing sets it.

If activation loses a race (`activated` is false), the new version is discarded with `discardVersion`. Its vectors, chunks and prefix are removed and it ends `superseded`.

A version that fails ingestion is different. Its status becomes `failed`, not `superseded`, and the `fail` step removes its vectors, chunks and `tmp/` objects. Its original file stays in R2, because `listSupersededToPurge` looks only at superseded versions that still have an `r2_key`. That original is removed only when the whole document is deleted (ADR-019). The previous version stays active.

Retrieval never reads a superseded version: the D1 gate drops candidates whose version is not `documents.active_version_id` (ADR-002).

## Options turned down

- **Keep old versions for history.** It would keep old files, chunks and vectors. The delete rule (SRS C6) would then cover more copies. Turned down. A version-history panel is not built (see README).
- **Purge before activation.** A failed upload would leave the document with no working version. Turned down: the old version keeps serving until the new one is active.

## Consequences and trade-off

- Only the active version can be answered from. If a new version fails ingestion, the previous version stays active and keeps answering. An old file cannot be restored from the app.
- A re-index costs a copy of the file until the old version is purged (ADR-023).
- `purge-old` runs after activation, so the new version serves even if it fails. Its step retries 3 times. If the retries run out, the ingest instance fails and whatever the purge had not removed yet stays: the steps run in the order above, so a late failure can leave only the file. `r2_key` is cleared last, so the version is still picked up again.
- The purge is retried by the next activation of the same document. That activation runs `purge-old` again, which picks up every superseded version that still has an `r2_key`. There is no scheduled retry: the cron sweeper (ADR-019) restarts stuck document deletions only, not purges. Until the next activation, what is left stays.
- Chat answers keep the citation snippets of superseded versions (see above). Deleting the document is the only path that redacts them.

Related: ADR-002 (the gate), ADR-019 (verified delete), ADR-023 (re-index and per-version type), ADR-005 (no answer cache).
