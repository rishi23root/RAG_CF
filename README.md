# DocChat

DocChat is a "chat with your documents" app that runs on one Cloudflare Worker. You sign up, add your own documents (upload a file, or import a URL), and ask questions in plain language. Answers come only from your documents, each one cites the passage it came from, and the app refuses when the documents do not support an answer. Retrieval, the evidence gate, the citation check, versioning and verified deletion are written here from primitives (Workers AI, Vectorize, D1, R2), not from a ready-made product.

Live URL: Not deployed yet. `https://<public-url>`
<!-- LIVE_URL: put the public https URL here after the first deploy -->

Demo video (90 seconds): not made yet.
<!-- GIF_VIDEO: put the 90-second demo GIF or video link here when it is made -->

> **Status: not deployed.** Everything in this repository has run only on a local Worker, with fake models: hashed-word embeddings, a position-based reranker, a first-sentence answerer and a local vector store. No real answer quality, latency or cost has been measured. The remote isolation run (`pnpm test:remote`) has not been run. The demo seed (`pnpm seed:demo`) and the sample corpus in `demo/corpus` exist. They have run only against the local Worker. Read `eval/report.md` before drawing any conclusion about quality.

## 2. Try it

There is no public URL yet. After the first deploy, open the live URL and sign up at `/sign-up`. A password needs at least 10 characters.

Once the app is deployed and seeded, a shared demo login exists. Its credentials are shared only with reviewers, never in this repository. Anyone who signs in with it sees the same demo documents, so sign up for a private account to add your own.

To try the local version, follow section 3. Then:

The URLs below assume the default port 8787. If you started the app with `--port <port>`, use that port instead.

1. Open `http://localhost:8787/` and choose **Sign up** (or go straight to `/sign-up`).
2. On `/documents`, click **Choose files** (drag and drop also works) and pick a `.txt`, `.md` or text-layer `.pdf`. The upload starts as soon as the files are picked. Sample files: `fixtures/eval/handbook-v1.md`, `fixtures/formats/sample.md`, `fixtures/pdfs/text-report.pdf`.
3. Wait until the document shows Ready.
4. Ask a question on `/chat`. In local fake mode the answer is only the first sentence of the cited source.

## 3. Run it

### Locally (first)

Needs Node 22 or later and pnpm.

```sh
pnpm i && pnpm dev
```

The app is at `http://localhost:8787` (use your `--port` value if you changed it). The first run creates `.dev.vars` (git-ignored) with a generated `BETTER_AUTH_SECRET`, applies the local database migrations and builds.

- **Without `CLOUDFLARE_API_TOKEN`** no Cloudflare account is needed. Data stays under `.wrangler/state`. Workers AI and Vectorize are replaced by local stand-ins. Text, Markdown, CSV, HTML and PDFs with a text layer work; CSV and HTML go through a simple local converter. Word and Excel files, and scanned pages, need Workers AI, so they fail locally.
- **With `CLOUDFLARE_API_TOKEN`** (and `CLOUDFLARE_ACCOUNT_ID`) it first runs `pnpm provision`, then uses real Workers AI and the `docchat-chunks-dev` index (`env.dev` in `wrangler.jsonc`). `wrangler login` alone does not select this mode.
- `pnpm dev --port <port> --persist-to <folder>` changes the port and where local data is kept.
- To stop the local app, press Ctrl+C in the terminal that runs `pnpm dev`. Killing only the `pnpm` process can leave the `workerd` process running, which keeps the port in use.
- `pnpm dev:ui` serves the UI with hot reload at `http://localhost:3000`, sending `/api` to `http://localhost:8787` (fixed in `apps/web/next.config.ts`). It always uses port 8787, so if `pnpm dev` runs on another port, `pnpm dev:ui` does not reach it. Use it for layout work only: the API refuses sign-in, upload and other changes sent from port 3000.

### Deploy (not yet run against Cloudflare)

`pnpm deploy` is a built-in pnpm command, so this project uses `pnpm run deploy`.

Nothing in this section has been run against Cloudflare yet. The steps describe what `scripts/deploy.ts` does.

Before the first run:

1. Run `pnpm i`.
2. Log in with `pnpm exec wrangler login`. For the first deploy, export the token and the account id in your shell as well. Remote commands read them from the shell, not from `.dev.vars`.
   ```sh
   export CLOUDFLARE_API_TOKEN=<token>
   export CLOUDFLARE_ACCOUNT_ID=<account id>
   ```
   The token needs these account permissions: Workers Scripts Edit, D1 Edit, Workers R2 Storage Edit, Vectorize Edit, Workers AI Read, Turnstile Edit. The account id is shown by `pnpm exec wrangler whoami`, or on the dashboard's account home.
