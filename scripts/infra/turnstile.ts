// The Turnstile widget. Its secret goes straight to the Worker secret and is never logged.
import ts from "typescript";
import { z } from "zod";
import type { Env } from "./credentials";
import { wrangler, type Runner } from "./run";
import type { Row } from "./vectorize";

const WIDGET_NAME = "docchat";
const PER_PAGE = 50;
// Values of TURNSTILE_SITE_KEY that mean no real widget is configured yet.
const UNSET_KEYS = [
  "",
  "<public site key>",
  // Cloudflare's public test site keys.
  "1x00000000000000000000AA",
  "2x00000000000000000000AB",
  "1x00000000000000000000BB",
  "2x00000000000000000000BB",
  "3x00000000000000000000FF",
];
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** True when a TURNSTILE_SITE_KEY value means no real widget is configured yet. */
export function isUnsetSiteKey(key: string): boolean {
  return UNSET_KEYS.includes(key);
}

const configSchema = z.object({
  vars: z.object({ TURNSTILE_SITE_KEY: z.string(), APP_URL: z.string().optional() }),
  routes: z
    .array(
      z.union([
        z.string(),
        z.object({ pattern: z.string().optional(), custom_domain: z.boolean().optional() }),
      ]),
    )
    .optional(),
});

const envelope = z.object({
  success: z.boolean(),
  errors: z.array(z.object({ code: z.number(), message: z.string() })).default([]),
  result: z.unknown().optional(),
});
const widgetList = z.array(
  z.object({ sitekey: z.string(), name: z.string(), domains: z.array(z.string()) }),
);
const widget = z.object({ sitekey: z.string(), secret: z.string() });

type Deps = {
  env: Env;
  configText: string;
  fetch: typeof fetch;
  run: Runner;
  writeConfig: (text: string) => void;
  log: (message: string) => void;
  // The public origin to create the widget for; defaults to APP_URL in the config.
  appUrl?: string;
};

export async function provisionTurnstile(deps: Deps): Promise<Row | null> {
  const { configText, run, writeConfig, log } = deps;
  const parsed = ts.parseConfigFileTextToJson("wrangler.jsonc", configText);
  if (parsed.error) throw new Error("wrangler.jsonc could not be parsed");
  const config = configSchema.parse(parsed.config);
  const resource = "turnstile widget";
  if (!isUnsetSiteKey(config.vars.TURNSTILE_SITE_KEY)) {
    return { resource, status: "exists" };
  }

  const hostname = publicHostname(config, deps.appUrl);
  if (!hostname) {
    log(
      "No public hostname is configured, so no Turnstile widget was created. Local dev uses " +
        "Turnstile test keys. To create the widget, set APP_URL to the public URL and run " +
        "`pnpm provision` again.",
    );
    return null;
  }

  const found = await findWidget(deps, hostname);
  const { sitekey, secret } = widget.parse(
    found
      ? await api(deps, `/${found}`)
      : await api(deps, "", { name: WIDGET_NAME, domains: [hostname], mode: "managed" }),
  );

  // Secret first: if it fails, the site key stays unset and the next run retries.
  await wrangler(run, ["secret", "put", "TURNSTILE_SECRET_KEY"], { input: secret });
  writeConfig(
    configText.replace(
      /("TURNSTILE_SITE_KEY"\s*:\s*)"(?:[^"\\]|\\.)*"/,
      (_match, key: string) => key + JSON.stringify(sitekey),
    ),
  );
  return { resource, status: found ? "exists" : "created" };
}

function publicHostname(
  { routes, vars }: z.infer<typeof configSchema>,
  appUrl: string | undefined,
): string | undefined {
  const route = routes?.find((r) => typeof r !== "string" && r.custom_domain === true);
  let hostname = typeof route === "object" ? route.pattern : undefined;
  const origin = appUrl || vars.APP_URL;
  if (!hostname && origin && URL.canParse(origin)) {
    hostname = new URL(origin).hostname;
  }
  return hostname && !LOCAL_HOSTS.includes(hostname) ? hostname : undefined;
}

async function findWidget(deps: Deps, hostname: string): Promise<string | undefined> {
  for (let page = 1; ; page++) {
    const widgets = widgetList.parse(await api(deps, `?page=${page}&per_page=${PER_PAGE}`));
    const match = widgets.find((w) => w.name === WIDGET_NAME && w.domains.includes(hostname));
    if (match) return match.sitekey;
    if (widgets.length < PER_PAGE) return undefined;
  }
}

// Errors carry the status and the API's error codes only: never a body, the token or a secret.
async function api({ env, fetch }: Deps, path: string, body?: unknown): Promise<unknown> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/challenges/widgets${path}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
  };
  if (body) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    // The underlying message can quote the Authorization header.
    throw new Error("Turnstile API request could not be sent");
  }
  const data = envelope.safeParse(await response.json().catch(() => undefined));
  if (!response.ok || !data.success || !data.data.success) {
    const errors = data.success ? data.data.errors.map((e) => `${e.code} ${e.message}`) : [];
    throw new Error(
      `Turnstile API request failed (HTTP ${response.status}) ${errors.join("; ")}`.trim(),
    );
  }
  return data.data.result;
}
