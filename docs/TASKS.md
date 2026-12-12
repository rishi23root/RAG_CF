# DocChat: Implementation Task List

**Update 10 Dec 2026:** single Worker (`docchat`) defined by one root `wrangler.jsonc`, no dashboard setup (SRS 5.9, NFR-ARCH-01). Custom domain chosen, hostname TBD. Shared demo login + sign-up; no open demo sandbox.

**ADR-009 (10 Dec 2026):** one Worker hosts Next.js, Express and all Workflows (SRS 5.9.5). T-02A proves it. If T-02A fails, the companion Workflows Worker fallback (SRS 5.9.6) **requires Rishi's explicit approval**; stop and ask.

Source of truth: SRS.md (Sections 3 to 8). Work top to bottom. Each task = 1 to 3 conventional commits. Do not start a task until its dependencies pass their acceptance criteria. **M** = must-have (assignment), **S** = showcase extra (only after the M-gate), estimates are focused hours with AI assistance.

**Timeline (IST).** Start Thu 10 Dec ~3 PM. **M-gate: Fri 11 Dec 10 PM** (all M tasks merged, deployed on the public URL, smoke test green). Showcase extras Fri night to Sat 8 AM. **Freeze Sat 12 Dec 9:30 AM**: README, video, submission by 11:00 AM (50 min buffer before ~11:50 AM).

**Cut order if behind** (cut from the top): T-46 crawl → T-47 entailment check → T-45 SSE progress → T-44 tables tab → T-48 map-reduce insights. Never cut: isolation tests, version gate, delete verification, refusal gate, citations.

## Phase 0: Foundation (Thu 3 PM to 8 PM)

### T-00 (M) Repo bootstrap · 0.5 h
- Desc: pnpm workspace with `apps/web`, `apps/api`, `packages/{shared,rag,providers,connectors}`; TS strict base config; ESLint + Prettier; Vitest root config; `.gitignore` (incl. `.dev.vars`, `.secrets.json`, `.wrangler`, `.open-next`); gitleaks pre-commit (lefthook or husky); MIT/none licence; empty README with title; `scripts/check-single-config.ts` (fails if more than one `wrangler.{json,jsonc,toml}` exists; the root one is the only allowed config).
- Deps: none.
- Accept: `pnpm i && pnpm typecheck && pnpm test` pass on an empty skeleton; committing a fake secret is blocked by the hook; adding a second wrangler config fails the check.
- Commit: `chore: bootstrap pnpm monorepo with strict TS, lint, test, secret scanning`

### T-03A (M) Author the single root wrangler.jsonc · 1 h
- Desc: Create `wrangler.jsonc` exactly as in SRS 5.9.2: `name: docchat`, `main: ./apps/web/worker.ts`, `nodejs_compat`, `limits.cpu_ms`, `assets` (`apps/web/.open-next/assets`), D1 `DB` (`database_name: docchat`, `migrations_dir: ./apps/api/migrations`), R2 `FILES` (`bucket_name: docchat-files`), Vectorize `VECTORS` (`docchat-chunks`), `ai` (remote), three Workflows, three rate limits, crons, vars, `secrets.required`, commented custom-domain `routes` entry (domain TBD), `env.dev` with the remote dev Vectorize index. Generate binding types with `wrangler types` into `packages/shared/src/cloudflare-env.d.ts`.
- Deps: T-00.
- Accept: `wrangler deploy --dry-run` and `wrangler dev` accept the config with no schema errors; `wrangler types` lists DB, FILES, VECTORS, AI, INGEST_WF, DELETE_WF, SYNC_WF, RL_*; the first deploy auto-creates D1 `docchat` and R2 `docchat-files` (no manual creation); if wrangler writes ids back into the config, the diff is reviewed and committed.
- Commit: `chore(infra): single root wrangler.jsonc with all bindings`

