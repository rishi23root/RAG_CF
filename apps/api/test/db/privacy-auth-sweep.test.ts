import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { deleteExpiredAuthRows } from "../../src/db/auth-db";
import { rows } from "./ingest-helpers";

// Expired sign-in failure and Turnstile pass rows are swept on the 15-minute cron (issue #55). Other
// verification rows, such as Better Auth's email verification, are never swept, expired or not.

const MINUTE = 60_000;

async function insertRow(id: string, identifier: string, expiresAtMs: number, nowMs: number): Promise<void> {
  const createdIso = new Date(nowMs).toISOString();
  await env.DB.prepare(
    "INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, '1', ?, ?, ?)",
  )
    .bind(id, identifier, new Date(expiresAtMs).toISOString(), createdIso, createdIso)
    .run();
}

async function remainingIds(): Promise<string[]> {
  const found = await rows<{ id: string }>("SELECT id FROM verification ORDER BY id");
  return found.map((row) => row.id);
}

describe("deleteExpiredAuthRows (issue #55)", () => {
  it("deletes only expired signin-failures and turnstile-pass rows", async () => {
    const now = Date.now();
    await insertRow("sweep-a-expired-signin", "signin-failures:ip-1", now - MINUTE, now);
    await insertRow("sweep-b-expired-turnstile", "turnstile-pass:ip-2", now - MINUTE, now);
    await insertRow("sweep-c-live-signin", "signin-failures:ip-3", now + MINUTE, now);
    await insertRow("sweep-d-live-turnstile", "turnstile-pass:ip-4", now + MINUTE, now);
    await insertRow("sweep-e-expired-other", "email-verification:someone", now - MINUTE, now);
    // Near-miss identifiers: they share a prefix with a swept kind but are not one, so they must survive.
    await insertRow("sweep-f-no-colon", "signin-failures", now - MINUTE, now);
    await insertRow("sweep-g-letter-after-prefix", "signin-failuresX:someone", now - MINUTE, now);
    await insertRow("sweep-h-turnstile-no-colon", "turnstile-pass", now - MINUTE, now);

    const deleted = await deleteExpiredAuthRows(now, 500);

    expect(deleted).toBe(2);
    const left = await remainingIds();
    expect(left).toContain("sweep-c-live-signin");
    expect(left).toContain("sweep-d-live-turnstile");
    expect(left).toContain("sweep-e-expired-other");
    expect(left).toContain("sweep-f-no-colon");
    expect(left).toContain("sweep-g-letter-after-prefix");
    expect(left).toContain("sweep-h-turnstile-no-colon");
    expect(left).not.toContain("sweep-a-expired-signin");
    expect(left).not.toContain("sweep-b-expired-turnstile");
  });

  it("deletes at most the limit in one run and finishes the rest on the next", async () => {
    const now = Date.now();
    for (let i = 0; i < 3; i += 1) {
      await insertRow(`sweep-limit-${i}`, `signin-failures:limit-${i}`, now - MINUTE, now);
    }

    expect(await deleteExpiredAuthRows(now, 2)).toBe(2);
    const afterFirst = (await remainingIds()).filter((id) => id.startsWith("sweep-limit-"));
    expect(afterFirst).toHaveLength(1);

    expect(await deleteExpiredAuthRows(now, 2)).toBe(1);
    const afterSecond = (await remainingIds()).filter((id) => id.startsWith("sweep-limit-"));
    expect(afterSecond).toHaveLength(0);
  });
});
