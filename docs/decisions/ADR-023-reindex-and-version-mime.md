# ADR-023: Re-index and per-version file type

**Status:** Proposed, 11 Dec 2026. T-20, FR-19, SRS 7.5.

## Context

FR-19 asks for a re-index: run the active file again as a new version. Purging a superseded version deletes its R2 original, so a new version cannot point at the old object. A version also has its own file type, but the ingestion workflow parsed with the document's type, which is the type of its first upload.

## Decision

1. **Copy on re-index.** `POST /api/documents/:id/reindex` copies the active original to the new version's own key (`copyOriginal`, which keeps the R2 metadata) and then writes the version the same way an upload does. The shared part of `upload` is `writeVersion`, so both paths clean up and map `VERSION_CONFLICT` the same way.
2. **409 while a version is processing.** If the newest version has a processing status, the request returns `STILL_PROCESSING` (409). A re-index of the older active file would otherwise be superseded by the pending upload. With no active version, or a missing original, it returns `NOT_READY` (409). Neither creates a version.
3. **No duplicate check.** Re-index writes a version with the same bytes on purpose.
4. **Per-version type.** The workflow parses with the type stored on the version's original (`customMetadata.mime`), and falls back to the document's type only when that is missing. `activateVersion` takes an optional `mime` and sets `documents.mime` with the active pointer, in the same D1 batch, so the document's type always matches the version it serves.

## Consequences

- A re-index costs one more copy of the file in R2 until the old version is purged. The workspace byte quota is checked before the copy and again after the row exists, as for an upload.
- A document can change type when a replacement is activated (for example TXT to PDF). Its title and first-upload history are not changed.
- Concurrent re-indexes of one document are resolved by the unique `version_no`: the loser gets `VERSION_CONFLICT` and its copy is removed.
- Deletion of a document is not part of this change.
