import { newId } from "../lib/ids";
import { db } from "./client";

/** Better Auth gets its D1 handle here: ESLint forbids `.DB` outside src/db. */
export function authDatabase(): D1Database {
  return db();
}

// Better Auth's D1 adapter stores `date` columns as ISO-8601 strings, so these compare correctly as text.
/**
 * Records one sign-in attempt for `key` and returns how many unexpired attempts exist (including this one).
 * One D1 batch is one transaction, so concurrent attempts each count the others that committed before them.
 */
export async function recordSignInAttempt(key: string, windowMs: number): Promise<number> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + windowMs).toISOString();
  const results = await db().batch([
    db().prepare("DELETE FROM verification WHERE identifier = ? AND expiresAt < ?").bind(key, nowIso),
    db()
      .prepare(
        "INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, '1', ?, ?, ?)",
      )
      .bind(newId(now), key, expiresIso, nowIso, nowIso),
    db().prepare("SELECT COUNT(*) AS n FROM verification WHERE identifier = ? AND expiresAt >= ?").bind(key, nowIso),
  ]);
  const row = results[2]?.results[0] as { n?: number } | undefined;
  return row?.n ?? Number.MAX_SAFE_INTEGER;
}

export async function clearSignInAttempts(key: string): Promise<void> {
  await db().prepare("DELETE FROM verification WHERE identifier = ?").bind(key).run();
}

/**
 * Deletes up to `limit` expired rows of the two helper kinds (sign-in failure counters and Turnstile passes).
 * Other verification rows, such as Better Auth's own, are never touched. Returns how many rows went.
 */
export async function deleteExpiredAuthRows(nowMs: number, limit: number): Promise<number> {
  // Prefix ranges, not LIKE: LIKE cannot use verification_identifier_idx, so every 15-minute run would scan the table.
  // ';' is the character after ':', so [prefix:, prefix;) holds exactly the identifiers that start with the prefix and a colon.
  const result = await db()
    .prepare(
      "DELETE FROM verification WHERE id IN (SELECT id FROM verification WHERE ((identifier >= 'signin-failures:' AND identifier < 'signin-failures;') OR (identifier >= 'turnstile-pass:' AND identifier < 'turnstile-pass;')) AND expiresAt < ? LIMIT ?)",
    )
    .bind(new Date(nowMs).toISOString(), limit)
    .run();
  return result.meta.changes;
}
