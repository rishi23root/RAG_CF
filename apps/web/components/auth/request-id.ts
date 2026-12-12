import { ApiErrorSchema } from "@docchat/shared";

/**
 * The request id of a failed auth call: the JSON error body's, else the X-Request-Id header's.
 * `body` is the parsed reply (or the better-auth error); `header` is the response's X-Request-Id.
 */
export function requestIdOf(body: unknown, header: string | null): string | null {
  const parsed = ApiErrorSchema.safeParse(body);
  return parsed.success ? parsed.data.error.requestId : header;
}
