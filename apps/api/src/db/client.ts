import { env } from "cloudflare:workers";

export function db(): D1Database {
  return env.DB;
}
