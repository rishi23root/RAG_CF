# ADR-028: CI, the gitleaks hook and the remote suites

**Status:** Accepted, 11 Dec 2026. T-26. SRS NFR-08 (the isolation gate), SRS 7.4 to 7.7 (the four suites).

## Context

No check ran on a pull request, and no job ran the four cross-cutting suites (isolation, version swap, delete, table). Secrets could reach the history with nothing to stop them. The suites also need a deployed Worker to check the same behaviour against real models, which no CI job can provide.

## Decision

**(a) Three jobs in `.github/workflows/ci.yml`.** `checks` runs install, typecheck, lint, `check:config`, the unit tests and the Workers-pool integration tests. `isolation` runs the isolation suite, the repository tests and the retrieval tests alone, and is the check to require on main (NFR-08). `gitleaks` scans the full git history.

**(b) No path filter.** A required check with a path filter never reports on a pull request outside its paths, so the merge waits for a check that never starts. All three jobs run on every pull request and on every push to main. SRS 7.8 asks for a path filter and for a manually started (`workflow_dispatch`) end-to-end and eval job. Both are left out. The path filter is left out for the reason above. The manual job is left out because it needs Cloudflare credentials, and this CI uses none and no repository secret.

**(c) Required checks are a repository setting.** Requiring `checks`, `isolation` and `gitleaks` on main is turned on by the owner in Settings → Branches or in a ruleset. The workflow does not set it, and until it is set a red run does not block a merge.

**(d) Pinned actions and no credentials.** Actions are pinned by commit SHA with a version comment. The workflow has `contents: read`, `persist-credentials: false` on every checkout, and no repository secret or Cloudflare credential. `WRANGLER_SEND_METRICS` is off.

**(e) gitleaks by checksum.** The job downloads the pinned v8.30.1 release archive and checks its SHA-256 before extracting it. A third-party action is not used, so the scanner version and its bytes are both fixed in the file.

**(f) The pre-commit hook is opt-in.** `.githooks/pre-commit` runs `gitleaks git --pre-commit --staged`. A clone enables it once with `pnpm hooks:install`, which sets `core.hooksPath`. There is no husky or lefthook dependency. If gitleaks is not on PATH the hook prints one line and the commit fails. The hook is a local guard; the `gitleaks` job is the gate.

**(g) The remote variant is hand-run.** `pnpm test:remote` runs `e2e/remote/suites.spec.ts` against a deployed URL (`E2E_BASE_URL`) with two accounts (`REMOTE_A_*`, `REMOTE_B_*`) made by hand beforehand. It uses the Playwright request context only, with no browser, and one worker. The accounts are made by hand because sign-up needs a Turnstile challenge. Sign-in sends an `Origin` equal to the base URL. The spec is not in CI: it needs a deployed Worker and real models. It cannot see vector ids, R2 objects, rows or logs from outside. The delete receipt is created with status `running` when the delete starts, and is marked `verified` only after the Worker has checked that the vectors and R2 objects are gone, so a verified receipt covers them. SRS 7.4 asks the remote suite to assert, at the repository layer, that a vector query in B's namespace never returns A's ids. An API-only run cannot see vector queries, so it asserts B's refusals and citations instead. `pnpm test:e2e` ignores `remote/**`.

**(h) Test timeout 30 s** for the integration config, because the PDF tests exceed 5 s on a loaded machine.

## Consequences

- Until the owner sets the required checks (c), CI reports but does not block a merge.
- Each contributor runs `pnpm hooks:install` and has gitleaks 8.30.1 on PATH. Without that the hook is not active, and CI's `gitleaks` job still catches the secret.
- The remote variant has not been run against a deployment, because there is none yet. `eval/report.md` records that.
