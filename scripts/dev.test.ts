import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dev } from "./dev";
import type { Runner } from "./infra/run";

const EXAMPLE = readFileSync(
  fileURLToPath(new URL("../.dev.vars.example", import.meta.url)),
  "utf8",
);
const CONFIG_NO_DEV = `{
  // no env.dev yet
  "name": "docchat",
  "vars": { "APP_URL": "https://example.test", "TURNSTILE_SITE_KEY": "1x00000000000000000000AA" },
}
`;
const CONFIG_DEV = `{
  "name": "docchat",
  "vars": { "APP_URL": "https://example.test", "TURNSTILE_SITE_KEY": "1x00000000000000000000AA" },
  "env": { "dev": { "vectorize": [{ "index_name": "docchat-chunks-dev" }] } },
}
`;
const TOKEN = "sentinel-api-token";

type Call = { command: string; args: string[]; inherit: boolean };

function fakeRunner() {
  const calls: Call[] = [];
  const run: Runner = async (command, args, options) => {
    calls.push({ command, args, inherit: options?.inherit === true });
    return "";
  };
  return { calls, run };
}

/** Index of the first call whose command line contains every given word, or -1. */
const at = (calls: Call[], ...words: string[]) =>
  calls.findIndex((call) => {
    const line = [call.command, ...call.args].join(" ");
    return words.every((word) => line.includes(word));
  });

const line = (call: Call) => [call.command, ...call.args].join(" ");

/** The call at `index`; throws when there is none, so a missing command fails the test. */
const callAt = (calls: Call[], index: number): Call => {
  const call = calls[index];
  if (!call) throw new Error(`no command at index ${index}`);
  return call;
};

let dir: string;
let logs: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "docchat-dev-test-"));
  logs = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function setup(config: string) {
  writeFileSync(join(dir, "wrangler.jsonc"), config);
  writeFileSync(join(dir, ".dev.vars.example"), EXAMPLE);
}

const deps = (env: Record<string, string | undefined>, run: Runner) => ({
  env,
  run,
  dir,
  log: (message: string) => logs.push(message),
});

