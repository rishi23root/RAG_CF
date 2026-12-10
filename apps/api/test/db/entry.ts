// Test entry only: the real entry (apps/web/worker.ts) imports the OpenNext build output, which tests do not need.
export { IngestVersionWorkflow } from "../../src/workflows/ingest";
export { DeleteDocumentWorkflow } from "../../src/workflows/delete";
export { SyncSourceWorkflow } from "../../src/workflows/sync";
import { createApp } from "../../src/app";
import { toFetchHandler } from "../../src/lib/node-bridge";

export default { fetch: toFetchHandler(createApp()) };