### T-03B (M) Idempotent provisioning script for what the config can't create · 1 h
- Desc: `scripts/provision.ts` + `scripts/infra/vectorize.ts`: (1) `wrangler vectorize list --json` → create `docchat-chunks` and `docchat-chunks-dev` if missing (`--dimensions=1024 --metric=cosine`); (2) `wrangler vectorize list-metadata-index <index> --json` → create missing `version_id`, `document_id`, `kind` (string) **before any insert**; (3) Turnstile widget: if `TURNSTILE_SITE_KEY` empty and `CLOUDFLARE_API_TOKEN` present, look up/create widget via API for the configured hostname; otherwise print that local dev uses test keys; (4) print a summary table of resources (exists/created). All wrangler calls use `-c wrangler.jsonc` where supported. Never deletes or recreates resources.
- Deps: T-03A.
- Accept: running twice is a no-op (second run prints "exists" for all); `wrangler vectorize list-metadata-index docchat-chunks` shows 3 indexes; no dashboard step.
- Commit: `chore(infra): idempotent provisioning for vectorize index and metadata indexes`

### T-01 (M) Single Worker: OpenNext custom entry + Express mounted at /api · 2 h
- Desc: Next.js 16 App Router + Tailwind v4 + shadcn/ui in `apps/web` with `@opennextjs/cloudflare`. Create `apps/web/worker.ts` (OpenNext custom worker) that imports the generated handler from `./.open-next/worker.js` and the Express 5 app from `apps/api/src/app.ts`. Routing: pathname `/api` or `/api/...` → Express; everything else → Next.js. Express runs through the Workers `node:http` bridge (`httpServerHandler` from `cloudflare:node`, `nodejs_compat`). Remove any Next.js `app/api` proxy route. Landing placeholder.
- Deps: T-00, T-03A (config).
- Accept: `wrangler dev` (root config) serves the landing page and `/api/health` JSON from Express on the same port; no service binding used; only one wrangler config in the repo.
- Commit: `feat: single worker with opennext custom entry routing /api to express`

### T-02 (M) Platform spike inside the custom worker · 1.5 h
- Desc: Prove in one deploy of the single Worker: (1) Express JSON route, (2) raw-body upload route (`express.raw({limit:'26mb', type:'*/*'})`) writing 20 MB to R2, (3) SSE route streaming 10 events with flushes through Express, (4) a trivial Workflow class exported from `worker.ts` and triggered from an Express route, (5) `scheduled` handler in `worker.ts` triggered via local `/__scheduled`.
- Deps: T-01.
- Accept: all five work locally (`wrangler dev` on the built Worker) and deployed. Workflow registration is proven in detail by T-02A.
- Commit: `feat: spike sse, raw upload, workflows and cron in the custom worker entry`

### T-02A (M) Spike: Workflows in the one Worker (ADR-009) · 1.5 h
- Desc: Prove that the ingest, delete and sync Workflow classes (`IngestVersionWorkflow`, `DeleteDocumentWorkflow`, `SyncSourceWorkflow`) register and run when exported from the OpenNext custom entry `apps/web/worker.ts`, with `workflows` entries in the root `wrangler.jsonc` that have no `script_name`. Build throwaway spike versions of the three classes: each has one `step.do` that reads a small object from R2 (`FILES`) and returns its size, then completes. Add two triggers: a Next.js route handler `app/spike/wf/route.ts` that starts a Workflow via `(await getCloudflareContext({ async: true })).env.<BINDING>.create()`, and an Express route `GET /api/spike/wf/:kind` that starts it via `env.<BINDING>.create()`. Test on the **built** Worker: `opennextjs-cloudflare build && wrangler dev -c wrangler.jsonc` (or `opennextjs-cloudflare preview`), then once deployed with `wrangler deploy`. Record results in `docs/decisions/ADR-009-single-worker-workflows.md`. Remove the spike routes before the M-gate.
- Deps: T-02.
- **PASS (all must hold):**
  1. Build succeeds and the Worker starts under `wrangler dev` with no "class not exported"/binding errors.
  2. `wrangler workflows list` shows `docchat-ingest`, `docchat-delete` and `docchat-sync` attached to Worker `docchat`.
  3. Each of the three Workflows can be started from the **Next.js route handler** and from the **Express route** (6 starts).
  4. Each instance's R2 read step returns the expected size; `wrangler workflows instances describe <workflow> <id>` (or the instance status API) shows `complete`.
  5. The cron handler (`scheduled`) still fires locally via `/__scheduled`.
  6. The same holds on the deployed Worker for at least one start per Workflow.
