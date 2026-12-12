# ADR-010: Workspace-scoped DB layer and local D1 tests

**Status:** Accepted, 10 Dec 2026. Issue #10 (T-04), PR #50. The first remote migration run belongs to the deploy task (issue #34, T-28).

## Decision

1. **One helper builds all SQL for workspace tables.** `apps/api/src/db/scoped.ts` adds `workspace_id = ?`, bound from `ctx`, to every read, update and delete, and writes `workspace_id` from `ctx` on every insert. An insert under a parent row (version under document, chunk under version, message under conversation) only happens when that parent is in the caller's workspace. An update refuses to set `workspace_id` or the id column. Repository modules in `apps/api/src/db/repos/` are thin typed wrappers and take `ctx` first.
2. **Rows keep the column names.** Row types and patches use the D1 column names (snake_case). Mapping to API shapes belongs to the endpoints.
3. **The D1 handle comes from `cloudflare:workers`** (`apps/api/src/db/client.ts`), so repository functions take `ctx` and their arguments only, as SRS NFR-01 words it.
4. **Integration tests use `@cloudflare/vitest-plugin`.** It is the renamed `@cloudflare/vitest-pool-workers`. The config is `apps/api/test/db/vitest.config.ts`; it reads the root `wrangler.jsonc` and overrides only `main` with a small test entry.
5. **Better Auth tables are in the first migration,** copied from the schema Better Auth 1.7.30 generates for SQLite, with `is_demo` added.
6. **Three indexes beyond the SRS 5.5 DDL:** `workspace_id` on `insights`, `messages` and `deletion_receipts`.

## Why

- A missing workspace filter is the failure this layer exists to prevent. With one helper it cannot be left out of a single query, and one table-driven test covers every repository function. That test fails when a function is added without an isolation case.
- `@cloudflare/vitest-pool-workers` 0.23.0, its last release, supports Vitest 4 only. On the pinned Vitest 5.1.2 it fails with `Failed to start cloudflare-pool worker`. `@cloudflare/vitest-plugin` 1.11.1 supports Vitest 5 and uses the same Miniflare version as the pinned wrangler.
- The real entry `apps/web/worker.ts` imports the OpenNext build output, so the test pool cannot load it without a build. The test entry exports the three Workflow classes the config binds.
- SRS 5.5 says every user-data table has an index on `workspace_id`; its DDL leaves three tables without one. Adding them satisfies both.

## Turned down

- **A `db` argument on every repository function, or a factory that takes `env`:** more to pass around, and the SRS signature is `ctx` first.
- **The `ulid` package:** the helper is twenty lines and needs no dependency.
- **Downgrading Vitest to 4** to keep the old test package: it is a shared pin, and the old package gets no more releases.
- **A `projects` entry in the root `vitest.config.ts`:** cleaner, but outside this task's files. A later integration task can hoist the db config there.
- **Setting `documents.active_version_id` through the generic update:** it needs a check that the version belongs to the document, which the activation task owns.

## Consequences

- New SQL goes in `apps/api/src/db/`. ESLint (`no-restricted-syntax`) fails on `.DB.prepare`, `.DB.exec` and `.DB.batch` anywhere else, except the db test folder.
- Creating a workspace has no `ctx` yet, so the auth task adds that function to `apps/api/src/db/` itself.
- If the auth task pins another Better Auth version, compare its generated schema with `0001_init.sql` and add a migration for any difference.
