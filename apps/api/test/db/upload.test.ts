import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIMITS, UploadResponseSchema } from "@docchat/shared";
import type { Ctx } from "../../src/db/types";
import { activateVersion } from "../../src/db/repos/versions";

const BASE = "http://localhost:8787";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
let counter = 0;

interface User {
  cookie: string;
  ip: string;
  workspaceId: string;
}

function ip(): string {
  counter += 1;
  return `10.2.${Math.floor(counter / 250)}.${counter % 250}`;
}

function cookiePairs(res: Response): string[] {
  return res.headers.getSetCookie().map((c) => c.split(";")[0] ?? "");
}

async function newUser(): Promise<User> {
  const clientIp = ip();
  const headers = { "CF-Connecting-IP": clientIp, Origin: BASE, "Content-Type": "application/json" };
  const passRes = await exports.default.fetch(
    new Request(BASE + "/api/auth-ext/turnstile", { method: "POST", headers, body: JSON.stringify({ token: "t" }) }),
  );
  const pass = cookiePairs(passRes).find((p) => p.startsWith("docchat_turnstile=")) ?? "";
  const email = `upload${counter}-${Date.now()}@example.test`;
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
const PDF = enc.encode("%PDF-1.7\n%test document\n");
let pdfCounter = 0;
const uniquePdf = () => enc.encode(`%PDF-1.7\n% ${++pdfCounter}\n`);

function post(
  user: User | null,
  body: Uint8Array,
  filename: string | null = "report.pdf",
  extra: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = { Origin: BASE, "CF-Connecting-IP": user?.ip ?? ip(), ...extra };
  if (user) headers.Cookie = user.cookie;
  if (filename !== null) headers["X-Filename"] = encodeURIComponent(filename);
  return exports.default.fetch(new Request(BASE + "/api/documents", { method: "POST", headers, body }));
}

function getFile(user: User | null, id: string): Promise<Response> {
  const headers: Record<string, string> = user ? { Cookie: user.cookie } : {};
  return exports.default.fetch(new Request(`${BASE}/api/documents/${id}/file`, { headers }));
}

async function uploaded(res: Response) {
  expect(res.status).toBe(202);
  return UploadResponseSchema.parse(await res.json());
}

interface ErrorBody {
  error: { code: string; message: string; requestId: string; documentId?: string };
}

async function errorOf(res: Response, status: number, code: string): Promise<ErrorBody["error"]> {
  const body = (await res.json()) as ErrorBody;
  expect({ status: res.status, code: body.error.code }).toEqual({ status, code });
  return body.error;
}

async function rows<T>(sql: string, ...binds: (string | number)[]): Promise<T[]> {
  return (await env.DB.prepare(sql).bind(...binds).all<T>()).results;
}

async function totals(user: User) {
  const [documents] = await rows<{ n: number }>(
    "SELECT count(*) AS n FROM documents WHERE workspace_id = ?",
    user.workspaceId,
  );
  const [versions] = await rows<{ n: number; bytes: number }>(
    "SELECT count(*) AS n, coalesce(sum(size_bytes), 0) AS bytes FROM document_versions WHERE workspace_id = ?",
    user.workspaceId,
  );
  const objects = (await env.FILES.list({ prefix: `ws/${user.workspaceId}/` })).objects;
  return { documents: documents!.n, versions: versions!.n, bytes: versions!.bytes, objects: objects.length };
}

const NOTHING = { documents: 0, versions: 0, bytes: 0, objects: 0 };

async function seedDocuments(user: User, count: number, sizeBytes = 1): Promise<void> {
  const ws = user.workspaceId;
  await env.DB.prepare(
    "INSERT OR IGNORE INTO sources (id, workspace_id, type, name, created_at) VALUES (?, ?, 'upload', 'Uploads', 1)",
  )
    .bind(ws, ws)
    .run();
  const statements = Array.from({ length: count }, (_, i) => {
    const doc = `seeddoc-${ws}-${i}`;
    return [
      env.DB.prepare(
        "INSERT INTO documents (id, workspace_id, source_id, title, mime, latest_version_no, created_at, updated_at) VALUES (?, ?, ?, 't', 'text/plain', 1, 1, 1)",
      ).bind(doc, ws, ws),
      env.DB.prepare(
        "INSERT INTO document_versions (id, workspace_id, document_id, version_no, filename, r2_key, sha256, size_bytes, status, created_at) VALUES (?, ?, ?, 1, 'f', 'k', 'h', ?, 'ready', 1)",
      ).bind(`seedver-${ws}-${i}`, ws, doc, sizeBytes),
    ];
  }).flat();
  await env.DB.batch(statements);
}

/** A tiny stored (uncompressed) zip with the given entry names. */
function zip(names: string[]): Uint8Array {
  const parts: number[] = [];
  const central: number[] = [];
  const u16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
  const u32 = (n: number) => [...u16(n & 0xffff), ...u16(n >>> 16)];
  for (const name of names) {
    const nameBytes = [...enc.encode(name)];
    const data = [...enc.encode("<x/>")];
    const offset = parts.length;
    parts.push(...u32(0x04034b50), ...u16(20), ...u16(0), ...u16(0), ...u32(0), ...u32(0));
    parts.push(...u32(data.length), ...u32(data.length), ...u16(nameBytes.length), ...u16(0));
    parts.push(...nameBytes, ...data);
    central.push(...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0), ...u16(0), ...u32(0), ...u32(0));
    central.push(...u32(data.length), ...u32(data.length), ...u16(nameBytes.length), ...u16(0), ...u16(0));
    central.push(...u16(0), ...u16(0), ...u32(0), ...u32(offset), ...nameBytes);
  }
  const eocd = [...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(names.length), ...u16(names.length)];
  eocd.push(...u32(central.length), ...u32(parts.length), ...u16(0));
  return new Uint8Array([...parts, ...central, ...eocd]);
}

