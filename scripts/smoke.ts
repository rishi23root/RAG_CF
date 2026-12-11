// `pnpm smoke --url <origin>`: an end-to-end check of a running DocChat, run after every deploy (scripts/deploy.ts).
// It signs in to the demo account, uploads one file, asks an answerable and an unanswerable question, and deletes the
// file with a verified receipt. Each step prints `ok` or `FAIL`; the first failure stops the run with exit code 1.
// The upload is deleted even when a later step fails. Nothing from the server is printed except status and error codes.
// `--local-fakes` (local URLs only) skips the unanswerable-question step: the local fake reranker scores every
// question's top candidate 1.0, so nothing is refused locally. Without the flag that step always runs.
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { newId } from "../apps/api/src/lib/ids";
import {
  createClient,
  demoCredentials,
  READY_TIMEOUT_MS,
  RECEIPT_TIMEOUT_MS,
  type AppClient,
  type FetchLike,
  type SleepLike,
} from "./infra/app-client";
import type { Env } from "./infra/credentials";
import { isEntryPoint } from "./infra/run";

const DEFAULT_URL = "http://localhost:8787";
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const SPIKE_PATHS = ["/api/spike/wf/ingest", "/spike/wf?kind=ingest"];

export interface SmokeDeps {
  env: Env;
  fetch: FetchLike;
  sleep?: SleepLike;
  log: (line: string) => void;
  /** Set by `--local-fakes`: the unanswerable step is skipped. Only accepted with a local URL. */
  localFakes?: boolean;
}

/** Stops the run after a failed step; the FAIL line is already printed. */
class StepStopped extends Error {}

/** Runs the smoke test and returns the process exit code. */
export async function smoke(args: string[], deps: SmokeDeps): Promise<number> {
  const { log } = deps;
  try {
    // pnpm may pass a leading "--" through; parseArgs would otherwise end option parsing there.
    const { values } = parseArgs({
      args: args[0] === "--" ? args.slice(1) : args,
      options: { url: { type: "string" }, "local-fakes": { type: "boolean" } },
      strict: true,
    });
    const url = new URL(values.url ?? DEFAULT_URL);
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw new Error("--url must be an http or https origin");
    const localFakes = values["local-fakes"] === true;
    if (localFakes && !LOCAL_HOSTS.includes(url.hostname)) {
      throw new Error("--local-fakes is only for a local URL");
    }
    const { email, password } = demoCredentials(deps.env);
    return await runSteps(url, email, password, { ...deps, localFakes });
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function runSteps(
  url: URL,
  email: string,
  password: string,
  deps: SmokeDeps,
): Promise<number> {
  const { log } = deps;
  const client = createClient(url.origin, deps.fetch, deps.sleep);
  const local = LOCAL_HOSTS.includes(url.hostname);
  // What the cleanup after a failure must still delete. Set as soon as the server has created each thing.
  const pending: { documentId: string | null; conversationId: string | null } = {
    documentId: null,
    conversationId: null,
  };

  /** Prints `ok` or `FAIL` for one step and returns the body's value. A failure throws StepStopped. */
  async function step<T>(name: string, body: () => Promise<T>): Promise<T> {
    let value: T;
    try {
      value = await body();
    } catch (error) {
      log(`FAIL ${name}: ${error instanceof Error ? error.message : "unknown error"}`);
      throw new StepStopped(name);
    }
    log(`ok   ${name}`);
    return value;
  }

  try {
    await step("health", async () => {
      expectStatus(await client.status("GET", "/api/health"), 200, "GET /api/health");
    });

    await step("spike routes are gone", async () => {
      for (const path of SPIKE_PATHS)
        expectStatus(await client.status("GET", path), 404, `GET ${path}`);
    });

    if (local) {
      log("skip dev smoke route is closed (local URL)");
    } else {
      await step("dev smoke route is closed", async () => {
        expectStatus(await client.status("GET", "/api/dev/smoke"), 404, "GET /api/dev/smoke");
      });
    }

    await step("demo sign-in", () => client.signIn(email, password));

    // A unique file per run: the duplicate check (FR-14) would otherwise refuse the second run.
    const ulid = newId();
    const token = `T${randomBytes(6).toString("hex")}`;
    const content = [
      `The smoke check code for run ${ulid} is ${token}.`,
      "The code is issued once for each smoke run and is never reused.",
      "Operators compare the code with the value written in the deployment log.",
      "The file is deleted as soon as the smoke check finishes.",
    ].join("\n\n");
    const uploaded = await step("upload", () =>
      client.upload(`smoke-${ulid}.txt`, new TextEncoder().encode(`${content}\n`)),
    );
    const documentId = uploaded.documentId;
    pending.documentId = documentId;

    await step("ready", () =>
      client.waitForActiveVersion(documentId, uploaded.versionNo, READY_TIMEOUT_MS),
    );

    await step("answerable question", async () => {
      const conversation = await client.createConversation();
      pending.conversationId = conversation.id;
      const answer = await client.ask(
        conversation.id,
        `What is the smoke check code for run ${ulid}?`,
      );
      if (answer.status !== "answered" && answer.status !== "partial") {
        throw new Error(
          `the answer status was ${answer.status ?? "missing"}, expected answered or partial`,
        );
      }
      if (!answer.citations.some((citation) => citation.documentId === documentId)) {
        throw new Error("no citation points at the uploaded document");
      }
    });

    if (deps.localFakes === true) {
      log("skip unanswerable question (local fakes: the fake reranker passes every question)");
    } else {
      await step("unanswerable question", async () => {
        const conversationId = pending.conversationId;
        if (conversationId === null) throw new Error("there is no conversation to ask in");
        const answer = await client.ask(conversationId, "What is the boiling point of zorbium?");
        if (answer.status !== "refused") {
          throw new Error(`the answer status was ${answer.status ?? "missing"}, expected refused`);
        }
      });
    }

    await step("delete with verified receipt", async () => {
      const receiptId = await client.deleteDocument(documentId);
      pending.documentId = null; // deleted: the cleanup must not try again
      await client.waitForReceipt(receiptId, RECEIPT_TIMEOUT_MS);
    });

    const conversationId = pending.conversationId;
    if (conversationId !== null) {
      try {
        await client.deleteConversation(conversationId);
        log("ok   clean up");
      } catch (error) {
        log(`warn clean up: ${error instanceof Error ? error.message : "unknown error"}`);
      }
    }
    return 0;
  } catch (error) {
    if (!(error instanceof StepStopped)) throw error;
    await cleanUpAfterFailure(client, pending.documentId, pending.conversationId, log);
    return 1;
  }
}

function expectStatus(actual: number, wanted: number, what: string): void {
  if (actual !== wanted) throw new Error(`${what} answered HTTP ${actual}, expected ${wanted}`);
}

/**
 * Best effort after a failed step: deletes the upload and the conversation if they still exist. These problems are
 * warnings, not extra failures, because the run has already failed.
 */
async function cleanUpAfterFailure(
  client: AppClient,
  documentId: string | null,
  conversationId: string | null,
  log: (line: string) => void,
): Promise<void> {
  if (documentId !== null) {
    try {
      const receiptId = await client.deleteDocument(documentId);
      await client.waitForReceipt(receiptId, RECEIPT_TIMEOUT_MS);
    } catch (error) {
      log(
        `warn delete the uploaded document: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  }
  if (conversationId !== null) {
    try {
      await client.deleteConversation(conversationId);
    } catch (error) {
      log(`warn clean up: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await smoke(process.argv.slice(2), {
    env: process.env,
    fetch,
    log: (line) => console.log(line),
  });
}