- **FAIL:** any of 1 to 6 fails for a reason that cannot be fixed within the 1.5 h timebox (e.g. the OpenNext build drops extra exports, or the Workflows runtime cannot find the classes).
- **On FAIL:** stop. Write the evidence (commands, errors) in ADR-009 and ask Rishi whether to use the companion Workflows Worker fallback (SRS 5.9.6). **Do not implement the fallback without Rishi's explicit approval.**
- Commit: `spike: workflows exported from opennext custom entry (adr-009)`

### T-03C (M) Local dev workflow (`pnpm dev`) · 1 h
- Desc: `scripts/dev.ts` per SRS 8.2: ensure `.dev.vars` (copy example, random `BETTER_AUTH_SECRET`, Turnstile test keys) → provision → `wrangler d1 migrations apply DB --local` → OpenNext build → `wrangler dev --env dev -c wrangler.jsonc`. Optional `pnpm dev:ui` = `next dev` with `/api` rewrite to the wrangler port. Add `pnpm db:migrate:local` / `db:migrate:remote` scripts.
- Deps: T-01, T-03B.
- Accept: a fresh clone + `pnpm i && pnpm dev` (after `wrangler login`) reaches a working UI and `/api/health` with local D1/R2 and remote AI/Vectorize; no manual setup.
- Commit: `chore(dev): one-command local dev with wrangler dev and local migrations`

### T-04 (M) D1 schema + repository layer · 1.5 h
- Desc: migrations in `apps/api/migrations` for SRS 5.5 (incl. FTS5 table and triggers); `src/db/repos/*.ts` with `ctx`-first functions that always scope by `workspace_id`; ULID helper; ESLint rule (no-restricted-syntax) forbidding `env.DB.prepare` outside `src/db`.
- Deps: T-03C.
- Accept: migrations apply local + remote via `wrangler d1 migrations apply`; unit test: each repo read/update/delete with workspace B on A's id returns nothing / changes nothing; FTS insert/delete triggers verified.
- Commit: `feat(db): schema, fts5 and workspace-scoped repositories`

### T-05 (M) Providers package · 1 h
- Desc: interfaces `EmbeddingProvider`, `Reranker`, `ChatModel` (stream + complete), `OcrProvider`; Workers AI implementations (`@cf/baai/bge-m3`, `@cf/baai/bge-reranker-base`, `@cf/openai/gpt-oss-120b` with fallback `@cf/google/gemma-4-26b-a4b-it`); retries with backoff; optional AI Gateway option (`gateway: { id, skipCache: true, collectLog: false }`); fakes for tests.
- Deps: T-02.
- Accept: smoke route (dev only) shows embedding length 1024, reranker scores for 3 passages, a streamed 1-sentence completion. Model ids come from env.
- Commit: `feat(providers): workers ai embedding, rerank, chat and ocr providers`

## Phase 1: Auth and upload (Thu 7 PM to 11 PM)

### T-06 (M) Auth with Better Auth + Turnstile · 2 h
- Desc: Better Auth (email+password, min 10 chars) on D1 mounted at `/api/auth/*` via `toNodeHandler`; session middleware sets `req.ctx = {userId, workspaceId}`; workspace auto-created on sign-up (database hook); Turnstile on sign-up verified server-side; rate limits on sign-up/sign-in; web pages sign-up, sign-in, sign-out, protected `(app)` layout with redirect.
- Deps: T-04.
- Accept: sign-up creates user + workspace; cookie HttpOnly/Secure/SameSite=Lax; protected API returns 401 without session; Turnstile failure blocks sign-up; e2e sign-up test passes with Turnstile test keys.
- Commit: `feat(auth): better auth email/password with turnstile and workspaces`

