import { describe, expect, it } from "vitest";
import { deploy } from "../deploy";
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
  const DEPLOY_ENV = { ...ENV, APP_URL: "https://docchat.example.com" };
  const DEPLOY_VAR = w("deploy --var APP_URL:https://docchat.example.com");
  const APP_URL_MESSAGE = "Set APP_URL to the public https URL of the deployment";
  const FAKES_MESSAGE = "DOCCHAT_LOCAL_FAKES must not be set in wrangler.jsonc";

  async function runDeploy(
    databases: string[],
    env: Record<string, string | undefined> = DEPLOY_ENV,
    config = configText(),
  ) {
    const calls: string[] = [];
    const logs: string[] = [];
    const runner: Runner = async (command, args) => {
      calls.push([command, ...args].join(" "));
      return args.includes("list") ? JSON.stringify(databases.map((name) => ({ name }))) : "";
    };
    const code = await deploy({
      env,
      run: runner,
      readConfig: () => config,
      log: (message) => void logs.push(message),
    });
    expect([...calls, ...logs].join("\n")).not.toContain(TOKEN);
    return { code, calls, output: logs.join("\n") };
  }

  it("migrates before deploying when the database exists", async () => {
    const result = await runDeploy(["docchat"]);
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([
      "pnpm build",
      w("d1 list --json"),
      w("d1 migrations apply DB --remote"),
      DEPLOY_VAR,
    ]);
  });

  it("deploys first when the database does not exist yet", async () => {
    const result = await runDeploy(["unrelated"]);
    expect(result.calls).toEqual([
      "pnpm build",
      w("d1 list --json"),
      DEPLOY_VAR,
      w("d1 migrations apply DB --remote"),
    ]);
  });

  it("does nothing without credentials", async () => {
    const result = await runDeploy([], {});
    expect(result.code).toBe(1);
    expect(result.output).toContain("CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID");
    expect(result.calls).toEqual([]);
  });

  it("refuses to deploy without APP_URL", async () => {
    const result = await runDeploy(["docchat"], ENV);
    expect(result.code).toBe(1);
    expect(result.output).toContain(APP_URL_MESSAGE);
    expect(result.calls).toEqual([]);
  });

  it.each([
    "",
    "not a url",
    "http://docchat.example.com",
    "https://localhost:8787",
    "https://app.localhost",
    "https://127.0.0.1",
    "https://127.0.0.2",
    "https://0.0.0.0",
    "https://[::1]",
  ])("refuses a non-public APP_URL (%j) before running anything", async (appUrl) => {
    const result = await runDeploy(["docchat"], { ...DEPLOY_ENV, APP_URL: appUrl });
    expect(result.code).toBe(1);
    expect(result.output).toContain(APP_URL_MESSAGE);
    expect(result.calls).toEqual([]);
  });

  it("deploys with the normalised origin of an APP_URL with a trailing slash", async () => {
    const result = await runDeploy(["docchat"], {
      ...DEPLOY_ENV,
      APP_URL: "https://docchat.example.com/",
    });
    expect(result.code).toBe(0);
    expect(result.calls).toContain(DEPLOY_VAR);
  });

  it("refuses DOCCHAT_LOCAL_FAKES in the top-level vars", async () => {
    const config = configText().replace(
      '"vars": {',
      '"vars": {\n    "DOCCHAT_LOCAL_FAKES": "1",',
    );
    const result = await runDeploy(["docchat"], DEPLOY_ENV, config);
    expect(result.code).toBe(1);
    expect(result.output).toContain(FAKES_MESSAGE);
    expect(result.calls).toEqual([]);
  });

  it("refuses DOCCHAT_LOCAL_FAKES in an environment's vars, whatever its value", async () => {
    const config = configText().replace(
      '"name"',
      '"env": { "dev": { "vars": { "DOCCHAT_LOCAL_FAKES": "0" } } },\n  "name"',
    );
    const result = await runDeploy(["docchat"], DEPLOY_ENV, config);
    expect(result.code).toBe(1);
    expect(result.output).toContain(FAKES_MESSAGE);
    expect(result.calls).toEqual([]);
  });

  it("refuses a wrangler.jsonc that does not parse", async () => {
    const result = await runDeploy(["docchat"], DEPLOY_ENV, '{ "name" "docchat" }');
    expect(result.code).toBe(1);
    expect(result.output).toContain("wrangler.jsonc could not be parsed");
    expect(result.calls).toEqual([]);
  });
});
