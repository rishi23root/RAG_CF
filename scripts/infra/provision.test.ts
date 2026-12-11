import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deploy, snapshotFiles } from "../deploy";
import { provision } from "../provision";
import { missingCredentials } from "./credentials";
import { run as realRun, type Runner } from "./run";

const TOKEN = "sentinel-api-token";
const SECRET = "sentinel-turnstile-secret";
const ENV = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: "acct" };
const TEST_KEY = "1x00000000000000000000AA";
const API = "https://api.cloudflare.com/client/v4/accounts/acct/challenges/widgets";
const INDEXES = ["docchat-chunks", "docchat-chunks-dev"];
const PROPERTIES = ["version_id", "document_id", "kind"];

const configText = (siteKey = TEST_KEY, appUrl = "https://docchat.example.com") => `{
  // keep this comment
  "name": "docchat",
  "vars": {
    "APP_URL": "${appUrl}", // trailing comment
    "TURNSTILE_SITE_KEY": "${siteKey}" // public Turnstile key
  },
  "secrets": { "required": ["BETTER_AUTH_SECRET", "TURNSTILE_SECRET_KEY"] },
}
`;

type Index = { dimensions: number; metric: string };
type Metadata = { propertyName: string; indexType: string };

function fakeCloudflare({ hiddenReads = 0, failSecretPut = false } = {}) {
  const indexes = new Map<string, Index>();
  const metadata = new Map<string, Metadata[]>();
  const hidden = new Map<string, number>();
  const calls: string[] = [];
  const inputs: string[] = [];

  const runner: Runner = async (command, args, options) => {
    calls.push([command, ...args].join(" "));
    if (options?.input !== undefined) inputs.push(options.input);
    const [, , group, action, name = ""] = args;
    if (group === "secret") {
      if (failSecretPut) throw new Error("secret put failed");
      return "";
    }
    if (action === "list") {
      return JSON.stringify([...indexes].map(([index, config]) => ({ name: index, config })));
    }
    if (action === "create") indexes.set(name, { dimensions: 1024, metric: "cosine" });
    if (action === "list-metadata-index") {
      const left = hidden.get(name) ?? 0;
      if (left > 0) {
        hidden.set(name, left - 1);
        return "[]";
      }
      return JSON.stringify(metadata.get(name) ?? []);
    }
    if (action === "create-metadata-index") {
      const propertyName = args[5]?.replace("--property-name=", "") ?? "";
      metadata.set(name, [...(metadata.get(name) ?? []), { propertyName, indexType: "String" }]);
      hidden.set(name, hiddenReads);
    }
    return "";
  };

  const seed = () => {
    for (const index of INDEXES) {
      indexes.set(index, { dimensions: 1024, metric: "cosine" });
      metadata.set(
        index,
        PROPERTIES.map((propertyName) => ({ propertyName, indexType: "String" })),
      );
    }
  };
  return { runner, calls, inputs, indexes, metadata, seed };
}

type Widget = { sitekey: string; name: string; domains: string[] };

function fakeTurnstile(widgets: Widget[] = [], failure?: Response) {
  const requests: { method: string; url: string; body?: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    requests.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (failure) return failure.clone();
    const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
    if (method === "POST") return ok({ sitekey: "0xNEW", secret: SECRET });
    const page = new URL(url).searchParams.get("page");
    if (page) return ok(widgets.slice((Number(page) - 1) * 50, Number(page) * 50));
    return ok({ sitekey: url.split("/").pop(), secret: SECRET });
  };
  return { fetch, requests };
}

async function runProvision({
  env = ENV as Record<string, string | undefined>,
  cloudflare = fakeCloudflare(),
  turnstile = fakeTurnstile(),
  config = configText(),
} = {}) {
  const logs: string[] = [];
  const writes: string[] = [];
  const sleeps: number[] = [];
  const code = await provision({
    env,
    run: cloudflare.runner,
    fetch: turnstile.fetch,
    sleep: async (ms) => void sleeps.push(ms),
    readConfig: () => config,
    writeConfig: (text) => void writes.push(text),
    log: (message) => void logs.push(message),
  });
  const output = logs.join("\n");
  const visible = [output, ...cloudflare.calls].join("\n");
  expect(visible).not.toContain(TOKEN);
  expect(visible).not.toContain(SECRET);
  expect(cloudflare.calls.join("\n")).not.toContain("delete");
  const rows = Object.fromEntries(
    output.split("\n").flatMap((line) => {
      const match = /^(.+?)\s+(exists|created)$/.exec(line);
      return match ? [[match[1], match[2]]] : [];
    }),
  );
  return { code, output, rows, writes, sleeps };
}

