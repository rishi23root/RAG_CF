# ADR-015: Ingestion idempotency and local fakes

**Status:** Accepted, 11 Dec 2026. T-12 (PR #66). FR-22.

## Decision

1. **Chunk ids are `{versionId}-{ordinal}`.** They are unique per version and stay under Vectorize's 64-byte id limit. The insert step deletes the version's chunk rows before it inserts them, instead of using `ON CONFLICT DO NOTHING`, because the shared insert builder is outside T-12's scope. The FTS triggers stay correct, since the delete fires them.
2. **Activation is one D1 batch of three guarded UPDATEs:** the document points at the version, the other ready versions are superseded, and the version is marked ready. Each statement is guarded by the document's state and its latest version. A run that loses the guard discards itself and ends `superseded`. If the batch committed and a later step throws, the failure handler reads the document first. A version that is active stays `ready` and nothing is torn down.
3. **Local fakes:** `DOCCHAT_LOCAL_FAKES=1` with an `APP_URL` on localhost, 127.0.0.1 or [::1] swaps Workers AI and Vectorize for a word-hash embedder and an R2-backed vector store (objects under `local-vectors/`). `wrangler dev --local` then works without a Cloudflare account. The variable is never set in `wrangler.jsonc`.
4. **Error codes:** a D1 insert failure and an activation failure both report `INDEX_TIMEOUT`, because the spec allows six codes and this is the closest of them.

## Consequences

- The deployed `APP_URL` is still the localhost default until the deploy script sets the public URL. Today only the absence of `DOCCHAT_LOCAL_FAKES` protects production. Follow-up: the deploy script should set `APP_URL` and refuse the variable.
- A retried step reuses the ids it wrote, so a re-upsert is an overwrite and never a second vector.
- A version that loses activation is removed completely, original included, and keeps only its `superseded` row.
