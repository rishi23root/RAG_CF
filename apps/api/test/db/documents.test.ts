import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DocumentDetailSchema,
  DocumentListResponseSchema,
  UploadResponseSchema,
} from "@docchat/shared";

const BASE = "http://localhost:8787";
let counter = 0;

interface User {
  cookie: string;
  ip: string;
  workspaceId: string;
}

function ip(): string {
  counter += 1;
  return `10.3.${Math.floor(counter / 250)}.${counter % 250}`;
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
  const email = `docs${counter}-${Date.now()}@example.test`;
  const res = await exports.default.fetch(
    new Request(BASE + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { ...headers, Cookie: pass },
      body: JSON.stringify({ email, password: "correct-horse-1", name: "Test" }),
    }),
  );
  expect(res.status).toBe(200);
  const cookie = cookiePairs(res).find((p) => p.includes("session_token")) ?? "";
  const ws = await env.DB.prepare(
    'SELECT w.id FROM workspaces w JOIN "user" u ON u.id = w.owner_user_id WHERE u.email = ?',
  )
    .bind(email)
    .first<{ id: string }>();
  return { cookie, ip: clientIp, workspaceId: ws!.id };
}

const enc = new TextEncoder();
let fileCounter = 0;
const uniquePdf = () => enc.encode(`%PDF-1.7\n% ${++fileCounter}\n`);

function post(
  user: User,
  body: Uint8Array,
  filename: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    Origin: BASE,
    "CF-Connecting-IP": user.ip,
    Cookie: user.cookie,
    "X-Filename": encodeURIComponent(filename),
    ...extra,
  };
  return exports.default.fetch(
    new Request(BASE + "/api/documents", { method: "POST", headers, body }),
  );
}

async function uploadedId(
  user: User,
  body: Uint8Array,
  filename: string,
  extra?: Record<string, string>,
) {
  const res = await post(user, body, filename, extra);
  expect(res.status).toBe(202);
  return UploadResponseSchema.parse(await res.json());
}

function get(user: User | null, path: string): Promise<Response> {
  const headers: Record<string, string> = user ? { Cookie: user.cookie } : {};
  return exports.default.fetch(new Request(BASE + path, { headers }));
}

async function list(user: User) {
  const res = await get(user, "/api/documents");
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  return DocumentListResponseSchema.parse(await res.json()).items;
}

async function errorCode(res: Response, status: number): Promise<string> {
  const body = (await res.json()) as { error: { code: string } };
  expect(res.status).toBe(status);
  return body.error.code;
}

const spyOnCreate = () => vi.spyOn(env.INGEST_WF, "create");

beforeEach(() => {
  const real = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://challenges.cloudflare.com/")) {
      return Promise.resolve(Response.json({ success: true }));
    }
    return real(input, init);
  });
  spyOnCreate().mockResolvedValue({ id: "wf" } as WorkflowInstance);
});
afterEach(() => vi.restoreAllMocks());

