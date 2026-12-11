// `pnpm run deploy`: preflight, provisioning, build, secrets check, migrations, deploy, seed and smoke test.
// Needs a Cloudflare login (`wrangler login`, or CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID),
// APP_URL (the public https origin) and DEMO_SEED_EMAIL and DEMO_SEED_PASSWORD.
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import ts from "typescript";
import { z } from "zod";
import { missingCredentials, type Env } from "./infra/credentials";
import { isEntryPoint, run, wrangler, type Runner } from "./infra/run";
import { isUnsetSiteKey, provisionTurnstile } from "./infra/turnstile";
import { provisionVectorize } from "./infra/vectorize";

const DATABASE = "docchat";
const NODE_MIN_MAJOR = 22;
const DEMO_VARS = ["DEMO_SEED_EMAIL", "DEMO_SEED_PASSWORD"];
// Hostnames under these suffixes resolve only on a private network.
const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];
// The Worker picks local fakes only when this var is "1" and APP_URL is localhost. A deployment
// must never carry it, so the config and the Worker secrets are checked before anything runs.
const LOCAL_FAKES = "DOCCHAT_LOCAL_FAKES";

const vars = z.record(z.string(), z.unknown());
const configSchema = z.object({
  vars: vars.optional(),
  env: z.record(z.string(), z.object({ vars: vars.optional() })).optional(),
  secrets: z.object({ required: z.array(z.string()) }).optional(),
});
type Config = z.infer<typeof configSchema>;
const databaseList = z.array(z.object({ name: z.string() }));
const secretList = z.array(z.object({ name: z.string() }));
const packageJson = z.object({ packageManager: z.string() });

type Deps = {
  env: Env;
  run: Runner;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<unknown>;
  readConfig: () => string;
  writeConfig: (text: string) => void;
  readPackage: () => string;
  log: (message: string) => void;
  versions?: { node: string };
};

