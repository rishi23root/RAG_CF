# ADR-023: The sources page

**Status:** Accepted, 11 Dec 2026. T-24. SRS 3.7; FR-60, FR-69, NFR-50.

## Context

The API creates the built-in Uploads source at the first upload, so a new workspace lists no source. FR-60 asks for Uploads to be listed, and this task changes no API.

## Decision

1. The page shows an Uploads card with 0 documents when the list has none.
2. The receipts of a source delete are shown from the ids the delete returns and are kept in page state only. There is no API that lists receipts, so they are gone from view after a reload.
3. The dialogs use the native `<dialog>` element, so no dialog dependency is added.

## Turned down

- **Creating the Uploads source when the list is read.** It is an API change.
- **Keeping receipt ids in browser storage.** It is a second store to keep in step, for a view the task does not ask for.
