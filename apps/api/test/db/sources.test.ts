import { env, exports } from "cloudflare:workers";
import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiErrorSchema,
  CreateSourceResponseSchema,
  DeleteSourceResponseSchema,
  DeletionReceiptSchema,
  DocumentListResponseSchema,
  SourceListResponseSchema,
  SourceSchema,
  SyncSourceResponseSchema,
} from "@docchat/shared";
import { FakeOcrProvider } from "@docchat/providers/fakes";
import { setIngestDepsForTests } from "../../src/lib/ingest-deps";
import { newId } from "../../src/lib/ids";
import { markSourceDeleting } from "../../src/db/repos/sources";
import { setImportFetchForTests } from "../../src/lib/ssrf";
import {
  chunkRowsOf,
  FakeVectorStore,
  makeTextPdf,
  newUser,
  rows,
  TestEmbedder,
  versionState,
  waitUntil,
  type User,
} from "./ingest-helpers";

const BASE = "http://localhost:8787";
const UNKNOWN_ULID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const MB = 1024 * 1024;

const PAGE_HTML = `<!doctype html><html><head><title>Guide</title><script>SCRIPTTEXT</script><style>.x{}</style></head>
<body><header>HEADTEXT</header><nav>NAVTEXT</nav><main><h1>Guide</h1><h2>Fees</h2><p>The monthly fee is 42 units.</p></main><footer>FOOTTEXT</footer></body></html>`;

// ---- fake outbound fetch: serves fixed responses by URL, records every request, 404 for the rest ----

const pages = new Map<string, () => Response>();
const requested: { url: string; headers: Headers }[] = [];

const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  requested.push({ url, headers: new Headers(init?.headers) });
  const page = pages.get(url);
  return page ? page() : new Response("Not found", { status: 404 });
};

