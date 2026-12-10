// Test entry only: the real entry (apps/web/worker.ts) imports the OpenNext build output, which tests do not need.
export { IngestVersionWorkflow } from "../../src/workflows/ingest";
export { DeleteDocumentWorkflow } from "../../src/workflows/delete";
export { SyncSourceWorkflow } from "../../src/workflows/sync";
export default { fetch: () => new Response(null, { status: 404 }) };
