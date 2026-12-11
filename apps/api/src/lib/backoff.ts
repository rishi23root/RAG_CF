import { INGEST_LIMITS } from "@docchat/shared";

/**
 * Delays for polling Vectorize visibility (SRS 5.6). Starts at firstMs, doubles, capped at maxMs.
 * Stops once the running sum reaches totalMs; the last delay is cut so the sum is exactly totalMs.
 */
export function visibilityDelaysMs(
  totalMs: number = INGEST_LIMITS.visibilityMaxMs,
  firstMs: number = INGEST_LIMITS.visibilityFirstDelayMs,
  maxMs: number = INGEST_LIMITS.visibilityMaxDelayMs,
): number[] {
  if (!(firstMs > 0) || !(maxMs > 0)) throw new RangeError("delays must be positive");
  const delays: number[] = [];
  let sum = 0;
  let delay = Math.min(firstMs, maxMs);
  while (sum < totalMs) {
    const next = Math.min(delay, totalMs - sum);
    delays.push(next);
    sum += next;
    delay = Math.min(delay * 2, maxMs);
  }
  return delays;
}