3. Install gitleaks 8.30.1 and put it on PATH. The deploy scans the files git would commit with it: tracked files, and untracked files that are not ignored. Build output and `.dev.vars` are not scanned.
4. Store the Better Auth secret once: `pnpm exec wrangler secret put BETTER_AUTH_SECRET -c wrangler.jsonc`. This also creates the Worker. The Turnstile secret is stored by the provisioning step, not by you.

On the first deploy, `wrangler login` alone is not enough: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` must be exported (step 2), so provisioning can create the real Turnstile widget. Public sign-up must never run on Cloudflare's test keys, so the deploy stops while `wrangler.jsonc` still holds the test site key and the two variables are unset. Once the widget's site key is in `wrangler.jsonc`, later runs need only `wrangler login`.

Then deploy:

```sh
APP_URL=https://docchat.<account-subdomain>.workers.dev DEMO_SEED_EMAIL=<demo email> DEMO_SEED_PASSWORD=<demo password> pnpm run deploy
```

- `APP_URL` is the public `https` origin of the app.
- `DEMO_SEED_EMAIL` and `DEMO_SEED_PASSWORD` are the demo account's login. The password is 10 to 128 characters. They are read from the environment and never written to the repository.

The script runs these steps in this order. It stops at the first failure and prints one message.

1. **Preflight.** It checks that:
   - `APP_URL` is a public `https` origin: no path, user name or password; at least two labels and no trailing dot; not an IP address; and its last label is not one of `localhost`, `localdomain`, `local`, `internal`, `lan`, `home`, `corp`, `intranet`, `private`, `test`, `invalid`, `example` or `arpa`. A single label such as `localhost` is refused.
   - `DEMO_SEED_EMAIL` and `DEMO_SEED_PASSWORD` are set.
   - `wrangler.jsonc` does not name `DOCCHAT_LOCAL_FAKES`, in its top-level `vars` or in any environment's `vars`.
   - Node is 22 or newer, and the pnpm major version in `packageManager` (pnpm 12) is the one on PATH.
   - `wrangler whoami --json` succeeds. Plain `whoami` exits 0 when logged out in wrangler 4.172.1, so the script does not use it.
   - `pnpm check:config` passes.
   - `gitleaks` finds no secrets in the files git would commit. It scans a temporary copy of those files, which is removed afterwards.
2. **Provision.** Existing resources are checked, not changed.
   - Creates the Vectorize indexes `docchat-chunks` and `docchat-chunks-dev` (1024 dimensions, cosine) and their metadata indexes (`version_id`, `document_id`, `kind`), where they are missing. An index with another shape stops the deploy.
   - Creates a Turnstile widget for the hostname of the `custom_domain` route if there is one, otherwise for the `APP_URL` hostname. This happens only while `wrangler.jsonc` still holds a test site key. The widget secret is stored as the Worker secret `TURNSTILE_SECRET_KEY`, and the site key is written into `wrangler.jsonc`. Review that diff before you commit it.
3. **Build.** `pnpm run build`.
4. **Secrets check.** It lists the Worker's secret names. If the list cannot be read, it stops and says to store `BETTER_AUTH_SECRET` first, which also creates the Worker. For each required secret that is missing (`BETTER_AUTH_SECRET`, `TURNSTILE_SECRET_KEY`) it stops and prints the exact `wrangler secret put` command. It also stops if `DOCCHAT_LOCAL_FAKES` is a Worker secret.
5. **Migrate and deploy.** It applies the remote D1 migrations and runs `wrangler deploy --var APP_URL:<origin>`. The `--var` replaces the `localhost` value that `wrangler.jsonc` keeps for local development. If the `docchat` database already exists, the migrations run first. On the first run the deploy runs first, because it creates the database.
6. **Seed.** Runs the demo seed against the deployed origin (see below).
7. **Smoke test.** Runs the smoke test against the deployed origin (see below).

A re-run creates nothing twice: the indexes, the widget and the database already exist, the seed finds its documents, and the smoke test deletes its own upload and conversation. What a re-run adds is a new Worker version.

To go back to the previous Worker version, run `pnpm exec wrangler rollback -c wrangler.jsonc`. This does not undo migrations.

For a custom domain, the `routes` entry in `wrangler.jsonc` stays commented until the domain is known. Until then the `workers.dev` address is the public URL. To use a custom domain, replace the placeholder hostname in the commented `routes` entry (`docchat.<domain-tbd>`) with the real hostname, then uncomment the entry. Provisioning takes the hostname from that entry, not from the shell.

### Demo account and smoke test

`pnpm seed:demo [--url <origin>] [--persist-to <dir>]` creates the shared demo account and loads the sample corpus in `demo/corpus`. It needs `DEMO_SEED_EMAIL` and `DEMO_SEED_PASSWORD`.

- It creates the account in D1 directly, with Better Auth's password hash from the API package, so it does not use the sign-up form and needs no Turnstile check. It reads the account with a plain query. The insert that holds the hash goes through a temporary file, which is removed afterwards. On a remote database, wrangler sends that file through D1's import API once, when the account is created, and warns that the database is briefly unavailable while it runs.
- A `localhost`, `127.0.0.1` or `[::1]` URL writes to the local database under `--persist-to` (default `.wrangler/state`, the same default as `pnpm dev`). Any other URL writes to the remote database.
- It signs in as the demo account and reads `demo/corpus/manifest.json`. A document that is not there yet is uploaded at its first version. Each later version is uploaded as a replacement, in order, and the seed waits for it to be ready. The travel policy is loaded as version 1, then version 2.
- It is idempotent. A document that already has all its versions is left alone. A document that failed to process is reported with its error code, and the seed exits 1.
- If the demo account already exists, its password is kept. `DEMO_SEED_PASSWORD` must then be that password, or the sign-in step fails.
- It prints no email, password, hash, cookie or document text.

`pnpm smoke --url <origin> [--local-fakes]` checks a running app end to end. It needs `DEMO_SEED_EMAIL` and `DEMO_SEED_PASSWORD`, and the demo account must already exist (run `pnpm seed:demo` first). It prints `ok` or `FAIL` for each step:

1. `GET /api/health` returns 200.
2. The spike paths `/api/spike/wf/ingest` and `/spike/wf?kind=ingest` return 404.
3. `GET /api/dev/smoke` returns 404. This step is skipped for a local URL.
4. Sign in as the demo account.
5. Upload a small text file that contains a code unique to the run.
6. The upload becomes ready.
7. Ask a question the file answers. The answer is `answered` or `partial`, and it cites the uploaded document.
8. Ask a question the documents do not answer. The answer is `refused`.
9. Delete the upload. The deletion receipt is verified.
10. Delete the conversation. A failure here is a warning only.

The first failed step stops the run with exit code 1. The upload and the conversation are deleted if they still exist. A passing run exits 0.

`--local-fakes` is accepted only for a local URL. It skips step 8, because the local fake reranker gives every question's top candidate a score of 1.0, so nothing is refused locally (issue #98). Without the flag, step 8 always runs.

To try both on your machine, start `pnpm dev` in one terminal. In another, run:

```sh
DEMO_SEED_EMAIL=<demo email> DEMO_SEED_PASSWORD=<demo password> pnpm seed:demo --url http://localhost:8787
DEMO_SEED_EMAIL=<demo email> DEMO_SEED_PASSWORD=<demo password> pnpm smoke --url http://localhost:8787 --local-fakes
```

Neither command has been run against Cloudflare.

### Configuration

All infrastructure and deploy settings are in the single root config, `wrangler.jsonc`. There is no second wrangler config (`pnpm check:config` checks this).

- Secret names (values are never in the repository): `BETTER_AUTH_SECRET`, `TURNSTILE_SECRET_KEY`. Locally they go in `.dev.vars` (see `.dev.vars.example`).
- Shell variables for remote commands and the demo seed: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `APP_URL`, `DEMO_SEED_EMAIL`, `DEMO_SEED_PASSWORD`.
- Non-secret variables in `wrangler.jsonc`: `APP_URL`, `LLM_MODEL`, `LLM_FALLBACK_MODEL`, `EMBED_MODEL`, `RERANK_MODEL`, `T_REFUSE` (0.20), `T_ANSWER` (0.45), `RERANK_MIN` (0.10), `TURNSTILE_SITE_KEY`. The optional `AI_GATEWAY_ID` is read from the environment if set.

## 4. How it works

One Worker (`docchat`) serves the Next.js pages, the Express 5 API under `/api`, three Workflows and a cron handler. Full detail is in [docs/architecture.md](docs/architecture.md).

```mermaid
flowchart LR
  user["Browser"] -->|"pages"| web["Next.js pages"]
  user -->|"/api"| api["Express 5 API"]
  api --> d1[("D1: tables and FTS5")]
  api --> r2[("R2: original files")]
  api --> vec[("Vectorize: one namespace per workspace")]
  api --> ai["Workers AI"]
  api -->|"starts"| wf["Workflows: ingest, delete, sync"]
  wf --> d1
  wf --> r2
  wf --> vec
  wf --> ai
  cron["Cron every 15 minutes"] -->|"sweeps"| wf
