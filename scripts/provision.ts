// `pnpm provision`: creates what wrangler cannot create from wrangler.jsonc. Safe to run again.
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { missingCredentials, type Env } from "./infra/credentials";
import { isEntryPoint, run, type Runner } from "./infra/run";
import { provisionTurnstile } from "./infra/turnstile";
import { provisionVectorize, type Row } from "./infra/vectorize";

const CONFIG = "wrangler.jsonc";

type Deps = {
  env: Env;
  run: Runner;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<unknown>;
  readConfig: () => string;
  writeConfig: (text: string) => void;
  log: (message: string) => void;
};

/** Returns the process exit code. */
export async function provision(deps: Deps): Promise<number> {
  const { env, log } = deps;
  const missing = missingCredentials(env);
  if (missing.includes("CLOUDFLARE_API_TOKEN")) {
    log(
      `Missing environment variable(s): ${missing.join(", ")}. Nothing was provisioned. ` +
        "Local dev uses Turnstile test keys.",
    );
    return 0;
  }
  if (missing.length > 0) {
    log(`Missing environment variable(s): ${missing.join(", ")}`);
    return 1;
  }
  const rows: Row[] = [];
  let code = 0;
  try {
    rows.push(...(await provisionVectorize(deps)));
    const turnstile = await provisionTurnstile({
      ...deps,
      configText: deps.readConfig(),
      appUrl: env.APP_URL,
    });
    if (turnstile) rows.push(turnstile);
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    code = 1;
  }
  // Printed after a failure too, so what an earlier step created is not lost.
  if (rows.length > 0) printTable(rows, log);
  return code;
}

function printTable(rows: Row[], log: Deps["log"]): void {
  const width = Math.max(...rows.map((row) => row.resource.length));
  log(`${"resource".padEnd(width)}  status`);
  for (const row of rows) log(`${row.resource.padEnd(width)}  ${row.status}`);
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await provision({
    env: process.env,
    run,
    fetch,
    sleep: (ms) => sleep(ms),
    readConfig: () => readFileSync(CONFIG, "utf8"),
    writeConfig: (text) => writeFileSync(CONFIG, text),
    log: (message) => console.log(message),
  });
}