/** An OLE2 header followed by one directory entry. */
function ole2(entryName: string): Uint8Array {
  const bytes = new Uint8Array(1024);
  bytes.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const view = new DataView(bytes.buffer);
  [...entryName].forEach((ch, i) => view.setUint16(512 + i * 2, ch.charCodeAt(0), true));
  view.setUint16(512 + 64, (entryName.length + 1) * 2, true);
  view.setUint8(512 + 66, 2);
  return bytes;
}

const spyOnCreate = () => vi.spyOn(env.INGEST_WF, "create");
let createWorkflow: ReturnType<typeof spyOnCreate>;

beforeEach(() => {
  const real = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://challenges.cloudflare.com/")) {
      return Promise.resolve(Response.json({ success: true }));
    }
    return real(input, init);
  });
  createWorkflow = spyOnCreate().mockResolvedValue({ id: "wf" } as WorkflowInstance);
});
afterEach(() => vi.restoreAllMocks());

describe("POST /api/documents", () => {
  it("accepts a PDF: rows, uploads source, object and workflow", async () => {
    const user = await newUser();
    const body = await uploaded(await post(user, PDF, "dir/sub\\Q1\u0007 report.pdf"));
    expect(body.versionNo).toBe(1);
    const [version] = await rows<Record<string, unknown>>(
      "SELECT * FROM document_versions WHERE id = ?",
      body.versionId,
    );
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", PDF))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(version).toMatchObject({
      workspace_id: user.workspaceId,
      document_id: body.documentId,
      status: "queued",
      version_no: 1,
      filename: "Q1 report.pdf",
      sha256: sha,
      size_bytes: PDF.length,
      workflow_instance_id: body.versionId,
    });
    const [doc] = await rows<Record<string, unknown>>(
      "SELECT d.title, d.mime, d.latest_version_no, d.source_id, s.type, s.name FROM documents d JOIN sources s ON s.id = d.source_id WHERE d.id = ?",
      body.documentId,
    );
    expect(doc).toEqual({
      title: "Q1 report.pdf",
      mime: "application/pdf",
      latest_version_no: 1,
      source_id: user.workspaceId,
      type: "upload",
      name: "Uploads",
    });
    expect(createWorkflow).toHaveBeenCalledExactlyOnceWith({
      id: body.versionId,
      params: { workspaceId: user.workspaceId, documentId: body.documentId, versionId: body.versionId },
    });

    // The key has no filename and the metadata is exactly {sha256, mime}.
    const key = `ws/${user.workspaceId}/doc/${body.documentId}/v/${body.versionId}/original`;
    expect(version!.r2_key).toBe(key);
    const head = await env.FILES.head(key);
    expect(head?.customMetadata).toEqual({ sha256: sha, mime: "application/pdf" });
    expect(head?.httpMetadata?.contentType).toBe("application/pdf");

    // A second upload reuses the one source.
    await uploaded(await post(user, uniquePdf()));
    expect(await rows("SELECT id FROM sources WHERE workspace_id = ?", user.workspaceId)).toHaveLength(1);
  });

  it("concurrent first uploads share one Uploads source", async () => {
    const user = await newUser();
    const all = await Promise.all([1, 2, 3].map(() => post(user, uniquePdf())));
    expect(all.map((r) => r.status)).toEqual([202, 202, 202]);
    expect(await rows("SELECT id FROM sources WHERE workspace_id = ?", user.workspaceId)).toHaveLength(1);
  });

  it("needs a session and writes nothing without one", async () => {
    const before = (await env.FILES.list()).objects.length;
    const [versions] = await rows<{ n: number }>("SELECT count(*) AS n FROM document_versions");
    await errorOf(await post(null, PDF), 401, "UNAUTHENTICATED");
    expect((await env.FILES.list()).objects.length).toBe(before);
    expect(await rows("SELECT count(*) AS n FROM document_versions")).toEqual([versions]);
  });

  it("rejects bad headers and an empty body", async () => {
    const user = await newUser();
    await errorOf(await post(user, PDF, null), 400, "INVALID_INPUT");
    await errorOf(await post(user, PDF, null, { "X-Filename": "%E0%A4%A" }), 400, "INVALID_INPUT");
    await errorOf(await post(user, PDF, "folder/"), 400, "INVALID_INPUT");
    await errorOf(await post(user, PDF, "a".repeat(256)), 400, "INVALID_INPUT");
    await errorOf(await post(user, PDF, "a.pdf", { "X-Replace-Document-Id": "nope" }), 400, "INVALID_INPUT");
    await errorOf(await post(user, new Uint8Array(), "a.pdf"), 400, "INVALID_INPUT");
    await errorOf(await post(user, PDF, "a.pdf", { "Content-Encoding": "nope" }), 400, "INVALID_INPUT");
    expect(await totals(user)).toEqual(NOTHING);
  });

  it("refuses a body over 25 MB with 413", async () => {
    const user = await newUser();
    const big = new Uint8Array(LIMITS.maxFileBytes + 1).fill(0x61);
    const error = await errorOf(await post(user, big, "big.txt"), 413, "FILE_TOO_LARGE");
    expect(error.message).toContain("25 MB");
    expect(await totals(user)).toEqual(NOTHING);
  });

  it("stores the sniffed type for every accepted format", async () => {
    const user = await newUser();
    const cases: [Uint8Array, string, string][] = [
      [uniquePdf(), "a.bin", "application/pdf"],
      [zip(["[Content_Types].xml", "word/document.xml"]), "a.zip", DOCX],
      [zip(["[Content_Types].xml", "xl/workbook.xml"]), "a.xlsx", XLSX],
      [ole2("Workbook"), "a.xls", "application/vnd.ms-excel"],
      [ole2("Book"), "b.xls", "application/vnd.ms-excel"],
      [enc.encode("plain words\r\n\tmore \f words ü"), "a.txt", "text/plain"],
      [enc.encode("# Title\n"), "a.MD", "text/markdown"],
      [enc.encode("a,b\n1,2\n"), "a.csv", "text/csv"],
      [enc.encode("﻿ \n<!DOCTYPE HTML><p>x</p>"), "a.txt", "text/html"],
      [enc.encode("<p>fragment</p>"), "a.htm", "text/html"],
    ];
    for (const [bytes, name, mime] of cases) {
      const body = await uploaded(await post(user, bytes, name, { "Content-Type": "image/png" }));
      const [doc] = await rows<{ mime: string }>("SELECT mime FROM documents WHERE id = ?", body.documentId);
      expect({ name, mime: doc!.mime }).toEqual({ name, mime });
    }
  });

  it("refuses everything else with 415 and a list of accepted types", async () => {
    const user = await newUser();
    const bad: [Uint8Array, string][] = [
      [new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]), "x.pdf"],
      [new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), "x.pdf"],
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "x.pdf"],
      [zip(["readme.txt"]), "a.zip"],
      [zip(["[Content_Types].xml", "ppt/presentation.xml"]), "a.docx"],
      [enc.encode("PK\x03\x04 broken"), "a.docx"],
      [ole2("WordDocument"), "a.xls"],
      [new Uint8Array([0x61, 0x62, 0xff, 0xfe]), "a.txt"],
      [enc.encode("a\u0000b"), "a.txt"],
    ];
    for (const [bytes, name] of bad) {
      const res = await post(user, bytes, name, { "Content-Type": "application/pdf" });
      const error = await errorOf(res, 415, "UNSUPPORTED_TYPE");
      for (const type of ["PDF", "DOCX", "XLSX", "XLS", "TXT", "MD", "CSV", "HTML"]) {
        expect(error.message).toContain(type);
      }
    }
    expect(await totals(user)).toEqual(NOTHING);
  });

  it("replaces a document with version 2 and leaves the title and mime alone", async () => {
    const user = await newUser();
    const first = await uploaded(await post(user, PDF, "first.pdf"));
    const second = await uploaded(
      await post(user, enc.encode("new text"), "second.txt", { "X-Replace-Document-Id": first.documentId }),
    );
    expect(second).toMatchObject({ documentId: first.documentId, versionNo: 2 });
    const [doc] = await rows("SELECT title, mime, latest_version_no, active_version_id FROM documents WHERE id = ?", first.documentId);
    expect(doc).toEqual({ title: "first.pdf", mime: "application/pdf", latest_version_no: 2, active_version_id: null });
  });

  it("returns 404 and writes nothing when replacing another user's, a missing or a deleting document", async () => {
    const owner = await newUser();
    const other = await newUser();
    const first = await uploaded(await post(owner, PDF));
    const before = await totals(owner);
    const replace = { "X-Replace-Document-Id": first.documentId };
    await errorOf(await post(other, uniquePdf(), "a.pdf", replace), 404, "NOT_FOUND");
    await errorOf(
      await post(other, uniquePdf(), "a.pdf", { "X-Replace-Document-Id": "0".repeat(26) }),
      404,
      "NOT_FOUND",
    );
    expect(await totals(other)).toEqual(NOTHING);
    await env.DB.prepare("UPDATE documents SET state = 'deleting' WHERE id = ?").bind(first.documentId).run();
    await errorOf(await post(owner, uniquePdf(), "a.pdf", replace), 404, "NOT_FOUND");
    expect(await totals(owner)).toEqual(before);
  });

  it("never gives two parallel replacements the same version number", async () => {
    const user = await newUser();
    const first = await uploaded(await post(user, PDF));
    const replace = { "X-Replace-Document-Id": first.documentId };
    const all = await Promise.all([1, 2, 3].map(() => post(user, uniquePdf(), "a.pdf", replace)));
    for (const res of all) {
      if (res.status !== 202) await errorOf(res, 409, "VERSION_CONFLICT");
    }
    const created = all.filter((r) => r.status === 202).length;
    expect(created).toBeGreaterThanOrEqual(1);
    expect(await totals(user)).toMatchObject({ documents: 1, versions: 1 + created, objects: 1 + created });
  });

  it("refuses bytes identical to an active version unless allowed", async () => {
    const user = await newUser();
    const other = await newUser();
    const first = await uploaded(await post(user, PDF));
    // Not active yet, so not a duplicate.
    await uploaded(await post(user, PDF));
    await env.DB.prepare("UPDATE documents SET active_version_id = ? WHERE id = ?")
      .bind(first.versionId, first.documentId)
      .run();
    const before = await totals(user);
    const error = await errorOf(await post(user, PDF), 409, "DUPLICATE");
    expect(error.documentId).toBe(first.documentId);
    await errorOf(await post(user, PDF, "a.pdf", { "X-Allow-Duplicate": "true" }), 409, "DUPLICATE");
    expect(await totals(user)).toEqual(before);
    await uploaded(await post(other, PDF));
    await uploaded(await post(user, PDF, "a.pdf", { "X-Allow-Duplicate": "1" }));
  });

  it("ignores another workspace's active files and usage", async () => {
    const a = await newUser();
    const b = await newUser();
    const file = uniquePdf();
    const first = await uploaded(await post(a, file));
    await env.DB.prepare("UPDATE documents SET active_version_id = ? WHERE id = ?")
      .bind(first.versionId, first.documentId)
      .run();
    await seedDocuments(a, 1, LIMITS.maxWorkspaceBytes - file.length);
    await errorOf(await post(a, file), 409, "DUPLICATE");
    await errorOf(await post(a, uniquePdf()), 413, "STORAGE_LIMIT");
    await uploaded(await post(b, file));
  });

  it("limits uploads to 10 per minute per user", async () => {
    const user = await newUser();
    for (let i = 0; i < 10; i++) await uploaded(await post(user, uniquePdf()));
    await errorOf(await post(user, uniquePdf()), 429, "RATE_LIMITED");
  });

  it("refuses the 51st document but still allows a replacement", async () => {
    const user = await newUser();
    await seedDocuments(user, LIMITS.maxDocumentsPerWorkspace - 1);
    const last = await uploaded(await post(user, uniquePdf()));
    const error = await errorOf(await post(user, uniquePdf()), 429, "DOCUMENT_LIMIT");
    expect(error.message).toContain("50");
    await uploaded(await post(user, uniquePdf(), "a.pdf", { "X-Replace-Document-Id": last.documentId }));
    expect((await totals(user)).documents).toBe(50);
  });

  it("refuses to pass 500 MB, counting only versions that still have a file", async () => {
    const user = await newUser();
    const file = uniquePdf();
    await seedDocuments(user, 1, LIMITS.maxWorkspaceBytes - file.length);
    const first = await uploaded(await post(user, file));
    const error = await errorOf(await post(user, uniquePdf()), 413, "STORAGE_LIMIT");
    expect(error.message).toContain("500 MB");
    const replace = { "X-Replace-Document-Id": first.documentId };
    await errorOf(await post(user, uniquePdf(), "a.pdf", replace), 413, "STORAGE_LIMIT");
    await env.DB.prepare("UPDATE document_versions SET r2_key = NULL WHERE id = ?")
      .bind(`seedver-${user.workspaceId}-0`)
      .run();
    await uploaded(await post(user, uniquePdf()));
  });

  it("never passes the document limit under parallel uploads", async () => {
    const user = await newUser();
    await seedDocuments(user, LIMITS.maxDocumentsPerWorkspace - 2);
    const all = await Promise.all([1, 2, 3, 4, 5, 6].map(() => post(user, uniquePdf())));
    for (const res of all) {
      if (res.status !== 202) await errorOf(res, 429, "DOCUMENT_LIMIT");
    }
    const created = all.filter((r) => r.status === 202).length;
    const after = await totals(user);
    expect(after.documents).toBe(48 + created);
    expect(after.documents).toBeLessThanOrEqual(50);
    expect(after.objects).toBe(created);
  });

  it("never passes the storage limit under parallel uploads", async () => {
    const user = await newUser();
    const size = uniquePdf().length + 1;
    await seedDocuments(user, 1, LIMITS.maxWorkspaceBytes - 2 * size);
    const all = await Promise.all([1, 2, 3, 4, 5, 6].map(() => post(user, uniquePdf())));
    for (const res of all) {
      if (res.status !== 202) await errorOf(res, 413, "STORAGE_LIMIT");
    }
    const created = all.filter((r) => r.status === 202).length;
    const after = await totals(user);
    expect(after.bytes).toBeLessThanOrEqual(LIMITS.maxWorkspaceBytes);
    expect(after.objects).toBe(created);
    expect(after.versions).toBe(1 + created);
  });

  it("leaves no row and no object when the Workflow cannot start", async () => {
    const user = await newUser();
    createWorkflow.mockRejectedValueOnce(new Error("down"));
    await errorOf(await post(user, PDF), 503, "INGEST_UNAVAILABLE");
    expect(await totals(user)).toEqual(NOTHING);

    const first = await uploaded(await post(user, PDF));
    const before = await totals(user);
    createWorkflow.mockRejectedValueOnce(new Error("down"));
    const replace = { "X-Replace-Document-Id": first.documentId };
    await errorOf(await post(user, uniquePdf(), "a.pdf", replace), 503, "INGEST_UNAVAILABLE");
    expect(await totals(user)).toEqual(before);
  });

  it("a replacement whose Workflow cannot start leaves the recorded number at 1, and version 1 still activates", async () => {
    const user = await newUser();
    const first = await uploaded(await post(user, PDF));
    createWorkflow.mockRejectedValueOnce(new Error("down"));
    const replace = { "X-Replace-Document-Id": first.documentId };
    await errorOf(await post(user, uniquePdf(), "a.pdf", replace), 503, "INGEST_UNAVAILABLE");

    const [doc] = await rows<{ latest_version_no: number }>(
      "SELECT latest_version_no FROM documents WHERE id = ?",
      first.documentId,
    );
    expect(doc?.latest_version_no).toBe(1);
    expect(await activateVersion(await ctxOf(user), first.documentId, first.versionId)).toBe(true);
  });

  it("keeps a started version when a later write fails: the Workflow owns it and the upload still returns 202", async () => {
    const user = await newUser();
    const first = await uploaded(await post(user, PDF));
    const ctx = await ctxOf(user);
    // The Workflow activates its own version before the route's later writes run.
    createWorkflow.mockImplementationOnce(async (options) => {
      const { documentId, versionId } = (options as unknown as { params: { documentId: string; versionId: string } })
        .params;
      await activateVersion(ctx, documentId, versionId);
      return { id: "wf" } as WorkflowInstance;
    });
    // The route's write of workflow_instance_id fails after the Workflow has started.
    await env.DB.prepare(
      "CREATE TRIGGER fail_workflow_write BEFORE UPDATE OF workflow_instance_id ON document_versions BEGIN SELECT RAISE(ABORT, 'forced write failure'); END",
    ).run();
    try {
      const second = await uploaded(
        await post(user, uniquePdf(), "b.pdf", { "X-Replace-Document-Id": first.documentId }),
      );
      expect(second.versionNo).toBe(2);
      const [doc] = await rows<{ active_version_id: string; latest_version_no: number }>(
        "SELECT active_version_id, latest_version_no FROM documents WHERE id = ?",
        first.documentId,
      );
      expect(doc).toEqual({ active_version_id: second.versionId, latest_version_no: 2 });
      const [version] = await rows<{ status: string }>(
        "SELECT status FROM document_versions WHERE id = ?",
        second.versionId,
      );
      expect(version?.status).toBe("ready");
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS fail_workflow_write").run();
    }
  });
});

