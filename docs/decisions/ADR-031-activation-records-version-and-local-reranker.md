# ADR-031: Activation records the version number, and local mode reranks by shared words

**Status:** Accepted, 11 Dec 2026. #92 and #98 (found in review and while building T-28), PR #105. FR-22, FR-39. Changes ADR-015 point 2 and replaces ADR-030 point (h).

## Context

- The upload route starts the ingest Workflow first and records `documents.latest_version_no` afterwards. Activation required the column to equal the version's number, so a Workflow that got there first discarded its own version.
- In local mode the fake reranker scored passages by their position, so the first one always scored 1.0 and every question passed the evidence gate. The smoke test had to skip its unanswerable question.

## Decision

1. **Activation accepts a version unless a newer number is recorded, and records its own number** in the same `UPDATE`. Every writer of the column uses `raiseLatestVersion`, which writes `MAX`, so the number never goes down. A version whose Workflow never started never raises it.
2. **Local mode reranks by shared words.** The score is the share of the question's content words that the passage holds, squared. A third of the words (0.11) stays under `T_REFUSE`; half of them (0.25) passes it. The real reranker, the thresholds and the gate are unchanged.
3. **The smoke test has no `--local-fakes` flag.** Its unanswerable question runs everywhere.

## Options turned down

- **Record the number before the start, and undo it if the start fails.** An earlier version that reaches activation while the failing start is still in progress would already have discarded itself, and the undo has to allow for other uploads of the same document.
- **A plain word share.** The sample corpus holds "point", so "What is the boiling point of zorbium?" shares a third of its words with it and would be answered.
- **Change the smoke question.** It would hide the case the question is there to show.

## Consequences

- A newer upload still blocks an older one once the route has recorded it, as before.
- Local refusals depend on word overlap only: no stemming, and a word of two letters is ignored unless it holds a digit. This says nothing about the real reranker.
- The URL sync still records the number before it starts the ingest, so a start that fails there can leave it ahead (#103).
