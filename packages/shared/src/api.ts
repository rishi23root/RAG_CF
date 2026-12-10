import { z } from "zod";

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

export const UploadResponseSchema = z.object({
  documentId: z.string(),
  versionId: z.string(),
  versionNo: z.number().int().positive(),
});
export type UploadResponse = z.infer<typeof UploadResponseSchema>;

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
});
export type DocumentDetail = z.infer<typeof DocumentDetailSchema>;