### T-07 (M) Upload API + storage · 1.5 h
- Desc: `POST /api/documents` per SRS 5.8: auth, rate limit, quotas (FR-12), magic-byte sniffing (PDF `%PDF-`, ZIP-based OOXML/ODF, UTF-8 text), sha256, duplicate check (FR-14), R2 put at `ws/{ws}/doc/{doc}/v/{ver}/original`, rows inserted, Workflow created, 202. `X-Replace-Document-Id` creates version n+1. `GET /api/documents/:id/file` with ownership check and no-store.
- Deps: T-06.
- Accept: integration tests for 202/409/413/415/429; another user's file request → 404; R2 key contains no filename.
- Commit: `feat(api): document upload with validation, quotas and private file streaming`

### T-08 (M) Library page v1 + upload UI · 1.5 h
- Desc: `/documents` table (FR-55) with status badges and progress (polling 2 s while not ready), drag-drop multi-upload with client-side checks, "New version of X?" prompt on name match, empty state.
- Deps: T-07.
- Accept: uploading 3 files shows 3 rows progressing; errors are human-readable; keyboard accessible.
- Commit: `feat(web): documents library and upload`

## Phase 2: Ingestion (Fri 12 AM to 9 AM, incl. sleep; agent can run long tasks)

### T-09 (M) PDF layout parser (packages/rag/parse) · 3 h
- Desc: SRS 6.2.1: unpdf `getDocumentProxy`, `extractTextItems` → lines → headings → tables (GFM) → header/footer removal → cross-page table join; page Markdown + blocks. `inspectPages` classification. Fixtures (6 PDFs, generate synthetic ones with a script using pdf-lib/pdfkit where licensing is unclear) + snapshot tests.
- Deps: T-00.
- Accept: snapshots match for all fixtures; ruled and borderless tables produce correct column counts and header row; a 300-page PDF parses 25 pages under 128 MB in a Worker test.
- Commit(s): `feat(rag): pdf layout parser with table detection`, `test(rag): pdf fixtures and snapshots`

### T-10 (M) Other formats + OCR · 1.5 h
- Desc: toMarkdown adapter for DOCX/XLSX/CSV/HTML/ODT; TXT/MD reader; OCR path (extractImages → OCR provider) with `kind='ocr'`; toMarkdown fallback for malformed PDFs with warning.
- Deps: T-05, T-09.
- Accept: DOCX and XLSX fixtures yield headings/tables; scanned fixture page yields text tagged OCR.
- Commit: `feat(rag): non-pdf formats via toMarkdown and ocr for scanned pages`

### T-11 (M) Chunker · 1.5 h
- Desc: SRS 6.3: text chunks (450/700 tokens, 60 overlap, no cross-heading), table chunks with repeated caption + header and row ranges, context prefix, linearised table description, ordinals.
- Deps: T-09.
- Accept: unit tests for budgets, overlap, header repetition, page ranges; no table chunk contains prose.
- Commit: `feat(rag): structure and table aware chunker`

### T-12 (M) IngestVersionWorkflow · 3 h
- Desc: steps per SRS 5.3: load/validate → parse in 25-page steps (results to R2 tmp) → chunk → embed (batches of 32) → insert chunks (D1 batch) → upsert vectors (namespace = ws, metadata ids only, batches of 500) → wait-visible (poll with backoff ≤ 10 min) → activate (single D1 batch, conditional on document still `active` state and version still latest) → purge superseded version (vectors, chunks, insights, R2 original) → delete tmp → trigger insights. Status/progress updates each step; error codes (FR-15); idempotent steps (deterministic ids from versionId + ordinal for re-runs).
- Deps: T-04, T-05, T-10, T-11.
- Accept: integration test with fakes passes the full happy path, failure path (previous version stays active), retry idempotency (no duplicate chunks); a real 50-page PDF reaches Ready ≤ 90 s deployed.
- Commit(s): `feat(api): durable ingestion workflow`, `feat(api): atomic version activation and purge`

