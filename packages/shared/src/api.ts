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

export const DocumentSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  filename: z.string(),
  mime: z.string(),
  source: z.enum(["upload", "url", "crawl", "gdrive", "notion", "s3"]),
  status: z.enum(VERSION_STATUSES),
  progress: z.number(),
  versionNo: z.number().int().positive(),
  sizeBytes: z.number(),
  pageCount: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type DocumentSummary = z.infer<typeof DocumentSummarySchema>;

export const DocumentListResponseSchema = z.object({ items: z.array(DocumentSummarySchema) });
export type DocumentListResponse = z.infer<typeof DocumentListResponseSchema>;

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
