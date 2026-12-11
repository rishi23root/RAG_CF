# Decision records

Each file records one decision: its context, the options turned down, and the consequences. Statuses are as written in each file on 11 Dec 2026.

Two numbers are used by two files each: **011** (`ADR-011-auth-sessions-and-turnstile.md` and `ADR-011-pdf-layout-parser.md`) and **021** (`ADR-021-document-insights.md` and `ADR-021-local-dev.md`). Numbers 017 and 027 have no file. Nothing has been renumbered.

ADR-001 to ADR-008 were written after the fact, from SRS 9.1 and the code. Some of them rely on records still marked Proposed: ADR-004 on ADR-018, ADR-020 and ADR-025; ADR-006 on ADR-023; ADR-008 on ADR-018 and ADR-020. The statuses below are the statuses of the files themselves.

| File | Decision | Status |
|---|---|---|
| [ADR-001-express-on-workers.md](ADR-001-express-on-workers.md) | Express 5 runs inside the Worker, not in a Container | Accepted |
| [ADR-002-vectorize-namespace-and-d1-gate.md](ADR-002-vectorize-namespace-and-d1-gate.md) | Vectorize proposes candidates; D1 decides ownership, live version and deletion | Accepted |
| [ADR-003-own-pdf-layout-parser.md](ADR-003-own-pdf-layout-parser.md) | Own PDF parser; not `toMarkdown` for PDFs; not an external API | Accepted |
| [ADR-004-refuse-first-evidence-gate.md](ADR-004-refuse-first-evidence-gate.md) | Refuse first: an evidence gate before the answer model is called | Accepted |
| [ADR-005-no-answer-cache.md](ADR-005-no-answer-cache.md) | No cache of answers or other derived content | Accepted |
| [ADR-006-purge-superseded-versions.md](ADR-006-purge-superseded-versions.md) | Purge superseded versions after activation | Accepted |
| [ADR-007-better-auth-without-email-verification.md](ADR-007-better-auth-without-email-verification.md) | Better Auth with email and password, without email verification | Accepted |
| [ADR-008-ai-search-rejected.md](ADR-008-ai-search-rejected.md) | Cloudflare AI Search rejected; the pipeline is built from primitives | Accepted |
| [ADR-009-single-worker-workflows.md](ADR-009-single-worker-workflows.md) | One Worker hosts Next.js, Express and all Workflows | Accepted |
| [ADR-010-db-layer-and-local-d1-tests.md](ADR-010-db-layer-and-local-d1-tests.md) | Workspace-scoped DB layer and local D1 tests | Accepted |
| [ADR-011-auth-sessions-and-turnstile.md](ADR-011-auth-sessions-and-turnstile.md) | Auth, sessions and Turnstile | Accepted |
| [ADR-011-pdf-layout-parser.md](ADR-011-pdf-layout-parser.md) | PDF layout parser rules | Accepted |
| [ADR-012-document-upload-and-file-serving.md](ADR-012-document-upload-and-file-serving.md) | Document upload and private file serving | Accepted |
| [ADR-013-chat-stream-contract.md](ADR-013-chat-stream-contract.md) | Chat stream event payloads | Accepted |
| [ADR-014-non-pdf-parsing-and-ocr.md](ADR-014-non-pdf-parsing-and-ocr.md) | Non-PDF parsing and OCR of scanned pages | Accepted |
| [ADR-015-ingestion-idempotency-and-local-fakes.md](ADR-015-ingestion-idempotency-and-local-fakes.md) | Ingestion idempotency and local fakes | Accepted |
| [ADR-016-source-viewer.md](ADR-016-source-viewer.md) | Source viewer | Accepted |
| [ADR-018-evidence-gate.md](ADR-018-evidence-gate.md) | Evidence gate rules (rerank, decision order, rare terms) | Proposed |
| [ADR-019-verified-document-delete.md](ADR-019-verified-document-delete.md) | Verified document delete | Accepted |
| [ADR-020-answer-stream-and-verifier.md](ADR-020-answer-stream-and-verifier.md) | Answer stream and citation verifier | Proposed |
| [ADR-021-document-insights.md](ADR-021-document-insights.md) | Document insights | Proposed |
| [ADR-021-local-dev.md](ADR-021-local-dev.md) | Local development with `pnpm dev` | Accepted |
| [ADR-022-url-import-and-sources.md](ADR-022-url-import-and-sources.md) | URL import and sources | Accepted |
| [ADR-023-reindex-and-version-mime.md](ADR-023-reindex-and-version-mime.md) | Re-index and per-version file type | Proposed |
| [ADR-024-sources-page.md](ADR-024-sources-page.md) | The sources page | Accepted |
| [ADR-025-golden-set-evaluation.md](ADR-025-golden-set-evaluation.md) | Golden-set evaluation runs over HTTP | Proposed |
| [ADR-026-privacy-hardening.md](ADR-026-privacy-hardening.md) | Privacy hardening | Accepted |
| [ADR-028-ci-and-remote-suites.md](ADR-028-ci-and-remote-suites.md) | CI, the gitleaks hook and the remote suites | Accepted |
| [ADR-030-deploy-seed-and-smoke.md](ADR-030-deploy-seed-and-smoke.md) | One-command deploy, demo seed and smoke test | Accepted |
| [ADR-031-activation-records-version-and-local-reranker.md](ADR-031-activation-records-version-and-local-reranker.md) | Activation records the version number; local mode reranks by shared words | Accepted |