describe("GET /api/documents", () => {
  it("lists an uploaded document as queued version 1", async () => {
    const user = await newUser();
    const up = await uploadedId(user, uniquePdf(), "report.pdf");
    const items = await list(user);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: up.documentId,
      title: "report.pdf",
      filename: "report.pdf",
      mime: "application/pdf",
      source: "upload",
      status: "queued",
      progress: 0,
      versionNo: 1,
      pageCount: null,
    });
  });

  it("shows the active version's file and the newest version's status", async () => {
    const user = await newUser();
    const first = await uploadedId(user, enc.encode("one"), "first.txt");
    const bytes = enc.encode("two two");
    const second = await uploadedId(user, bytes, "second.txt", {
      "X-Replace-Document-Id": first.documentId,
    });
    await env.DB.prepare(
      "UPDATE document_versions SET status = 'ready', progress = 100, page_count = 12 WHERE id = ?",
    )
      .bind(first.versionId)
      .run();
    await env.DB.prepare(
      "UPDATE document_versions SET status = 'parsing', progress = 40 WHERE id = ?",
    )
      .bind(second.versionId)
      .run();
    await env.DB.prepare("UPDATE documents SET active_version_id = ? WHERE id = ?")
      .bind(first.versionId, first.documentId)
      .run();
    const [item] = await list(user);
    expect(item).toMatchObject({
      versionNo: 1,
      filename: "first.txt",
      sizeBytes: 3,
      pageCount: 12,
      status: "parsing",
      progress: 40,
    });
  });

  it("falls back to the newest version when none is active", async () => {
    const user = await newUser();
    const first = await uploadedId(user, enc.encode("one"), "first.txt");
    await uploadedId(user, enc.encode("two two"), "second.txt", {
      "X-Replace-Document-Id": first.documentId,
    });
    const [item] = await list(user);
    expect(item).toMatchObject({
      versionNo: 2,
      filename: "second.txt",
      sizeBytes: 7,
      status: "queued",
    });
  });

  it("never shows another user's documents", async () => {
    const a = await newUser();
    const b = await newUser();
    const doc = await uploadedId(a, uniquePdf(), "a.pdf");
    expect(await list(b)).toEqual([]);
    expect((await list(a)).map((i) => i.id)).toEqual([doc.documentId]);
  });

  it("leaves out deleting documents", async () => {
    const user = await newUser();
    const doc = await uploadedId(user, uniquePdf(), "gone.pdf");
    await env.DB.prepare("UPDATE documents SET state = 'deleting' WHERE id = ?")
      .bind(doc.documentId)
      .run();
    expect(await list(user)).toEqual([]);
  });

  it("needs a session", async () => {
    await errorCode(await get(null, "/api/documents"), 401);
  });
});

describe("GET /api/documents/:id", () => {
  it("returns the versions and the shown version's warnings", async () => {
    const user = await newUser();
    const first = await uploadedId(user, enc.encode("one"), "first.txt");
    await env.DB.prepare("UPDATE document_versions SET warnings_json = ? WHERE id = ?")
      .bind(JSON.stringify(["Some pages were blank."]), first.versionId)
      .run();
    const res = await get(user, `/api/documents/${first.documentId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const detail = DocumentDetailSchema.parse(await res.json());
    expect(detail.versions).toHaveLength(1);
    expect(detail.versions[0]).toMatchObject({
      id: first.versionId,
      versionNo: 1,
      status: "queued",
      errorCode: null,
    });
    expect(detail.warnings).toEqual(["Some pages were blank."]);
  });

  it("returns an empty warning list for bad JSON", async () => {
    const user = await newUser();
    const first = await uploadedId(user, enc.encode("one"), "first.txt");
    await env.DB.prepare("UPDATE document_versions SET warnings_json = ? WHERE id = ?")
      .bind("{not json", first.versionId)
      .run();
    const detail = DocumentDetailSchema.parse(
      await (await get(user, `/api/documents/${first.documentId}`)).json(),
    );
    expect(detail.warnings).toEqual([]);
  });

  it("returns 404 for another user's document, an unknown id and a deleting one", async () => {
    const owner = await newUser();
    const other = await newUser();
    const doc = await uploadedId(owner, uniquePdf(), "owner.pdf");
    expect(await errorCode(await get(other, `/api/documents/${doc.documentId}`), 404)).toBe(
      "NOT_FOUND",
    );
    expect(await errorCode(await get(owner, `/api/documents/${"0".repeat(26)}`), 404)).toBe(
      "NOT_FOUND",
    );
    await env.DB.prepare("UPDATE documents SET state = 'deleting' WHERE id = ?")
      .bind(doc.documentId)
      .run();
    expect(await errorCode(await get(owner, `/api/documents/${doc.documentId}`), 404)).toBe(
      "NOT_FOUND",
    );
  });

  it("needs a session", async () => {
    const user = await newUser();
    const doc = await uploadedId(user, uniquePdf(), "a.pdf");
    expect(await errorCode(await get(null, `/api/documents/${doc.documentId}`), 401)).toBe(
      "UNAUTHENTICATED",
    );
  });
});
