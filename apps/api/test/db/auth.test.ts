import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BASE = "http://localhost:8787";
let ipCounter = 0;
let siteverifyOk = true;

function ip(): string {
  ipCounter += 1;
  return `10.1.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;
}

interface Client {
  ip: string;
  call(method: string, path: string, opts?: { body?: unknown; cookie?: string; origin?: string }): Promise<Response>;
}

function client(): Client {
  const clientIp = ip();
  return {
    ip: clientIp,
    call(method, path, opts = {}) {
      const headers: Record<string, string> = {
        "CF-Connecting-IP": clientIp,
        Origin: opts.origin ?? BASE,
      };
      if (opts.body !== undefined) headers["Content-Type"] = "application/json";
      if (opts.cookie) headers.Cookie = opts.cookie;
      return exports.default.fetch(
        new Request(BASE + path, {
          method,
          headers,
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        }),
      );
    },
  };
}

/** "name=value" pairs from every Set-Cookie header of a response. */
function cookiePairs(res: Response): string[] {
  return res.headers.getSetCookie().map((c) => c.split(";")[0] ?? "");
}

async function getPass(c: Client): Promise<string> {
  const res = await c.call("POST", "/api/auth-ext/turnstile", { body: { token: "t" } });
  expect(res.status).toBe(200);
  const pass = cookiePairs(res).find((p) => p.startsWith("docchat_turnstile="));
  if (!pass) throw new Error("no pass cookie");
  return pass;
}

let emailCounter = 0;
function newEmail(): string {
  emailCounter += 1;
  return `user${emailCounter}-${Date.now()}@example.test`;
}

async function signUp(c: Client, email: string, password = "correct-horse-1", cookie?: string) {
  return c.call("POST", "/api/auth/sign-up/email", {
    body: { email, password, name: "Test" },
    cookie: cookie ?? (await getPass(c)),
  });
}

async function count(sql: string, ...binds: string[]): Promise<number> {
  const row = await env.DB.prepare(sql).bind(...binds).first<{ n: number }>();
  return row?.n ?? 0;
}

function sessionCookie(res: Response): string {
  const c = cookiePairs(res).find((p) => p.includes("session_token"));
  if (!c) throw new Error("no session cookie");
  return c;
}

beforeEach(() => {
  siteverifyOk = true;
  const real = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://challenges.cloudflare.com/")) {
      return Promise.resolve(Response.json({ success: siteverifyOk }));
    }
    return real(input, init);
  });
});
afterEach(() => vi.restoreAllMocks());

describe("auth", () => {
  it("sign-up creates one user and one workspace with ULID ids", async () => {
    const c = client();
    const email = newEmail();
    const res = await signUp(c, email);
    expect(res.status).toBe(200);
    expect(await count('SELECT count(*) AS n FROM "user" WHERE email = ?', email)).toBe(1);
    const user = await env.DB.prepare('SELECT id FROM "user" WHERE email = ?').bind(email).first<{ id: string }>();
    expect(user?.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(await count("SELECT count(*) AS n FROM workspaces WHERE owner_user_id = ?", user!.id)).toBe(1);
    const ws = await env.DB.prepare("SELECT id FROM workspaces WHERE owner_user_id = ?")
      .bind(user!.id)
      .first<{ id: string }>();
    expect(ws?.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("rejects a 9-character password and accepts 10", async () => {
    const c = client();
    const short = newEmail();
    const bad = await signUp(c, short, "123456789");
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(await count('SELECT count(*) AS n FROM "user" WHERE email = ?', short)).toBe(0);
    const ok = newEmail();
    expect((await signUp(c, ok, "1234567890")).status).toBe(200);
    expect(await count('SELECT count(*) AS n FROM "user" WHERE email = ?', ok)).toBe(1);
  });

  it("sets a hardened 7-day session cookie", async () => {
    const c = client();
    const res = await signUp(c, newEmail());
    const raw = res.headers.getSetCookie().find((h) => h.includes("session_token")) ?? "";
    expect(raw).toMatch(/HttpOnly/i);
    expect(raw).toMatch(/Secure/i);
    expect(raw).toMatch(/SameSite=Lax/i);
    expect(raw).toMatch(/Max-Age=604800/i);
  });

  it("GET /api/me needs a session", async () => {
    const c = client();
    const anon = await c.call("GET", "/api/me");
    expect(anon.status).toBe(401);
    const body = (await anon.json()) as { error: { code: string } };
    expect(body.error.code).toBe("UNAUTHENTICATED");

    const email = newEmail();
    const up = await signUp(c, email);
    const me = await c.call("GET", "/api/me", { cookie: sessionCookie(up) });
    expect(me.status).toBe(200);
    const data = (await me.json()) as { user: { email: string; isDemo: boolean }; workspace: { id: string } };
    expect(data.user.email).toBe(email);
    expect(data.user.isDemo).toBe(false);
    const ws = await env.DB.prepare(
      'SELECT w.id FROM workspaces w JOIN "user" u ON u.id = w.owner_user_id WHERE u.email = ?',
    )
      .bind(email)
      .first<{ id: string }>();
    expect(data.workspace.id).toBe(ws?.id);
  });

  it("requires a single-use turnstile pass for sign-up", async () => {
    const c = client();
    const none = newEmail();
    const refused = await c.call("POST", "/api/auth/sign-up/email", {
      body: { email: none, password: "correct-horse-1", name: "T" },
    });
    expect(refused.status).toBe(403);
    expect(JSON.stringify(await refused.json())).toContain("TURNSTILE_REQUIRED");
    expect(await count('SELECT count(*) AS n FROM "user" WHERE email = ?', none)).toBe(0);

    siteverifyOk = false;
    const failed = await c.call("POST", "/api/auth-ext/turnstile", { body: { token: "t" } });
    expect(failed.status).toBe(400);
    expect(((await failed.json()) as { error: { code: string } }).error.code).toBe("TURNSTILE_FAILED");
    expect(failed.headers.getSetCookie()).toHaveLength(0);
    siteverifyOk = true;

    const pass = await getPass(c);
    expect((await signUp(c, newEmail(), "correct-horse-1", pass)).status).toBe(200);
    const second = newEmail();
    const reused = await signUp(c, second, "correct-horse-1", pass);
    expect(reused.status).toBe(403);
    expect(await count('SELECT count(*) AS n FROM "user" WHERE email = ?', second)).toBe(0);
  });

  it("asks for turnstile on sign-in after 3 failures", async () => {
    const c = client();
    const email = newEmail();
    await signUp(c, email);
    for (let i = 0; i < 3; i++) {
      const bad = await c.call("POST", "/api/auth/sign-in/email", { body: { email, password: "wrong-password-1" } });
      expect(bad.status).toBe(401);
    }
    const blocked = await c.call("POST", "/api/auth/sign-in/email", { body: { email, password: "correct-horse-1" } });
    expect(blocked.status).toBe(403);
    expect(JSON.stringify(await blocked.json())).toContain("TURNSTILE_REQUIRED");
    const ok = await c.call("POST", "/api/auth/sign-in/email", {
      body: { email, password: "correct-horse-1" },
      cookie: await getPass(c),
    });
    expect(ok.status).toBe(200);
  });

  it("sign-out removes the session row", async () => {
    const c = client();
    const up = await signUp(c, newEmail());
    const cookie = sessionCookie(up);
    const before = await count("SELECT count(*) AS n FROM session");
    const out = await c.call("POST", "/api/auth/sign-out", { body: {}, cookie });
    expect(out.status).toBe(200);
    expect(await count("SELECT count(*) AS n FROM session")).toBe(before - 1);
    expect((await c.call("GET", "/api/me", { cookie })).status).toBe(401);
  });

  it("rate limits sign-up (6th) and sign-in (11th) per IP", async () => {
    const c = client();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await signUp(c, newEmail())).status);
    }
    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(statuses[5]).toBe(429);

    const d = client();
    const last: number[] = [];
    for (let i = 0; i < 11; i++) {
      last.push(
        (await d.call("POST", "/api/auth/sign-in/email", { body: { email: "nobody@example.test", password: "x".repeat(12) } }))
          .status,
      );
    }
    expect(last[10]).toBe(429);
    expect(last[9]).not.toBe(429);
  });

  it("refuses a foreign Origin", async () => {
    const c = client();
    const a = await c.call("POST", "/api/auth/sign-in/email", {
      body: { email: "a@example.test", password: "x".repeat(12) },
      origin: "https://evil.example",
    });
    expect(a.status).toBe(403);
    expect(((await a.json()) as { error: { code: string } }).error.code).toBe("BAD_ORIGIN");
    const b = await c.call("POST", "/api/auth-ext/turnstile", { body: { token: "t" }, origin: "https://evil.example" });
    expect(b.status).toBe(403);
    expect(((await b.json()) as { error: { code: string } }).error.code).toBe("BAD_ORIGIN");
  });
});
