import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChunkResponseSchema, UploadResponseSchema } from "@docchat/shared";
import type { Ctx } from "../../src/db/types";
import * as chunks from "../../src/db/repos/chunks";
import * as documents from "../../src/db/repos/documents";

const BASE = "http://localhost:8787";
let counter = 0;

interface User {
  cookie: string;
  ip: string;
  ctx: Ctx;
}

function ip(): string {
  counter += 1;
  return `10.9.${Math.floor(counter / 250)}.${counter % 250}`;
}

function cookiePairs(res: Response): string[] {
  return res.headers.getSetCookie().map((c) => c.split(";")[0] ?? "");
}

async function newUser(): Promise<User> {
  const clientIp = ip();
  const headers = {
    "CF-Connecting-IP": clientIp,
    Origin: BASE,
    "Content-Type": "application/json",
  };
  const passRes = await exports.default.fetch(
    new Request(BASE + "/api/auth-ext/turnstile", {
      method: "POST",
      headers,
      body: JSON.stringify({ token: "t" }),
    }),
  );
  const pass = cookiePairs(passRes).find((p) => p.startsWith("docchat_turnstile=")) ?? "";
  const email = `chunk${counter}-${Date.now()}@example.test`;
  const res = await exports.default.fetch(
    new Request(BASE + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { ...headers, Cookie: pass },
      body: JSON.stringify({ email, password: "correct-horse-1", name: "Test" }),
    }),
  );
  expect(res.status).toBe(200);
  const cookie = cookiePairs(res).find((p) => p.includes("session_token")) ?? "";
  const row = await env.DB.prepare(
    'SELECT u.id AS userId, w.id AS workspaceId FROM workspaces w JOIN "user" u ON u.id = w.owner_user_id WHERE u.email = ?',
  )
    .bind(email)
    .first<{ userId: string; workspaceId: string }>();
  return { cookie, ip: clientIp, ctx: { userId: row!.userId, workspaceId: row!.workspaceId } };
}

const enc = new TextEncoder();
let fileCounter = 0;
const uniquePdf = () => enc.encode(`%PDF-1.7\n% chunk ${++fileCounter}\n`);

function post(user: User, body: Uint8Array, filename: string): Promise<Response> {
  return exports.default.fetch(
    new Request(BASE + "/api/documents", {
      method: "POST",
      headers: {
        Origin: BASE,
        "CF-Connecting-IP": user.ip,
        Cookie: user.cookie,
        "X-Filename": encodeURIComponent(filename),
      },
      body,
    }),
  );
}

async function uploaded(user: User, filename: string) {
  const res = await post(user, uniquePdf(), filename);
  expect(res.status).toBe(202);
  return UploadResponseSchema.parse(await res.json());
}

function get(user: User | null, path: string): Promise<Response> {
  const headers: Record<string, string> = user ? { Cookie: user.cookie } : {};
  return exports.default.fetch(new Request(BASE + path, { headers }));
}

async function errorCode(res: Response, status: number): Promise<string> {
  const body = (await res.json()) as { error: { code: string } };
  expect(res.status).toBe(status);
  return body.error.code;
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
  vi.spyOn(env.INGEST_WF, "create").mockResolvedValue({ id: "wf" } as WorkflowInstance);
});
afterEach(() => vi.restoreAllMocks());

describe("GET /api/documents/:id/chunks/:chunkId", () => {
  it("returns the chunk's text, pages, kind and heading to the owner, uncached", async () => {
    const user = await newUser();
    const doc = await uploaded(user, "report.pdf");
    const [chunk] = await chunks.insertChunks(user.ctx, doc.versionId, [
      {
        ordinal: 0,
        kind: "table",
        text: "Q3 revenue rose 12 percent.",
        token_count: 7,
        page_start: 3,
        page_end: 4,
        heading_path: "Results > Sales",
      },
    ]);
    const res = await get(user, `/api/documents/${doc.documentId}/chunks/${chunk!.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["chunk"]);
    expect(ChunkResponseSchema.parse(body)).toEqual({
      chunk: {
        text: "Q3 revenue rose 12 percent.",
        pageStart: 3,
        pageEnd: 4,
        kind: "table",
        headingPath: "Results > Sales",
      },
    });
  });

  it("returns nulls for a chunk with no pages and no heading", async () => {
    const user = await newUser();
    const doc = await uploaded(user, "plain.txt");
    const [chunk] = await chunks.insertChunks(user.ctx, doc.versionId, [
      { ordinal: 0, kind: "text", text: "Plain words.", token_count: 2 },
    ]);
    const res = await get(user, `/api/documents/${doc.documentId}/chunks/${chunk!.id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      chunk: { text: "Plain words.", pageStart: null, pageEnd: null, kind: "text", headingPath: null },
    });
  });

  it("returns 404 for another user's chunk", async () => {
    const owner = await newUser();
    const other = await newUser();
    const doc = await uploaded(owner, "owner.pdf");
    const [chunk] = await chunks.insertChunks(owner.ctx, doc.versionId, [
      { ordinal: 0, kind: "text", text: "Private.", token_count: 1 },
    ]);
    expect(
      await errorCode(await get(other, `/api/documents/${doc.documentId}/chunks/${chunk!.id}`), 404),
    ).toBe("NOT_FOUND");
  });

  it("needs a session", async () => {
    const user = await newUser();
    const doc = await uploaded(user, "a.pdf");
    const [chunk] = await chunks.insertChunks(user.ctx, doc.versionId, [
      { ordinal: 0, kind: "text", text: "Guarded.", token_count: 1 },
    ]);
    expect(
      await errorCode(await get(null, `/api/documents/${doc.documentId}/chunks/${chunk!.id}`), 401),
    ).toBe("UNAUTHENTICATED");
  });

  it("returns 404 for a chunk that belongs to another document of the same user", async () => {
    const user = await newUser();
    const first = await uploaded(user, "first.pdf");
    const second = await uploaded(user, "second.pdf");
    const [chunk] = await chunks.insertChunks(user.ctx, second.versionId, [
      { ordinal: 0, kind: "text", text: "Elsewhere.", token_count: 1 },
    ]);
    expect(
      await errorCode(await get(user, `/api/documents/${first.documentId}/chunks/${chunk!.id}`), 404),
    ).toBe("NOT_FOUND");
  });

  it("returns 404 for an unknown chunk id", async () => {
    const user = await newUser();
    const doc = await uploaded(user, "a.pdf");
    expect(
      await errorCode(await get(user, `/api/documents/${doc.documentId}/chunks/${"0".repeat(26)}`), 404),
    ).toBe("NOT_FOUND");
  });

  it("returns 404 for a chunk of a document that is being deleted", async () => {
    const user = await newUser();
    const doc = await uploaded(user, "gone.pdf");
    const [chunk] = await chunks.insertChunks(user.ctx, doc.versionId, [
      { ordinal: 0, kind: "text", text: "Going away.", token_count: 2 },
    ]);
    await documents.updateDocument(user.ctx, doc.documentId, { state: "deleting" });
    expect(
      await errorCode(await get(user, `/api/documents/${doc.documentId}/chunks/${chunk!.id}`), 404),
    ).toBe("NOT_FOUND");
  });
});
