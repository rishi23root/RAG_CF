# ADR-009: One Worker hosts Next.js, Express and all Workflows

**Status:** Accepted. Verified locally on 10 Dec 2026 (T-02A criteria 1, 3, 4, 5). Criteria 2 and 6 (deployed Worker) are pending Cloudflare credentials.

## Decision
One Worker, `docchat`, defined by the root `wrangler.jsonc`. Its entry `apps/web/worker.ts` is an OpenNext custom worker that:

- sends `/api` and `/api/*` to the Express 5 app in-process, through the Workers `node:http` bridge (`httpServerHandler` from `cloudflare:node`), and everything else to the generated Next.js handler;
- exports `IngestVersionWorkflow`, `DeleteDocumentWorkflow` and `SyncSourceWorkflow`;
- exports the `scheduled` (cron) handler.

The `workflows` entries in `wrangler.jsonc` have no `script_name`, so the classes resolve in the same Worker.

## Spike (T-02A)
Each spike Workflow has one `step.do` that reads a 28-byte object from R2 (`FILES`) and returns its size. Two triggers start it: the Express route `GET /api/spike/wf/:kind` (`env` from `cloudflare:workers`) and the Next.js route handler `GET /spike/wf?kind=` (`getCloudflareContext({ async: true })`).

Versions: wrangler 4.172.1, @opennextjs/cloudflare 1.20.20, Next.js 16.5.1, Express 5.3.0.

Commands, on the **built** Worker:

```sh
pnpm --filter @docchat/web exec opennextjs-cloudflare build -c ../../wrangler.jsonc
pnpm exec wrangler dev -c wrangler.jsonc --local --test-scheduled
```

| # | Criterion | Result |
|---|---|---|
| 1 | Build succeeds; Worker starts with no "class not exported" or binding errors | Pass. `wrangler dev` lists `INGEST_WF`, `DELETE_WF`, `SYNC_WF` as local Workflow bindings |
| 2 | `wrangler workflows list` shows the three Workflows attached to `docchat` | Pending (needs a deploy) |
| 3 | Each Workflow starts from the Next.js route handler and from the Express route (6 starts) | Pass. 6 instance ids returned with HTTP 202 |
| 4 | Each instance's R2 read step returns the expected size and ends `complete` | Pass. All 6 report `status: "complete"`, `output: { size: 28 }` through the instance status API |
| 5 | `scheduled` fires locally via `/__scheduled` | Pass. HTTP 200 and the handler's log line with the cron expression |
| 6 | The same holds on the deployed Worker for one start per Workflow | Pending (needs a deploy) |

Also seen in the same run: `GET /api/health` returns JSON from Express, `/` renders from Next.js on the same port, an Express SSE route delivers 5 events, and a 20 MB raw body posted to an Express route (`express.raw`) is written to R2 intact (20,971,520 bytes, under 1 s).

## Findings
- `opennextjs-cloudflare build` needs `-c ../../wrangler.jsonc` so it uses the root config and does not generate one in `apps/web`.
- `initOpenNextCloudflareForDev()` in `next.config.ts` must run only in development. Called during a production build, it opens a remote binding session and the build fails without Cloudflare credentials.
- `wrangler dev` opens a remote session for the `AI` binding (`remote: true`), so it needs `wrangler login` or `CLOUDFLARE_API_TOKEN`. `wrangler dev --local` disables remote bindings and runs D1, R2, Workflows, rate limits and cron locally; `AI` and `VECTORS` are then unavailable.
- Vectorize has no local simulation: the binding needs `remote: true` (the `env.dev` variant in SRS 5.9.2) to work under `wrangler dev`.

## Fallback
A companion Workflows Worker (SRS 5.9.6) is not needed on the local evidence. It stays off the table unless the deployed checks fail, and then only with the owner's explicit approval.