/** Returns the process exit code. Stops at the first failure with one message. */
export async function deploy(deps: Deps): Promise<number> {
  const { env, run, log } = deps;
  const inherit = { inherit: true };
  try {
    const origin = publicOrigin(env.APP_URL);
    if (!origin) {
      throw new Error(
        "Set APP_URL to the public https URL of the deployment (for example https://docchat.example.com).",
      );
    }
    const missingDemo = DEMO_VARS.filter((name) => !env[name]);
    if (missingDemo.length > 0) {
      throw new Error(`Missing environment variable(s): ${missingDemo.join(", ")}`);
    }
    const config = parseConfig(deps.readConfig());
    if (declaresLocalFakes(config)) {
      throw new Error(
        `${LOCAL_FAKES} must not be set in wrangler.jsonc; it is for local development only.`,
      );
    }
    await checkVersions(deps);
    await checkTools(deps);
    await provisionAll(deps, origin, config);

    await run("pnpm", ["run", "build"], inherit);
    const databases = databaseList.parse(JSON.parse(await wrangler(run, ["d1", "list", "--json"])));
    await checkSecrets(deps, parseConfig(deps.readConfig()));

    const migrate = () => wrangler(run, ["d1", "migrations", "apply", "DB", "--remote"], inherit);
    // The var overrides the localhost APP_URL that wrangler.jsonc keeps for local development.
    const publish = () => wrangler(run, ["deploy", "--var", `APP_URL:${origin}`], inherit);
    // On the first run the database does not exist until the deploy auto-provisions it.
    const exists = databases.some((database) => database.name === DATABASE);
    for (const step of exists ? [migrate, publish] : [publish, migrate]) await step();

    await run("pnpm", ["exec", "tsx", "scripts/seed-demo.ts", "--url", origin], inherit);
    await run("pnpm", ["exec", "tsx", "scripts/smoke.ts", "--url", origin], inherit);
    log(`Deployed ${origin}`);
    return 0;
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** Node and pnpm must match the project: Node 22 or newer, and the pnpm major in packageManager. */
async function checkVersions({ run, readPackage, versions = process.versions }: Deps) {
  const node = versions.node;
  if (Number(node.split(".")[0]) < NODE_MIN_MAJOR) {
    throw new Error(`Node ${NODE_MIN_MAJOR} or newer is required (found ${node})`);
  }
  const wanted = /^pnpm@(\d+)\./.exec(packageJson.parse(JSON.parse(readPackage())).packageManager);
  if (!wanted) throw new Error("package.json packageManager must name a pnpm version");
  const found = (await run("pnpm", ["--version"])).trim();
  if (found.split(".")[0] !== wanted[1]) {
    throw new Error(`pnpm ${wanted[1]} is required (found ${found})`);
  }
}

async function checkTools({ run }: Deps) {
  try {
    // `--json` makes whoami exit non-zero when logged out; plain whoami exits 0.
    await wrangler(run, ["whoami", "--json"]);
  } catch (error) {
    throw new Error(
      "Not logged in to Cloudflare. Run `pnpm exec wrangler login` (or set CLOUDFLARE_API_TOKEN), then deploy again.",
      { cause: error },
    );
  }
  await run("pnpm", ["run", "check:config"], { inherit: true });
  try {
    await run("gitleaks", ["dir", ".", "--redact", "--no-banner"], { inherit: true });
  } catch (error) {
    if (isNotFound(error)) {
      throw new Error(
        "gitleaks is not on PATH. Install gitleaks 8.30.1 (https://github.com/gitleaks/gitleaks), then deploy again.",
        { cause: error },
      );
    }
    throw new Error(
      "gitleaks found possible secrets in the working tree; fix them before deploying.",
      {
        cause: error,
      },
    );
  }
}

/** Creates the Vectorize resources and, when the site key is still a test key, the Turnstile widget. */
async function provisionAll(deps: Deps, origin: string, config: Config) {
  const { env, run, readConfig, writeConfig, log, fetch } = deps;
  await provisionVectorize(deps);
  const key = config.vars?.TURNSTILE_SITE_KEY;
  if (isUnsetSiteKey(typeof key === "string" ? key : "") && missingCredentials(env).length > 0) {
    throw new Error(
      "No Turnstile widget is configured and the public test key must not be deployed. " +
        "Set CLOUDFLARE_API_TOKEN (with Turnstile edit permission) and CLOUDFLARE_ACCOUNT_ID once " +
        "so provisioning can create the widget, then deploy again.",
    );
  }
  await provisionTurnstile({
    env,
    run,
    fetch,
    writeConfig,
    log,
    appUrl: origin,
    configText: readConfig(),
  });
}

/** Refuses DOCCHAT_LOCAL_FAKES as a Worker secret and lists the required secrets that are missing. */
async function checkSecrets({ run }: Deps, config: Config) {
  // A Worker that does not exist yet has no secrets.
  const listed = await wrangler(run, ["secret", "list", "--format", "json"]).then(
    (text) => secretList.parse(JSON.parse(text)),
    () => [],
  );
  const names = listed.map((secret) => secret.name);
  if (names.includes(LOCAL_FAKES)) {
    throw new Error(
      `${LOCAL_FAKES} is set as a Worker secret; remove it with \`pnpm exec wrangler secret delete ${LOCAL_FAKES} -c wrangler.jsonc\`, then deploy again.`,
    );
  }
  // Names only: the values never leave the secret store.
  const missing = (config.secrets?.required ?? []).filter((name) => !names.includes(name));
  if (missing.length > 0) {
    throw new Error(
      [
        "Missing Worker secret(s). Run:",
        ...missing.map((name) => `pnpm exec wrangler secret put ${name} -c wrangler.jsonc`),
      ].join("\n"),
    );
  }
}

/** The origin of a public https URL, or undefined. */
function publicOrigin(value: string | undefined): string | undefined {
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/") {
    return undefined;
  }
  return isPublicHostname(url.hostname) ? url.origin : undefined;
}

function isPublicHostname(hostname: string): boolean {
  const labels = hostname.split(".");
  // One label (such as `intranet` or `localhost`) or a trailing dot is not a public name.
  if (labels.length < 2 || labels.some((label) => label === "")) return false;
  // URL parsing turns every IPv4 form into dotted decimal, whose last label is digits.
  if (hostname.startsWith("[") || /^\d+$/.test(labels.at(-1) ?? "")) return false;
  return !PRIVATE_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

function parseConfig(text: string): Config {
  const parsed = ts.parseConfigFileTextToJson("wrangler.jsonc", text);
  const config = parsed.error ? undefined : configSchema.safeParse(parsed.config);
  if (!config?.success) throw new Error("wrangler.jsonc could not be parsed");
  return config.data;
}

/** Whether the top-level or any environment's vars name LOCAL_FAKES. */
function declaresLocalFakes(config: Config): boolean {
  const scopes = [config.vars, ...Object.values(config.env ?? {}).map((e) => e.vars)];
  return scopes.some((scope) => scope !== undefined && Object.keys(scope).includes(LOCAL_FAKES));
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await deploy({
    env: process.env,
    run,
    fetch,
    sleep: (ms) => sleep(ms),
    readConfig: () => readFileSync("wrangler.jsonc", "utf8"),
    writeConfig: (text) => writeFileSync("wrangler.jsonc", text),
    readPackage: () => readFileSync("package.json", "utf8"),
    log: (message) => console.log(message),
  });
}
