# CLAUDE.md: DocChat

DocChat is a "chat with your documents" web app: users sign up, add documents (upload or URL import), and ask questions answered only from their own documents, with verifiable citations. Built from scratch with RAG. TypeScript everywhere.

Specs: `docs/SRS.md` (requirements and design, Sections 1 to 14) and `docs/TASKS.md` (ordered tasks with acceptance criteria). Work one task at a time; do not implement beyond the task you were given.

## Stack
- **One Cloudflare Worker, `docchat`**, defined by the **single root `wrangler.jsonc`**.
- `apps/web`: Next.js 16 (App Router) + Tailwind CSS v4 + shadcn/ui, built with `@opennextjs/cloudflare`.
- `apps/web/worker.ts`: the Worker entry (OpenNext custom worker). Requests to `/api` or `/api/*` go to the Express 5 app; everything else goes to the generated Next.js handler. It also exports the Workflow classes (`IngestVersionWorkflow`, `DeleteDocumentWorkflow`, `SyncSourceWorkflow`) and the `scheduled` handler.
- `apps/api`: the Express 5 app (a library imported by `worker.ts`, not a separate Worker), D1 migrations in `apps/api/migrations`.
- Data: D1 (tables + FTS5), R2 (private files), Vectorize (1024-d cosine, namespace = workspace id), Workers AI (bge-m3 embeddings, bge-reranker-base, gpt-oss-120b with gemma-4 fallback, toMarkdown).
- `packages/shared` (zod schemas, types, limits), `packages/rag` (parse, chunk, retrieve, gate, verify, prompts; pure TS), `packages/providers` (model interfaces + Workers AI impls), `packages/connectors` (connector interface, upload, url).

## Commands
- `pnpm i` · `pnpm dev` (creates `.dev.vars` if missing; runs `pnpm run provision` only when `CLOUDFLARE_API_TOKEN` is set; applies local D1 migrations; builds; runs `wrangler dev --env dev`) · `pnpm run deploy` (bare deploy is a pnpm built-in, so the script needs `run`; it checks the credentials, that `APP_URL` is a public https URL, and that `DOCCHAT_LOCAL_FAKES` is not in `wrangler.jsonc`; then builds; then, if the D1 database exists, applies remote migrations before `wrangler deploy`, and otherwise deploys first so the database is provisioned, then migrates. Run `pnpm run provision` first)
- `pnpm typecheck` · `pnpm lint` · `pnpm test` · `pnpm test:e2e` · `pnpm eval`
- DB: `pnpm db:migrate:local` / `pnpm db:migrate:remote` (`wrangler d1 migrations apply DB --local/--remote -c wrangler.jsonc`). New migration files only; never edit an applied migration.

## Infrastructure rules (hard requirement)
1. **Never create, change or delete Cloudflare resources in the dashboard.** All infrastructure changes go through the root `wrangler.jsonc` or the committed idempotent scripts (`scripts/provision.ts`, `scripts/deploy.ts`, `scripts/dev.ts`).
2. **One wrangler config only:** the root `wrangler.jsonc`. Do not add `apps/*/wrangler.*`. The CI check `scripts/check-single-config.ts` enforces this.
3. **One Worker only.** Do not introduce a second Worker or a service binding between app parts. If something seems to need it, stop and report.
   - **ADR-009 (10 Dec 2026):** one Worker hosts Next.js (OpenNext custom entry), Express at `/api/*`, the three Workflow classes and the cron handler. The `workflows` entries in the root `wrangler.jsonc` have no `script_name`. Start Workflows from Next.js route handlers via `(await getCloudflareContext({ async: true })).env.<BINDING>.create()` and from Express via `env.<BINDING>.create()`.
   - **Fallback (companion Worker `docchat-workflows` with only the Workflow classes, bound via `script_name`, dev with `wrangler dev -c wrangler.jsonc -c workflows/wrangler.jsonc`) REQUIRES the owner's explicit approval before implementation.** The T-02A spike passed its local checks (ADR-009 criteria 1, 3, 4 and 5; the two deployed checks are still pending), so the fallback is not in use. If a later problem seems to need it, stop, record the evidence in `docs/decisions/ADR-009-single-worker-workflows.md` and ask the owner. Never create the companion Worker or a second config file on your own.
   - `next dev` does not run Workflows. Test the full pipeline on the built Worker: `opennextjs-cloudflare build && wrangler dev` (or `opennextjs-cloudflare preview`).
