// `pnpm dev`: runs the whole app from a fresh clone. Creates .dev.vars, applies local migrations,
// builds, then runs `wrangler dev --env dev`. With CLOUDFLARE_API_TOKEN it provisions first.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";
import { z } from "zod";
import type { Env } from "./infra/credentials";
import { isEntryPoint, run as realRun, wrangler, type Runner } from "./infra/run";

const DEV_INDEX = "docchat-chunks-dev";
const DEV_ENV = ["--env", "dev"];
// Cloudflare's public Turnstile test keys: they always pass on localhost.
const TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
const TURNSTILE_SECRET_KEY = "1x0000000000000000000000000000000AA";

const configSchema = z.object({
  env: z
    .object({
      dev: z
        .object({ vectorize: z.array(z.object({ index_name: z.string() })).optional() })
        .optional(),
    })
    .optional(),
});

type Deps = { env: Env; run: Runner; dir: string; log: (message: string) => void };

export async function dev(args: string[], { env, run, dir, log }: Deps): Promise<void> {
  // pnpm may pass a leading "--" through; parseArgs would otherwise end option parsing there.
  const { values } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: { port: { type: "string" }, "persist-to": { type: "string" } },
    strict: true,
  });
  const port = values.port ?? "8787";
  const persistTo = values["persist-to"] ?? ".wrangler/state";
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error(`--port must be a number from 1 to 65535, got "${port}"`);
  }

  ensureDevVars(dir, log);

  const parsed = ts.parseConfigFileTextToJson(
    "wrangler.jsonc",
    readFileSync(join(dir, "wrangler.jsonc"), "utf8"),
  );
  if (parsed.error) throw new Error("wrangler.jsonc could not be parsed");
  const devEnv = configSchema.parse(parsed.config).env?.dev;
  const remote = Boolean(env.CLOUDFLARE_API_TOKEN);
  if (remote && !devEnv?.vectorize?.some((index) => index.index_name === DEV_INDEX)) {
    throw new Error(
      `wrangler.jsonc has no env.dev with the ${DEV_INDEX} index, so a remote run would write ` +
        "into the production Vectorize index. Unset CLOUDFLARE_API_TOKEN (`CLOUDFLARE_API_TOKEN= pnpm dev`) " +
        "to run with local fakes.",
    );
  }

  if (remote) {
    await run("pnpm", ["run", "provision"], { inherit: true });
  } else {
    log(
      "No CLOUDFLARE_API_TOKEN, so running locally with fake AI and vector search. Provisioning skipped.",
    );
  }
  // Not inherited: wrangler then sees a non-interactive run and does not stop to ask "continue?".
  await wrangler(run, [
    "d1",
    "migrations",
    "apply",
    "DB",
    "--local",
    "--persist-to",
    persistTo,
    ...DEV_ENV,
  ]);
  log("Local migrations applied.");
  await run("pnpm", ["run", "build"], { inherit: true });
  await wrangler(
    run,
    [
      "dev",
      ...DEV_ENV,
      "--port",
      port,
      "--persist-to",
      persistTo,
      "--var",
      `APP_URL:http://localhost:${port}`,
      "--var",
      `TURNSTILE_SITE_KEY:${TURNSTILE_SITE_KEY}`,
      "--var",
      `TURNSTILE_SECRET_KEY:${TURNSTILE_SECRET_KEY}`,
      // .dev.vars cannot set DOCCHAT_LOCAL_FAKES: wrangler drops it because secrets.required is declared.
      ...(remote ? [] : ["--local", "--var", "DOCCHAT_LOCAL_FAKES:1"]),
    ],
    { inherit: true },
  );
}

/** Creates .dev.vars from the example with a fresh secret. An existing file is never touched. */
function ensureDevVars(dir: string, log: Deps["log"]): void {
  const target = join(dir, ".dev.vars");
  if (existsSync(target)) return;
  const example = readFileSync(join(dir, ".dev.vars.example"), "utf8");
  const secret = randomBytes(32).toString("hex");
  writeFileSync(target, example.replace(/^BETTER_AUTH_SECRET=$/m, `BETTER_AUTH_SECRET=${secret}`), {
    flag: "wx",
    mode: 0o600,
  });
  log("Created .dev.vars (git-ignored) with a generated BETTER_AUTH_SECRET.");
}

if (isEntryPoint(import.meta.url)) {
  try {
    await dev(process.argv.slice(2), {
      env: process.env,
      run: realRun,
      dir: ".",
      log: (message) => console.log(message),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
