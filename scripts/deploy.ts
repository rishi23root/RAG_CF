// `pnpm deploy`: build, apply remote migrations, deploy. Run `pnpm provision` first.
import { readFileSync } from "node:fs";
import ts from "typescript";
import { z } from "zod";
import { missingCredentials, type Env } from "./infra/credentials";
import { isEntryPoint, run, wrangler, type Runner } from "./infra/run";

const DATABASE = "docchat";
const databaseList = z.array(z.object({ name: z.string() }));
// The Worker picks local fakes only when this var is "1" and APP_URL is localhost. A deployment
// must never carry it, so the config is checked before anything runs.
const LOCAL_FAKES = "DOCCHAT_LOCAL_FAKES";
const vars = z.record(z.string(), z.unknown());
const configSchema = z.object({
  vars: vars.optional(),
  env: z.record(z.string(), z.object({ vars: vars.optional() })).optional(),
});

type Deps = {
  env: Env;
  run: Runner;
  readConfig: () => string;
  log: (message: string) => void;
};

/** Returns the process exit code. */
export async function deploy({ env, run, readConfig, log }: Deps): Promise<number> {
  const missing = missingCredentials(env);
  if (missing.length > 0) {
    log(`Missing environment variable(s): ${missing.join(", ")}`);
    return 1;
  }
  const inherit = { inherit: true };
  try {
    const appUrl = publicOrigin(env.APP_URL);
    if (!appUrl) {
      log(
        "Set APP_URL to the public https URL of the deployment (for example https://docchat.example.com).",
      );
      return 1;
    }
    const leaks = localFakesInConfig(readConfig());
    if (leaks === undefined) {
      log("wrangler.jsonc could not be parsed");
      return 1;
    }
    if (leaks) {
      log(`${LOCAL_FAKES} must not be set in wrangler.jsonc; it is for local development only.`);
      return 1;
    }
    const migrate = () => wrangler(run, ["d1", "migrations", "apply", "DB", "--remote"], inherit);
    // The var overrides the localhost APP_URL that wrangler.jsonc keeps for local development.
    const publish = () => wrangler(run, ["deploy", "--var", `APP_URL:${appUrl}`], inherit);
    await run("pnpm", ["build"], inherit);
    const databases = databaseList.parse(JSON.parse(await wrangler(run, ["d1", "list", "--json"])));
    // On the first run the database does not exist until the deploy auto-provisions it.
    const exists = databases.some((database) => database.name === DATABASE);
    for (const step of exists ? [migrate, publish] : [publish, migrate]) await step();
    return 0;
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** The origin of a public https URL, or undefined. */
function publicOrigin(value: string | undefined): string | undefined {
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== "https:" || isLocalHostname(url.hostname)) return undefined;
  return url.origin;
}

function isLocalHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "0.0.0.0" ||
    hostname === "[::1]" ||
    hostname === "::1" ||
    /^127(\.\d{1,3}){3}$/.test(hostname)
  );
}

/** Whether the top-level or any environment's vars name LOCAL_FAKES; undefined when unparseable. */
function localFakesInConfig(text: string): boolean | undefined {
  const parsed = ts.parseConfigFileTextToJson("wrangler.jsonc", text);
  const config = parsed.error ? undefined : configSchema.safeParse(parsed.config);
  if (!config?.success) return undefined;
  const scopes = [config.data.vars, ...Object.values(config.data.env ?? {}).map((e) => e.vars)];
  return scopes.some((scope) => scope !== undefined && Object.keys(scope).includes(LOCAL_FAKES));
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await deploy({
    env: process.env,
    run,
    readConfig: () => readFileSync("wrangler.jsonc", "utf8"),
    log: (message) => console.log(message),
  });
}
