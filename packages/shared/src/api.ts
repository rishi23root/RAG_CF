import { z } from "zod";
import { LIMITS } from "./limits";

export const AUTH_ERROR_CODES = [
  "TURNSTILE_REQUIRED",
  "TURNSTILE_FAILED",
  "RATE_LIMITED",
  "UNAUTHENTICATED",
  "BAD_ORIGIN",
] as const;
export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number];

export const TurnstileRequestSchema = z.object({ token: z.string().min(1).max(2048) });
export type TurnstileRequest = z.infer<typeof TurnstileRequestSchema>;

export const TurnstileResponseSchema = z.object({ ok: z.literal(true) });
export type TurnstileResponse = z.infer<typeof TurnstileResponseSchema>;

export const MeResponseSchema = z.object({
  user: z.object({ id: z.string(), email: z.string(), isDemo: z.boolean() }),
  workspace: z.object({ id: z.string(), name: z.string() }),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

export const ApiErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string(), requestId: z.string(), documentId: z.string().optional() }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

const ScopeIdSchema = z.string().min(1).max(64);

export const ScopeSchema = z.union(
  [
    z.strictObject({ all: z.literal(true) }),
    z.strictObject({
      documentIds: z.array(ScopeIdSchema).min(1).max(LIMITS.maxScopeDocuments),
    }),
  ],
  { error: 'scope must be {"all":true} or {"documentIds":[...]} with 1 to 20 ids' },
);
export type Scope = z.infer<typeof ScopeSchema>;

export const CreateConversationSchema = z.strictObject({
  scope: ScopeSchema.default({ all: true }),
});
export type CreateConversationRequest = z.input<typeof CreateConversationSchema>;

export const UpdateConversationSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    scope: ScopeSchema.optional(),
  })
  .refine((body) => body.title !== undefined || body.scope !== undefined, {
    error: "Send a title, a scope, or both.",
  });
export type UpdateConversationRequest = z.input<typeof UpdateConversationSchema>;

export const ConversationSchema = z.object({
  id: z.string(),
  title: z.string(),
  scope: ScopeSchema,
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type Conversation = z.infer<typeof ConversationSchema>;

export const MessageSchema = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  status: z.enum(["answered", "partial", "refused", "error", "redacted"]),
  citations: z.array(z.unknown()),
  feedback: z.number().int().nullable(),
  createdAt: z.number().int(),
});
export type Message = z.infer<typeof MessageSchema>;

export const ConversationListResponseSchema = z.object({
  items: z.array(ConversationSchema),
});
export type ConversationListResponse = z.infer<typeof ConversationListResponseSchema>;

export const ConversationDetailResponseSchema = z.object({
  conversation: ConversationSchema,
  messages: z.array(MessageSchema),
});
export type ConversationDetailResponse = z.infer<typeof ConversationDetailResponseSchema>;

const UNTITLED = "Untitled";
const TITLE_MAX = 60;

/** Title for a conversation, taken from its first question. Pure: no LLM call. */
export function titleFromQuestion(question: string): string {
  const collapsed = question.replace(/\s+/g, " ").trim();
  if (collapsed === "") return UNTITLED;
  const chars = Array.from(collapsed);
  if (chars.length <= TITLE_MAX) return collapsed;
  return chars.slice(0, TITLE_MAX - 1).join("").trimEnd() + "…";
}

export const UploadResponseSchema = z.object({
  documentId: z.string(),
  versionId: z.string(),
  versionNo: z.number().int().positive(),
});
export type UploadResponse = z.infer<typeof UploadResponseSchema>;

export const ReindexResponseSchema = z.object({ versionId: z.string() });
export type ReindexResponse = z.infer<typeof ReindexResponseSchema>;

export const PROCESSING_STATUSES = [
  "queued",
  "parsing",
  "chunking",
  "embedding",
  "indexing",
  "activating",
] as const;
export const VERSION_STATUSES = [
  ...PROCESSING_STATUSES,
  "ready",
  "failed",
  "superseded",
  "purged",
] as const;
export type VersionStatus = (typeof VERSION_STATUSES)[number];

