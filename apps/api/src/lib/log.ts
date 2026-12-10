// The only structured logger. Keys are allow-listed, so no document text, filename, URL, prompt or answer can reach the log (CLAUDE.md, rule 4).

export const LOG_FIELDS = [
  "workspaceId",
  "documentId",
  "versionId",
  "instanceId",
  "requestId",
  "step",
  "status",
  "progress",
  "errorCode",
  "model",
  "count",
  "chunkCount",
  "pageCount",
  "pagesDone",
  "batch",
  "batches",
  "attempt",
  "vectors",
  "topScore",
  "refused",
  "durationMs",
] as const;

const ALLOWED = new Set<string>(LOG_FIELDS);

export function log(
  event: string,
  fields: Record<string, string | number | boolean | null | undefined> = {},
): void {
  const kept: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (ALLOWED.has(key) && value !== undefined) kept[key] = value;
  }
  console.log(JSON.stringify({ event, ...kept }));
}
