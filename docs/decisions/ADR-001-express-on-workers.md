# ADR-001: Express 5 runs inside the Worker, not in a Container

**Status:** Accepted.
**Date:** 11 Dec 2026 (recorded after the fact from SRS 9.1 and the code)

## Context

The API is written with Express 5 (`apps/api`, version 5.3.0). The app has one Cloudflare Worker, `docchat` (ADR-009). The Worker entry is an OpenNext custom worker that serves the Next.js pages. Requests to `/api` and `/api/*` must reach the Express app. Chat answers stream as server-sent events, and uploads arrive as raw request bodies.

A Cloudflare Container would be the other way to run Express: a separate container, reached over a binding.

## Decision

Express runs in the same Worker. `apps/web/worker.ts` sends `/api` and `/api/*` to the Express app in-process, through `toFetchHandler` in `apps/api/src/lib/node-bridge.ts`. That file uses `httpServerHandler` from `cloudflare:node`. Everything else goes to the Next.js handler.

Containers are used only for an optional parser fallback, which is designed but not built (SRS 6.2.5; the README lists it as not built).

## Options turned down

- **Express in a Container.** A second runtime with its own cold start and its own billing. It would also need a binding between the Worker and the container. Turned down because it conflicts with the one-Worker rule (ADR-009) and adds an always-on cost that the serverless goal (SRS 1.3, G3) avoids.
- **Rewrite the API as Worker fetch handlers without Express.** It would remove the Node bridge. Turned down because the routes, middleware and tests are already written in Express.

## Consequences and trade-off

- The API and the pages share one deployment, one config file and one set of logs.
- The Node bridge is a compatibility layer. ADR-009 records which T-02A spike criteria were verified locally and which wait for a deployed Worker.
- The API cannot be deployed separately from the pages.

Related: ADR-009 (one Worker, one config), ADR-008 (AI Search rejected).