function servePage(url: string, html: string): void {
  pages.set(url, () => new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
}

function redirectTo(url: string, location: string): void {
  pages.set(url, () => new Response(null, { status: 302, headers: { Location: location } }));
}

let pageNo = 0;
/** A public-looking URL no other test uses. */
function uniqueUrl(stem = "guide"): string {
  pageNo += 1;
  return `https://docs.example.com/${stem}-${pageNo}`;
}

/** Test converter: headings and paragraphs become Markdown lines, every other tag is dropped. */
class HtmlTestConverter {
  async toMarkdown(bytes: Uint8Array, _mimeType: string): Promise<string> {
    return new TextDecoder()
      .decode(bytes)
      .replace(/<h1[^>]*>/gi, "\n# ")
      .replace(/<h2[^>]*>/gi, "\n## ")
      .replace(/<\/?(p|li|h[1-6])[^>]*>/gi, "\n\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&");
  }
}

// ---- workflows: one introspection session per workflow per test ----

let sessions: WorkflowIntrospector[] = [];
let vectors: FakeVectorStore;
let embedder: TestEmbedder;
let logSpy: ReturnType<typeof spyOnLog>;

function spyOnLog() {
  return vi.spyOn(console, "log").mockImplementation(() => {});
}

interface Watch {
  sync: WorkflowIntrospector;
  ingest: WorkflowIntrospector;
}

async function watchWorkflows(): Promise<Watch> {
  const sync = await introspectWorkflow(env.SYNC_WF);
  const ingest = await introspectWorkflow(env.INGEST_WF);
  sessions.push(sync, ingest);
  return { sync, ingest };
}

/** Waits for the newest sync run, then for the newest ingest run (the one it started, if any). */
async function settle(w: Watch): Promise<void> {
  const [sync] = (await w.sync.get()).slice(-1);
  await sync?.waitForStatus("complete");
  const [ingest] = (await w.ingest.get()).slice(-1);
  await ingest?.waitForStatus("complete");
}

beforeEach(() => {
  pages.clear();
  requested.length = 0;
  vectors = new FakeVectorStore();
  embedder = new TestEmbedder();
  setImportFetchForTests(fakeFetch);
  setIngestDepsForTests(() => ({
    parse: { ocr: new FakeOcrProvider(), converter: new HtmlTestConverter() },
    embedder,
    vectors,
  }));
  logSpy = spyOnLog();
});

afterEach(async () => {
  for (const session of sessions) await session.dispose();
  sessions = [];
  setImportFetchForTests(null);
  setIngestDepsForTests(null);
  logSpy.mockRestore();
});

// ---- HTTP helpers ----

function api(user: User, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { Origin: BASE, "CF-Connecting-IP": user.ip, Cookie: user.cookie };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return exports.default.fetch(
    new Request(BASE + "/api" + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

function createSource(user: User, url: string): Promise<Response> {
  return api(user, "POST", "/sources", { type: "url", url });
}

/** Creates a URL source and checks it was accepted. */
async function importUrl(user: User, url: string): Promise<string> {
  const res = await createSource(user, url);
  expect(res.status).toBe(202);
  return CreateSourceResponseSchema.parse(await res.json()).sourceId;
}

async function errorCodeOf(res: Response): Promise<string> {
  return ApiErrorSchema.parse(await res.json()).error.code;
}

async function documentsOf(sourceId: string) {
  return rows<{ id: string; external_id: string; mime: string; title: string; state: string; active_version_id: string | null }>(
    "SELECT id, external_id, mime, title, state, active_version_id FROM documents WHERE source_id = ?",
    sourceId,
  );
}

async function versionCountOf(documentId: string): Promise<number> {
  const [row] = await rows<{ n: number }>("SELECT COUNT(*) AS n FROM document_versions WHERE document_id = ?", documentId);
  return row?.n ?? 0;
}

async function sourceStateOf(sourceId: string) {
  const [row] = await rows<{ status: string; last_error: string | null; last_synced_at: number | null }>(
    "SELECT status, last_error, last_synced_at FROM sources WHERE id = ?",
    sourceId,
  );
  return row;
}

/** An uploads source and document rows, inserted directly, for quota tests. */
async function seedDocuments(user: User, count: number): Promise<string[]> {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO sources (id, workspace_id, type, name, created_at) VALUES (?, ?, 'upload', 'Uploads', 1)",
  )
    .bind(user.workspaceId, user.workspaceId)
    .run();
  const now = Date.now();
  const ids = Array.from({ length: count }, () => newId());
  // A count of 0 still makes the Uploads source above; D1 refuses an empty batch.
  if (ids.length > 0) {
    await env.DB.batch(
      ids.map((id, i) =>
        env.DB.prepare(
          "INSERT INTO documents (id, workspace_id, source_id, external_id, title, mime, latest_version_no, state, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, 'application/pdf', 0, 'active', ?, ?)",
        ).bind(id, user.workspaceId, user.workspaceId, `Seed ${i}`, now, now),
      ),
    );
  }
  return ids;
}

describe("POST /api/sources", { timeout: 30_000 }, () => {
  it("refuses private, local, non-web and malformed addresses and creates no source", async () => {
    const user = await newUser();
    const cases: [string, string][] = [
      ["http://127.0.0.1/", "URL_BLOCKED"],
      ["http://169.254.169.254/", "URL_BLOCKED"],
      ["ftp://example.com/", "URL_BLOCKED"],
      ["http://localhost:8080/", "URL_BLOCKED"],
      ["not a web address", "URL_INVALID"],
    ];
    for (const [url, code] of cases) {
      const res = await createSource(user, url);
      expect(res.status, url).toBe(400);
      expect(await errorCodeOf(res), url).toBe(code);
    }
    const crawl = await api(user, "POST", "/sources", { type: "crawl", url: "https://docs.example.com/" });
    expect(crawl.status).toBe(400);
    expect(await rows("SELECT id FROM sources WHERE workspace_id = ? AND type = 'url'", user.workspaceId)).toHaveLength(0);
  });

  it("refuses an address that is too long once encoded: 400 with the message, no source and no sync", async () => {
    const user = await newUser();
    const syncStart = vi.spyOn(env.SYNC_WF, "create");
    // 824 characters typed; each space is encoded as %20, so the normalised address is over 2048.
    const res = await createSource(user, `https://docs.example.com/guide?q=${" ".repeat(800)}x`);

    expect(res.status).toBe(400);
    expect(ApiErrorSchema.parse(await res.json()).error.message).toBe(
      "This web address is too long. The limit is 2048 characters after special characters are encoded.",
    );
    expect(await rows("SELECT id FROM sources WHERE workspace_id = ? AND type = 'url'", user.workspaceId)).toHaveLength(0);
    expect(syncStart).not.toHaveBeenCalled();
    syncStart.mockRestore();
  });

  it("imports a page as a document with page chrome removed, and lists the source", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const url = uniqueUrl();
    servePage(url, PAGE_HTML);

    const sourceId = await importUrl(user, url);
    await settle(w);

    const [doc] = await documentsOf(sourceId);
    expect(doc).toMatchObject({ external_id: url, mime: "text/html", title: "Guide", state: "active" });
    expect(doc?.active_version_id).toBeTruthy();
    const activeId = doc?.active_version_id ?? "";
    expect((await versionState(activeId)).status).toBe("ready");

    const chunks = await chunkRowsOf(activeId);
    const indexed = chunks.map((c) => `${c.text}\n${c.heading_path ?? ""}`).join("\n");
    for (const marker of ["NAVTEXT", "HEADTEXT", "FOOTTEXT", "SCRIPTTEXT"]) {
      expect(indexed).not.toContain(marker);
    }
    expect(chunks.some((c) => (c.heading_path ?? "").includes("Fees") && c.text.includes("42"))).toBe(true);

    const sent = requested.find((r) => r.url === url);
    expect(sent?.headers.get("User-Agent")).toBe("DocChatBot/1.0");

    const list = SourceListResponseSchema.parse(await (await api(user, "GET", "/sources")).json());
    const item = list.items.find((s) => s.id === sourceId);
    expect(item).toMatchObject({ url, status: "idle", documentCount: 1 });
    expect(item?.lastSyncedAt).toBeTypeOf("number");
  });

  it("keeps the text of a form-wrapped page and of an article whose title is in its header", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const url = uniqueUrl("form-wrapped");
    servePage(
      url,
      `<!doctype html><html><head><title>Policy</title></head><body><header>BANNERTEXT</header><form id="f"><main><article><header><h1>Policy</h1></header><h2>Fees</h2><p>The fee is 42 units.</p></article></main></form></body></html>`,
    );

    const sourceId = await importUrl(user, url);
    await settle(w);

    const [doc] = await documentsOf(sourceId);
    expect(doc?.active_version_id).toBeTruthy();
    const chunks = await chunkRowsOf(doc?.active_version_id ?? "");
    expect(chunks.some((c) => c.text.includes("42"))).toBe(true);
    expect(chunks.some((c) => (c.heading_path ?? "").includes("Policy"))).toBe(true);
    for (const c of chunks) expect(`${c.text}\n${c.heading_path ?? ""}`).not.toContain("BANNERTEXT");
  });

  it("shows a page with no readable text as an error, and makes no document", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const url = uniqueUrl("nav-only");
    servePage(url, "<!doctype html><html><head><title>Menu</title></head><body><nav>NAVTEXT</nav></body></html>");

    const sourceId = await importUrl(user, url);
    await settle(w);

    expect(await sourceStateOf(sourceId)).toMatchObject({
      status: "error",
      last_error: "The page has no readable text.",
    });
    expect(await documentsOf(sourceId)).toHaveLength(0);
  });

  it("skips unchanged content, and makes version 2 when the page changes", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const url = uniqueUrl();
    servePage(url, PAGE_HTML);
    const sourceId = await importUrl(user, url);
    await settle(w);
    const [doc] = await documentsOf(sourceId);
    if (!doc) throw new Error("document missing");
    expect(await versionCountOf(doc.id)).toBe(1);

    const same = await api(user, "POST", `/sources/${sourceId}/sync`);
    expect(same.status).toBe(202);
    expect(SyncSourceResponseSchema.parse(await same.json()).sourceId).toBe(sourceId);
    await settle(w);
    expect(await versionCountOf(doc.id)).toBe(1);

    servePage(url, PAGE_HTML.replace("42", "43"));
    const changed = await api(user, "POST", `/sources/${sourceId}/sync`);
    expect(changed.status).toBe(202);
    await settle(w);
    expect(await versionCountOf(doc.id)).toBe(2);
    const [v2] = await rows<{ id: string }>(
      "SELECT id FROM document_versions WHERE document_id = ? AND version_no = 2",
      doc.id,
    );
    const [current] = await rows<{ active_version_id: string | null }>(
      "SELECT active_version_id FROM documents WHERE id = ?",
      doc.id,
    );
    expect(v2).toBeDefined();
    expect(current?.active_version_id).toBe(v2?.id);
    expect((await versionState(v2?.id ?? "")).status).toBe("ready");
  });

  it("imports a PDF link as a PDF document", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const url = uniqueUrl("pdf");
    pages.set(
      url,
      () => new Response(makeTextPdf(["Pricing schedule for 2026."]), { headers: { "Content-Type": "application/octet-stream" } }),
    );
    const sourceId = await importUrl(user, url);
    await settle(w);

    const [doc] = await documentsOf(sourceId);
    expect(doc).toMatchObject({ external_id: url, mime: "application/pdf", state: "active" });
    expect((await versionState(doc?.active_version_id ?? "")).status).toBe("ready");
  });

  it("reports an oversized page on the source and creates no document", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const url = uniqueUrl("big");
    const size = 10 * MB + 1;
    pages.set(
      url,
      () =>
        new Response(new Uint8Array(size), {
          headers: { "Content-Type": "text/html", "Content-Length": String(size) },
        }),
    );
    const sourceId = await importUrl(user, url);
    await settle(w);

    expect(await sourceStateOf(sourceId)).toMatchObject({
      status: "error",
      last_error: "The page is larger than 10 MB.",
    });
    expect(await documentsOf(sourceId)).toHaveLength(0);
  });

  it("reports too many redirects on the source and creates no document", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const first = uniqueUrl("hop");
    // Six redirects in a row: the sixth is refused before it is followed.
    for (let i = 0; i < 6; i += 1) {
      redirectTo(i === 0 ? first : `${first}-${i}`, `${first}-${i + 1}`);
    }
    servePage(`${first}-6`, PAGE_HTML);
    const sourceId = await importUrl(user, first);
    await settle(w);

    expect(await sourceStateOf(sourceId)).toMatchObject({
      status: "error",
      last_error: "The page redirected more than 5 times.",
    });
    expect(await documentsOf(sourceId)).toHaveLength(0);
  });

  it("refuses a redirect to a private address without requesting it", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const url = uniqueUrl("private-hop");
    redirectTo(url, "http://10.0.0.1/");
    const sourceId = await importUrl(user, url);
    await settle(w);

    expect(await sourceStateOf(sourceId)).toMatchObject({
      status: "error",
      last_error: "This address cannot be imported. Use a public http or https page.",
    });
    expect(requested.some((r) => r.url.includes("10.0.0.1"))).toBe(false);
    expect(await documentsOf(sourceId)).toHaveLength(0);
  });

  it("allows 10 URL imports a minute per user and refuses the 11th with 429", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    for (let i = 0; i < 10; i += 1) {
      const res = await createSource(user, uniqueUrl("rate"));
      expect(res.status, `import ${i + 1}`).toBe(202);
    }
    const eleventh = await createSource(user, uniqueUrl("rate"));
    expect(eleventh.status).toBe(429);
    expect(await errorCodeOf(eleventh)).toBe("RATE_LIMITED");

    // Every started run ends before the test does, so none fetches after the fake is removed.
    for (const instance of await w.sync.get()) await instance.waitForStatus("complete");
  });

  it("refuses a new source once the workspace holds 50 documents", async () => {
    const user = await newUser();
    await seedDocuments(user, 50);
    const res = await createSource(user, uniqueUrl("full"));
    expect(res.status).toBe(429);
    expect(await errorCodeOf(res)).toBe("DOCUMENT_LIMIT");
    expect(await rows("SELECT id FROM sources WHERE workspace_id = ? AND type = 'url'", user.workspaceId)).toHaveLength(0);
  });

  it("ends an import with the storage message when its bytes would pass 500 MB", async () => {
    const user = await newUser();
    const [seeded] = await seedDocuments(user, 1);
    // A stored version of 500 MB: it counts against the workspace even though no object exists for it.
    await env.DB.prepare(
      "INSERT INTO document_versions (id, workspace_id, document_id, version_no, filename, r2_key, sha256, size_bytes, status, progress, pages_done, created_at) VALUES (?, ?, ?, 1, 'seed.pdf', 'seed/none', 'seed', ?, 'ready', 100, 0, ?)",
    )
      .bind(newId(), user.workspaceId, seeded, 500 * MB, Date.now())
      .run();
    const w = await watchWorkflows();
    const url = uniqueUrl("storage");
    servePage(url, PAGE_HTML);
    const sourceId = await importUrl(user, url);
    await settle(w);

    expect(await sourceStateOf(sourceId)).toMatchObject({
      status: "error",
      last_error: "This page would pass your 500 MB storage limit. Delete a document first.",
    });
    expect(await rows("SELECT id FROM documents WHERE external_id = ?", url)).toHaveLength(0);
  });
});