/** The workspace owner's context, for the repository calls a test makes directly. */
async function ctxOf(user: User): Promise<Ctx> {
  const [owner] = await rows<{ owner_user_id: string }>(
    "SELECT owner_user_id FROM workspaces WHERE id = ?",
    user.workspaceId,
  );
  return { userId: owner!.owner_user_id, workspaceId: user.workspaceId };
}

describe("GET /api/documents/:id/file", () => {
  it("streams the original with private headers, to its owner only", async () => {
    const user = await newUser();
    const other = await newUser();
    const bytes = new Uint8Array(3 * 1024 * 1024).fill(0x61);
    bytes.set(PDF);
    const doc = await uploaded(await post(user, bytes, "Q1 'draft' (ü).pdf"));
    const res = await getFile(user, doc.documentId);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-length")).toBe(String(bytes.length));
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-disposition")).toBe(
      "inline; filename*=UTF-8''Q1%20%27draft%27%20%28%C3%BC%29.pdf",
    );
    expect(res.headers.get("content-security-policy")).toBeNull();
    const got = new Uint8Array(await res.arrayBuffer());
    expect(got.length).toBe(bytes.length);
    expect(await crypto.subtle.digest("SHA-256", got)).toEqual(await crypto.subtle.digest("SHA-256", bytes));

    await errorOf(await getFile(other, doc.documentId), 404, "NOT_FOUND");
    await errorOf(await getFile(user, "0".repeat(26)), 404, "NOT_FOUND");
    await errorOf(await getFile(null, doc.documentId), 401, "UNAUTHENTICATED");
  });

  it("serves HTML as a sandboxed attachment", async () => {
    const user = await newUser();
    const html = "<html><script>alert(1)</script></html>";
    const doc = await uploaded(await post(user, enc.encode(html), "page.html"));
    const res = await getFile(user, doc.documentId);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''page.html");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe(html);
  });

  it("serves the active version, else the newest, and 404s without a file", async () => {
    const user = await newUser();
    const first = await uploaded(await post(user, enc.encode("one"), "a.txt"));
    const replace = { "X-Replace-Document-Id": first.documentId };
    await uploaded(await post(user, enc.encode("two"), "a.txt", replace));
    expect(await (await getFile(user, first.documentId)).text()).toBe("two");
    await env.DB.prepare("UPDATE documents SET active_version_id = ? WHERE id = ?")
      .bind(first.versionId, first.documentId)
      .run();
    expect(await (await getFile(user, first.documentId)).text()).toBe("one");

    await env.FILES.delete(`ws/${user.workspaceId}/doc/${first.documentId}/v/${first.versionId}/original`);
    await errorOf(await getFile(user, first.documentId), 404, "NOT_FOUND");
    await env.DB.prepare("UPDATE document_versions SET r2_key = NULL WHERE id = ?").bind(first.versionId).run();
    await errorOf(await getFile(user, first.documentId), 404, "NOT_FOUND");
    await env.DB.prepare("UPDATE documents SET state = 'deleting' WHERE id = ?").bind(first.documentId).run();
    await errorOf(await getFile(user, first.documentId), 404, "NOT_FOUND");
  });
});
