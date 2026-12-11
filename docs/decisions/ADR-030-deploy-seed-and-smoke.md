# ADR-030: Deploy, demo seed and smoke test

**Status:** Accepted, 11 Dec 2026 (owner decision, given through the orchestrator under the owner's delegation; the owner can reverse it). T-28 (#34). SRS 8.3, FR-81, FR-82, NFR-ARCH-03.

## Context

A deploy has to run in one command: provision the resources, build, migrate, deploy, then check that the deployed app works. SRS 8.3 asks for a shared demo account with sample documents for reviewers, and for a smoke test after every deploy. The demo credentials must not be in the repository. None of this has run against Cloudflare yet.

## Decision

**(a) `pnpm run deploy`.** `pnpm deploy` is a built-in pnpm command, so the script is the `deploy` entry in `package.json` and is run with `pnpm run deploy`.

**(b) The step order.** The script runs preflight, provisioning, the build, the secrets check, the migrations and the Worker deploy, then the seed, then the smoke test. On a first run the deploy goes before the migrations, because wrangler creates the D1 database on deploy. On later runs the migrations go first. The seed runs before the smoke test because the smoke test signs in as the demo account. SRS 8.3 lists the smoke test first, but it cannot pass without the account the seed creates.

**(c) The seed runs on every deploy.** The seed is idempotent. It creates the account only when it is missing, uploads only the documents and versions that are missing, and waits for each one to be ready. Running it on every deploy keeps the demo documents in place, and a run that finds them complete changes nothing.

**(d) The demo account is written directly to D1.** The seed inserts the user and credential rows itself, with Better Auth's `hashPassword`, loaded from the API package's own copy of `better-auth` so that the hash matches what the API verifies. It does not use the sign-up form, because sign-up needs a Turnstile challenge that a script cannot solve. No bypass endpoint is added. The email comes from `DEMO_SEED_EMAIL` and the password from `DEMO_SEED_PASSWORD`, so that the credentials stay out of the repository (SRS 8.3). The lookup of an existing account is a plain `--command` query, which returns rows on a remote database too. The INSERTs that carry the hash go through a temporary file. On a remote database, wrangler sends that file through D1's import API. That import runs once, when the account is created. Its summary holds no rows, so its output is checked for success only.

**(e) The first deploy needs a Turnstile API token.** The deploy refuses to ship Cloudflare's public Turnstile test site key. So the first deploy must create the widget, which needs an API token with Turnstile Edit and the other account permissions listed in the README, exported together with the account id. Once the widget's site key is written into `wrangler.jsonc`, `wrangler login` is enough. Option A was chosen. Options considered: (A) the first deploy requires a Cloudflare API token, so that provisioning creates the real Turnstile widget (chosen); (B) deploy with the test keys and a warning (rejected: public sign-up would then run on always-pass test keys); (C) create the widget by hand in the dashboard (rejected: CLAUDE.md forbids dashboard changes to Cloudflare resources). Acceptance point 1 of #34 now reads: after `wrangler login`, an API token for the first deploy, and the one-time secrets. Decisions (b), (c) and (d), and counting `scripts/infra/turnstile.ts` as provision code, were accepted with it.

**(f) `APP_URL` must be a public hostname, and local fakes are refused.** The preflight accepts `APP_URL` only if it is an `https` origin with no path, user name or password; a name with at least two labels and no trailing dot; not an IP address; and its last label is not one of `localhost`, `localdomain`, `local`, `internal`, `lan`, `home`, `corp`, `intranet`, `private`, `test`, `invalid`, `example` or `arpa`. A single-label host such as `localhost` is refused. `DOCCHAT_LOCAL_FAKES` is refused in `wrangler.jsonc` (top-level or environment `vars`) and as a Worker secret. The Worker uses local fakes only when that variable is `1` and `APP_URL` is localhost, so a deployment must never carry it.

**(g) `wrangler whoami --json`.** The preflight uses the `--json` form, because plain `whoami` exits 0 when logged out in wrangler 4.172.1. Observed on the build machine while logged out: `whoami --json` exited 1, plain `whoami` exited 0.

**(h) Smoke test flags.** `pnpm smoke --url <origin>` runs the steps in `scripts/smoke.ts`. `--local-fakes` is accepted only for a local URL. It skips the unanswerable-question step, because the local fake reranker gives every question's top candidate a score of 1.0, so nothing is refused locally (issue #98). Without the flag, and against any deployed URL, that step always runs.

**(i) The sample corpus.** `demo/corpus` holds three documents of original Markdown written for this project and released under CC0: an annual operations report, an equipment manual, and a travel policy that exists in two versions (v1, then v2). The content is invented. `manifest.json` gives each document a stable upload name. The seed finds documents by that name, so a second run finds them and does not upload them again.

**(j) gitleaks scans only the files git would commit.** The deploy lists the files with `git ls-files --cached --others --exclude-standard`, copies the ones that still exist into a temporary folder, and scans that folder. The folder is removed afterwards, whatever the result. Scanning the whole working tree reported build output and the generated `.dev.vars`, both git-ignored, as `generic-api-key` findings on every run, so the scan could never pass.

## Consequences

- None of this has run against Cloudflare. The first real deploy is the test, and the steps, their order or their messages may need changing after it.
- `BETTER_AUTH_SECRET` is the first secret to store. Wrangler 4.172.1 creates a draft Worker when the name is new: it asks for confirmation, with yes as the default, and when there is no terminal it takes the fallback answer, yes (`wrangler-dist/cli.js`, `createDraftWorker`, `fallbackValue: true`). So `secret put` creates the Worker, and the deploy's secrets check then runs against it. This is read from the wrangler source; it has not been run against Cloudflare.
- The deploy depends on the state of the shared demo account. A visitor could change its password, fill its document limit (50 documents, 500 MiB), or trigger the sign-in Turnstile lock. The seed and smoke steps would then fail until the owner fixes the account.
- The smoke test signs in as the demo account and uploads a file to it. Visitors who sign in as that account may briefly see the upload, until the smoke test deletes it.
- A wrong `DEMO_SEED_PASSWORD` for an existing account makes the seed's sign-in and the smoke test fail. After more than three sign-in attempts for one email within 15 minutes without a success, sign-in asks for a Turnstile pass (`apps/api/src/routes/auth.ts`), which the scripts cannot give. A retry must then wait for the window to clear.
- Provisioning writes the site key into `wrangler.jsonc`. That change has to be reviewed and committed with the deploy.
