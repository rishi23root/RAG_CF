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
