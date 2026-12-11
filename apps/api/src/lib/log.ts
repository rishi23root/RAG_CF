// The only structured logger. Keys are allow-listed and every value is checked against a schema, so no
// document text, filename, URL, prompt or answer can reach the log (CLAUDE.md, rule 4). A field outside
// the list throws, so a call site that tries to log content fails in tests, not in production.
import { createHash } from "node:crypto";
import { z } from "zod";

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
  "route",
  "method",
  "workspaceHash",
  "httpStatus",
  "cron",
] as const;

export type LogField = (typeof LOG_FIELDS)[number];
export type LogValue = string | number | boolean | null;
/** The fields one log line may carry. An unknown key is a compile error here, and `log` throws on one at run time. */
export type LogFields = Partial<Record<LogField, LogValue>>;

const valueSchema = z.union([z.string().max(200), z.number(), z.boolean(), z.null()]).optional();
const fieldsSchema = z.strictObject(
  Object.fromEntries(LOG_FIELDS.map((key) => [key, valueSchema])) as Record<LogField, typeof valueSchema>,
);

export function log(event: string, fields: LogFields = {}): void {
  const parsed = fieldsSchema.safeParse(fields);
  if (!parsed.success) {
    // Names only: the message must never carry the value that was rejected.
    const unknown = parsed.error.issues.flatMap((issue) => (issue.code === "unrecognized_keys" ? issue.keys : []));
    if (unknown.length > 0) throw new Error("log: field not allowed: " + unknown.join(", "));
    throw new Error("log: invalid value for " + String(parsed.error.issues[0]?.path[0]));
  }
  const kept: Record<string, LogValue> = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value !== undefined) kept[key] = value;
  }
  // The raw workspace id never reaches the line: callers pass it, the line carries its hash (CLAUDE.md, rule 4).
  if (typeof fields.workspaceId === "string") {
    delete kept.workspaceId;
    kept.workspaceHash = workspaceHash(fields.workspaceId);
  }
  console.log(JSON.stringify({ event, ...kept }));
}

/** A short, stable stand-in for a workspace id: logs can correlate requests without holding the raw id. */
export function workspaceHash(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 8);
}