### T-13 (M) Insights · 1.5 h
- Desc: SRS 6.9 single-pass version (≤ 40 sampled chunks), zod-validated JSON, key-fact verification, suggested-question pre-check via retrieval; store in `insights`; status pending/ready/failed.
- Deps: T-12, T-16 (retrieval) for the question pre-check (stub it first, wire later).
- Accept: fixture report produces summary, ≥ 3 verified key facts with pages, 5 questions that all pass the retrieval threshold.
- Commit: `feat(rag): document insights with verified key facts`

## Phase 3: Retrieval and chat (Fri 9 AM to 4 PM)

### T-14 (M) Hybrid retrieval + D1 gate · 2 h
- Desc: SRS 6.5: scope resolution, vector query (namespace + $in filter or namespace-only fallback), FTS5 query sanitiser + BM25, gate join via `json_each`, RRF k=60, diversity caps, neighbour expansion; drop counters logged.
- Deps: T-12.
- Accept: unit tests for sanitiser/RRF; integration: chunks of superseded/deleting/other-workspace versions never returned even if fake vector store returns them.
- Commit: `feat(rag): hybrid retrieval with authoritative d1 gate`

### T-15 (M) Rerank + evidence gate · 1 h
- Desc: rerank top 24, keep 8 ≥ RERANK_MIN, gate per SRS 6.7 with env thresholds; returns `{decision: 'refuse'|'answer'|'low', sources}`.
- Deps: T-14.
- Accept: unit tests over synthetic score sets; unanswerable fixture questions → refuse without any LLM call (assert fake not called).
- Commit: `feat(rag): reranking and evidence gate`

### T-16 (M) Answer generation + SSE + verification · 3 h
- Desc: follow-up rewrite, prompt (SRS 6.6), streamed generation through Express SSE (`status/token/citations/verdict/done/error`), NOT_FOUND handling, verifier (SRS 6.8 steps 1, 2, 3 lexical, 4, 5), one stricter regeneration, persistence of messages with citations and `cited_document_ids`; fallback model on timeout.
- Deps: T-15.
- Accept: unit tests for verifier (numbers, quotes, citation ids); integration: fabricated number in fake LLM output → partial/refused; refusal path ≤ 2 s; streaming visible incrementally through the custom worker entry.
- Commit(s): `feat(api): streaming grounded answers`, `feat(rag): citation and number verification`

### T-17 (M) Conversations API · 0.75 h
- Desc: CRUD for conversations, scope validation (≤ 20 doc ids, all in workspace), title auto-set from first question (truncated, no LLM).
- Deps: T-06.
- Accept: scope with a foreign doc id → 400; list sorted by updated.
- Commit: `feat(api): conversations with validated scope`

### T-18 (M) Chat UI · 3 h
- Desc: `/chat` and `/chat/[id]`: conversation list, scope selector (all / pick docs), message list with streaming (aria-live), citation chips [n] with hover preview (title, v, page, snippet), verdict handling (swap to refusal, dotted underline for unverified sentences, confidence label), refusal card with closest passages, suggested questions in empty state.
- Deps: T-16, T-17.
- Accept: e2e: ask → stream → citations clickable; refusal renders; keyboard-only flow works.
- Commit: `feat(web): chat with streaming answers and citations`

### T-19 (M) Source viewer panel · 2 h
- Desc: right panel/sheet: PDF via `react-pdf` (pdfjs worker served locally), jump to page, highlight snippet in text layer (normalised fuzzy match), table chunk rendered as table; non-PDF chunk Markdown view with highlight; "Open document" link; OCR badge.
- Deps: T-18, T-07.
- Accept: clicking a table citation opens the right page with the row highlighted on fixture; works for DOCX citation.
- Commit: `feat(web): source viewer with page highlight`

