# ADR-012: Document upload and private file serving

**Status:** Accepted, 10 Dec 2026. Issue #13 (T-07). SRS 3.2 (FR-11 to FR-14), FR-38, 4.2 (NFR-12, NFR-15), 5.7, 5.8.

## Decision

1. **The type comes from the bytes.** PDF by `%PDF-`; DOCX and XLSX by the entry names in the zip's central directory; XLS by an OLE2 directory entry named `Workbook` or `Book`. Text has no magic bytes: it must be valid UTF-8 without control bytes, and only then does the filename extension pick TXT, MD, CSV or HTML. The client's `Content-Type` is never read.
2. **`X-Allow-Duplicate: 1` skips the 409** (FR-14 offers "proceed anyway", SRS 5.8 names no way to ask). The 409 body carries the existing `documentId`.
3. **Limit codes:** 413 for file size and storage bytes, 429 for the rate limit and the document count.
4. **Quotas are checked twice:** before anything is written, and again once the rows exist. Parallel uploads at a limit can all be refused, but cannot pass it together. No migration and no new SQL.
5. **The Uploads source has the workspace id as its id,** so two first uploads cannot create two.
6. **Originals are never served as active content.** PDF is `inline`. Every other type is an `attachment` with `Content-Security-Policy: default-src 'none'; sandbox`, so an uploaded HTML file cannot run on the app's origin.
7. **The file endpoint serves the active version,** or the newest one while none is active.

## Turned down

- **ODF** (named in TASKS.md T-07): FR-11 and the issue's acceptance list do not name it.
- **A unique index or a quota counter table:** both need a migration.

## Consequences

- A ZIP64 DOCX or XLSX is refused with 415. Files of 25 MB or less do not need ZIP64.
- `documents.mime` and `title` keep the first version's values on replacement. Activation (T-12) decides what changes.
- Until the real ingestion Workflow lands (T-12), the stub fails on each upload in `wrangler dev`.