```

**Ingestion.** An upload is stored in R2 as a new version and is not searchable yet. The ingest Workflow parses the file (PDFs in steps of 25 pages), chunks it, embeds the chunks, writes them to D1 and Vectorize, and waits until Vectorize returns them. Only then does it make the version live. Then it removes the old versions.

**Question.** The question is embedded and searched in Vectorize, and also searched by keyword in D1 FTS5. Every Vectorize candidate is checked against D1: its version must be the live one, its document must be active and in scope, and it must belong to the workspace. The candidates are reranked. The evidence gate refuses when the evidence is weak; a refusal does not call the answer model (the question is still embedded and reranked first). Otherwise the answer is generated, checked for numbers, quotes and citations, and streamed with its citations.

**Three isolation layers.** (1) Each workspace is its own Vectorize namespace, and queries filter on the versions in scope. (2) Every candidate passes a D1 check on workspace, live version, scope and embedding model. (3) SQL lives only in repositories that take the request's workspace, and a request for another workspace's id returns 404.

**Versioning.** A replacement or re-index creates a new version. Only the version named by `documents.active_version_id` is searched. If a new version fails ingestion, the previous version stays active. The failed version's vectors, chunks and temporary files are removed, but its original file stays in R2 until the whole document is deleted. After activation, the older versions' vectors, chunks and files are removed; their version rows stay, with no file or chunks.

**Deletion with a receipt.** Deleting a document starts a Workflow. It removes vectors, chunks, insights and R2 objects, redacts the chat answers that cited the document, and then checks that nothing is left. Only a passed check marks the receipt `verified`. Deleting a URL source shows its receipt in the UI. Document deletion is in the API only (see section 8).

## 5. How each concern is handled

The six concerns are from SRS 1.2. Each one lists the mechanism and the test files that exercise it. "Partly met" means the gap is stated.

**C1: "A wrong answer is worse than no answer, and I need to see where each answer came from."**
Mechanism: the evidence gate refuses before the answer model is called, and a citation check after generation checks numbers, quotes and citations, with one regeneration before a refusal. Every delivered citation opens its passage in the source panel. Tests: [gate.test.ts](packages/rag/src/gate/gate.test.ts), [verify.test.ts](packages/rag/src/verify/verify.test.ts), [gate.test.ts (API)](apps/api/test/db/gate.test.ts), [chat.test.ts](apps/api/test/db/chat.test.ts). Partly met: the thresholds are not calibrated on real models, the citation check is lexical and not a model check, and the eval ran on fake models only (section 7).

**C2: "My documents are private. Nobody else should ever see them, or anything taken from them."**
Mechanism: the three isolation layers (section 4), no content in logs (`log()` takes an allow-list of fields), files served only through the API with `private, no-store`, and security headers on every response. Tests: [suite-isolation.test.ts](apps/api/test/db/suite-isolation.test.ts), [repos.test.ts](apps/api/test/db/repos.test.ts), [privacy-logs.test.ts](apps/api/test/db/privacy-logs.test.ts). Partly met: the remote isolation run has not been done. The code does not set or check zero-data-retention on model providers. No AI gateway is configured in `wrangler.jsonc`; if `AI_GATEWAY_ID` is set, model calls skip the gateway cache and gateway log collection.

**C3: "I upload a newer version… can't have answers coming from the old one."**
Mechanism: versions with one-batch activation, retrieval that reads only the active version, and a purge of superseded data after activation (ADR-006). If a new version fails ingestion, the previous version stays active and keeps answering. Tests: [suite-version-swap.test.ts](apps/api/test/db/suite-version-swap.test.ts), [reindex.test.ts](apps/api/test/db/reindex.test.ts). Partly met: the original file of a failed replacement stays in R2 until the document is deleted. A purge of superseded data that fails partway is retried by the next activation of the same document, not on a timer, so it can wait a long time (ADR-006). Old chat citations keep their snippets until the document is deleted.

**C4: "Long PDFs full of tables, not neat text."**
Mechanism: a PDF parser written for this app (ADR-003, ADR-011) that detects tables, joins tables across pages, repeats table headers in table chunks, and cites pages. Scanned pages go to OCR (ADR-014). Tests: [parse.test.ts](packages/rag/src/parse/parse.test.ts), [document.test.ts](packages/rag/src/parse/document.test.ts), [suite-table.test.ts](apps/api/test/db/suite-table.test.ts). Partly met: layouts the parser has not seen fall back to plain paragraphs. One citation test for a cell on page 21 is marked as a known failure (`it.fails`, issue #85). In the eval, table questions were answered correctly in 0 of 10 cases on fake models.

**C5: "Half my documents were written by other people. I don't always know what's in them."**
Mechanism: after ingestion the Workflow generates insights (summary, outline, key facts with page citations, suggested questions) with the chat model (ADR-021). Suggested questions appear as chips in an empty chat. Test: [insights.test.ts](apps/api/test/db/insights.test.ts). Partly met: the document page does not show the summary, outline or key facts yet (the API returns them), and the library does not show what each document contains.

**C6: "When I delete something, I expect it to be gone."**
Mechanism: the delete Workflow with redaction and a verification step before the receipt says `verified` (ADR-019). Tests: [suite-delete.test.ts](apps/api/test/db/suite-delete.test.ts), [delete.test.ts](apps/api/test/db/delete.test.ts), [delete-routes.test.ts](apps/api/test/db/delete-routes.test.ts). Partly met: document delete has no UI yet (the API exists). Copies remain in D1 Time Travel for 30 days and on Cloudflare's own systems (section 8, residual copies).

## 6. Decisions and trade-offs

The full records are in [docs/decisions](docs/decisions). Each file has its context, options and consequences. The index lists every record.

| Record | Decision | Trade-off |
|---|---|---|
| [ADR-009](docs/decisions/ADR-009-single-worker-workflows.md) | One Worker and one `wrangler.jsonc` for Next.js, Express and the Workflows | One deployment for everything; a separate Workflows Worker needs the owner's approval |
| [ADR-001](docs/decisions/ADR-001-express-on-workers.md) | Express 5 runs inside the Worker, not in a Container | A Node compatibility bridge; the API cannot be deployed alone |
| [ADR-002](docs/decisions/ADR-002-vectorize-namespace-and-d1-gate.md) | Vectorize proposes candidates, D1 decides ownership, live version and deletion | An extra D1 query per question; recall is limited by the gate |
| [ADR-003](docs/decisions/ADR-003-own-pdf-layout-parser.md) | Own PDF parser, not `toMarkdown` for PDFs, not an external API | Heuristic layout rules; unseen layouts fall back to paragraphs |
| [ADR-004](docs/decisions/ADR-004-refuse-first-evidence-gate.md) | Refuse first, with an evidence gate before the answer model is called | Thresholds are not calibrated; answerable questions can be refused |
| [ADR-005](docs/decisions/ADR-005-no-answer-cache.md) | No answer cache | A repeated question costs a full run |
| [ADR-006](docs/decisions/ADR-006-purge-superseded-versions.md) | Purge superseded versions after activation | No history of old versions; a failed purge waits for the next activation of the document |
| [ADR-007](docs/decisions/ADR-007-better-auth-without-email-verification.md) | Better Auth with email and password, no email verification | Accounts are not checked against a mailbox; sign-up abuse needs Turnstile and rate limits |
| [ADR-008](docs/decisions/ADR-008-ai-search-rejected.md) | Cloudflare AI Search rejected; the pipeline is built from primitives | More code to own and test |

The other records (ADR-010 to ADR-028) cover the DB layer, auth and Turnstile, upload, chat stream, OCR, idempotent ingestion, the source viewer, insights, URL import, the sources page, the golden-set evaluation, privacy hardening and CI. Some are still Proposed; the index shows each status.

## 7. Evaluation results

**These numbers come from fake models** (hashed-word embeddings, a position-based reranker and a first-sentence answerer) on a local Worker, run on 2026-12-11. They show that the harness runs end to end. They say nothing about answer quality.

Source: [eval/report.md](eval/report.md). 40 golden items: text 15, table 10, multi 5, unanswerable 6, version 4.

**How the committed report was made, and how to reproduce it:**

```sh
pnpm build
pnpm eval --sweep --fakes
```

`--sweep` starts a local Worker for each threshold setting (port 8807 by default) and reports the chosen one. `--fakes` starts those Workers with local fakes and writes `Models: local fakes` into the report, with the fake-model warning at the top.

> **Warning:** against a local app with fake models, you must pass `--fakes`. Without it the report says `Models: as configured on the server` and has no fake-model warning, so it looks like a real-model run. `--sweep` without `--fakes` starts Workers that use the real Workers AI and Vectorize bindings, which needs Cloudflare credentials.

Fake-model figures move between runs, so a rerun will not match the committed report exactly. The table and the 33 failures below are the committed report's.

| Metric | Value | Target | Result |
|---|---|---|---|
| Retrieval hit rate@8 (lower bound) | 58.8% | >= 90% | not proven |
| Answer accuracy | 20.6% | >= 85% | not met |
| Faithfulness of answered questions | 100.0% | >= 95% | met |
| Unanswerable questions refused | 0.0% | >= 90% | not met |
| Answerable questions wrongly refused | 0.0% | <= 10% | met |
| Version questions answered from the latest version | 100.0% | >= 100% | met |
| Refusals that were correct | n/a | >= 90% | n/a (nothing was refused) |
| Leaked content | 0 | <= 0 | met |

Banner agreement (not a target): 17.5%. Errors: 0.

| Category | Items | Hit | Correct | Refused |
|---|---|---|---|---|
| text | 15 | 14 of 15 | 3 of 15 | 0 of 15 |
| table | 10 | 1 of 10 | 0 of 10 | 0 of 10 |
| multi | 5 | 1 of 5 | 0 of 5 | 0 of 5 |
| unanswerable | 6 | n/a | n/a | 0 of 6 |
| version | 4 | 4 of 4 | 4 of 4 | 0 of 4 |

**Failed items: 33 of 40.** The report's "Items that failed" table lists 12 text, 10 table, 5 multi and 6 unanswerable items. All 6 unanswerable items were answered instead of refused. The 4 version items passed.

What this run does not show:

- **Thresholds were not calibrated.** The sweep ran on fake scores, and no setting reached the 90% target for refusals. The values in use are the defaults (`T_REFUSE` 0.20, `T_ANSWER` 0.45, `RERANK_MIN` 0.10).
- **The manual spot check was not filled in.** The table in the report is blank for a person to complete.
- **Four isolation and integrity suites** (isolation, version swap, delete, table) run locally and in CI, with fake models. They prove the gates, not answer quality. The remote variant (`pnpm test:remote`) has not been run against a deployment.

## 8. What I chose not to build and why

From SRS 1.4 (phase 1 non-goals):

- **Team workspaces, sharing, roles.** The project requirements are single-user. The data model keeps a workspace id on every row, so this can come later.
- **SSO, admin console, billing.** Not needed by the project requirements.
- **Editing documents, or answers from general knowledge.** Answers must come from the user's documents, so the app refuses instead.
- **Connectors beyond upload and URL import.** Drive, Notion and S3 are designed but not built.
- **Real-time collaborative chat, mobile apps.** Not in scope.
- **Answer caching.** A cache is another copy of derived content to purge (ADR-005).
- **Cloudflare AI Search.** It is a ready-made retrieval product, and the project requirements forbid one (ADR-008).

Planned but not built yet:

- Document deletion in the UI, and the "Deleted and verified" receipt for documents. The API routes exist.
- Insights on the document page, and insights in the library.
- Library search, filter (by status and source) and sort.
- Multi-select, bulk delete and "Ask about selected". "Ask" from a document.
- Scheduled daily auto-sync of URL sources. The 03:00 cron fires, but nothing acts on it. The 15-minute cron (deletion and auth sweeps) does work.
- Website crawl source.
- Account deletion and a settings page. Password reset.
- Answer feedback. The database column exists, but no route writes it.
- Container parser fallback, and a version history panel.

The planned document-library work is tracked as issue #28.

## 9. Biggest risks

| Risk | Mitigation that exists |
|---|---|
| Table parsing fails on unseen layouts | Plain-paragraph fallback keeps text searchable and cited by page; fixture tests for several layouts; the known failure on page 21 is recorded |
| Refusal thresholds are not calibrated | Thresholds are env vars (`T_REFUSE`, `T_ANSWER`, `RERANK_MIN`); the eval sweep is in `eval/sweep.ts`; calibration itself is not done |
| The citation check gives false negatives (a correct paraphrase marked unsupported) | A failed answer is regenerated once and then refused, so the user sees a refusal, not a wrong answer. The check is lexical, with no model fallback yet |
| Vectorize writes are not visible at once | Ingestion waits for the vectors before a version goes live; deletion checks again before it writes `verified` |
| Prompt injection inside documents | Sources are labelled as data and the system prompt tells the model to ignore instructions in them; the chat model has no tools |
| Abuse of free sign-up (cost on Workers AI) | Turnstile on sign-up, `RL_SIGNUP` 5 per minute per IP, sign-in failure limit, and per-workspace quotas (500 MiB and 50 documents) |
| Residual copies after delete (D1 Time Travel keeps history for 30 days) | Stated in this README and in [architecture.md](docs/architecture.md#15-residual-copies-after-delete-fr-75); the app cannot remove the history. The original file of a failed replacement also stays in R2 until the document is deleted (section 4) |
| One D1 database has a size and throughput limit | The 10 GB limit is stated in section 10. Per-tenant databases are not built |

## 10. Cost and scaling

Prices were read from Cloudflare's public pricing pages on **11 Dec 2026**. Check them again before you rely on them.

- Workers Paid: $5 a month minimum; 10M requests and 30M CPU-ms included; then $0.30 per M requests and $0.02 per M CPU-ms. https://developers.cloudflare.com/workers/platform/pricing/
- Workflows (Paid): 500,000 steps included a month, then $0.80 per additional 100,000; storage 1 GB-month included, then $0.20 per GB-month. https://developers.cloudflare.com/workflows/reference/pricing/
- D1 (Paid): 25B rows read and 50M rows written a month included, then $0.001 and $1.00 per M; 5 GB included, then $0.75 per GB-month. https://developers.cloudflare.com/d1/platform/pricing/
- R2 Standard: $0.015 per GB-month for existing subscriptions, $0.0185 for new pay-as-you-go subscriptions from 1 Jan 2027 (existing keep $0.015 until 15 Mar 2027); Class A $4.50 per M, Class B $0.36 per M; 10 GB-month, 1M Class A and 10M Class B free; egress free. https://developers.cloudflare.com/r2/pricing/
- Vectorize (Paid): 50M queried dimensions a month included, then $0.01 per M; 10M stored dimensions included, then $0.05 per 100M. https://developers.cloudflare.com/vectorize/platform/pricing/
- Workers AI: $0.011 per 1,000 neurons above 10,000 free neurons a day. bge-m3 $0.012 per M input tokens; bge-reranker-base $0.003 per M; gpt-oss-120b $0.35 per M input and $0.75 per M output; gemma-4-26b-a4b-it $0.10 input and $0.30 output. https://developers.cloudflare.com/workers-ai/platform/pricing/
- Turnstile: free plan (up to 20 widgets). The rate limiting binding has no price on its page. Workers Logs are billed under Cloudflare Observability pricing and are not estimated here.

**Estimates** (not measurements). They use the token assumptions of SRS NFR-34.

| Item | Arithmetic | Estimate |
|---|---|---|
| 100-page PDF, embeddings (60k tokens on bge-m3) | 60,000 × $0.012 / M | $0.0007 |
| 100-page PDF, insights (18k input + 2k output on gpt-oss-120b) | 18,000 × $0.35 / M + 2,000 × $0.75 / M | $0.0078 |
| **100-page PDF in total** (OCR of scanned pages not included) | | **about $0.0085** |
| One question (6k input + 500 output on gpt-oss-120b) | 6,000 × $0.35 / M + 500 × $0.75 / M | about $0.0025 |

The insights figure is on the high side: the built insights step caps its input near 12,000 tokens (ADR-021, see `packages/rag/src/prompts/insights.ts`). A follow-up rewrite, or one regeneration after a failed check, adds to the question cost. The reranker and the query embedding are negligible. A refused question makes no answer-generation call. It costs the query embedding and the rerank, plus a follow-up rewrite when the chat already has messages (the rewrite uses `LLM_FALLBACK_MODEL`). A question uses about 225 neurons: (6,000 × 31,818 + 500 × 68,182) / 1,000,000 ≈ 225, using the neuron rates of 31,818 per M input tokens and 68,182 per M output tokens from the Workers AI pricing page. The free allowance of 10,000 neurons a day therefore covers about 44 such questions. An idle app costs about the $5 base fee.

**Ceilings.** From SRS NFR-33, as the pages state them today:

- 50,000 namespaces per Vectorize index (one per workspace), then shard.
- 10 GB per D1 database. D1 runs one database on one thread.
- 10 metadata indexes per Vectorize index. `topK` 100, or 50 when returning values or metadata.
- 50,000 concurrent Workflow instances.
- 128 MB memory per isolate. 5 minutes of CPU per request on Paid.

**App limits** (`packages/shared/src/limits.ts`): 25 MiB per file; 300 PDF pages; 50 documents and 500 MiB per workspace; 10 files per upload batch; 2,000 characters per question; 20 documents per chat scope; 10 MiB per URL import; 25 pages per ingestion step; 32 chunks per embedding call; 500 vectors per upsert call.

**Rate limits** (`wrangler.jsonc`): sign-in and Turnstile 10 a minute per IP; sign-up 5 a minute per IP; uploads and URL imports 10 a minute per user; chat questions 20 a minute per user.

## 11. AI setup

- [CLAUDE.md](CLAUDE.md) holds the rules the coding agents follow: workspace scoping, no content in logs, no chunk text in Vectorize metadata, grounded answers, delete means gone, and the infrastructure rules. Its command list describes the planned `pnpm deploy` with a secrets check and a smoke test after the deploy. The script is run as `pnpm run deploy` (section 3).
- [docs/ai-mistakes.md](docs/ai-mistakes.md) records where an AI suggestion was wrong, how it was caught and what changed.
- `docs/ai-setup.md` (which tools did what, the prompts that mattered) is not written yet (issue #47).

## 12. Project structure and testing

```text
apps/web        Next.js pages (OpenNext), worker.ts entry (routes /api to Express)
apps/api        Express 5 API, D1 migrations, Workflows, cron handler
packages/shared zod schemas, limits, shared types
packages/rag    parse, chunk, retrieve, gate, verify, prompts (pure TypeScript)
packages/providers model interfaces and Workers AI implementations, with fakes
packages/connectors URL and upload connectors, SSRF-safe fetch
eval            golden set, harness, metrics and report (pnpm eval)
e2e             Playwright tests (local browser flow, and the remote API suites)
scripts         dev, deploy, provision, demo seed, smoke test, config check, fixtures
demo/corpus     sample documents for the shared demo account
docs            architecture, decision records, SRS and task list
fixtures        sample files for tests and the local run
```

Commands (from `package.json`):

| Command | What it needs |
|---|---|
| `pnpm typecheck` | Dependencies installed |
| `pnpm lint` | Dependencies installed |
| `pnpm test` | Unit tests, the integration suite (local D1 through `@cloudflare/vitest-plugin`) and the eval unit tests. No credentials. It exits 0 on a passing run, but it can also print `uncaught exception ... Binding AI needs to be run remotely` lines; those lines do not fail the run |
| `pnpm check:config` | Checks there is a single wrangler config |
| `pnpm build` | Builds the Worker with OpenNext |
| `pnpm test:e2e:local` | Starts `pnpm dev` on port 8801 with no Cloudflare token, then runs the local browser flow |
| `pnpm test:e2e` | Builds, applies local migrations, and runs `wrangler dev` on port 8788 with a test Turnstile secret and local fakes. No credentials. Not run in CI |
| `pnpm test:remote` | A deployed URL in `E2E_BASE_URL` and two accounts (`REMOTE_A_EMAIL`, `REMOTE_A_PASSWORD`, `REMOTE_B_EMAIL`, `REMOTE_B_PASSWORD`). It stops with a message if they are missing. Hand-run only |
| `pnpm eval` | Runs the golden set over HTTP and writes a report. Flags (from `eval/run.ts`): `--url <origin>` is the running app to test (default `http://localhost:8787`); `--fakes` labels the report as fake-model and, with `--sweep`, starts local Workers with fakes; `--sweep` measures each threshold setting on its own local Worker (`--port` default 8807, `--persist-to` default `.wrangler/state-27`) and needs `pnpm build` first; `--out <file>` sets the report path (default `eval/report.md`). Without `--out` it overwrites the committed `eval/report.md`; pass `--out` to keep it |
| `pnpm run deploy` | A Cloudflare login (`wrangler login`, or `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`), `APP_URL`, `DEMO_SEED_EMAIL`, `DEMO_SEED_PASSWORD`, Node 22 or newer, and gitleaks 8.30.1 on PATH. Deploys to Cloudflare; not run against Cloudflare yet (section 3) |
| `pnpm seed:demo` | `DEMO_SEED_EMAIL` and `DEMO_SEED_PASSWORD`. A local URL needs `pnpm dev` running on that port; any other URL needs the deployed app and a Cloudflare login (section 3) |
| `pnpm smoke` | `--url <origin>`, `DEMO_SEED_EMAIL` and `DEMO_SEED_PASSWORD`, and the demo account already seeded. `--local-fakes` only for a local URL (section 3) |
| `pnpm hooks:install` | Sets the git hooks path. The pre-commit hook needs gitleaks 8.30.1 on PATH |

CI (`.github/workflows/ci.yml`) runs three jobs on every pull request and on pushes to `main`:

- **checks:** typecheck, lint, config check, unit tests and the integration tests.
- **isolation:** the isolation suite, repository tests and retrieval tests on their own.
- **gitleaks:** a scan of the git history for secrets.

E2E, eval and the remote suites are not in CI.

Tests use Vitest for units and `@cloudflare/vitest-plugin` for the integration suites (ADR-010), and Playwright for the browser tests. The SRS names the older package `@cloudflare/vitest-pool-workers`, which does not work with the Vitest version in use.

Licence: not chosen yet (open item for the owner).
