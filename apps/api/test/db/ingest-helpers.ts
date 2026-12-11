import { env, exports } from "cloudflare:workers";
import { introspectWorkflow, type WorkflowInstanceIntrospector, type WorkflowIntrospector } from "cloudflare:test";
import { expect } from "vitest";
import { UploadResponseSchema, type UploadResponse } from "@docchat/shared";
import { FakeEmbeddingProvider, FakeMarkdownConverter, FakeOcrProvider } from "@docchat/providers/fakes";
import type { ChunkVector, ChunkVectorMetadata, VectorStore } from "../../src/lib/vectors";
import type { EmbeddingProvider } from "@docchat/providers";
import type { IngestDeps } from "../../src/lib/ingest-deps";

const BASE = "http://localhost:8787";
let counter = 0;

export interface User {
  cookie: string;
  ip: string;
  workspaceId: string;
}

function cookiePairs(res: Response): string[] {
  return res.headers.getSetCookie().map((c) => c.split(";")[0] ?? "");
}

export async function newUser(): Promise<User> {
  counter += 1;
  const clientIp = `10.7.${Math.floor(counter / 250)}.${counter % 250}`;
  const headers = { "CF-Connecting-IP": clientIp, Origin: BASE, "Content-Type": "application/json" };
  const passRes = await exports.default.fetch(
    new Request(BASE + "/api/auth-ext/turnstile", { method: "POST", headers, body: JSON.stringify({ token: "t" }) }),
  );
  const pass = cookiePairs(passRes).find((p) => p.startsWith("docchat_turnstile=")) ?? "";
  const email = `ingest${counter}-${Date.now()}@example.test`;
  const res = await exports.default.fetch(
    new Request(BASE + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { ...headers, Cookie: pass },
      body: JSON.stringify({ email, password: "correct-horse-1", name: "Test" }),
    }),
  );
  if (res.status !== 200) throw new Error(`sign-up failed: ${res.status}`);
  const cookie = cookiePairs(res).find((p) => p.includes("session_token")) ?? "";
  const ws = await env.DB.prepare(
    'SELECT w.id FROM workspaces w JOIN "user" u ON u.id = w.owner_user_id WHERE u.email = ?',
  )
    .bind(email)
    .first<{ id: string }>();
  if (!ws) throw new Error("workspace missing");
  return { cookie, ip: clientIp, workspaceId: ws.id };
}

/** Uploads through the real route. `replaceId` makes it a new version of that document. */
export function postUpload(user: User, bytes: Uint8Array, filename: string, replaceId?: string): Promise<Response> {
  const headers: Record<string, string> = {
    Origin: BASE,
    "CF-Connecting-IP": user.ip,
    Cookie: user.cookie,
    "X-Filename": encodeURIComponent(filename),
  };
  if (replaceId) headers["X-Replace-Document-Id"] = replaceId;
  return exports.default.fetch(new Request(BASE + "/api/documents", { method: "POST", headers, body: bytes }));
}

/** Re-indexes the document's active file through the real route. */
export function postReindex(user: User, documentId: string): Promise<Response> {
  const headers: Record<string, string> = { Origin: BASE, "CF-Connecting-IP": user.ip, Cookie: user.cookie };
  return exports.default.fetch(new Request(`${BASE}/api/documents/${documentId}/reindex`, { method: "POST", headers }));
}

export interface Tracked {
  documentId: string;
  versionId: string;
  instance: WorkflowInstanceIntrospector;
}

/**
 * Uploads and returns the new version's instance. The introspector is registered before the
 * upload, so the instance is introspected from its first step. Sleeps and retry delays are
 * disabled on request. Every introspector opened here is disposed by `closeAll`.
 */
export async function uploadTracked(
  user: User,
  bytes: Uint8Array,
  filename: string,
  options: TrackOptions = {},
): Promise<Tracked> {
  const { body, instance } = await trackStart(options, () => postUpload(user, bytes, filename, options.replaceId));
  const parsed: UploadResponse = UploadResponseSchema.parse(body);
  return { documentId: parsed.documentId, versionId: parsed.versionId, instance };
}

