# RAG Chat architecture

This page describes the code as of 11 Dec 2026. The plan is in `docs/SRS.md`. Where the plan describes something the code does not do, this page says "not built". The short version is in the README.

Nothing here has run on Cloudflare yet. All runs so far used local stand-ins for Workers AI and Vectorize (see `eval/report.md`).

## 1. Components

One Cloudflare Worker, `docchat`, defined by the root `wrangler.jsonc` (ADR-009). The Worker entry is `apps/web/worker.ts`.

```mermaid
flowchart LR
  browser["Browser"]
  subgraph worker ["Worker docchat (apps/web/worker.ts)"]
    direction TB
    nextjs["Next.js pages (apps/web, OpenNext)"]
    express["Express 5 API (apps/api, under /api)"]
    cron["scheduled handler (cron)"]
    wfIngest["IngestVersionWorkflow"]
    wfDelete["DeleteDocumentWorkflow"]
    wfSync["SyncSourceWorkflow"]
  end
  d1[("D1 database docchat (tables and FTS5)")]
  r2[("R2 bucket docchat-files (private originals and tmp)")]
  vec[("Vectorize docchat-chunks (namespace per workspace)")]
  ai["Workers AI (embed, rerank, LLM, OCR, toMarkdown)"]
  turnstile["Cloudflare Turnstile (sign-up and sign-in checks)"]
  browser -->|"HTTPS"| nextjs
  browser -->|"HTTPS /api"| express
  express --> d1
  express --> r2
  express -->|"starts"| wfIngest
  express -->|"starts"| wfDelete
  express -->|"starts"| wfSync
  wfIngest --> d1
  wfIngest --> r2
  wfIngest --> vec
  wfIngest --> ai
  wfDelete --> d1
  wfDelete --> r2
  wfDelete --> vec
  wfSync --> d1
  wfSync --> r2
  wfSync -->|"starts"| wfDelete
  wfSync -->|"starts"| wfIngest
  express --> vec
  express --> ai
  express --> turnstile
  cron -->|"every 15 minutes"| wfDelete
  cron -->|"every 15 minutes"| d1
```

The diagram shows the main paths. Workflows are started from the Express routes, from the cron handler, and by `SyncSourceWorkflow`, which starts the delete Workflow (purge mode) and the ingest Workflow (import mode) in `apps/api/src/workflows/sync.ts`. The Next.js app has no route handlers in this checkout, so it does not start Workflows.

Bindings (names from `wrangler.jsonc`):

| Binding | Resource | Used for |
|---|---|---|
| `DB` | D1 database `docchat` | Tables, FTS5, Better Auth tables |
| `FILES` | R2 bucket `docchat-files` | Original files, temporary Workflow output |
| `VECTORS` | Vectorize `docchat-chunks` (dev: `docchat-chunks-dev`) | Chunk vectors |
| `AI` | Workers AI (`remote: true`) | Embeddings, reranker, LLM, OCR, file conversion |
| `INGEST_WF`, `DELETE_WF`, `SYNC_WF` | Workflows | Ingestion, deletion, URL source sync and purge |
| `RL_AUTH`, `RL_SIGNUP`, `RL_UPLOAD`, `RL_CHAT` | Rate limit bindings | See section 12 |
| `ASSETS` | Static assets from the OpenNext build | Next.js files |

## 2. Request routing

`apps/web/worker.ts` is an OpenNext custom entry. Its `fetch` handler works like this:

- A request whose path is `/api` or starts with `/api/` goes to the Express app (`createApp()` from `apps/api/src/app.ts`), through `toFetchHandler` in `apps/api/src/lib/node-bridge.ts`.
- Every other request goes to the OpenNext Next.js handler.
- Both responses pass through `withSecurityHeaders` (section 13).

The file also exports the three Workflow classes (`IngestVersionWorkflow`, `DeleteDocumentWorkflow`, `SyncSourceWorkflow`) and the `scheduled` handler.

Express checks the `Origin` header on every POST, PUT, PATCH and DELETE under `/api`. A request with an `Origin` header is refused when the origin host differs from the `Host` header and from `APP_URL`. A request with no `Origin` header is refused only when `sec-fetch-site` is `cross-site` (`apps/api/src/middleware/origin.ts`).

## 3. Ingestion sequence

