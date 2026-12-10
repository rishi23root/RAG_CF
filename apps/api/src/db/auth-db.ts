import { db } from "./client";

/** Better Auth gets its D1 handle here: ESLint forbids `.DB` outside src/db. */
export function authDatabase(): D1Database {
  return db();
}