export const DOCUMENT_SOURCES = ["upload", "url", "crawl", "gdrive", "notion", "s3"] as const;

export const DocumentSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  filename: z.string(),
  mime: z.string(),
  source: z.enum(DOCUMENT_SOURCES),
  status: z.enum(VERSION_STATUSES),
  progress: z.number(),
  versionNo: z.number().int().positive(),
  sizeBytes: z.number(),
  pageCount: z.number().nullable(),
  /** True when the document has an activated version, so it can be asked about and re-indexed. */
  hasActiveVersion: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type DocumentSummary = z.infer<typeof DocumentSummarySchema>;

export const DocumentListResponseSchema = z.object({ items: z.array(DocumentSummarySchema) });
export type DocumentListResponse = z.infer<typeof DocumentListResponseSchema>;

export const DOCUMENT_STATUS_FILTERS = ["ready", "processing", "failed"] as const;
export const DOCUMENT_SORTS = ["updated", "name", "size"] as const;

/** Query of GET /api/documents. An unset `q`, `status` or `source` does not filter. */
export const ListDocumentsQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  status: z.enum(DOCUMENT_STATUS_FILTERS).optional(),
  source: z.enum(DOCUMENT_SOURCES).optional(),
  sort: z.enum(DOCUMENT_SORTS).default("updated"),
});
export type ListDocumentsQuery = z.input<typeof ListDocumentsQuerySchema>;

export const InsightOutlineItemSchema = z.object({ title: z.string(), page: z.number().nullable() });
export const InsightKeyFactSchema = z.object({
  text: z.string(),
  page: z.number().nullable(),
  chunkId: z.string(),
});
/** Document insights for the version a document shows. Lists are empty when the status is not ready. */
export const InsightsSchema = z.object({
  status: z.enum(["pending", "ready", "failed"]),
  summary: z.string().nullable(),
  outline: z.array(InsightOutlineItemSchema),
  keyFacts: z.array(InsightKeyFactSchema),
  questions: z.array(z.string()),
});
export type Insights = z.infer<typeof InsightsSchema>;

export const DocumentDetailSchema = DocumentSummarySchema.extend({
  versions: z.array(
    z.object({
      id: z.string(),
      versionNo: z.number().int().positive(),
      filename: z.string(),
      status: z.enum(VERSION_STATUSES),
      progress: z.number(),
      pagesDone: z.number(),
      pageCount: z.number().nullable(),
      sizeBytes: z.number(),
      errorCode: z.string().nullable(),
      createdAt: z.number(),
      activatedAt: z.number().nullable(),
    }),
  ),
  warnings: z.array(z.string()),
  insights: InsightsSchema.nullable(),
});
export type DocumentDetail = z.infer<typeof DocumentDetailSchema>;

export const ChunkResponseSchema = z.object({
  chunk: z.object({
    text: z.string(),
    pageStart: z.number().nullable(),
    pageEnd: z.number().nullable(),
    kind: z.enum(["text", "table", "ocr"]),
    headingPath: z.string().nullable(),
  }),
});
export type ChunkResponse = z.infer<typeof ChunkResponseSchema>;

export const BULK_DELETE_MAX = 50;

export const DocumentIdSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);

export const DeleteDocumentResponseSchema = z.object({ receiptId: z.string() });
export type DeleteDocumentResponse = z.infer<typeof DeleteDocumentResponseSchema>;

export const BulkDeleteRequestSchema = z.object({
  ids: z.array(DocumentIdSchema).min(1).max(BULK_DELETE_MAX),
});
export type BulkDeleteRequest = z.infer<typeof BulkDeleteRequestSchema>;

export const BulkDeleteResponseSchema = z.object({ receiptIds: z.array(z.string()) });
export type BulkDeleteResponse = z.infer<typeof BulkDeleteResponseSchema>;

const CountSchema = z.number().int().nonnegative();