Ingestion runs in `IngestVersionWorkflow` (`apps/api/src/workflows/ingest.ts`). The upload route stores the original in R2, creates a `document_versions` row with status `queued` (the default in `apps/api/src/db/repos/documents.ts`), and starts the Workflow with the workspace, document and version ids. The workflow then moves the status through the stages listed in section 8. A version is `ready` once it is active.

```mermaid
sequenceDiagram
  participant U as User
  participant API as Express API
  participant R2 as R2 files
  participant WF as IngestVersionWorkflow
  participant D1 as D1
  participant AI as Workers AI
  participant VZ as Vectorize
  U->>API: POST /api/documents (raw file body)
  API->>R2: store original under the version key
  API->>D1: create version row (queued)
  API->>WF: start with workspace, document and version ids
  WF->>D1: load step, check version and document
  loop each 25 PDF pages
    WF->>R2: parse-k writes tmp pages JSON
  end
  WF->>R2: chunk step writes tmp chunks JSON
  loop each 32 chunks
    WF->>AI: embed-b with EMBED_MODEL
    WF->>R2: write tmp embeddings JSON
  end
  WF->>D1: insert-chunks (batches of 100, FTS by trigger)
  loop each 500 vectors
    WF->>VZ: upsert-u with metadata version_id document_id kind page_start
  end
  loop visibility checks, up to about 10 minutes
    WF->>VZ: probe 20 sampled ids and count the version
  end
  WF->>D1: activate (one batch sets active_version_id)
  WF->>R2: cleanup-tmp
  WF->>VZ: purge-old deletes superseded vectors
  WF->>D1: purge-old deletes superseded chunks and insight rows
  WF->>R2: purge-old deletes superseded prefixes
  WF->>AI: insights step (LLM_MODEL), failure does not change status
```

Notes on the steps:

- The `parse` steps read 25 pages per step (`INGEST_LIMITS.pagesPerStep`). Each step's result goes to R2 under the version's `tmp/` prefix, not into the step output.
- The visibility check is not optional: the version is not activated until the sampled vectors can be read back. The waits are 5, 10, 20, 40, 80, 120, 120, 120 and 85 seconds, about 10 minutes in total. If they run out, the instance fails with `INDEX_TIMEOUT`.
- `activate` is one D1 batch. If it does not activate the version (another version won), `discard` removes the new version's vectors, chunks and prefix.
- A failure before activation marks the version `failed` and removes its vectors, chunks and `tmp/` objects. Its original file stays in R2 until the whole document is deleted, because the purge only handles `superseded` versions. The previous version stays active. A failure after activation leaves the new version live.
- The `purge-old` step runs after activation (section 6).

## 4. Query sequence

A question is answered by `answerQuestion` in `apps/api/src/services/answer.ts`. The retrieval step is `retrieve` and `retrieveEvidence` in `apps/api/src/services/retrieval.ts`. The gate is `decideEvidence` in `packages/rag/src/gate/gate.ts`. The verifier is in `packages/rag/src/verify/verify.ts`.

```mermaid
sequenceDiagram
  participant U as User
  participant API as POST chat messages
  participant D1 as D1
  participant AI as Workers AI
  participant VZ as Vectorize
  U->>API: question with conversation id
  API->>D1: save user message
  Note over API: stream event status retrieving, not saved
  opt the conversation has earlier messages
    API->>AI: rewrite follow-up on LLM_FALLBACK_MODEL (5 s limit)
  end
  API->>D1: resolve scope documents and active versions
  API->>AI: embed the question with EMBED_MODEL
  API->>VZ: query in the workspace namespace (filter on version_id when up to 60 versions)
  API->>D1: FTS5 keyword search in scope
  API->>D1: gate every vector candidate (active version, scope, workspace, embed model)
  API->>API: fuse vector and keyword lists (RRF, 6 chunks per document max)
  API->>D1: load gated chunks again
  API->>AI: rerank with RERANK_MODEL
  API->>API: decideEvidence with T_REFUSE T_ANSWER RERANK_MIN
  alt refuse
    API->>D1: save refusal with up to 3 closest passages
  else answer or low
    API->>AI: generate with LLM_MODEL (fallback on error or no first token in 20 s)
    API->>API: verify numbers, quotes and citations, regenerate once if needed
    API->>D1: save answer with citations and status
  end
  API-->>U: server-sent events status, token, citations, verdict, done, or error
```