describe("POST /api/sources/:id/sync", { timeout: 30_000 }, () => {
  it("answers 404 for another workspace's source and for unknown ids", async () => {
    const owner = await newUser();
    const other = await newUser();
    const sourceId = newId();
    await env.DB.prepare(
      "INSERT INTO sources (id, workspace_id, type, name, config_json, created_at) VALUES (?, ?, 'url', 'docs', ?, 1)",
    )
      .bind(sourceId, owner.workspaceId, JSON.stringify({ url: "https://docs.example.com/" }))
      .run();

    const foreign = await api(other, "POST", `/sources/${sourceId}/sync`);
    expect(foreign.status).toBe(404);
    expect(await errorCodeOf(foreign)).toBe("NOT_FOUND");
    const unknown = await api(other, "POST", `/sources/${UNKNOWN_ULID}/sync`);
    expect(unknown.status).toBe(404);
    const malformed = await api(other, "POST", "/sources/not-an-id/sync");
    expect(malformed.status).toBe(404);
    expect(await sourceStateOf(sourceId)).toMatchObject({ status: "idle" });
  });

  it("ends a sync of a source whose page is being deleted as idle, not syncing", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const url = uniqueUrl("sync-deleting");
    servePage(url, PAGE_HTML);
    const sourceId = await importUrl(user, url);
    await settle(w);
    await env.DB.prepare("UPDATE documents SET state = 'deleting' WHERE source_id = ?").bind(sourceId).run();

    const res = await api(user, "POST", `/sources/${sourceId}/sync`);
    expect(res.status).toBe(202);
    await settle(w);

    expect(await sourceStateOf(sourceId)).toMatchObject({ status: "idle" });
  });
});

