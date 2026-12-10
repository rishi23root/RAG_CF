# RAG_CF

## Run it locally

Needs Node 22 or later and pnpm.

```sh
pnpm i && pnpm dev
```

The app is at `http://localhost:8787`. The first run creates `.dev.vars` (git-ignored), applies the
database migrations and builds.

- **Without `CLOUDFLARE_API_TOKEN`** no Cloudflare account is needed. The database and files stay
  under `.wrangler/state`, and Workers AI and Vectorize are replaced by local stand-ins: an answer is
  the first sentence of the cited source, not model output. Text, Markdown and PDFs with a text layer
  work; Word, spreadsheet, CSV, HTML and scanned pages need Workers AI.
- **With `CLOUDFLARE_API_TOKEN`** (and `CLOUDFLARE_ACCOUNT_ID`) it first provisions, then uses real
  Workers AI and the `docchat-chunks-dev` index (`env.dev` in `wrangler.jsonc`). `wrangler login`
  alone does not select this mode.
- `pnpm dev --port <port> --persist-to <folder>` changes the port and where local data is kept.
- `pnpm dev:ui` serves the UI with hot reload at `http://localhost:3000`, sending `/api` to a running
  `pnpm dev` on port 8787. Use it for layout work: the API refuses sign-in, upload and other changes
  sent from port 3000.
- `pnpm test:e2e:local` runs the browser test of the whole local path on port 8801 (`E2E_PORT` and
  `E2E_STATE` change the port and the data folder).

## Cloudflare credentials

Remote commands read `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the shell environment
(not `.dev.vars`); `wrangler login` is not needed. The token needs these account permissions:
Workers Scripts Edit, D1 Edit, Workers R2 Storage Edit, Vectorize Edit, Workers AI Read,
Turnstile Edit.

- `pnpm provision`: creates the Vectorize indexes and the Turnstile widget (before the first deploy).
  Once it writes a real site key to `wrangler.jsonc`, `pnpm dev` still uses the test keys; a
  `wrangler dev` started by hand needs `--var TURNSTILE_SITE_KEY:1x00000000000000000000AA`.
- `pnpm deploy`: builds, applies remote migrations and deploys.
- `pnpm db:migrate:remote`: applies remote D1 migrations.
- `pnpm smoke:ai`: starts the local Worker with the remote AI binding; then open
  `http://localhost:8787/api/dev/smoke`.