Points that matter:

- A refusal does not call the answer model. The question is embedded and reranked before the gate runs, and a follow-up question may first be rewritten on `LLM_FALLBACK_MODEL` (ADR-004).
- The verifier is lexical and regular-expression based. It is not an LLM check (ADR-020).
- If the verifier fails the answer twice, the reply is the refusal "I found related passages but couldn't verify an answer."
- A low-confidence answer (`low`) is shown with a banner. The flag is sent only in the `verdict` event. The saved message has no field for it, so the banner is gone after a reload.
- If the browser disconnects, the pipeline keeps running and the answer is still saved (ADR-020).

## 5. Deletion flow

Deleting a document starts `DeleteDocumentWorkflow` (`apps/api/src/workflows/delete.ts`). The receipt row and the `deleting` mark are written in one D1 batch by `beginDocumentDeletion` (`apps/api/src/db/repos/documents.ts`). The delete routes and the source purge call it, and the cron sweeper creates a receipt when it restarts a stuck deletion (`apps/api/src/scheduled.ts`) (ADR-019). The receipt id is the Workflow instance id, so a repeated request finds the same receipt.

```mermaid
flowchart TD
  start["DELETE /api/documents/:id"]
  receipt["Receipt running and document marked deleting"]
  stop["Stop any ingest instance for the document"]
  vec["Delete vectors for every version"]
  redact["Redact chat answers that cited the document"]
  rows["Delete chunk and insight rows"]
  r2["Delete the document's R2 prefix"]
  verify{"Verify: vectors gone, no rows left, no R2 objects"}
  retry["Wait and check again, up to about 10 minutes"]
  failed["Receipt failed, document stays deleting"]
  finish["Delete version and document rows, receipt verified"]
  start --> receipt --> stop --> vec --> redact --> rows --> r2 --> verify
  verify -->|"nothing left"| finish
  verify -->|"something left"| retry
  retry --> verify
  retry -->|"time over"| failed
```

Details from the code:

- Redaction sets the message content to "[This answer cited a document that has been deleted.]", sets the status to `redacted` and clears `citations_json`. It runs in batches of 50 in `apps/api/src/db/repos/conversations.ts`. A conversation whose title was generated from its first question goes back to "Untitled"; a title the user set stays.
- Vector ids are rebuilt from the chunk counts (`{versionId}-{ordinal}`), not stored (ADR-019).
- Verification checks vectors in groups of 20 with `getByIds`, and deletes again any it finds.
- Only the `finish` step writes `verified`.
- The cron sweeper (section 12) restarts a deletion that stays in `deleting` for over 15 minutes.
- The sources page shows these receipts. Document deletion has no UI yet (see section 14).

See section 15 for what remains outside the app after a delete.

## 6. Versioning and activation

- Every upload or replacement creates a new `document_versions` row with a new `version_no` for the document. The unique index on `(document_id, version_no)` stops two uploads from taking the same number.
- `documents.active_version_id` names the live version. Retrieval reads only that version (ADR-002).
- A version becomes live in one D1 batch (`activateVersion`). Ingestion only does this after the visibility check passes.
- After activation, `purge-old` removes each older version's vectors, chunk rows, insight row, R2 prefix and `r2_key`. The version row stays with status `superseded` (ADR-006). If the purge fails partway, what it had not removed yet stays until the next activation of the same document runs `purge-old` again. No scheduled job retries it.
- Earlier chat answers keep their citation snippets (up to 300 characters). Only deleting the document redacts them.
- Re-index copies the active original to the new version's key and runs ingestion again (ADR-023). It returns 409 while the newest version has not finished ingesting.
- Version history is not kept in the sense of content: a superseded version's row stays with its metadata (filename, hash, size, page count and status), but its file, chunk rows, vectors and insight row are removed. A version-history panel is not built.

## 7. Isolation layers

Three layers keep one workspace's data away from another's:

1. **Vectorize namespace.** Each workspace is a namespace (`namespace = workspace id`). Every query and every upsert uses it (`apps/api/src/lib/vectors.ts`, `apps/api/src/services/retrieval.ts`).
2. **Version filter and candidate gate.** A query asks Vectorize only for vectors whose `version_id` is in the scope (up to 60 versions; beyond that, namespace only). Every candidate then passes the D1 gate: same workspace, chunk belongs to the active version, document is `active` and in scope, embed model matches (`gateVectorCandidates` in `apps/api/src/db/repos/chunks.ts`). Chunk text is then loaded again with the same checks (`loadGatedChunks`).
3. **Repository rule.** SQL lives only in `apps/api/src/db/`. Repository functions take the request context (`ctx`) first and bind its `workspace_id` in every query. A route that asks for another workspace's id gets 404, not 403 (CLAUDE.md, rule 1).

The integration suites check these layers: `apps/api/test/db/suite-isolation.test.ts` (cross-workspace queries, id routes returning 404, a hostile vector index that ignores namespaces), `suite-version-swap.test.ts`, `suite-delete.test.ts` and `suite-table.test.ts` (ADR-028). They run with fake models and a fake vector store.

## 8. Data model

Tables from `apps/api/migrations/0001_init.sql`. It is the only migration file in this checkout.

| Table | Key columns (short) | Notes |
|---|---|---|
| `user`, `session`, `account`, `verification` | Better Auth tables | Defined with lowercase `create table` statements in `0001_init.sql`; Better Auth reads and writes them (ADR-007, ADR-010) |
| `workspaces` | `id`, `owner_user_id` (unique), `name`, `plan` | One workspace per user, created on user creation |
| `sources` | `id`, `workspace_id`, `type`, `name`, `config_json`, `status`, `auto_sync`, `last_synced_at`, `last_error` | URL sources and the uploads source. `auto_sync` is stored but nothing acts on it yet |
| `documents` | `id`, `workspace_id`, `source_id`, `external_id`, `title`, `mime`, `active_version_id`, `latest_version_no`, `state` (`active` or `deleting`) | One row per document |
| `document_versions` | `id`, `document_id`, `version_no` (unique per document), `filename`, `r2_key`, `sha256`, `size_bytes`, `page_count`, `status`, `progress`, `error_code`, `embed_model`, `chunk_count`, `workflow_instance_id`, `vector_mutation_id` | `status` is one of `queued`, `parsing`, `chunking`, `embedding`, `indexing`, `activating`, `ready`, `failed`, `superseded`, `purged` (checked by the migration). `purged` is never set by the code |
| `chunks` | `id` (unique, also the vector id), `workspace_id`, `document_id`, `version_id`, `ordinal`, `kind`, `page_start`, `page_end`, `heading_path`, `text`, `context_prefix`, `token_count` | Chunk text lives only here |
| `chunks_fts` | FTS5 external-content table over `chunks` | Insert and delete triggers keep it in step |
| `insights` | `version_id` (primary key), `status`, `summary`, `outline_json`, `key_facts_json`, `questions_json` | One row per version |
| `conversations` | `id`, `workspace_id`, `user_id`, `title`, `scope_json`, timestamps | |
| `messages` | `id`, `conversation_id`, `role`, `content`, `status`, `citations_json`, `cited_document_ids`, `rewritten_query`, `top_score`, `model`, `latency_ms`, `feedback` | `feedback` exists but no route writes it |
| `deletion_receipts` | `id`, `target_type`, `target_id`, `status`, `counts_json`, `started_at`, `verified_at` | Written by the delete Workflow |

The repositories in `apps/api/src/db/repos/` filter user data by the workspace of the request context (section 7).

## 9. R2 key layout

From `apps/api/src/services/storage.ts` and `apps/api/src/workflows/ingest.ts`:

- Version prefix: `ws/{workspaceId}/doc/{documentId}/v/{versionId}/`
- Original file: `ws/{workspaceId}/doc/{documentId}/v/{versionId}/original`
- Temporary Workflow output: `ws/{workspaceId}/doc/{documentId}/v/{versionId}/tmp/` with `pages-{k}.json`, `chunks.json` and `emb-{b}.json`
- Document prefix (used for delete and counts): `ws/{workspaceId}/doc/{documentId}/`

Files are served only through the API, with a `private, no-store` header. Download responses for other types than PDF carry a sandboxed CSP.

## 10. Vectorize design