describe("source logs", { timeout: 30_000 }, () => {
  it("logs no URL, host, title or page text, on a success or on an error", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const url = uniqueUrl("private-log");
    servePage(url, PAGE_HTML);
    await importUrl(user, url);
    await settle(w);

    const failingUrl = uniqueUrl("log-big");
    const size = 10 * MB + 1;
    pages.set(
      failingUrl,
      () => new Response(new Uint8Array(size), { headers: { "Content-Type": "text/html", "Content-Length": String(size) } }),
    );
    await importUrl(user, failingUrl);
    await settle(w);

    const lines = logSpy.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes('"event":"sync.done"'))).toBe(true);
    const forbidden = [url, failingUrl, "docs.example.com", "Guide", "monthly fee", "NAVTEXT", "HEADTEXT", "FOOTTEXT", "SCRIPTTEXT"];
    for (const line of lines) {
      for (const text of forbidden) expect(line).not.toContain(text);
    }
  });
});

// ---- PATCH and DELETE /api/sources/:id ----

/** A URL source row inserted directly, so no import Workflow runs for it. */
async function seedUrlSource(user: User, name = "docs"): Promise<string> {
  const sourceId = newId();
  await env.DB.prepare(
    "INSERT INTO sources (id, workspace_id, type, name, config_json, created_at) VALUES (?, ?, 'url', ?, ?, 1)",
  )
    .bind(sourceId, user.workspaceId, name, JSON.stringify({ url: "https://docs.example.com/" }))
    .run();
  return sourceId;
}