## Phase 4: Versioning, deletion, library, sources (Fri 4 PM to 10 PM)

### T-20 (M) Version UX · 1 h
- Desc: document page header "v3 · updated …", Replace action, failed-new-version banner (FR-28), version badges on citations, re-index action (FR-19).
- Deps: T-12, T-18.
- Accept: version-swap test (SRS 7.5) passes end to end.
- Commit: `feat: version replace, re-index and version badges`

### T-21 (M) DeleteDocumentWorkflow + receipts · 2 h
- Desc: FR-70..77: mark deleting → vectors deleteByIds (batches) → chunks/FTS/insights/versions → R2 prefix delete → redact messages (FR-72) → verify (getByIds empty with polling, D1 counts, R2 list) → receipt; bulk delete; cron sweeper for stuck deletions; receipts API.
- Deps: T-12, T-16.
- Accept: delete test (SRS 7.6) passes; re-running the workflow is a no-op; receipt contains counts only.
- Commit: `feat(api): verified hard delete with receipts and chat redaction`

### T-22 (M) Document detail page + library v2 · 2 h
- Desc: `/documents/[id]` with insights, metadata, suggested questions (start scoped chat), versions; library actions (view, ask, replace, re-index, delete with exact-scope confirm), search/filter/sort, multi-select bulk delete/ask; receipt toast/dialog "Deleted and verified".
- Deps: T-13, T-20, T-21.
- Accept: all FR-55..58 actions work; e2e delete shows verified receipt.
- Commit: `feat(web): document page with insights and full library actions`

### T-23 (M) Connector interface + URL import · 2 h
- Desc: `packages/connectors`: `Connector` interface (FR-61), `upload` (built-in source), `url` connector with SSRF-safe fetch (FR-64), HTML cleanup + toMarkdown; `SyncSourceWorkflow` creating documents/versions by external_id + content hash (unchanged → skip); sources API (list/create/sync/patch/delete).
- Deps: T-12.
- Accept: SSRF unit tests (127.0.0.1, 10.x, 169.254.169.254, [::1], decimal IP, redirect to private) all rejected; importing a public page yields a Ready doc whose citations show URL + heading; re-sync with changed content creates v2.
- Commit(s): `feat(connectors): connector interface and url import`, `feat(api): sources api and sync workflow`

### T-24 (M) Sources page · 1 h
- Desc: `/sources` list with type, target, docs count, status, last sync, error; "Add source" dialog (URL; crawl option disabled until T-46); Sync now; delete source with count confirm.
- Deps: T-23.
- Accept: statuses update while syncing; delete removes its documents with receipts.
- Commit: `feat(web): sources page with sync status`

### T-25 (M) Privacy hardening · 1.5 h
- Desc: allow-listed `log()` helper + sentinel test (NFR-05), security headers/CSP in web, 404-not-403 policy, R2 no public access check (bucket never gets an r2.dev URL or custom domain in config), AI Gateway logging off if gateway used, rate limits wired on all routes per NFR-15.
- Deps: T-16, T-21.
- Accept: sentinel test passes across ingest + chat + delete; securityheaders check A; no secret in repo (gitleaks clean history).
- Commit: `feat: privacy hardening, content-free logging and security headers`

### T-26 (M) Isolation, version, delete, table test suites · 2 h
- Desc: implement SRS 7.4 to 7.7 (integration with fakes in CI; remote variant runnable manually against deployed env).
- Deps: T-21, T-23, T-25.
- Accept: all green locally and in CI (integration part); remote run recorded in `eval/report.md`.
- Commit: `test: isolation, version-swap, delete and table suites`

### T-27 (M) Eval harness + threshold calibration · 1.5 h
- Desc: `eval/golden.jsonl` (~40 items, SRS 6.10), `pnpm eval` runner, metrics, threshold sweep, `eval/report.md`; commit tuned thresholds to wrangler vars.
- Deps: T-16, fixture corpus.
- Accept: report shows metrics vs targets; thresholds chosen meet refusal precision ≥ 0.9 or the gap is documented honestly.
- Commit: `feat(eval): golden set, metrics and calibrated thresholds`