- Index `docchat-chunks` (dev: `docchat-chunks-dev`), 1024 dimensions, cosine metric. Created by `scripts/provision.ts` (`scripts/infra/vectorize.ts`), not by wrangler.
- Namespace: the workspace id.
- Vector metadata: exactly `version_id`, `document_id`, `kind` and `page_start`. No chunk text (CLAUDE.md, rule 5).
- Metadata indexes (string type) exist for `version_id`, `document_id` and `kind`. `page_start` has no metadata index and is never used as a filter. Metadata indexes are created before any vector is inserted.
- Query: topK 40 with a `version_id` filter when the scope has up to 60 versions, otherwise topK 100 in the namespace only (`RETRIEVAL_LIMITS`).
- Writes are asynchronous. Ingestion waits until sampled vectors can be read back before it activates a version. Deletion checks again before it writes `verified`.

## 11. API routes

All routes are under `/api` (mounted in `apps/api/src/app.ts`). "Session" means the route needs a signed-in user. The last column names a rate limit binding where one applies.

| Method and path | Session | Purpose | Limit |
|---|---|---|---|
| `GET /api/health` | no | Liveness and version | |
| `ALL /api/auth/*` | no (Better Auth) | Sign-up, sign-in, sign-out, session | `RL_SIGNUP` on sign-up, `RL_AUTH` on sign-in |
| `POST /api/auth-ext/turnstile` | no | Checks a Turnstile token, issues a one-time pass | `RL_AUTH` |
| `GET /api/me` | yes | Current user and workspace | |
| `GET /api/conversations` | yes | List conversations | |
| `POST /api/conversations` | yes | Create a conversation with a scope | |
| `GET /api/conversations/:id` | yes | Conversation with its messages | |
| `PATCH /api/conversations/:id` | yes | Rename or change scope | |
| `DELETE /api/conversations/:id` | yes | Delete a conversation | |
| `POST /api/chat/:conversationId/messages` | yes | Ask a question; server-sent events | `RL_CHAT` |
| `GET /api/documents` | yes | List documents | |
| `POST /api/documents` | yes | Upload a file (raw body, 25 MiB max) | `RL_UPLOAD` |
| `GET /api/documents/:id` | yes | Document detail, including insights | |
| `GET /api/documents/:id/chunks/:chunkId` | yes | One chunk, for the source viewer | |
| `GET /api/documents/:id/file` | yes | Download the original | |
| `POST /api/documents/:id/reindex` | yes | Run the active file again as a new version | `RL_UPLOAD` |
| `POST /api/documents/bulk-delete` | yes | Delete up to 50 documents | |
| `DELETE /api/documents/:id` | yes | Start a document deletion | |
| `GET /api/sources` | yes | List sources | |
| `POST /api/sources` | yes | Add a URL source and start the import | `RL_UPLOAD` (per user, URL key) |
| `POST /api/sources/:id/sync` | yes | Sync a URL source now | `RL_UPLOAD` (per user, URL key) |
| `PATCH /api/sources/:id` | yes | Rename or set `autoSync` | |
| `DELETE /api/sources/:id` | yes | Start a source purge | |
| `GET /api/receipts/:id` | yes | Deletion receipt | |
| `GET /api/dev/smoke` | no | Returns 404 unless both `APP_URL` and the request host are local | |

The UI does not call `DELETE /api/documents/:id` or `POST /api/documents/bulk-delete` yet (section 14).

## 12. Cron, sweepers and rate limits

Cron triggers (`wrangler.jsonc`, `triggers.crons`): `*/15 * * * *` and `0 3 * * *`.

- `*/15 * * * *` (`apps/api/src/scheduled.ts`):
  - Deletion sweeper: up to 50 documents that have been `deleting` for more than 15 minutes. It starts a missing deletion or restarts one that finished without verifying.
  - Auth sweeper: deletes up to 500 expired sign-in failure and Turnstile pass rows. It runs even when the deletion sweeper fails.
- `0 3 * * *`: the handler has no branch for it. The daily source auto-sync described in the SRS is not built. Only the log line runs.

Rate limits (`wrangler.jsonc`, `ratelimits`; key in brackets):

| Binding | Limit | Key | Applies to |
|---|---|---|---|
| `RL_AUTH` | 10 per 60 s | client IP | Sign-in, Turnstile pass request |
| `RL_SIGNUP` | 5 per 60 s | client IP | Sign-up |
| `RL_UPLOAD` | 10 per 60 s | user (upload) or user (URL key) | Upload, re-index, URL import and sync |
| `RL_CHAT` | 20 per 60 s | user | Chat questions |