4. D1 and R2 are auto-provisioned by wrangler from the config on deploy. The **Vectorize index and its metadata indexes are not**: `scripts/provision.ts` creates them (metadata indexes before any vector insert). D1 schema changes are migration files applied with `wrangler d1 migrations apply`.
5. The custom domain (hostname TBD) is attached only via the `routes` entry with `custom_domain: true` in `wrangler.jsonc`.
6. **Secrets:** values live in Worker secrets (`wrangler secret put` or `wrangler deploy --secrets-file`, file git-ignored) and locally in `.dev.vars` (git-ignored). Only secret **names** appear in `wrangler.jsonc` (`secrets.required`) and `.dev.vars.example`. Never hardcode, print or commit secret values.
7. If wrangler writes generated resource ids back into `wrangler.jsonc`, review the diff; commit it only if it keeps the config portable (prefer explicit names).

## Non-negotiable product rules
1. **Workspace scoping.** Every query on user data is scoped by `workspace_id` taken from the session (`req.ctx`), never from the request. SQL lives only in `apps/api/src/db/` repositories whose first argument is `ctx`. Return 404 (not 403) for other workspaces' ids.
2. **Vectorize is a candidate generator, D1 is the authority.** Always query with `namespace: ctx.workspaceId`, then re-check every candidate in D1 against `documents.active_version_id`, `state = 'active'` and `workspace_id`. Never send a chunk to the LLM that did not pass this gate.
3. **Vectorize writes are asynchronous.** Never assume an upsert or delete is immediately visible; ingestion waits for visibility before activation, deletion verifies before writing a receipt. Metadata indexes must exist before inserting vectors.
4. **No content in logs.** Use `log()` from `apps/api/src/lib/log.ts` (allow-listed fields: ids, counts, durations, status, model). Never log document text, chunks, prompts, questions, answers, filenames or imported URLs. No `console.log` of request bodies.
5. **No chunk text in Vectorize metadata.** Metadata = `version_id, document_id, kind, page_start` only. Text lives in D1.
6. **Answers must be grounded.** Every factual sentence cites sources [n]; numbers and quotes must appear in the cited chunk; weak evidence → refusal without calling the answer model (a follow-up question rewrite may call a model before the gate; see `docs/decisions/ADR-020-answer-stream-and-verifier.md`). Do not loosen thresholds or the verifier to make a test pass; report it instead.
7. **Delete means gone.** Deleting a document removes R2 objects, vectors, chunks/FTS, insights and versions, and redacts chat answers that cited it. No caches of derived content anywhere.
8. **Validation:** zod for every body/query/header; magic-byte file type checks; sanitise FTS queries; SSRF-safe fetch for URL imports (`apps/api/src/lib/ssrf.ts`).
9. **Cloudflare runtime:** no Node-only native modules in Workers (no canvas, no sharp, no fs). Keep per-step work small (≤ 25 PDF pages per Workflow step, step results < 1 MiB; put large intermediates in R2 under the version's `tmp/` prefix).

## Conventions
- TypeScript strict, ESM, no `any` (use `unknown` + zod). ULIDs for ids. Timestamps in unix ms.
- Errors: throw `AppError(code, httpStatus, userMessage)`; the error middleware maps to JSON `{ error: { code, message, requestId } }`.
- Model ids and thresholds come from env vars (`LLM_MODEL`, `EMBED_MODEL`, `RERANK_MODEL`, `T_REFUSE`, `T_ANSWER`, `RERANK_MIN`), never hardcoded in logic.
- UI: shadcn/ui components, accessible (labels, focus, aria-live for streaming), no third-party trackers.
- Tests: Vitest for units (pure TS in packages), `@cloudflare/vitest-plugin` (the renamed `@cloudflare/vitest-pool-workers`) for API integration (uses the root `wrangler.jsonc`; config in `apps/api/test/db/`, ADR-010), Playwright for e2e. Each change adds or updates tests that prove its acceptance criteria. Isolation, version-swap and delete suites must stay green.
- Commits: conventional commits (`feat(scope): …`), small and buildable; one task = 1 to 3 commits; no force-push to main.

## When unsure
Check the SRS section the task references. If the SRS is silent or a Cloudflare API behaves differently than described, stop and write the question and your proposed choice in the task summary (and add an ADR in `docs/decisions/` if you made a design choice). Record any place where an AI suggestion was wrong in `docs/ai-mistakes.md` (what it suggested, how it was caught, the fix).
