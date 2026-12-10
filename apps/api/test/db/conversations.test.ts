import { env, exports } from "cloudflare:workers";
import { titleFromQuestion } from "@docchat/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../src/lib/ids";
import type { Ctx } from "../../src/db/types";
import * as sources from "../../src/db/repos/sources";
import * as documents from "../../src/db/repos/documents";
import * as conversations from "../../src/db/repos/conversations";

const BASE = "http://localhost:8787";
let ipCounter = 0;

function ip(): string {
  ipCounter += 1;
  return `10.2.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;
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
  return `conv${emailCounter}-${Date.now()}@example.test`;
}

async function signUp(c: Client, email: string, password = "correct-horse-1") {
  return c.call("POST", "/api/auth/sign-up/email", {
    body: { email, password, name: "Test" },
    cookie: await getPass(c),
  });
}

function sessionCookie(res: Response): string {
  const c = cookiePairs(res).find((p) => p.includes("session_token"));
  if (!c) throw new Error("no session cookie");
  return c;
}

async function count(sql: string, ...binds: string[]): Promise<number> {
  const row = await env.DB.prepare(sql).bind(...binds).first<{ n: number }>();
  return row?.n ?? 0;
}

/** The ids the server assigned to a signed-up user, read from D1. */
async function identityOf(email: string): Promise<Ctx> {
  const row = await env.DB.prepare(
    'SELECT u.id AS userId, w.id AS workspaceId FROM "user" u JOIN workspaces w ON w.owner_user_id = u.id WHERE u.email = ?',
  )
    .bind(email)
    .first<Ctx>();
  if (!row) throw new Error("no identity");
  return row;
}

interface Account {
  client: Client;
  cookie: string;
  ctx: Ctx;
}

async function account(): Promise<Account> {
  const c = client();
  const email = newEmail();
  const up = await signUp(c, email);
  expect(up.status).toBe(200);
  return { client: c, cookie: sessionCookie(up), ctx: await identityOf(email) };
}

/** Seeds documents through the repositories, in one source owned by the account. */
async function seedDocs(ctx: Ctx, n: number, state: "active" | "deleting" = "active"): Promise<string[]> {
  const source = await sources.createSource(ctx, { type: "upload", name: "Uploads" });
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const doc = await documents.createDocument(ctx, { source_id: source.id, title: `Doc ${i}`, mime: "text/plain" });
    if (!doc) throw new Error("seed failed");
    if (state === "deleting") await documents.updateDocument(ctx, doc.id, { state: "deleting" });
    ids.push(doc.id);
  }
  return ids;
}

function call(acc: Account, method: string, path: string, body?: unknown): Promise<Response> {
  return acc.client.call(method, path, { body, cookie: acc.cookie });
}

/** code and message only: requestId differs on every response. */
async function errorOf(res: Response): Promise<{ code: string; message: string }> {
  const body = (await res.json()) as { error: { code: string; message: string } };
  return { code: body.error.code, message: body.error.message };
}

interface ConversationJson {
  id: string;
  title: string;
  scope: unknown;
  createdAt: number;
  updatedAt: number;
}

async function createConversation(acc: Account, body?: unknown): Promise<ConversationJson> {
  const res = await call(acc, "POST", "/api/conversations", body ?? {});
  expect(res.status).toBe(201);
  return (await res.json()) as ConversationJson;
}

beforeEach(() => {
  const real = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://challenges.cloudflare.com/")) {
      return Promise.resolve(Response.json({ success: true }));
    }
    return real(input, init);
  });
});
afterEach(() => vi.restoreAllMocks());

describe("conversations API", () => {
  it("creates, reads, renames, rescopes and deletes a conversation", async () => {
    const a = await account();
    const [docId] = await seedDocs(a.ctx, 1);

    const created = await createConversation(a);
    expect(created).toMatchObject({ title: "Untitled", scope: { all: true } });
    expect(Number.isInteger(created.createdAt)).toBe(true);

    const got = await call(a, "GET", `/api/conversations/${created.id}`);
    expect(got.status).toBe(200);
    const detail = (await got.json()) as { conversation: ConversationJson; messages: unknown[] };
    expect(detail.conversation.id).toBe(created.id);
    expect(detail.messages).toEqual([]);

    await conversations.createMessage(a.ctx, {
      conversation_id: created.id,
      role: "assistant",
      content: "An answer [1].",
      citations_json: JSON.stringify([{ n: 1, documentId: docId }]),
    });
    const withMessage = (await (await call(a, "GET", `/api/conversations/${created.id}`)).json()) as {
      messages: Array<{ role: string; citations: unknown; feedback: unknown; workspaceId?: string; model?: unknown }>;
    };
    expect(withMessage.messages).toHaveLength(1);
    expect(withMessage.messages[0]).toMatchObject({ role: "assistant", citations: [{ n: 1, documentId: docId }], feedback: null });
    expect(withMessage.messages[0]).not.toHaveProperty("workspaceId");
    expect(withMessage.messages[0]).not.toHaveProperty("model");

    const renamed = await call(a, "PATCH", `/api/conversations/${created.id}`, {
      title: "  Renamed  ",
      scope: { documentIds: [docId] },
    });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({
      id: created.id,
      title: "Renamed",
      scope: { documentIds: [docId] },
    });

    const del = await call(a, "DELETE", `/api/conversations/${created.id}`);
    expect(del.status).toBe(204);
    expect(await count("SELECT count(*) AS n FROM conversations WHERE id = ?", created.id)).toBe(0);
    expect(await count("SELECT count(*) AS n FROM messages WHERE conversation_id = ?", created.id)).toBe(0);
    expect((await call(a, "GET", `/api/conversations/${created.id}`)).status).toBe(404);
  });

  it("refuses a foreign or deleting document in scope with one identical error, and writes nothing", async () => {
    const a = await account();
    const b = await account();
    const [foreignId] = await seedDocs(b.ctx, 1);
    const [deletingId] = await seedDocs(a.ctx, 1, "deleting");
    const missingId = newId();
    const before = await count("SELECT count(*) AS n FROM conversations WHERE user_id = ?", a.ctx.userId);

    const foreign = await call(a, "POST", "/api/conversations", { scope: { documentIds: [foreignId] } });
    const missing = await call(a, "POST", "/api/conversations", { scope: { documentIds: [missingId] } });
    const deleting = await call(a, "POST", "/api/conversations", { scope: { documentIds: [deletingId] } });
    expect(foreign.status).toBe(400);
    expect(missing.status).toBe(400);
    expect(deleting.status).toBe(400);
    const foreignError = await errorOf(foreign);
    expect(foreignError.code).toBe("INVALID_SCOPE");
    expect(await errorOf(missing)).toEqual(foreignError);
    expect(await errorOf(deleting)).toEqual(foreignError);
    expect(await count("SELECT count(*) AS n FROM conversations WHERE user_id = ?", a.ctx.userId)).toBe(before);

    const conv = await createConversation(a);
    const patchForeign = await call(a, "PATCH", `/api/conversations/${conv.id}`, { scope: { documentIds: [foreignId] } });
    const patchMissing = await call(a, "PATCH", `/api/conversations/${conv.id}`, { scope: { documentIds: [missingId] } });
    expect(patchForeign.status).toBe(400);
    expect(await errorOf(patchForeign)).toEqual(foreignError);
    expect(await errorOf(patchMissing)).toEqual(foreignError);
    const row = await env.DB.prepare("SELECT scope_json FROM conversations WHERE id = ?").bind(conv.id).first<{ scope_json: string }>();
    expect(row?.scope_json).toBe('{"all":true}');
  });

  it("accepts up to 20 document ids and refuses 21 or an empty list", async () => {
    const a = await account();
    const ids = await seedDocs(a.ctx, 21);

    const tooMany = await call(a, "POST", "/api/conversations", { scope: { documentIds: ids } });
    expect(tooMany.status).toBe(400);
    expect((await errorOf(tooMany)).code).toBe("VALIDATION");

    const empty = await call(a, "POST", "/api/conversations", { scope: { documentIds: [] } });
    expect(empty.status).toBe(400);

    const twenty = await call(a, "POST", "/api/conversations", { scope: { documentIds: ids.slice(0, 20) } });
    expect(twenty.status).toBe(201);
  });

  it("lists conversations newest updated first", async () => {
    const a = await account();
    const first = await createConversation(a);
    const second = await createConversation(a);
    const third = await createConversation(a);
    const setUpdated = (id: string, at: number) =>
      env.DB.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").bind(at, id).run();
    await setUpdated(first.id, 3000);
    await setUpdated(second.id, 1000);
    await setUpdated(third.id, 2000);

    const res = await call(a, "GET", "/api/conversations");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: ConversationJson[] };
    expect(body.items.map((c) => c.id)).toEqual([first.id, third.id, second.id]);
  });

  it("returns 404 with the same body for another user's conversation and leaves it unchanged", async () => {
    const a = await account();
    const b = await account();
    const [aDoc] = await seedDocs(a.ctx, 1);
    const conv = await createConversation(a, { scope: { documentIds: [aDoc] } });
    const missing = await call(b, "GET", `/api/conversations/${newId()}`);
    expect(missing.status).toBe(404);
    const missingBody = await errorOf(missing);

    const get = await call(b, "GET", `/api/conversations/${conv.id}`);
    expect(get.status).toBe(404);
    expect(await errorOf(get)).toEqual(missingBody);

    const patchTitle = await call(b, "PATCH", `/api/conversations/${conv.id}`, { title: "Hijacked" });
    expect(patchTitle.status).toBe(404);
    expect(await errorOf(patchTitle)).toEqual(missingBody);

    const patchScope = await call(b, "PATCH", `/api/conversations/${conv.id}`, { scope: { documentIds: [aDoc] } });
    expect(patchScope.status).toBe(404);
    expect(await errorOf(patchScope)).toEqual(missingBody);

    const del = await call(b, "DELETE", `/api/conversations/${conv.id}`);
    expect(del.status).toBe(404);
    expect(await errorOf(del)).toEqual(missingBody);

    const row = await env.DB.prepare("SELECT title, scope_json FROM conversations WHERE id = ?")
      .bind(conv.id)
      .first<{ title: string; scope_json: string }>();
    expect(row).toEqual({ title: "Untitled", scope_json: JSON.stringify({ documentIds: [aDoc] }) });

    const bList = (await (await call(b, "GET", "/api/conversations")).json()) as { items: ConversationJson[] };
    expect(bList.items.map((c) => c.id)).not.toContain(conv.id);
  });

  it("rejects invalid bodies with a 400 that says what is wrong", async () => {
    const a = await account();
    const conv = await createConversation(a);

    const unknownKey = await call(a, "POST", "/api/conversations", { scope: { all: true }, extra: 1 });
    expect(unknownKey.status).toBe(400);
    expect((await errorOf(unknownKey)).code).toBe("VALIDATION");

    const wrongType = await call(a, "PATCH", `/api/conversations/${conv.id}`, { title: 5 });
    expect(wrongType.status).toBe(400);
    expect((await errorOf(wrongType)).message).toMatch(/title/);

    const empty = await call(a, "PATCH", `/api/conversations/${conv.id}`, {});
    expect(empty.status).toBe(400);
    expect((await errorOf(empty)).message.length).toBeGreaterThan(0);

    const badJson = await exports.default.fetch(
      new Request(BASE + "/api/conversations", {
        method: "POST",
        headers: {
          "CF-Connecting-IP": a.client.ip,
          Origin: BASE,
          "Content-Type": "application/json",
          Cookie: a.cookie,
        },
        body: "{not json",
      }),
    );
    expect(badJson.status).toBe(400);
    expect(await errorOf(badJson)).toEqual({
      code: "VALIDATION",
      message: "Request body must be valid JSON.",
    });
  });

  it("refuses a body sent with a non-JSON content type and writes nothing", async () => {
    const a = await account();
    const [docId] = await seedDocs(a.ctx, 1);
    const conv = await createConversation(a);
    const raw = (method: string, path: string) =>
      exports.default.fetch(
        new Request(BASE + path, {
          method,
          headers: { "CF-Connecting-IP": a.client.ip, Origin: BASE, "Content-Type": "text/plain", Cookie: a.cookie },
          body: JSON.stringify({ scope: { documentIds: [docId] } }),
        }),
      );
    const before = await count("SELECT count(*) AS n FROM conversations WHERE user_id = ?", a.ctx.userId);

    const post = await raw("POST", "/api/conversations");
    expect(post.status).toBe(400);
    expect(await errorOf(post)).toEqual({ code: "VALIDATION", message: "Request body must be valid JSON." });
    expect(await count("SELECT count(*) AS n FROM conversations WHERE user_id = ?", a.ctx.userId)).toBe(before);

    const patch = await raw("PATCH", `/api/conversations/${conv.id}`);
    expect(patch.status).toBe(400);
    expect(await errorOf(patch)).toEqual({ code: "VALIDATION", message: "Request body must be valid JSON." });
    const row = await env.DB.prepare("SELECT scope_json FROM conversations WHERE id = ?").bind(conv.id).first<{ scope_json: string }>();
    expect(row?.scope_json).toBe('{"all":true}');
  });

  it("creates an all-scope conversation for a POST with no body", async () => {
    const a = await account();
    const plain = await exports.default.fetch(
      new Request(BASE + "/api/conversations", {
        method: "POST",
        headers: { "CF-Connecting-IP": a.client.ip, Origin: BASE, Cookie: a.cookie },
      }),
    );
    expect(plain.status).toBe(201);
    expect(await plain.json()).toMatchObject({ scope: { all: true } });

    const zeroLength = await exports.default.fetch(
      new Request(BASE + "/api/conversations", {
        method: "POST",
        headers: { "CF-Connecting-IP": a.client.ip, Origin: BASE, Cookie: a.cookie, "Content-Length": "0" },
      }),
    );
    expect(zeroLength.status).toBe(201);
    expect(await zeroLength.json()).toMatchObject({ scope: { all: true } });
  });

  it("needs a session on all five endpoints", async () => {
    const c = client();
    const id = newId();
    const calls: Array<[string, string, unknown?]> = [
      ["GET", "/api/conversations"],
      ["POST", "/api/conversations", {}],
      ["GET", `/api/conversations/${id}`],
      ["PATCH", `/api/conversations/${id}`, { title: "x" }],
      ["DELETE", `/api/conversations/${id}`],
    ];
    for (const [method, path, body] of calls) {
      const res = await c.call(method, path, { body });
      expect(res.status, `${method} ${path}`).toBe(401);
      expect((await errorOf(res)).code).toBe("UNAUTHENTICATED");
    }
  });
});

describe("titleFromQuestion", () => {
  it("collapses whitespace and keeps a short question as is", () => {
    expect(titleFromQuestion("  What   is\n\tthe   refund policy? ")).toBe("What is the refund policy?");
  });

  it("returns Untitled for whitespace only", () => {
    expect(titleFromQuestion(" \n\t ")).toBe("Untitled");
  });

  it("keeps exactly 60 characters unchanged", () => {
    const sixty = "a".repeat(60);
    expect(titleFromQuestion(sixty)).toBe(sixty);
  });

  it("cuts a longer question to 59 characters and an ellipsis", () => {
    const title = titleFromQuestion("b".repeat(100));
    expect(title).toBe("b".repeat(59) + "…");
    expect(Array.from(title)).toHaveLength(60);
  });

  it("never splits an emoji at the cut", () => {
    const question = "a".repeat(58) + "😀" + "b".repeat(10);
    const title = titleFromQuestion(question);
    expect(title).toBe("a".repeat(58) + "😀…");
    expect(Array.from(title)).toHaveLength(60);
    expect(title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});

describe("createMessage and the conversation title", () => {
  it("sets the title from the first user message only and bumps updated_at", async () => {
    const a = await account();
    const conv = await conversations.createConversation(a.ctx);
    await env.DB.prepare("UPDATE conversations SET updated_at = 1000 WHERE id = ?").bind(conv.id).run();

    await conversations.createMessage(a.ctx, { conversation_id: conv.id, role: "user", content: "  How do refunds   work?\n" });
    const first = await conversations.getConversation(a.ctx, conv.id);
    expect(first?.title).toBe("How do refunds work?");
    expect(first?.updated_at).toBeGreaterThan(1000);

    await conversations.createMessage(a.ctx, { conversation_id: conv.id, role: "assistant", content: "Refunds take 5 days." });
    await conversations.createMessage(a.ctx, { conversation_id: conv.id, role: "user", content: "A second question" });
    const later = await conversations.getConversation(a.ctx, conv.id);
    expect(later?.title).toBe("How do refunds work?");
  });

  it("keeps a renamed conversation's name when a message arrives", async () => {
    const a = await account();
    const conv = await conversations.createConversation(a.ctx);
    await conversations.updateConversation(a.ctx, conv.id, { title: "My name" });
    await conversations.createMessage(a.ctx, { conversation_id: conv.id, role: "user", content: "Something else" });
    expect((await conversations.getConversation(a.ctx, conv.id))?.title).toBe("My name");
  });

  it("writes nothing for a foreign conversation", async () => {
    const a = await account();
    const b = await account();
    const conv = await conversations.createConversation(b.ctx);
    const result = await conversations.createMessage(a.ctx, { conversation_id: conv.id, role: "user", content: "Hi" });
    expect(result).toBeNull();
    expect(await count("SELECT count(*) AS n FROM messages WHERE conversation_id = ?", conv.id)).toBe(0);
    expect((await conversations.getConversation(b.ctx, conv.id))?.title).toBe("Untitled");
  });
});