/** A document of a URL source left in the 'deleting' state, with no Workflow started for it. */
async function seedDeletingDocument(user: User, sourceId: string): Promise<string> {
  const documentId = newId();
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO documents (id, workspace_id, source_id, external_id, title, mime, latest_version_no, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'Seeded', 'text/html', 0, 'deleting', ?, ?)",
  )
    .bind(documentId, user.workspaceId, sourceId, `https://docs.example.com/${documentId}`, now, now)
    .run();
  return documentId;
}

/** A 'running' receipt for a document, as a delete that has begun leaves it. */
async function seedRunningReceipt(user: User, documentId: string): Promise<string> {
  const receiptId = newId();
  await env.DB.prepare(
    "INSERT INTO deletion_receipts (id, workspace_id, target_type, target_id, status, counts_json, started_at, verified_at) VALUES (?, ?, 'document', ?, 'running', NULL, ?, NULL)",
  )
    .bind(receiptId, user.workspaceId, documentId, Date.now())
    .run();
  return receiptId;
}

/** Arms the delete and sync Workflows of this test for the source delete: sleeps are off, so the purge's rounds run at once. */
async function watchSourceDelete(w: Watch): Promise<WorkflowIntrospector> {
  const deletes = await introspectWorkflow(env.DELETE_WF);
  sessions.push(deletes);
  await deletes.modifyAll(async (m) => {
    await m.disableSleeps();
  });
  await w.sync.modifyAll(async (m) => {
    await m.disableSleeps();
  });
  return deletes;
}

