# ADR-027: The document page and library actions

**Status:** Accepted, 11 Dec 2026. T-22 (issue #28). SRS 3.5, 3.6, 5.8; FR-51, FR-52, FR-55 to FR-58.

## Context

The library and the document page needed search, filters, sorting, row actions, multi-select, insights and suggested questions that ask themselves. The API already had insights, delete and re-index.

## Decision

1. `GET /api/documents` filters and sorts in the route, over the rows already read for the caller's workspace. No query changes. `status` is `ready`, `processing` or `failed`; the default sort is last updated.
2. A document summary carries `hasActiveVersion`, so the client knows whether it can be asked about or re-indexed after a failed replacement.
3. A suggested question reaches its new chat through module memory only (`pending-question.ts`). The chat screen takes it once when it opens that conversation. A reload, going back or a link cannot ask it again, and a link cannot make someone ask a question.
4. "Ask" creates the scoped conversation at the click, through the existing conversations API.
5. "Suggested questions in the library empty state" is read as questions from the three most recently updated documents, shown above the unfiltered list. A library with no documents has none to show.
6. Deletion receipts reuse the panel of the sources page (ADR-024) and are kept in page state only.

## Turned down

- **The question in the URL.** A crafted link would ask a question on someone's behalf.
- **The question in browser storage.** It survives a reload, so it could ask twice.
- **Filtering in SQL.** A workspace holds few enough documents to filter in memory, and the list already reads them all.