### T-28 (M) One-command deploy, public URL, demo seed · 1.5 h
- Desc: `scripts/deploy.ts` per SRS 8.3: preflight (`wrangler whoami`, single-config check, gitleaks) → provision (T-03B: Vectorize index + metadata indexes, Turnstile widget via API if possible) → OpenNext build → remote D1 migrations (`wrangler d1 migrations apply DB --remote`; if the D1 DB does not exist yet, deploy first so auto-provisioning creates it) → secrets check (`wrangler secret list`; stop with the `wrangler secret put` command if a required secret is missing) → `wrangler deploy -c wrangler.jsonc` → smoke (`scripts/smoke.ts`: health, demo sign-in, upload fixture, answerable + unanswerable question, delete + receipt). Custom domain: the `routes` entry in `wrangler.jsonc` stays commented until Rishi names the domain (zone must be on Cloudflare); workers.dev is the temporary public URL. `pnpm seed:demo` creates the **shared demo account** with the sample corpus (idempotent). No dashboard steps.
- Deps: all M above.
- Accept: on a clean checkout, `pnpm deploy` completes with no manual Cloudflare step; a fresh browser can sign up on the public URL and complete the 7.3 e2e flow; the shared demo login shows Ready sample docs; running `pnpm deploy` again changes nothing beyond a new Worker version. **This is the M-gate.**
- Commit: `chore(deploy): one-command deploy with provisioning, migrations, secrets check, smoke test and demo seed`

### T-29 (M) Custom domain cut-over (when the domain is known) · 0.25 h
- Desc: Uncomment and fill `routes: [{ pattern: "<domain>", custom_domain: true }]` in the root `wrangler.jsonc`, set `APP_URL`, run `pnpm deploy`; update the Turnstile widget hostnames via API (provision script). Only if the zone is on Cloudflare.
- Deps: T-28; domain decision by Rishi.
- Accept: the app loads on the custom domain with valid TLS; Better Auth trusted origins include it; Turnstile works there.
- Commit: `chore(infra): attach custom domain via wrangler routes`

## Phase 5: Showcase extras (after M-gate, Fri 10 PM to Sat 8 AM, in this order)

### T-40 (S) Landing page polish · 1 h
- Desc: FR-83: landing hero, privacy promise, how-it-works strip, "Sign up" and "Sign in" with the demo-login hint. No open demo sandbox (dropped by decision).
- Deps: T-28.
- Accept: landing looks polished on desktop and 375 px; sign-up and sign-in reachable; no sandbox endpoint exists.
- Commit: `feat(web): landing page polish`

### T-41 (S) Settings + delete account · 1 h
- Desc: FR-06/07: usage meter, delete account flow with final receipt.
- Accept: account deletion leaves zero rows/objects/vectors for that workspace (verified).
- Commit: `feat: settings and verified account deletion`

### T-42 (S) Version history panel + compare-friendly retrieval · 1 h (FR-27, FR-46)
### T-43 (S) Feedback + copy answer · 0.5 h (FR-44)
### T-44 (S) Tables tab on document page · 1 h (FR-54)
### T-45 (S) SSE ingestion progress instead of polling · 1 h (FR-16 S)
### T-46 (S) Website crawl connector (≤ 25 pages, sitemap/links, robots.txt) + auto-sync cron · 2.5 h (FR-65, FR-66)
### T-47 (S) Entailment check with LLM in verifier · 1 h (SRS 6.8 step 3 S)
### T-48 (S) Map-reduce insights for long documents · 1 h (FR-53)
### T-49 (S) Dark mode, mobile sheet polish, empty states, loading skeletons · 1.5 h (NFR-51, NFR-53)
Each: Accept = feature works in deployed app, no regression in T-26 suites; one commit each (`feat: ...`).

## Phase 6: Submission (Sat 8 AM to 11 AM)

