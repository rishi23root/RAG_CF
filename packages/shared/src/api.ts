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