Only POST requests on these routes are limited. Other routes, including delete and bulk delete, have no rate limit. Sign-in has a second, separate limit: from the 4th sign-in attempt for one email address within 15 minutes, Turnstile is required. The counter keys on a SHA-256 hash of the address and is cleared by a successful sign-in (`apps/api/src/routes/auth.ts`).

## 13. Logging, security headers and privacy

Logging (`apps/api/src/lib/log.ts`):

- `log()` accepts only the fields in its allow-list: ids (the workspace id is replaced by an 8-character hash), counts, durations, statuses, error codes and model names.
- A string longer than 200 characters is rejected: `log()` throws, as it does for an unknown field.
- In the app code, only `log.ts` calls `console.log`. `eval/run.ts` and the files in `scripts/` also call `console`. No request body is logged (CLAUDE.md, rule 4). The main test is `apps/api/test/db/privacy-logs.test.ts`. It runs an upload, the ingestion, a URL import, a chat question and a delete, then checks that the captured log text contains none of six sentinel strings (in the file text, filename, URL, page text, question and answer). It checks the `http.request` line written for the upload: route pattern, method, status 202, an 8-character workspace hash and a request id. It also checks that no captured line holds the raw workspace id. A smaller check at the end of `apps/api/test/db/suite-isolation.test.ts` confirms two sentinel tokens are absent from the logs and that the gate and ingest events are present.

Security headers (`apps/api/src/lib/security-headers.ts`) on every response from the Worker:

- `Content-Security-Policy` (copied from `security-headers.ts`):
  - `default-src 'self'`
  - `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://challenges.cloudflare.com`. `'unsafe-inline'` is kept because the Next.js App Router emits inline bootstrap scripts (ADR-026).
  - `style-src 'self' 'unsafe-inline'`, `img-src 'self' data: blob:`, `font-src 'self' data:`, `connect-src 'self'`
  - `frame-src https://challenges.cloudflare.com`, `worker-src 'self' blob:`
  - `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`, `upgrade-insecure-requests`
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, `Cross-Origin-Opener-Policy: same-origin`.
- `Strict-Transport-Security: max-age=86400`.
- `Permissions-Policy` turns off camera, microphone, geolocation and payment.

Cookies: Better Auth uses secure cookies. The Turnstile pass cookie is `HttpOnly`, `Secure`, `SameSite=Strict`, with a 5-minute lifetime.

Files: the file type is checked from the leading bytes at upload (`sniffMime` in `apps/api/src/services/sniff.ts`, which recognises PDF, zip-based DOCX and XLSX, OLE2 `.xls` workbooks, HTML, and the text types (plain text, Markdown, CSV)); download responses for non-PDF files set `default-src 'none'; sandbox`.

## 14. Not built (architecture view)

These are in the SRS and are not in the code:

- Document deletion in the UI, insights on the document page, library search, filter and sort, multi-select and bulk delete, "Ask" from a document, and the "Deleted and verified" receipt for documents (planned in issue #28; the API routes for delete and bulk delete exist).
- Daily source auto-sync (the 03:00 cron has no handler).
- Website crawl, Drive, Notion and S3 connectors (only `url` and `upload` exist in `packages/connectors`).
- Account deletion, settings page, password reset, answer feedback (the column exists, no route).
- Container parser fallback (SRS 6.2.5) and version history.

## 15. Residual copies after delete (FR-75)

Deleting a document removes its objects, vectors, chunk rows, FTS rows and insight rows, and redacts the chat answers that cited it. Some copies can still exist outside the app's own code:

- **D1 Time Travel.** Cloudflare keeps point-in-time history of a D1 database for 30 days on the Workers Paid plan. Rows deleted from `docchat` can be restored from that history by the account owner during those 30 days. The app cannot remove that history.
- **Cloudflare's own backups and logs.** Platform backups and logs are kept by Cloudflare under its own policies. The app cannot control them.
- **Earlier superseded versions.** A superseded version's citation snippets (up to 300 characters) stay in chat answers until the document is deleted (section 6).
- **Original files of failed replacements.** A failed version's original file stays in R2 until the document is deleted (section 6).

The README says the same in plain words.