const w = (command: string) => `pnpm exec wrangler ${command} -c wrangler.jsonc`;
const list = w("vectorize list --json");
const listMetadata = (index: string) => w(`vectorize list-metadata-index ${index} --json`);
const createIndex = (index: string) =>
  w(`vectorize create ${index} --dimensions=1024 --metric=cosine --update-config=false`);
const createMetadata = (index: string, property: string) =>
  w(`vectorize create-metadata-index ${index} --property-name=${property} --type=string`);

describe("provision: vectorize", () => {
  it("creates both indexes and their metadata indexes when all are missing", async () => {
    const cloudflare = fakeCloudflare();
    const result = await runProvision({ cloudflare, config: configText("0xREAL") });

    expect(result.code).toBe(0);
    expect(cloudflare.calls).toEqual([
      list,
      ...INDEXES.flatMap((index) => [
        createIndex(index),
        listMetadata(index),
        ...PROPERTIES.map((property) => createMetadata(index, property)),
        listMetadata(index),
      ]),
    ]);
    expect(Object.values(result.rows).filter((status) => status === "created")).toHaveLength(8);
  });

  it("only reads when all are present, including on a second run", async () => {
    const seeded = fakeCloudflare();
    seeded.seed();
    const rerun = fakeCloudflare();
    await runProvision({ cloudflare: rerun, config: configText("0xREAL") });
    rerun.calls.length = 0;

    for (const cloudflare of [seeded, rerun]) {
      const result = await runProvision({ cloudflare, config: configText("0xREAL") });
      expect(result.code).toBe(0);
      expect(cloudflare.calls).toEqual([list, ...INDEXES.map(listMetadata)]);
      // 2 indexes, 6 metadata indexes, 1 widget
      expect(Object.values(result.rows)).toEqual(Array(9).fill("exists"));
    }
  });

  it("waits for new metadata indexes to become visible", async () => {
    const result = await runProvision({
      cloudflare: fakeCloudflare({ hiddenReads: 2 }),
      config: configText("0xREAL"),
    });
    expect(result.code).toBe(0);
    expect(result.sleeps).toEqual([2000, 2000, 2000, 2000]);
  });

  it("fails when new metadata indexes never become visible", async () => {
    const result = await runProvision({ cloudflare: fakeCloudflare({ hiddenReads: 1000 }) });
    expect(result.code).toBe(1);
    expect(result.sleeps).toHaveLength(29);
    expect(result.output).toContain("docchat-chunks");
  });

  it.each([
    [{ dimensions: 768, metric: "cosine" }, "dimensions"],
    [{ dimensions: 1024, metric: "euclidean" }, "metric"],
  ])("refuses an index with the wrong shape (%o)", async (config, field) => {
    const cloudflare = fakeCloudflare();
    cloudflare.indexes.set("docchat-chunks", config);
    const result = await runProvision({ cloudflare });
    expect(result.code).toBe(1);
    expect(result.output).toContain("docchat-chunks");
    expect(result.output).toContain(field);
    expect(cloudflare.calls).toEqual([list]);
  });

  it("refuses a metadata index of the wrong type", async () => {
    const cloudflare = fakeCloudflare();
    cloudflare.seed();
    cloudflare.metadata.set("docchat-chunks", [{ propertyName: "kind", indexType: "Number" }]);
    const result = await runProvision({ cloudflare });
    expect(result.code).toBe(1);
    expect(result.output).toContain("kind");
    expect(cloudflare.calls).toEqual([list, listMetadata("docchat-chunks")]);
  });
});

