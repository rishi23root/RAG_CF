# RAG_CF

## Cloudflare credentials

Remote commands read `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the shell environment
(not `.dev.vars`); `wrangler login` is not needed. The token needs these account permissions:
Workers Scripts Edit, D1 Edit, Workers R2 Storage Edit, Vectorize Edit, Workers AI Read,
Turnstile Edit.

- `pnpm provision`: creates the Vectorize indexes and the Turnstile widget (before the first deploy).
  Once it writes a real site key to `wrangler.jsonc`, local runs need the test key again:
  `--var TURNSTILE_SITE_KEY:1x00000000000000000000AA`.
- `pnpm deploy`: builds, applies remote migrations and deploys.
- `pnpm db:migrate:remote`: applies remote D1 migrations.
- `pnpm smoke:ai`: starts the local Worker with the remote AI binding; then open
  `http://localhost:8787/api/dev/smoke`.
