# Factory profile

## Project

- **Name:** RAG_CF
- **One line:** chat with your own documents, with citations, on one Cloudflare Worker; for people who sign up and upload files
- **Default branch:** main

## Where things are

- **Spec:** docs/SRS.md (requirements and design), docs/TASKS.md (ordered tasks)
- **Glossary:** none
- **Decision records:** docs/decisions
  A build never opens these, not even to check a fact: skip them unless your job is to plan, to review, or to find what caused a regression. Then search for the file or module (`grep -n -A5 <name> decisions.md`); never read the whole file, however short.
- **Notes outside the repo:** none
- **Docs paths:** README.md, docs/, CLAUDE.md (agent rules)
- **Checks folder:** none

## Tracker

- **Kind:** GitHub issues
- **Labels**, if they differ from the defaults:

| Default | Used here |
|---|---|
| `needs-triage` | |
| `needs-info` | |
| `needs-owner` | |
| `ready-for-agent` | |
| `in-progress` | |
| `blocked` | |
| `paused` | |
| `ready-for-human` | |
| `wontfix` | |
| `under-review` | |
| `changes-asked` | |
| `at-gate` | |

## Commands

| Purpose | Command |
|---|---|
| Install | `pnpm install --frozen-lockfile` |
| Type check | `pnpm run typecheck` |
| Lint | `pnpm run lint` |
| Unit tests | `pnpm run test` |
| One test file | `pnpm exec vitest run <file>` (database tests: add `-c apps/api/test/db/vitest.config.ts`) |
| Full suite | `pnpm run typecheck && pnpm run lint && pnpm run test && pnpm run build && pnpm run check:config` |
| Run the app | not set: `pnpm run dev` is declared but `scripts/dev.ts` is not written yet. Use the line below |
| Run the app on another port | `pnpm run build && pnpm exec wrangler dev -c wrangler.jsonc --local --port <port> --persist-to <folder>` |
| Build | `pnpm run build` |

## Rules for this repository

- **Never touch:** `CLAUDE.md`, `docs/SRS.md`, `docs/TASKS.md`, unless the owner asks for that change
- **High risk here:** workspace isolation, authentication, file access, quotas, document deletion
- **Merge method:** merge (a merge commit); never force-push
- **Release note:** deploy is by hand with `pnpm run deploy`; a merge triggers nothing

## Fleet

- **Mode:** pilot. Leave it as pilot until one ticket has gone the whole way. Only the owner changes this line
- **Families:** manager Cursor Grok 4.7, builders Cursor Grok 4.7 (high) or Codex gpt-6-luna, reviewers Codex gpt-6-luna and Antigravity Gemini 4 Neon. No Claude models until Mon 14 Dec 2026 3:30 AM IST. codex_2 is out of quota.
- **Machines that may run workers:** this one
- **Ports and local databases:** each builder passes its own `--port` and `--persist-to` to `wrangler dev --local`
- **Council models**, if a council is used: the `## Councils` pool in `.factory`

## Policy

<!-- To replace a policy file whole, copy it into this project, keep its headings and columns, and add one line here: - **fleet.md:** docs/agents/policy/fleet.md -->