describe("provision: credentials", () => {
  it("treats an empty value as missing", () => {
    expect(missingCredentials({ CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "a" })).toEqual([
      "CLOUDFLARE_API_TOKEN",
    ]);
  });

  it("does nothing and succeeds without a token", async () => {
    const cloudflare = fakeCloudflare();
    const turnstile = fakeTurnstile();
    const result = await runProvision({ env: {}, cloudflare, turnstile });
    expect(result.code).toBe(0);
    expect(result.output).toContain("CLOUDFLARE_API_TOKEN");
    expect(result.output).toContain("Nothing was provisioned");
    expect(result.output).toContain("Turnstile test keys");
    expect(cloudflare.calls).toEqual([]);
    expect(turnstile.requests).toEqual([]);
  });

  it("fails with a token but no account id", async () => {
    const cloudflare = fakeCloudflare();
    const turnstile = fakeTurnstile();
    const env = { CLOUDFLARE_API_TOKEN: TOKEN };
    const result = await runProvision({ env, cloudflare, turnstile });
    expect(result.code).toBe(1);
    expect(result.output).toContain("CLOUDFLARE_ACCOUNT_ID");
    expect(cloudflare.calls).toEqual([]);
    expect(turnstile.requests).toEqual([]);
  });
});

describe("provision: turnstile", () => {
  const seeded = (options?: Parameters<typeof fakeCloudflare>[0]) => {
    const cloudflare = fakeCloudflare(options);
    cloudflare.seed();
    return cloudflare;
  };

  it("creates the widget, stores the secret on stdin and writes only the site key", async () => {
    const cloudflare = seeded();
    const turnstile = fakeTurnstile();
    const result = await runProvision({ cloudflare, turnstile });

    expect(result.code).toBe(0);
    expect(turnstile.requests).toEqual([
      { method: "GET", url: `${API}?page=1&per_page=50` },
      {
        method: "POST",
        url: API,
        body: { name: "docchat", domains: ["docchat.example.com"], mode: "managed" },
      },
    ]);
    expect(cloudflare.calls.at(-1)).toBe(w("secret put TURNSTILE_SECRET_KEY"));
    expect(cloudflare.inputs).toEqual([SECRET]);
    expect(result.writes).toEqual([configText("0xNEW")]);
    expect(result.rows["turnstile widget"]).toBe("created");
  });

  it.each(["", "<public site key>", "2x00000000000000000000AB", "3x00000000000000000000FF"])(
    "treats the site key %j as unset",
    async (siteKey) => {
      const result = await runProvision({ cloudflare: seeded(), config: configText(siteKey) });
      expect(result.writes).toEqual([configText("0xNEW")]);
    },
  );

  it("reuses a widget found on a later page, without creating one", async () => {
    const other = { sitekey: "0xOTHER", name: "other", domains: ["docchat.example.com"] };
    const turnstile = fakeTurnstile([
      ...Array<Widget>(50).fill(other),
      { sitekey: "0xFOUND", name: "docchat", domains: ["docchat.example.com"] },
    ]);
    const result = await runProvision({ cloudflare: seeded(), turnstile });

    expect(turnstile.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `GET ${API}?page=1&per_page=50`,
      `GET ${API}?page=2&per_page=50`,
      `GET ${API}/0xFOUND`,
    ]);
    expect(result.writes).toEqual([configText("0xFOUND")]);
    expect(result.rows["turnstile widget"]).toBe("exists");
  });

  it("uses the custom domain route before APP_URL", async () => {
    const config = configText().replace(
      '"name"',
      '"routes": [{ "pattern": "chat.example.org", "custom_domain": true }],\n  "name"',
    );
    const turnstile = fakeTurnstile();
    await runProvision({ cloudflare: seeded(), turnstile, config });
    expect(turnstile.requests.at(-1)?.body).toMatchObject({ domains: ["chat.example.org"] });
  });

  it("leaves a real site key alone", async () => {
    const turnstile = fakeTurnstile();
    const result = await runProvision({
      cloudflare: seeded(),
      turnstile,
      config: configText("0xREAL"),
    });
    expect(result.rows["turnstile widget"]).toBe("exists");
    expect(turnstile.requests).toEqual([]);
    expect(result.writes).toEqual([]);
  });

  it.each(["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787", ""])(
    "skips the widget without a public hostname (%j)",
    async (appUrl) => {
      const turnstile = fakeTurnstile();
      const result = await runProvision({
        cloudflare: seeded(),
        turnstile,
        config: configText(TEST_KEY, appUrl),
      });
      expect(result.code).toBe(0);
      expect(result.output).toContain("APP_URL");
      expect(result.output).toContain("test keys");
      expect(result.rows["turnstile widget"]).toBeUndefined();
      expect(turnstile.requests).toEqual([]);
    },
  );

  it("does not write the site key when storing the secret fails", async () => {
    const result = await runProvision({ cloudflare: seeded({ failSecretPut: true }) });
    expect(result.code).toBe(1);
    expect(result.writes).toEqual([]);
  });

  it("still lists the vectorize resources when the widget step fails", async () => {
    const result = await runProvision({ cloudflare: seeded({ failSecretPut: true }) });
    expect(result.code).toBe(1);
    expect(result.output).toContain("secret put failed");
    expect(Object.values(result.rows)).toEqual(Array(8).fill("exists"));
  });

  it("reports API errors by status, code and message only", async () => {
    const failure = Response.json(
      { success: false, errors: [{ code: 10000, message: "Authentication error" }], echo: SECRET },
      { status: 403 },
    );
    const result = await runProvision({
      cloudflare: seeded(),
      turnstile: fakeTurnstile([], failure),
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("403");
    expect(result.output).toContain("10000 Authentication error");
  });

  it("does not echo a response that is not JSON", async () => {
    const result = await runProvision({
      cloudflare: seeded(),
      turnstile: fakeTurnstile([], new Response(SECRET, { status: 502 })),
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("502");
  });
});

describe("runner", () => {
  it("keeps stdin input out of the error of a failed command", async () => {
    const script =
      "process.stdin.pipe(process.stderr); process.stdin.on('end', () => process.exit(3))";
    const error = await realRun("node", ["-e", script], { input: SECRET }).then(
      () => "no error",
      (reason: Error) => reason.message,
    );
    expect(error).toContain("exit 3");
    expect(error).not.toContain(SECRET);
  });

  it("keeps credential values out of the error of a failed command", async () => {
    const script =
      "process.stderr.write('GET /accounts/sentinel-account-id: denied'); process.exit(1)";
    process.env.CLOUDFLARE_ACCOUNT_ID = "sentinel-account-id";
    try {
      const error = await realRun("node", ["-e", script]).then(
        () => "no error",
        (reason: Error) => reason.message.split("\n").slice(1).join("\n"),
      );
      expect(error).toBe("GET /accounts/[redacted]: denied");
    } finally {
      delete process.env.CLOUDFLARE_ACCOUNT_ID;
    }
  });

  it("returns stdout", async () => {
    await expect(realRun("node", ["-e", "process.stdout.write('out')"])).resolves.toBe("out");
  });
});

describe("deploy", () => {
  const ORIGIN = "https://docchat.example.com";
  const SEED_PASSWORD = "sentinel-demo-password";
  const DEMO = { DEMO_SEED_EMAIL: "seed@example.com", DEMO_SEED_PASSWORD: SEED_PASSWORD };
  const DEPLOY_ENV = { ...ENV, ...DEMO, APP_URL: ORIGIN };
  const REQUIRED = ["BETTER_AUTH_SECRET", "TURNSTILE_SECRET_KEY"];
  const DEPLOY_VAR = w(`deploy --var APP_URL:${ORIGIN}`);
  const MIGRATE = w("d1 migrations apply DB --remote");
  const BUILD = "pnpm run build";
  const LS_FILES = "git ls-files -z --cached --others --exclude-standard";
  const LISTED = ["apps/web/src/index.ts", "README.md", "deleted-but-tracked.txt"];
  const SCAN_DIR = "/tmp/docchat-fake-scan";
  const GITLEAKS = `gitleaks dir ${SCAN_DIR} --redact --no-banner`;
  const SEED = `pnpm exec tsx scripts/seed-demo.ts --url ${ORIGIN}`;
  const SMOKE = `pnpm exec tsx scripts/smoke.ts --url ${ORIGIN}`;
  const PACKAGE = JSON.stringify({ packageManager: "pnpm@12.21.0" });
  const PREFLIGHT = [
    "pnpm --version",
    w("whoami --json"),
    "pnpm run check:config",
    LS_FILES,
    GITLEAKS,
  ];
  const VECTORIZE_READS = [list, ...INDEXES.map(listMetadata)];
  const APP_URL_MESSAGE = "Set APP_URL to the public https URL of the deployment";
  const FAKES_MESSAGE = "DOCCHAT_LOCAL_FAKES must not be set in wrangler.jsonc";

  type DeployOptions = {
    databases?: string[];
    secrets?: string[] | "fail";
    loggedIn?: boolean;
    gitleaks?: Error;
    nodeVersion?: string;
    pnpmVersion?: string;
    fail?: string;
    env?: Record<string, string | undefined>;
    config?: string;
    turnstile?: ReturnType<typeof fakeTurnstile>;
  };

  async function runDeploy({
    databases = ["docchat"],
    secrets = REQUIRED,
    loggedIn = true,
    gitleaks,
    nodeVersion = "22.11.0",
    pnpmVersion = "12.21.0",
    fail,
    env = DEPLOY_ENV,
    config = configText("0xREAL"),
    turnstile = fakeTurnstile(),
  }: DeployOptions = {}) {
    const cloudflare = fakeCloudflare();
    cloudflare.seed();
    const calls: string[] = [];
    const logs: string[] = [];
    const writes: string[] = [];
    const snapshots: { files: string[]; dir: string; removed: boolean }[] = [];
    const runner: Runner = async (command, args, options) => {
      const line = [command, ...args].join(" ");
      calls.push(line);
      if (fail && line.includes(fail)) throw new Error(`Command failed: ${line}`);
      if (command === "git") return LISTED.map((file) => `${file}\0`).join("");
      if (line.includes(" vectorize ")) return cloudflare.runner(command, args, options);
      if (command === "gitleaks") {
        if (gitleaks) throw gitleaks;
        return "";
      }
      if (line === "pnpm --version") return `${pnpmVersion}\n`;
      if (line.includes(" whoami ")) {
        if (!loggedIn) throw new Error("Command failed: not logged in");
        return "{}";
      }
      if (line.includes(" d1 list ")) {
        return JSON.stringify(databases.map((name) => ({ name })));
      }
      if (line.includes(" secret list ")) {
        if (secrets === "fail") {
          throw new Error(
            "Command failed (exit 10): pnpm exec wrangler secret list\nAuthentication error",
          );
        }
        return JSON.stringify(secrets.map((name) => ({ name })));
      }
      return "";
    };
    const code = await deploy({
      env,
      run: runner,
      fetch: turnstile.fetch,
      sleep: async () => undefined,
      readConfig: () => config,
      writeConfig: (text) => void writes.push(text),
      readPackage: () => PACKAGE,
      snapshot: async (files) => {
        const record = { files, dir: SCAN_DIR, removed: false };
        snapshots.push(record);
        return {
          dir: SCAN_DIR,
          remove: async () => {
            record.removed = true;
          },
        };
      },
      log: (message) => void logs.push(message),
      versions: { node: nodeVersion },
    });
    const output = logs.join("\n");
    const everything = [output, ...calls].join("\n");
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(SEED_PASSWORD);
    return { code, calls, output, writes, turnstile, snapshots };
  }

  it("migrates before deploying when the database exists, then seeds and smoke-tests", async () => {
    const result = await runDeploy({ databases: ["docchat"] });
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([
      ...PREFLIGHT,
      ...VECTORIZE_READS,
      BUILD,
      w("d1 list --json"),
      w("secret list --format json"),
      MIGRATE,
      DEPLOY_VAR,
      SEED,
      SMOKE,
    ]);
    expect(result.output).toBe(`Deployed ${ORIGIN}`);
    // Only the git-visible files are scanned, from a copy that is removed afterwards.
    expect(result.snapshots).toEqual([{ files: LISTED, dir: SCAN_DIR, removed: true }]);
  });

  it("deploys first when the database does not exist yet", async () => {
    const result = await runDeploy({ databases: ["unrelated"] });
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([
      ...PREFLIGHT,
      ...VECTORIZE_READS,
      BUILD,
      w("d1 list --json"),
      w("secret list --format json"),
      DEPLOY_VAR,
      MIGRATE,
      SEED,
      SMOKE,
    ]);
  });

  it("refuses to deploy without APP_URL", async () => {
    const result = await runDeploy({ env: { ...DEPLOY_ENV, APP_URL: undefined } });
    expect(result.code).toBe(1);
    expect(result.output).toContain(APP_URL_MESSAGE);
    expect(result.calls).toEqual([]);
  });

  it.each([
    "",
    "not a url",
    "http://docchat.example.com",
    "https://localhost",
    "https://localhost.",
    "https://localhost:8787",
    "https://app.localhost",
    "https://docchat.example.com.",
    "https://192.168.1.1",
    "https://10.0.0.5",
    "https://127.0.0.1",
    "https://127.0.0.2",
    "https://0.0.0.0",
    "https://[::1]",
    "https://8.8.8.8",
    "https://app.local",
    "https://db.internal",
    "https://printer.home.arpa",
    "https://intranet",
    "https://router.lan",
    "https://nas.home",
    "https://app.corp",
    "https://x.test",
    "https://x.example",
    "https://a.intranet",
    "https://a.private",
    "https://printer.localdomain",
    "https://a.invalid",
    "https://a.in-addr.arpa",
    "https://user@docchat.example.com",
    "https://docchat.example.com/chat",
  ])("refuses a non-public APP_URL (%j) before running anything", async (appUrl) => {
    const result = await runDeploy({ env: { ...DEPLOY_ENV, APP_URL: appUrl } });
    expect(result.code).toBe(1);
    expect(result.output).toContain(APP_URL_MESSAGE);
    expect(result.calls).toEqual([]);
  });

  it("accepts a public name whose last label is not a private suffix", async () => {
    const result = await runDeploy({ env: { ...DEPLOY_ENV, APP_URL: ORIGIN } });
    expect(result.code).toBe(0);
  });

  it("deploys with the origin of an APP_URL with a trailing slash", async () => {
    const result = await runDeploy({ env: { ...DEPLOY_ENV, APP_URL: `${ORIGIN}/` } });
    expect(result.code).toBe(0);
    expect(result.calls).toContain(DEPLOY_VAR);
  });

  it("refuses to deploy without the demo seed password, naming only the variable", async () => {
    const result = await runDeploy({ env: { ...DEPLOY_ENV, DEMO_SEED_PASSWORD: undefined } });
    expect(result.code).toBe(1);
    expect(result.output).toBe("Missing environment variable(s): DEMO_SEED_PASSWORD");
    expect(result.calls).toEqual([]);
  });

  it("refuses DOCCHAT_LOCAL_FAKES in the top-level vars", async () => {
    const config = configText("0xREAL").replace(
      '"vars": {',
      '"vars": {\n    "DOCCHAT_LOCAL_FAKES": "1",',
    );
    const result = await runDeploy({ config });
    expect(result.code).toBe(1);
    expect(result.output).toContain(FAKES_MESSAGE);
    expect(result.calls).toEqual([]);
  });

  it("refuses DOCCHAT_LOCAL_FAKES in an environment's vars, whatever its value", async () => {
    const config = configText("0xREAL").replace(
      '"name"',
      '"env": { "dev": { "vars": { "DOCCHAT_LOCAL_FAKES": "0" } } },\n  "name"',
    );
    const result = await runDeploy({ config });
    expect(result.code).toBe(1);
    expect(result.output).toContain(FAKES_MESSAGE);
    expect(result.calls).toEqual([]);
  });

  it("refuses DOCCHAT_LOCAL_FAKES set as a Worker secret, and deploys nothing", async () => {
    const result = await runDeploy({ secrets: [...REQUIRED, "DOCCHAT_LOCAL_FAKES"] });
    expect(result.code).toBe(1);
    expect(result.output).toContain(
      "DOCCHAT_LOCAL_FAKES is set as a Worker secret; remove it with `pnpm exec wrangler secret delete DOCCHAT_LOCAL_FAKES -c wrangler.jsonc`",
    );
    expect(result.calls).not.toContain(DEPLOY_VAR);
    expect(result.calls).not.toContain(MIGRATE);
  });

  it("refuses a wrangler.jsonc that does not parse", async () => {
    const result = await runDeploy({ config: '{ "name" "docchat" }' });
    expect(result.code).toBe(1);
    expect(result.output).toContain("wrangler.jsonc could not be parsed");
    expect(result.calls).toEqual([]);
  });

  it("refuses Node older than 22", async () => {
    const result = await runDeploy({ nodeVersion: "20.18.0" });
    expect(result.code).toBe(1);
    expect(result.output).toBe("Node 22 or newer is required (found 20.18.0)");
    expect(result.calls).toEqual([]);
  });

  it("refuses a pnpm major other than the one in packageManager", async () => {
    const result = await runDeploy({ pnpmVersion: "11.0.0" });
    expect(result.code).toBe(1);
    expect(result.output).toBe("pnpm 12 is required (found 11.0.0)");
    expect(result.calls).toEqual(["pnpm --version"]);
  });

  it("asks for a login when whoami fails, and deploys nothing", async () => {
    const result = await runDeploy({ loggedIn: false });
    expect(result.code).toBe(1);
    expect(result.output).toContain("Not logged in to Cloudflare. Run `pnpm exec wrangler login`");
    expect(result.calls).toEqual(["pnpm --version", w("whoami --json")]);
  });

  it("says gitleaks must be installed when it is not on PATH", async () => {
    const missing = Object.assign(new Error("spawn gitleaks ENOENT"), { code: "ENOENT" });
    const result = await runDeploy({ gitleaks: missing });
    expect(result.code).toBe(1);
    expect(result.output).toBe(
      "gitleaks is not on PATH. Install gitleaks 8.30.1 (https://github.com/gitleaks/gitleaks), then deploy again.",
    );
    expect(result.calls.at(-1)).toBe(GITLEAKS);
    expect(result.snapshots.map((snapshot) => snapshot.removed)).toEqual([true]);
  });

  it("stops when gitleaks finds secrets", async () => {
    const result = await runDeploy({ gitleaks: new Error("Command failed (exit 1)") });
    expect(result.code).toBe(1);
    expect(result.output).toBe(
      "gitleaks found possible secrets in the working tree; fix them before deploying.",
    );
    expect(result.calls.at(-1)).toBe(GITLEAKS);
    expect(result.snapshots.map((snapshot) => snapshot.removed)).toEqual([true]);
    expect(result.calls).not.toContain(DEPLOY_VAR);
  });

  it("copies only the listed files that exist, into a directory that is then removed", async () => {
    const snapshot = await snapshotFiles(["package.json", "no-such-file-here.txt"]);
    try {
      expect(existsSync(join(snapshot.dir, "package.json"))).toBe(true);
      expect(existsSync(join(snapshot.dir, "no-such-file-here.txt"))).toBe(false);
    } finally {
      await snapshot.remove();
    }
    expect(existsSync(snapshot.dir)).toBe(false);
  });

  it("prints the exact put command for a missing secret and deploys nothing", async () => {
    const result = await runDeploy({ secrets: ["BETTER_AUTH_SECRET"] });
    expect(result.code).toBe(1);
    expect(result.output.split("\n")).toContain(
      "pnpm exec wrangler secret put TURNSTILE_SECRET_KEY -c wrangler.jsonc",
    );
    expect(result.output.split("\n")).not.toContain(
      "pnpm exec wrangler secret put BETTER_AUTH_SECRET -c wrangler.jsonc",
    );
    expect(result.calls).not.toContain(DEPLOY_VAR);
    expect(result.calls).not.toContain(MIGRATE);
  });

  it("stops when the secret list fails, rather than treating it as an empty Worker", async () => {
    const result = await runDeploy({ secrets: "fail" });
    expect(result.code).toBe(1);
    expect(result.output).toBe(
      "Could not list the Worker's secrets (Command failed (exit 10): pnpm exec wrangler secret list). " +
        "Store BETTER_AUTH_SECRET first with `pnpm exec wrangler secret put BETTER_AUTH_SECRET -c wrangler.jsonc` " +
        "(this also creates the Worker), then deploy again.",
    );
    expect(result.calls).not.toContain(DEPLOY_VAR);
    expect(result.calls).not.toContain(MIGRATE);
  });

  it("refuses to provision the test key without a Cloudflare token, and builds nothing", async () => {
    const result = await runDeploy({
      env: { APP_URL: ORIGIN, ...DEMO },
      config: configText(),
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("the public test key must not be deployed");
    expect(result.calls).not.toContain(BUILD);
    expect(result.turnstile.requests).toEqual([]);
  });

  it("creates the Turnstile widget for the APP_URL hostname when a token is set", async () => {
    const result = await runDeploy({ config: configText() });
    expect(result.code).toBe(0);
    expect(result.turnstile.requests.at(-1)).toMatchObject({
      method: "POST",
      body: { domains: ["docchat.example.com"] },
    });
    expect(result.writes).toEqual([configText("0xNEW")]);
  });

  it("stops at a failing smoke test", async () => {
    const result = await runDeploy({ fail: "smoke.ts" });
    expect(result.code).toBe(1);
    expect(result.output).toContain("Command failed");
    expect(result.calls.at(-1)).toBe(SMOKE);
    expect(result.output).not.toContain(`Deployed ${ORIGIN}`);
  });
});