/** Re-indexes a document through the real route and returns the new version's instance. */
export async function reindexTracked(user: User, documentId: string, options: TrackOptions = {}): Promise<Tracked> {
  const { body, instance } = await trackStart(options, () => postReindex(user, documentId));
  const parsed = body as { versionId: string };
  return { documentId, versionId: parsed.versionId, instance };
}

type TrackOptions = { replaceId?: string; noSleeps?: boolean; noRetryDelays?: boolean };

/** Sends a start request, expects 202, and returns its body with the newest workflow instance. */
async function trackStart(
  options: TrackOptions,
  start: () => Promise<Response>,
): Promise<{ body: unknown; instance: WorkflowInstanceIntrospector }> {
  // One session per test: the plugin allows a single introspection session per workflow.
  session ??= await introspectWorkflow(env.INGEST_WF);
  const intro = session;
  await intro.modifyAll(async (m) => {
    if (options.noSleeps) await m.disableSleeps();
    if (options.noRetryDelays) await m.disableRetryDelays();
  });
  const res = await start();
  expect(res.status).toBe(202);
  const body: unknown = await res.json();
  const instances = await intro.get();
  const instance = instances.at(-1);
  if (!instance) throw new Error("no workflow instance for the start request");
  return { body, instance };
}

let session: WorkflowIntrospector | null = null;

/** Disposes the introspector opened by `uploadTracked`. Call from afterEach. */
export async function closeAll(): Promise<void> {
  const current = session;
  session = null;
  if (current) await current.dispose();
}

export async function rows<T>(sql: string, ...binds: (string | number | null)[]): Promise<T[]> {
  return (await env.DB.prepare(sql).bind(...binds).all<T>()).results;
}

export interface VersionState {
  status: string;
  progress: number;
  error_code: string | null;
  r2_key: string | null;
  chunk_count: number | null;
  page_count: number | null;
  workflow_instance_id: string | null;
}

export async function versionState(versionId: string): Promise<VersionState> {
  const [row] = await rows<VersionState>(
    "SELECT status, progress, error_code, r2_key, chunk_count, page_count, workflow_instance_id FROM document_versions WHERE id = ?",
    versionId,
  );
  if (!row) throw new Error("version missing");
  return row;
}

export async function activeVersionOf(documentId: string): Promise<string | null> {
  const [row] = await rows<{ active_version_id: string | null }>(
    "SELECT active_version_id FROM documents WHERE id = ?",
    documentId,
  );
  return row?.active_version_id ?? null;
}

export async function chunkRowsOf(versionId: string) {
  return rows<{
    id: string;
    ordinal: number;
    kind: "text" | "table" | "ocr";
    text: string;
    heading_path: string | null;
    page_start: number | null;
    page_end: number | null;
    context_prefix: string | null;
    token_count: number;
  }>(
    "SELECT id, ordinal, kind, text, heading_path, page_start, page_end, context_prefix, token_count FROM chunks WHERE version_id = ? ORDER BY ordinal",
    versionId,
  );
}

/** Embeds with the real fake, and can fail every call. */
export class TestEmbedder implements EmbeddingProvider {
  readonly model = "fake-embed";
  calls = 0;
  failWith: Error | null = null;
  private readonly fake = new FakeEmbeddingProvider();

  async embed(texts: string[]): Promise<number[][]> {
    this.calls += 1;
    if (this.failWith) throw this.failWith;
    return this.fake.embed(texts);
  }
}

/** An in-memory Vectorize stand-in. `visible` false hides everything from reads, like a store that has not caught up. */
export class FakeVectorStore implements VectorStore {
  readonly vectors = new Map<string, { namespace: string; values: number[]; metadata: ChunkVectorMetadata }>();
  /** Every metadata object ever sent to upsert, in order. */
  readonly upserted: ChunkVectorMetadata[] = [];
  /** Every id ever sent to upsert, in call order. A repeated id is a re-upsert, not a new chunk. */
  readonly upsertedIds: string[] = [];
  upsertCalls = 0;
  /** Every getByIds call: one per visibility check step that runs. */
  getByIdsCalls = 0;
  upsertFailuresLeft = 0;
  visible = true;

