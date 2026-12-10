# ADR-021: Local development with `pnpm dev`

**Status:** Accepted, 11 Dec 2026. T-03C (issue #9). SRS 5.9.2, 8.2.

## Decision

1. **The API token chooses the mode.** With `CLOUDFLARE_API_TOKEN`, `pnpm dev` provisions and runs against real Workers AI and Vectorize. Without it, it runs `wrangler dev --local` with `DOCCHAT_LOCAL_FAKES=1` (ADR-015), passed with `--var` because wrangler drops it from `.dev.vars` when `secrets.required` is declared. This is wider than SRS 8.2, which does not support running without an account: the owner asked for local work before credentials exist.
2. **`env.dev` in `wrangler.jsonc` holds the dev Vectorize index.** Environments inherit no bindings, vars or secrets, so it repeats them. A test fails when the two drift apart. It skips the values that provisioning and a deploy write into the top level only (`APP_URL`, the Turnstile site key, D1 ids).
3. **A remote run without that index is refused**, so local work cannot write into the production index.
4. **`next dev` gets local bindings only, and its config waits for them.** An early request could otherwise open a remote session, which fails without a token.

Turned down: a second wrangler config for dev (one config only); switching to the fakes silently when `env.dev` is missing (a developer with a token would think they were testing the real models).

## Consequences

- A binding or var added at the top level of `wrangler.jsonc` must be added to `env.dev` too.
- `pnpm deploy` runs `wrangler deploy` with no environment, so it now prints a warning. Passing `--env=""` there silences it.
- Writes through `pnpm dev:ui` are refused, because the API accepts only its own origin.