async function receiptOf(user: User, receiptId: string) {
  const res = await api(user, "GET", `/receipts/${receiptId}`);
  expect(res.status).toBe(200);
  return DeletionReceiptSchema.parse(await res.json());
}

describe("PATCH /api/sources/:id", { timeout: 30_000 }, () => {
  it("renames a source and sets autoSync, and answers the updated source", async () => {
    const user = await newUser();
    const sourceId = await seedUrlSource(user);

    const res = await api(user, "PATCH", `/sources/${sourceId}`, { name: "Team guide", autoSync: true });
    expect(res.status).toBe(200);
    expect(SourceSchema.parse(await res.json())).toMatchObject({
      id: sourceId,
      name: "Team guide",
      autoSync: true,
      url: "https://docs.example.com/",
      documentCount: 0,
    });
    const [row] = await rows<{ name: string; auto_sync: number }>("SELECT name, auto_sync FROM sources WHERE id = ?", sourceId);
    expect(row).toMatchObject({ name: "Team guide", auto_sync: 1 });
  });

  it("refuses an empty change with 400 and changes nothing", async () => {
    const user = await newUser();
    const sourceId = await seedUrlSource(user);

    const res = await api(user, "PATCH", `/sources/${sourceId}`, {});
    expect(res.status).toBe(400);
    expect(await errorCodeOf(res)).toBe("VALIDATION");
    const [row] = await rows<{ name: string }>("SELECT name FROM sources WHERE id = ?", sourceId);
    expect(row?.name).toBe("docs");
  });

  it("answers 404 for another workspace's source, an unknown id and a malformed id, and changes nothing", async () => {
    const owner = await newUser();
    const other = await newUser();
    const sourceId = await seedUrlSource(owner);

    const foreign = await api(other, "PATCH", `/sources/${sourceId}`, { name: "Hijacked" });
    expect(foreign.status).toBe(404);
    expect(await errorCodeOf(foreign)).toBe("NOT_FOUND");
    expect((await api(other, "PATCH", `/sources/${UNKNOWN_ULID}`, { name: "x" })).status).toBe(404);
    expect((await api(other, "PATCH", "/sources/not-an-id", { name: "x" })).status).toBe(404);
    const [row] = await rows<{ name: string }>("SELECT name FROM sources WHERE id = ?", sourceId);
    expect(row?.name).toBe("docs");
  });
});