### T-60 (M) README + docs · 1.5 h
- Desc: README per SRS 9.1; `docs/architecture.md`, `docs/decisions/*.md` (ADRs 001 to 008), cost table, eval summary, risks, not-built list.
- Accept: a reader can run, understand and evaluate the app without asking questions.
- Commit: `docs: readme, architecture, decisions and evaluation`

### T-61 (M) AI setup docs · 0.5 h
- Desc: finalise CLAUDE.md, `.cursor/rules/*.mdc`, `docs/ai-setup.md` with the "AI was wrong" story from `docs/ai-mistakes.md`.
- Commit: `docs: ai setup, rules and where the ai was wrong`

### T-62 (M) Demo video · 1 h
- Desc: record per SRS 10 (≤ 5 min), upload unlisted, link in README.
- Accept: covers all six concerns + the defended decision.

### T-63 (M) Final checks + submission email draft · 0.5 h
- Desc: fresh-account run-through on public URL, gitleaks on full history, model catalog check (no deprecated ids), reply email draft (repo, URL, demo credentials, video, README link). Rishi sends it himself.

## Suggested commit sequence (clean history)
1. chore: bootstrap pnpm monorepo with strict TS, lint, test, secret scanning
2. chore(infra): single root wrangler.jsonc with all bindings
3. chore(infra): idempotent provisioning for vectorize index and metadata indexes
4. feat: single worker with opennext custom entry routing /api to express
5. feat: spike sse, raw upload, workflows and cron in the custom worker entry
6. spike: workflows exported from opennext custom entry (adr-009)
7. chore(dev): one-command local dev with wrangler dev and local migrations
8. feat(db): schema, fts5 and workspace-scoped repositories
9. feat(providers): workers ai embedding, rerank, chat and ocr providers
10. feat(auth): better auth email/password with turnstile and workspaces
11. feat(api): document upload with validation, quotas and private file streaming
12. feat(web): documents library and upload
13. feat(rag): pdf layout parser with table detection
14. test(rag): pdf fixtures and snapshots
15. feat(rag): non-pdf formats via toMarkdown and ocr for scanned pages
16. feat(rag): structure and table aware chunker
17. feat(api): durable ingestion workflow
18. feat(api): atomic version activation and purge
19. feat(rag): hybrid retrieval with authoritative d1 gate
20. feat(rag): reranking and evidence gate
21. feat(api): streaming grounded answers
22. feat(rag): citation and number verification
23. feat(rag): document insights with verified key facts
24. feat(api): conversations with validated scope
25. feat(web): chat with streaming answers and citations
26. feat(web): source viewer with page highlight
27. feat: version replace, re-index and version badges
28. feat(api): verified hard delete with receipts and chat redaction
29. feat(web): document page with insights and full library actions
30. feat(connectors): connector interface and url import
31. feat(api): sources api and sync workflow
32. feat(web): sources page with sync status
33. feat: privacy hardening, content-free logging and security headers
34. test: isolation, version-swap, delete and table suites
35. feat(eval): golden set, metrics and calibrated thresholds
36. chore(deploy): one-command deploy with provisioning, migrations, secrets check, smoke test and demo seed
37. (showcase) feat(web): landing page polish … feat: website crawl connector …
38. docs: readme, architecture, decisions and evaluation
39. docs: ai setup, rules and where the ai was wrong

Rules: small commits, each builds and passes tests; no "wip"/"fix typo" chains (squash locally before pushing); never commit `.dev.vars`; no force-push to main once shared.

## Agent hand-off prompt (paste per task)
~~~text
You are implementing task <T-xx> of DocChat. Read CLAUDE.md, then SRS.md sections referenced by the task, then the task block in TASKS.md.
Implement only this task. Follow the acceptance criteria exactly and add the tests they imply.
Before finishing: run pnpm typecheck, pnpm lint, pnpm test; list what you changed, how each acceptance criterion is met, and anything you were unsure about.
Never weaken workspace scoping, never log document content, never commit secrets.
~~~