describe("dev", () => {
  it("without a token: no provision, migrations then build then a local dev run with fakes", async () => {
    setup(CONFIG_DEV);
    const { calls, run } = fakeRunner();

    await dev([], deps({}, run));

    expect(at(calls, "provision")).toBe(-1);
    const migrate = at(calls, "d1 migrations apply DB --local");
    const build = at(calls, "pnpm", "run build");
    const serve = at(calls, "wrangler dev");
    expect(migrate).toBeGreaterThanOrEqual(0);
    expect(build).toBeGreaterThan(migrate);
    expect(serve).toBeGreaterThan(build);
    expect(line(callAt(calls, serve))).toContain("--local");
    expect(line(callAt(calls, serve))).toContain("DOCCHAT_LOCAL_FAKES:1");
    expect(line(callAt(calls, serve))).toContain("--env dev");
    expect(line(callAt(calls, migrate))).toContain("--env dev");
    expect(callAt(calls, serve).inherit).toBe(true);
    expect(callAt(calls, migrate).inherit).toBe(false);
    expect(logs.join("\n")).toContain("running locally");
  });

  it("with a token and env.dev: provisions first and runs dev against the dev env, not locally", async () => {
    setup(CONFIG_DEV);
    const { calls, run } = fakeRunner();

    await dev([], deps({ CLOUDFLARE_API_TOKEN: TOKEN }, run));

    const provision = at(calls, "pnpm", "run provision");
    expect(provision).toBe(0);
    expect(callAt(calls, provision).inherit).toBe(true);
    const serve = at(calls, "wrangler dev");
    expect(serve).toBeGreaterThan(provision);
    expect(line(callAt(calls, serve))).toContain("--env dev");
    expect(line(callAt(calls, serve))).not.toContain("--local");
    expect(line(callAt(calls, serve))).not.toContain("DOCCHAT_LOCAL_FAKES");
  });

  it("with a token but no env.dev: rejects and runs no command", async () => {
    setup(CONFIG_NO_DEV);
    const { calls, run } = fakeRunner();

    await expect(dev([], deps({ CLOUDFLARE_API_TOKEN: TOKEN }, run))).rejects.toThrow(
      /docchat-chunks-dev/,
    );
    expect(calls).toEqual([]);
  });

  it("creates .dev.vars from the example with a 64-hex BETTER_AUTH_SECRET and never logs it", async () => {
    setup(CONFIG_DEV);
    const { run } = fakeRunner();

    await dev([], deps({}, run));

    const path = join(dir, ".dev.vars");
    const text = readFileSync(path, "utf8");
    const secret = /^BETTER_AUTH_SECRET=([0-9a-f]+)$/m.exec(text)?.[1];
    expect(secret).toHaveLength(64);
    expect(text).toContain("TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA");
    expect(text).not.toContain("DOCCHAT_LOCAL_FAKES");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(logs.join("\n")).not.toContain(secret);
  });

  it("leaves an existing .dev.vars byte-identical", async () => {
    setup(CONFIG_DEV);
    const existing = "BETTER_AUTH_SECRET=keep-me\nOTHER=1\n";
    writeFileSync(join(dir, ".dev.vars"), existing);
    const { run } = fakeRunner();

    await dev([], deps({}, run));

    expect(readFileSync(join(dir, ".dev.vars"), "utf8")).toBe(existing);
  });

  it("passes --port and --persist-to to migrations and dev, and APP_URL follows the port", async () => {
    setup(CONFIG_DEV);
    const { calls, run } = fakeRunner();

    await dev(["--", "--port", "8801", "--persist-to", ".wrangler/state-x"], deps({}, run));

    const migrate = callAt(calls, at(calls, "d1 migrations apply"));
    expect(line(migrate)).toContain("--persist-to .wrangler/state-x");
    const serve = callAt(calls, at(calls, "wrangler dev"));
    expect(line(serve)).toContain("--port 8801");
    expect(line(serve)).toContain("--persist-to .wrangler/state-x");
    expect(line(serve)).toContain("--var APP_URL:http://localhost:8801");
  });

  it("uses port 8787 and .wrangler/state by default", async () => {
    setup(CONFIG_DEV);
    const { calls, run } = fakeRunner();

    await dev([], deps({}, run));

    const serve = callAt(calls, at(calls, "wrangler dev"));
    expect(line(serve)).toContain("--port 8787");
    expect(line(serve)).toContain("--persist-to .wrangler/state");
    expect(line(serve)).toContain("--var APP_URL:http://localhost:8787");
  });

  it.each(["80a", "0", "65536"])("rejects --port %s and runs nothing", async (port) => {
    setup(CONFIG_DEV);
    const { calls, run } = fakeRunner();

    await expect(dev(["--port", port], deps({}, run))).rejects.toThrow(/port/);
    expect(calls).toEqual([]);
  });
});

describe("committed wrangler.jsonc env.dev", () => {
  // Environments do not inherit these, so env.dev must repeat each one (SRS 5.9.2).
  const INHERITED = [
    "d1_databases",
    "r2_buckets",
    "ai",
    "workflows",
    "ratelimits",
    "vars",
    "secrets",
  ];

  // `pnpm provision` and a deploy write real values into the top level only; env.dev stays local.
  const WRITTEN_BACK = ["APP_URL", "TURNSTILE_SITE_KEY", "database_id", "preview_database_id"];
  const comparable = (value: unknown) =>
    JSON.stringify(value, (key, v: unknown) => (WRITTEN_BACK.includes(key) ? undefined : v));

  it("repeats every inheritable binding and var, and uses the dev Vectorize index", () => {
    const text = readFileSync(fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)), "utf8");
    const parsed = ts.parseConfigFileTextToJson("wrangler.jsonc", text);
    if (parsed.error) throw new Error("wrangler.jsonc could not be parsed");
    const top = parsed.config as Record<string, unknown>;
    const dev = (top.env as { dev?: Record<string, unknown> } | undefined)?.dev;
    if (!dev) throw new Error("wrangler.jsonc has no env.dev");

    for (const key of INHERITED) expect(comparable(dev[key]), key).toBe(comparable(top[key]));
    expect(dev.vars).toMatchObject({
      APP_URL: "http://localhost:8787",
      TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
    });
    expect(dev.vectorize).toEqual([
      { binding: "VECTORS", index_name: "docchat-chunks-dev", remote: true },
    ]);
  });
});