describe("DELETE /api/sources/:id", { timeout: 30_000 }, () => {
  it("answers 404 for another workspace's source and for unknown or malformed ids, and changes nothing", async () => {
    const owner = await newUser();
    const other = await newUser();
    const sourceId = await seedUrlSource(owner);

    const cases: [string, string][] = [
      [`/sources/${sourceId}`, "foreign"],
      [`/sources/${UNKNOWN_ULID}`, "unknown"],
      ["/sources/not-an-id", "malformed"],
    ];
    for (const [path, label] of cases) {
      const res = await api(other, "DELETE", path);
      expect(res.status, label).toBe(404);
      expect(await errorCodeOf(res), label).toBe("NOT_FOUND");
    }
    const [row] = await rows<{ config_json: string }>("SELECT config_json FROM sources WHERE id = ?", sourceId);
    expect(row?.config_json).not.toContain("deleting");
  });

  it("refuses to delete the Uploads source with 400 NOT_DELETABLE", async () => {
    const user = await newUser();
    // The workspace's Uploads source, with no documents.
    await seedDocuments(user, 0);

    const res = await api(user, "DELETE", `/sources/${user.workspaceId}`);
    expect(res.status).toBe(400);
    expect(await errorCodeOf(res)).toBe("NOT_DELETABLE");
    const [row] = await rows<{ config_json: string }>("SELECT config_json FROM sources WHERE id = ?", user.workspaceId);
    expect(row?.config_json).not.toContain("deleting");
  });

  it("deletes a page source and its document: hidden at once, receipt verified, source row removed", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const deletes = await watchSourceDelete(w);
    const url = uniqueUrl("removed");
    servePage(url, PAGE_HTML);
    const sourceId = await importUrl(user, url);
    await settle(w);
    const [doc] = await documentsOf(sourceId);
    expect(doc).toBeDefined();

    const res = await api(user, "DELETE", `/sources/${sourceId}`);
    expect(res.status).toBe(202);
    const { receiptIds } = DeleteSourceResponseSchema.parse(await res.json());
    expect(receiptIds).toHaveLength(1);
    const [receiptId] = receiptIds;
    if (!receiptId) throw new Error("no receipt");

    // Hidden at once: the list, sync, PATCH and the document list no longer show it.
    const list = SourceListResponseSchema.parse(await (await api(user, "GET", "/sources")).json());
    expect(list.items.map((s) => s.id)).not.toContain(sourceId);
    expect((await api(user, "POST", `/sources/${sourceId}/sync`)).status).toBe(404);
    expect((await api(user, "PATCH", `/sources/${sourceId}`, { name: "Renamed" })).status).toBe(404);
    const documents = DocumentListResponseSchema.parse(await (await api(user, "GET", "/documents")).json());
    expect(documents.items.map((d) => d.id)).not.toContain(doc?.id);

    // The delete flow removes the document; the purge then removes the source row.
    for (const instance of await deletes.get()) await instance.waitForStatus("complete");
    await waitUntil(async () => (await receiptOf(user, receiptId)).status === "verified", `receipt ${receiptId}`);
    const receipt = await receiptOf(user, receiptId);
    expect(receipt).toMatchObject({ id: receiptId, targetType: "document", targetId: doc?.id, status: "verified" });

    for (const instance of await w.sync.get()) await instance.waitForStatus("complete");
    expect(await rows("SELECT id FROM documents WHERE source_id = ?", sourceId)).toHaveLength(0);
    expect(await rows("SELECT id FROM sources WHERE id = ?", sourceId)).toHaveLength(0);

    // The source is gone for good: a repeat DELETE finds nothing.
    expect((await api(user, "DELETE", `/sources/${sourceId}`)).status).toBe(404);
  });

  it("a repeat DELETE of a source being deleted returns the same receipts and starts nothing new", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const deletes = await watchSourceDelete(w);
    // A source whose document is already being deleted, with its receipt running.
    const sourceId = await seedUrlSource(user);
    const documentId = await seedDeletingDocument(user, sourceId);
    const receiptId = await seedRunningReceipt(user, documentId);

    const first = DeleteSourceResponseSchema.parse(await (await api(user, "DELETE", `/sources/${sourceId}`)).json());
    expect(first.receiptIds).toEqual([receiptId]);
    const second = await api(user, "DELETE", `/sources/${sourceId}`);
    expect(second.status).toBe(202);
    expect(DeleteSourceResponseSchema.parse(await second.json()).receiptIds).toEqual(first.receiptIds);

    // The document still exists, no delete instance was started for it, and the receipt rows did not multiply.
    expect(await rows("SELECT id FROM documents WHERE id = ?", documentId)).toHaveLength(1);
    expect(await deletes.get()).toHaveLength(0);
    expect(await rows("SELECT id FROM deletion_receipts WHERE target_id = ?", documentId)).toHaveLength(1);
    expect((await api(user, "PATCH", `/sources/${sourceId}`, { name: "Renamed" })).status).toBe(404);

    // Both purges end, each having found the document still present.
    for (const instance of await w.sync.get()) await instance.waitForStatus("complete");
    expect(await rows("SELECT id FROM sources WHERE id = ?", sourceId)).toHaveLength(1);
  });
});