  async upsert(namespace: string, vectors: ChunkVector[]): Promise<string | null> {
    this.upsertCalls += 1;
    if (this.upsertFailuresLeft > 0) {
      this.upsertFailuresLeft -= 1;
      throw new Error("vectorize unavailable");
    }
    for (const v of vectors) {
      this.vectors.set(v.id, { namespace, values: v.values, metadata: v.metadata });
      this.upserted.push(v.metadata);
      this.upsertedIds.push(v.id);
    }
    return `mutation-${this.upsertCalls}`;
  }

  async getByIds(ids: string[]): Promise<string[]> {
    this.getByIdsCalls += 1;
    if (!this.visible) return [];
    return ids.filter((id) => this.vectors.has(id));
  }

  async countVersion(namespace: string, versionId: string): Promise<number> {
    if (!this.visible) return 0;
    const matches = [...this.vectors.values()].filter(
      (v) => v.namespace === namespace && v.metadata.version_id === versionId,
    );
    return Math.min(1, matches.length);
  }

  async query(
    _namespace: string,
    _vector: number[],
    _opts: { topK: number; versionIds?: string[] },
  ): Promise<Array<{ id: string; score: number }>> {
    return [];
  }

  async deleteByIds(ids: string[]): Promise<void> {
    for (const id of ids) this.vectors.delete(id);
  }

  idsOf(versionId: string): string[] {
    return [...this.vectors.entries()].filter(([, v]) => v.metadata.version_id === versionId).map(([id]) => id);
  }
}

/** Polls until the check passes. Used for waits on the workflow's durable state. */
export async function waitUntil(check: () => Promise<boolean>, what: string, timeoutMs = 30_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

/** Installs the fakes for the workflow. The factory reads the current objects, so tests may swap them. */
export function fakeDeps(embedder: TestEmbedder, vectors: FakeVectorStore): () => IngestDeps {
  return () => ({
    parse: { ocr: new FakeOcrProvider(), converter: new FakeMarkdownConverter("") },
    embedder,
    vectors,
  });
}

/**
 * Wraps a call so its first invocation does the real work and then throws, as if the response
 * was lost. Later invocations run normally. Each wrapped function gets its own count.
 */
export function failAfterFirstCall<A extends unknown[], R>(
  call: (...args: A) => Promise<R>,
  message: string,
): (...args: A) => Promise<R> {
  let calls = 0;
  return async (...args: A): Promise<R> => {
    calls += 1;
    const result = await call(...args);
    if (calls === 1) throw new Error(message);
    return result;
  };
}

function pdfString(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** A small valid PDF with one Helvetica text line per page. Built in the test: pdfkit does not run in the Worker. */
export function makeTextPdf(pages: string[]): Uint8Array {
  const n = pages.length;
  const fontId = 3 + 2 * n;
  const objects: string[] = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + 2 * i} 0 R`).join(" ")}] /Count ${n} >>`;
  pages.forEach((text, i) => {
    const pageId = 3 + 2 * i;
    const contentId = 4 + 2 * i;
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`;
    const stream = `BT /F1 12 Tf 72 700 Td (${pdfString(text)}) Tj ET`;
    objects[contentId] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  objects[fontId] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";

  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id <= fontId; id += 1) {
    offsets[id] = out.length;
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${fontId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= fontId; id += 1) out += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${fontId + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/** Parsed `ingest.*` log lines written by the workflow run, in order. */
export function ingestLines(calls: unknown[][]): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  for (const call of calls) {
    const text = String(call[0]);
    if (!text.includes('"event":"ingest.')) continue;
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      lines.push(parsed as Record<string, unknown>);
    }
  }
  return lines;
}
