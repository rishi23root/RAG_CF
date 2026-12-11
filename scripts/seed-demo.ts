// `pnpm seed:demo [--url <origin>] [--persist-to <dir>]`: creates the shared demo account and loads the sample corpus in
// demo/corpus into it. Idempotent: a second run finds every document present and adds nothing. Needs DEMO_SEED_EMAIL and
// DEMO_SEED_PASSWORD. Nothing it prints contains the email, the password, a hash, a cookie or document text.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { newId } from "../apps/api/src/lib/ids";
import { PROCESSING_STATUSES } from "../packages/shared/src/api";
import {
  ApiCallError,
  createClient,
  demoCredentials,
  isLocalHost,
  READY_TIMEOUT_MS,
  type AppClient,
  type FetchLike,
  type SleepLike,
} from "./infra/app-client";
import type { Env } from "./infra/credentials";
import { isEntryPoint, run as realRun, wrangler, type Runner } from "./infra/run";

const DEFAULT_URL = "http://localhost:8787";
const DEFAULT_PERSIST = ".wrangler/state";
const DEMO_EMAIL_MARK = "[demo email]";
const CORPUS_DIR = fileURLToPath(new URL("../demo/corpus", import.meta.url));

const manifestSchema = z.array(
  z.object({
    upload: z.string().regex(/^[\w.-]+$/),
    versions: z.array(z.string().regex(/^[\w.-]+$/)).min(1),
  }),
);

export interface BetterAuthCrypto {
  hashPassword: (password: string) => Promise<string>;
  verifyPassword: (input: { hash: string; password: string }) => Promise<boolean>;
}

const betterAuthCryptoSchema = z.object({
  hashPassword: z.function({ input: [z.string()], output: z.promise(z.string()) }),
  verifyPassword: z.function({
    input: [z.object({ hash: z.string(), password: z.string() })],
    output: z.promise(z.boolean()),
  }),
});

/**
 * Better Auth's password functions, loaded from apps/api's own copy of better-auth so the hash is the one the API
 * verifies. Resolution is from apps/api/package.json, because the root has no better-auth dependency. Throws when the
 * module or either export is missing.
 */
export async function loadBetterAuthCrypto(): Promise<BetterAuthCrypto> {
  const require = createRequire(new URL("../apps/api/package.json", import.meta.url));
  const resolved = require.resolve("better-auth/crypto");
  const loaded: unknown = await import(pathToFileURL(resolved).href);
  return betterAuthCryptoSchema.parse(loaded);
}

export interface SeedDeps {
  env: Env;
  run: Runner;
  fetch: FetchLike;
  sleep?: SleepLike;
  log: (line: string) => void;
  /** Where demo/corpus lives. Tests point it at fixtures. */
  corpusDir: string;
  /** Parent of the per-statement temporary folders. */
  tmpRoot: string;
  /** Better Auth's password hashing. Loaded with loadBetterAuthCrypto when absent and an account must be created. */
  crypto?: BetterAuthCrypto;
}

