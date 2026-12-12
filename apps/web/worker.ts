// The Worker entry ("main" of the root wrangler.jsonc): an OpenNext custom worker.
// /api and /api/* go to the Express app in-process; everything else goes to Next.js.
// It also exports the Workflow classes and the cron handler (ADR-009).
// @ts-ignore generated at build time by `opennextjs-cloudflare build`
import nextHandler from "./.open-next/worker.js";
import { createApp } from "../api/src/app";
import { toFetchHandler } from "../api/src/lib/node-bridge";
import { scheduled } from "../api/src/scheduled";
import { withSecurityHeaders } from "../api/src/lib/security-headers";

const expressHandler = toFetchHandler(createApp());

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      return withSecurityHeaders(await expressHandler(request, env, ctx));
    }
    return withSecurityHeaders(await nextHandler.fetch(request, env, ctx));
  },
  scheduled,
} satisfies ExportedHandler<CloudflareEnv>;

export { IngestVersionWorkflow } from "../api/src/workflows/ingest";
export { DeleteDocumentWorkflow } from "../api/src/workflows/delete";
export { SyncSourceWorkflow } from "../api/src/workflows/sync";