describe("purge of a source", { timeout: 30_000 }, () => {
  it("never removes a source that is not marked deleting", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    const sourceId = await seedUrlSource(user);

    await env.SYNC_WF.create({ id: newId(), params: { workspaceId: user.workspaceId, sourceId, mode: "purge" } });
    for (const instance of await w.sync.get()) await instance.waitForStatus("complete");

    expect(await rows("SELECT id FROM sources WHERE id = ?", sourceId)).toHaveLength(1);
    expect((await api(user, "GET", "/sources")).status).toBe(200);
  });

  it("deletes an active document that a racing sync left in a deleting source, then removes the source", async () => {
    const user = await newUser();
    const w = await watchWorkflows();
    await watchSourceDelete(w);
    const sourceId = await seedUrlSource(user);
    await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = ?")
      .bind(JSON.stringify({ url: "https://docs.example.com/", deleting: true }), sourceId)
      .run();
    // A document a sync made after the delete began: active, with no receipt yet.
    const documentId = newId();
    await env.DB.prepare(
      "INSERT INTO documents (id, workspace_id, source_id, external_id, title, mime, latest_version_no, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'Racing', 'text/html', 0, 'active', 1, 1)",
    )
      .bind(documentId, user.workspaceId, sourceId, `https://docs.example.com/${documentId}`)
      .run();

    await env.SYNC_WF.create({ id: newId(), params: { workspaceId: user.workspaceId, sourceId, mode: "purge" } });
    // The purge began the document's deletion, and its delete flow verifies it. The purge runs asynchronously, so poll the receipt.
    await waitUntil(async () => {
      const [receipt] = await rows<{ status: string }>(
        "SELECT status FROM deletion_receipts WHERE target_id = ?",
        documentId,
      );
      return receipt?.status === "verified";
    }, "racing document receipt");
    expect(await rows("SELECT id FROM deletion_receipts WHERE target_id = ?", documentId)).toHaveLength(1);
    expect(await rows("SELECT id FROM documents WHERE id = ?", documentId)).toHaveLength(0);

    // A purge that ran out of rounds before the delete finished is followed by a repeat DELETE, which starts another.
    for (const instance of await w.sync.get()) await instance.waitForStatus("complete");
    if ((await rows("SELECT id FROM sources WHERE id = ?", sourceId)).length > 0) {
      expect((await api(user, "DELETE", `/sources/${sourceId}`)).status).toBe(202);
      for (const instance of await w.sync.get()) await instance.waitForStatus("complete");
    }
    expect(await rows("SELECT id FROM sources WHERE id = ?", sourceId)).toHaveLength(0);
  });
});

describe("markSourceDeleting", { timeout: 30_000 }, () => {
  it("keeps every key of the stored config and adds the deleting mark", async () => {
    const user = await newUser();
    const sourceId = newId();
    await env.DB.prepare(
      "INSERT INTO sources (id, workspace_id, type, name, config_json, created_at) VALUES (?, ?, 'url', 'docs', ?, 1)",
    )
      .bind(sourceId, user.workspaceId, JSON.stringify({ url: "https://docs.example.com/", note: "kept" }))
      .run();

    expect(await markSourceDeleting({ workspaceId: user.workspaceId, userId: "" }, sourceId)).toBe(true);
    const [row] = await rows<{ config_json: string }>("SELECT config_json FROM sources WHERE id = ?", sourceId);
    expect(JSON.parse(row?.config_json ?? "null")).toEqual({
      url: "https://docs.example.com/",
      note: "kept",
      deleting: true,
    });
  });
});