export const DeletionCountsSchema = z.object({
  r2Objects: CountSchema,
  vectors: CountSchema,
  chunks: CountSchema,
  insights: CountSchema,
  versions: CountSchema,
  messagesRedacted: CountSchema,
});
export type DeletionCounts = z.infer<typeof DeletionCountsSchema>;

/** Parses a stored counts JSON. A missing or malformed value reads as none (null). */
export function parseDeletionCounts(json: string | null): DeletionCounts | null {
  if (!json) return null;
  try {
    const parsed = DeletionCountsSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const DeletionReceiptSchema = z.object({
  id: z.string(),
  targetType: z.enum(["document", "source", "account"]),
  targetId: z.string(),
  status: z.enum(["running", "verified", "failed"]),
  counts: DeletionCountsSchema.nullable(),
  startedAt: z.number().int(),
  verifiedAt: z.number().int().nullable(),
  summary: z.string(),
});
export type DeletionReceipt = z.infer<typeof DeletionReceiptSchema>;

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The sentence shown for a receipt. Pure. It never names a document, so no title or filename can reach it. */
export function receiptSummary(r: { status: "running" | "verified" | "failed"; counts: DeletionCounts | null }): string {
  if (r.status === "running") return "Deleting…";
  if (r.status === "failed") return "Deletion could not be verified yet. It will be retried.";
  const c = r.counts;
  const parts: string[] = [];
  if (c && c.r2Objects > 0) parts.push(plural(c.r2Objects, "stored file", "stored files"));
  if (c && c.chunks > 0) parts.push(plural(c.chunks, "passage", "passages"));
  if (c && c.vectors > 0) parts.push(plural(c.vectors, "vector", "vectors"));
  if (c && c.insights > 0) parts.push("summary");
  if (c && c.messagesRedacted > 0) parts.push(plural(c.messagesRedacted, "chat answer redacted", "chat answers redacted"));
  return parts.length === 0 ? "Deleted and verified." : `Deleted and verified: ${parts.join(", ")}.`;
}

/** What a chat answer becomes once a document it cited is deleted (FR-72, SRS 7.6). */
export const REDACTED_ANSWER = "[This answer cited a document that has been deleted.]";

/** Sources (FR-60, FR-61). The built-in Uploads source's id is the workspace id, also a ULID. */
export const SourceIdSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);

export const SourceSchema = z.object({
  id: z.string(),
  type: z.enum(["upload", "url", "crawl", "gdrive", "notion", "s3"]),
  name: z.string(),
  url: z.string().nullable(),
  status: z.enum(["idle", "syncing", "error"]),
  autoSync: z.boolean(),
  documentCount: z.number().int().nonnegative(),
  lastSyncedAt: z.number().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.number(),
});
export type Source = z.infer<typeof SourceSchema>;

export const SourceListResponseSchema = z.object({ items: z.array(SourceSchema) });
export type SourceListResponse = z.infer<typeof SourceListResponseSchema>;

/** Crawl is a later task, so only "url" is accepted here. */
export const CreateSourceRequestSchema = z.strictObject({
  type: z.literal("url"),
  url: z.string().trim().min(1).max(2048),
});
export type CreateSourceRequest = z.input<typeof CreateSourceRequestSchema>;

export const CreateSourceResponseSchema = z.object({ sourceId: z.string() });
export type CreateSourceResponse = z.infer<typeof CreateSourceResponseSchema>;

export const SyncSourceResponseSchema = z.object({ sourceId: z.string() });
export type SyncSourceResponse = z.infer<typeof SyncSourceResponseSchema>;

export const PatchSourceRequestSchema = z
  .strictObject({
    autoSync: z.boolean().optional(),
    name: z.string().trim().min(1).max(200).optional(),
  })
  .refine((v) => v.autoSync !== undefined || v.name !== undefined, "Nothing to change.");
export type PatchSourceRequest = z.input<typeof PatchSourceRequestSchema>;

export const DeleteSourceResponseSchema = z.object({ receiptIds: z.array(z.string()) });
export type DeleteSourceResponse = z.infer<typeof DeleteSourceResponseSchema>;