/** Runs the seed and returns the process exit code. Errors become a message and exit 1, never a stack trace. */
export async function seedDemo(args: string[], deps: SeedDeps): Promise<number> {
  try {
    return await seed(args, deps);
  } catch (error) {
    deps.log(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function seed(args: string[], deps: SeedDeps): Promise<number> {
  const { log } = deps;
  // pnpm may pass a leading "--" through; parseArgs would otherwise end option parsing there.
  const { values } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: { url: { type: "string" }, "persist-to": { type: "string" } },
    strict: true,
  });
  const url = new URL(values.url ?? DEFAULT_URL);
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("--url must be an http or https origin");
  const origin = url.origin;
  const { email, password } = demoCredentials(deps.env);
  const manifest = manifestSchema.parse(
    JSON.parse(readFileSync(join(deps.corpusDir, "manifest.json"), "utf8")),
  );

  const target = isLocalHost(url.hostname)
    ? ["--local", "--env", "dev", "--persist-to", values["persist-to"] ?? DEFAULT_PERSIST]
    : ["--remote"];

  /**
   * One `d1 execute`. Every error is redacted first: wrangler echoes its arguments, and the lookup carries the email.
   * The redacted message is what propagates.
   */
  async function d1(extra: string[]): Promise<string> {
    try {
      return await wrangler(deps.run, ["d1", "execute", "DB", ...target, "--json", ...extra]);
    } catch (error) {
      // Only the redacted message is ever printed. The cause is attached because the lint rule asks for it; no code
      // reads it, so it does not reach the log.
      const message = redactEmail(error instanceof Error ? error.message : String(error), email);
      throw new Error(message, { cause: error });
    }
  }

  /**
   * Reads and writes with `--command`, which returns the rows (also on --remote). The SQL holds no secret.
   */
  async function command(sql: string): Promise<string> {
    return d1(["--command", sql]);
  }

  /**
   * Runs the INSERTs that hold the password hash, from a file in a fresh 0600 folder so the hash never reaches a
   * command line. On --remote, wrangler sends a file through D1's import API, which returns a summary rather than
   * rows and locks the database while it runs. So its output is checked for success only. That path runs once, and
   * only when the account is created.
   */
  async function importFile(sql: string): Promise<void> {
    const dir = mkdtempSync(join(deps.tmpRoot, "docchat-seed-"));
    try {
      const file = join(dir, "statements.sql");
      writeFileSync(file, sql, { mode: 0o600 });
      await d1(["--file", file]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const found = z
    .array(
      z.object({ results: z.array(z.object({ id: z.string(), is_demo: z.number().nullable() })) }),
    )
    .parse(
      JSON.parse(
        await command(`SELECT id, is_demo FROM "user" WHERE email = '${sqlText(email)}';`),
      ),
    )
    .flatMap((statement) => statement.results)[0];

  if (!found) {
    const userId = newId();
    const accountId = newId();
    const now = new Date().toISOString(); // Better Auth writes dates as ISO-8601 text on SQLite (factory.mjs)
    const betterAuth = deps.crypto ?? (await loadBetterAuthCrypto());
    const hash = await betterAuth.hashPassword(password);
    await importFile(
      [
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt", "is_demo") VALUES ('${userId}', 'Demo', '${sqlText(email)}', 0, NULL, '${now}', '${now}', 1);`,
        `INSERT INTO "account" ("id", "accountId", "providerId", "userId", "password", "createdAt", "updatedAt") VALUES ('${accountId}', '${userId}', 'credential', '${userId}', '${sqlText(hash)}', '${now}', '${now}');`,
      ].join("\n"),
    );
  } else if (found.is_demo !== 1) {
    // An account that already existed keeps its password: only the flag changes.
    await command(`UPDATE "user" SET is_demo = 1 WHERE id = '${sqlText(found.id)}';`);
  }

  const client = createClient(origin, deps.fetch, deps.sleep);
  try {
    await client.signIn(email, password);
  } catch (error) {
    if (error instanceof ApiCallError && error.step === "sign-in") {
      log(
        `Sign-in as the demo account failed (HTTP ${error.status}). If the account already existed, DEMO_SEED_PASSWORD must be its password.`,
      );
      return 1;
    }
    throw error;
  }

  const failed = await loadCorpus(client, manifest, deps.corpusDir, log);
  if (failed > 0) {
    log(
      `${failed} document(s) failed to process. Fix them, or delete them in the app, then run the seed again.`,
    );
    return 1;
  }
  log(`Demo account ready with ${manifest.length} documents.`);
  return 0;
}

type ManifestEntry = z.infer<typeof manifestSchema>[number];

/** Brings every manifest entry to its full version count. Returns how many documents have failed. */
async function loadCorpus(
  client: AppClient,
  manifest: ManifestEntry[],
  corpusDir: string,
  log: (line: string) => void,
): Promise<number> {
  const documents = await client.listDocuments();
  let failed = 0;
  for (const entry of manifest) {
    const bytesOf = (name: string) => new Uint8Array(readFileSync(join(corpusDir, name)));
    const existing = documents.find((document) => document.filename === entry.upload);

    if (!existing) {
      const first = await client.upload(entry.upload, bytesOf(entry.versions[0] ?? ""));
      await client.waitForActiveVersion(first.documentId, first.versionNo, READY_TIMEOUT_MS);
      const latest = await addVersions(client, entry, first.documentId, 1, bytesOf);
      log(`${entry.upload}: ${latest === 1 ? "created" : `created, then updated to v${latest}`}`);
      continue;
    }

    if (existing.status === "failed") {
      const detail = await client.getDocument(existing.id);
      const version = detail.versions.find((v) => v.versionNo === existing.versionNo);
      log(`${entry.upload}: failed (error code ${version?.errorCode ?? "unknown"})`);
      failed += 1;
      continue;
    }
    if (PROCESSING_STATUSES.some((status) => status === existing.status)) {
      // A run that was interrupted: wait for its version rather than adding another on top.
      await client.waitForActiveVersion(existing.id, existing.versionNo, READY_TIMEOUT_MS);
    }
    if (existing.versionNo >= entry.versions.length) {
      log(`${entry.upload}: already present`);
      continue;
    }
    const latest = await addVersions(client, entry, existing.id, existing.versionNo, bytesOf);
    log(`${entry.upload}: updated to v${latest}`);
  }
  return failed;
}

/**
 * Uploads the versions after `haveVersion` as replacements of one document, in order, waiting for each to be ready.
 * Returns the last version number.
 */
async function addVersions(
  client: AppClient,
  entry: ManifestEntry,
  documentId: string,
  haveVersion: number,
  bytesOf: (name: string) => Uint8Array,
): Promise<number> {
  let latest = haveVersion;
  for (const name of entry.versions.slice(haveVersion)) {
    const next = latest + 1;
    const uploaded = await client.upload(entry.upload, bytesOf(name), { replaceId: documentId });
    if (uploaded.versionNo !== next) {
      throw new Error(
        `${entry.upload} was stored as version ${uploaded.versionNo}, expected ${next}`,
      );
    }
    await client.waitForActiveVersion(documentId, next, READY_TIMEOUT_MS);
    latest = next;
  }
  return latest;
}

/** Escapes a value for a single-quoted SQL string literal. */
function sqlText(value: string): string {
  return value.replaceAll("'", "''");
}

/** Replaces the email, and its SQL-escaped form, in an error message. */
function redactEmail(message: string, email: string): string {
  return message.replaceAll(sqlText(email), DEMO_EMAIL_MARK).replaceAll(email, DEMO_EMAIL_MARK);
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await seedDemo(process.argv.slice(2), {
    env: process.env,
    run: realRun,
    fetch,
    log: (line) => console.log(line),
    corpusDir: CORPUS_DIR,
    tmpRoot: tmpdir(),
  });
}
