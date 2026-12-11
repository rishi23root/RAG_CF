import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { httpServerHandler } from "cloudflare:node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSseParser, type ChatEvent } from "@docchat/shared";
import { parseGateThresholds } from "@docchat/rag";
import { FakeChatModel, FakeMarkdownConverter, FakeOcrProvider, FakeReranker } from "@docchat/providers/fakes";
import { createApp } from "../../src/app";
import type { ChatDeps } from "../../src/routes/chat";
import { newId } from "../../src/lib/ids";
import { setIngestDepsForTests } from "../../src/lib/ingest-deps";
import { LocalSourceChatModel } from "../../src/lib/local-fakes";
import { setInsightModelsForTests } from "../../src/services/insights";
import {
  FakeVectorStore,
  TestEmbedder,
  activeVersionOf,
  closeAll,
  fakeDeps,
  makeTextPdf,
  newUser,
  postReindex,
  postUpload,
  reindexTracked,
  rows,
  uploadTracked,
  versionState,
  waitUntil,
  type User,
} from "./ingest-helpers";

const BASE = "http://localhost:8787";
const PAGES = ["Harbor lanterns guard the northern quay.", "Second page describes lighthouses along the coast."];
const MINIMAL_INSIGHTS = JSON.stringify({
  summary: "The notice terms are short. They give the period.",
  outline: [],
  keyFacts: [],
  questions: [],
});

/** Candidate generator for the fake index: every vector of the asked versions is a candidate, the D1 gate decides. */
class CandidateVectors extends FakeVectorStore {
  override async query(namespace: string, _vector: number[], opts: { topK: number; versionIds?: string[] }) {
    const wanted = new Set(opts.versionIds ?? []);
    return [...this.vectors.entries()]
      .filter(([, v]) => v.namespace === namespace && wanted.has(v.metadata.version_id))
      .map(([id]) => ({ id, score: 0.9 }));
  }
}

/** An embedder the test can hold: each call counts as `waiting` until the gate is released. */
class GatedEmbedder extends TestEmbedder {
  waiting = 0;
  private gate: Promise<void> | null = null;
  private open: (() => void) | null = null;

  hold(): void {
    this.gate = new Promise<void>((resolve) => {
      this.open = resolve;
    });
  }

  release(): void {
    this.open?.();
    this.gate = null;
    this.open = null;
  }

  override async embed(texts: string[]): Promise<number[][]> {
    this.waiting += 1;
    if (this.gate) await this.gate;
    return super.embed(texts);
  }
}

let vectors: CandidateVectors;
let embedder: GatedEmbedder;

beforeEach(() => {
  vectors = new CandidateVectors();
  embedder = new GatedEmbedder();
  setIngestDepsForTests(fakeDeps(embedder, vectors));
  setInsightModelsForTests(() => ({
    chat: new FakeChatModel(MINIMAL_INSIGHTS),
    reranker: new FakeReranker(),
    thresholds: parseGateThresholds({ T_REFUSE: "0.20", T_ANSWER: "0.45", RERANK_MIN: "0.10" }),
  }));
});

afterEach(async () => {
  embedder.release();
  await closeAll();
  setIngestDepsForTests(null);
  setInsightModelsForTests(null);
});

// ---- Helpers ------------------------------------------------------------------------

function errorCodeOf(body: unknown): string | undefined {
  return (body as { error?: { code?: string } }).error?.code;
}

async function countVersions(documentId: string): Promise<number> {
  const [row] = await rows<{ n: number }>("SELECT COUNT(*) AS n FROM document_versions WHERE document_id = ?", documentId);
  return row?.n ?? 0;
}

async function downloadBytes(user: User, documentId: string): Promise<Uint8Array> {
  const res = await exports.default.fetch(
    new Request(`${BASE}/api/documents/${documentId}/file`, {
      headers: { Origin: BASE, "CF-Connecting-IP": user.ip, Cookie: user.cookie },
    }),
  );
  expect(res.status).toBe(200);
  return new Uint8Array(await res.arrayBuffer());
}

async function documentMime(documentId: string): Promise<string | undefined> {
  const [row] = await rows<{ mime: string }>("SELECT mime FROM documents WHERE id = ?", documentId);
  return row?.mime;
}

// ---- Chat, through an app whose providers are fakes ----------------------------------

// The Worker's own app reads Workers AI, which tests do not have. This app shares the database, the
// vector fake and the query embedder with the workflow, and answers from source [1] with LocalSourceChatModel.
// The query embedder is not held: only the workflow's embedder is.
const CHAT_PORT = 8092;
const chatEmbedder = new TestEmbedder();
createApp({
  appDeps: (): ChatDeps => ({
    providers: {
      embedder: chatEmbedder,
      reranker: new FakeReranker(),
      chat: new LocalSourceChatModel(),
      fallbackChat: new LocalSourceChatModel(),
      ocr: new FakeOcrProvider(""),
      converter: new FakeMarkdownConverter(""),
    },
    vectors,
    local: false,
  }),
}).listen(CHAT_PORT);
const chatHandler = httpServerHandler({ port: CHAT_PORT });

async function chatCall(user: User, method: string, path: string, body?: unknown): Promise<Response> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = { Origin: BASE, "CF-Connecting-IP": user.ip, Cookie: user.cookie };
  if (text !== undefined) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(new TextEncoder().encode(text).byteLength);
  }
  if (!chatHandler.fetch) throw new Error("node:http bridge has no fetch handler");
  return chatHandler.fetch(new Request(BASE + path, { method, headers, body: text }), env, createExecutionContext());
}

async function newConversation(user: User): Promise<string> {
  const res = await chatCall(user, "POST", "/api/conversations", {});
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

/** Asks one question and returns the streamed text and the version numbers its citations point at. */
async function ask(user: User, conversationId: string, question: string) {
  const res = await chatCall(user, "POST", `/api/chat/${conversationId}/messages`, { question });
  expect(res.status).toBe(200);
  const events: ChatEvent[] = [];
  createSseParser((event) => events.push(event))(await res.text());
  const text = events.map((e) => (e.event === "token" ? e.data.text : "")).join("");
  const citations = events.flatMap((e) => (e.event === "citations" ? e.data.citations : []));
  return { text, versionsCited: [...new Set(citations.map((c) => c.versionNo))] };
}

// ---- Re-index -----------------------------------------------------------------------

describe("POST /api/documents/:id/reindex", { timeout: 60_000 }, () => {
  it("runs the active file again as a new version with the same bytes, and supersedes the old one", async () => {
    const user = await newUser();
    const bytes = makeTextPdf(PAGES);
    const v1 = await uploadTracked(user, bytes, "guide.pdf");
    await v1.instance.waitForStatus("complete");
    const v1Sha = (await rows<{ sha256: string }>("SELECT sha256 FROM document_versions WHERE id = ?", v1.versionId))[0]
      ?.sha256;

    const re = await reindexTracked(user, v1.documentId);
    const [v2Row] = await rows<{ version_no: number; sha256: string }>(
      "SELECT version_no, sha256 FROM document_versions WHERE id = ?",
      re.versionId,
    );
    expect(v2Row).toEqual({ version_no: 2, sha256: v1Sha });

    await re.instance.waitForStatus("complete");
    expect(await activeVersionOf(v1.documentId)).toBe(re.versionId);
    expect(await versionState(re.versionId)).toMatchObject({ status: "ready" });
    expect(await versionState(v1.versionId)).toMatchObject({ status: "superseded", r2_key: null });
    expect(await downloadBytes(user, v1.documentId)).toEqual(bytes);
  });

  it("is not refused as a duplicate: the same bytes uploaded as new are refused, the re-index is not", async () => {
    const user = await newUser();
    const bytes = makeTextPdf(PAGES);
    const v1 = await uploadTracked(user, bytes, "guide.pdf");
    await v1.instance.waitForStatus("complete");

    const plain = await postUpload(user, bytes, "guide.pdf");
    expect(plain.status).toBe(409);
    expect(errorCodeOf(await plain.json())).toBe("DUPLICATE");

    const re = await reindexTracked(user, v1.documentId);
    await re.instance.waitForStatus("complete");
    expect(await activeVersionOf(v1.documentId)).toBe(re.versionId);
  });

  it("answers 404 for another workspace's document and for an unknown id, and creates nothing", async () => {
    const owner = await newUser();
    const other = await newUser();
    const v1 = await uploadTracked(owner, makeTextPdf(PAGES), "guide.pdf");
    await v1.instance.waitForStatus("complete");

    const foreign = await postReindex(other, v1.documentId);
    expect(foreign.status).toBe(404);
    expect(errorCodeOf(await foreign.json())).toBe("NOT_FOUND");

    const unknown = await postReindex(owner, newId());
    expect(unknown.status).toBe(404);

    expect(await countVersions(v1.documentId)).toBe(1);
  });

  it("answers 409 STILL_PROCESSING while the newest version is processing, and creates nothing", async () => {
    const user = await newUser();
    const v1 = await uploadTracked(user, makeTextPdf(PAGES), "guide.pdf");
    await v1.instance.waitForStatus("complete");

    embedder.hold();
    const v2 = await uploadTracked(user, makeTextPdf(["A replacement that is still processing."]), "guide.pdf", {
      replaceId: v1.documentId,
    });
    await waitUntil(async () => embedder.waiting > 0, "v2 to reach the embed step");

    const res = await postReindex(user, v1.documentId);
    expect(res.status).toBe(409);
    expect(errorCodeOf(await res.json())).toBe("STILL_PROCESSING");
    expect(await countVersions(v1.documentId)).toBe(2);

    embedder.release();
    await v2.instance.waitForStatus("complete");
    expect(await activeVersionOf(v1.documentId)).toBe(v2.versionId);
  });

  it("answers 409 NOT_READY when no version is active, and creates nothing", async () => {
    const user = await newUser();
    embedder.failWith = new Error("embedding service is down");
    const v1 = await uploadTracked(user, makeTextPdf(PAGES), "guide.pdf", { noRetryDelays: true });
    await v1.instance.waitForStatus("complete");
    expect(await versionState(v1.versionId)).toMatchObject({ status: "failed" });
    expect(await activeVersionOf(v1.documentId)).toBeNull();
    embedder.failWith = null;

    const res = await postReindex(user, v1.documentId);
    expect(res.status).toBe(409);
    expect(errorCodeOf(await res.json())).toBe("NOT_READY");
    expect(await countVersions(v1.documentId)).toBe(1);
  });
});

// ---- Replacement and the chat answer ------------------------------------------------

describe("replacing a document", { timeout: 60_000 }, () => {
  it("answers from the old version until the new one is active, then only from the new one", async () => {
    const user = await newUser();
    const conversationId = await newConversation(user);
    const v1 = await uploadTracked(user, new TextEncoder().encode("Notice period: 30 days."), "policy.txt");
    await v1.instance.waitForStatus("complete");

    const first = await ask(user, conversationId, "How long is the notice period?");
    expect(first.text).toContain("30 days");
    expect(first.versionsCited).toEqual([1]);

    embedder.hold();
    const v2 = await uploadTracked(user, new TextEncoder().encode("Notice period: 60 days."), "policy.txt", {
      replaceId: v1.documentId,
    });
    await waitUntil(async () => embedder.waiting > 0, "v2 to reach the embed step");

    const during = await ask(user, conversationId, "How long is the notice period?");
    expect(during.text).toContain("30 days");
    expect(during.versionsCited).toEqual([1]);

    embedder.release();
    await v2.instance.waitForStatus("complete");
    expect(await activeVersionOf(v1.documentId)).toBe(v2.versionId);

    // The old version's vectors and chunk rows are gone once the new one is active.
    expect(vectors.idsOf(v1.versionId)).toEqual([]);
    expect(await rows("SELECT id FROM chunks WHERE version_id = ?", v1.versionId)).toEqual([]);

    for (let i = 0; i < 5; i += 1) {
      const after = await ask(user, conversationId, "How long is the notice period?");
      expect(after.text).toContain("60 days");
      expect(after.versionsCited).toEqual([2]);
    }
  });

  it("parses a replacement PDF by its own type: it becomes ready and the document's mime follows", async () => {
    const user = await newUser();
    const v1 = await uploadTracked(user, new TextEncoder().encode("Plain notes about the harbor."), "notes.txt");
    await v1.instance.waitForStatus("complete");
    expect(await documentMime(v1.documentId)).toBe("text/plain");

    const v2 = await uploadTracked(user, makeTextPdf(PAGES), "notes.pdf", { replaceId: v1.documentId });
    await v2.instance.waitForStatus("complete");

    expect(await versionState(v2.versionId)).toMatchObject({ status: "ready" });
    expect(await activeVersionOf(v1.documentId)).toBe(v2.versionId);
    expect(await documentMime(v1.documentId)).toBe("application/pdf");
  });

  it("fails a replacement that is a broken PDF, and keeps the old version and mime", async () => {
    const user = await newUser();
    const v1 = await uploadTracked(user, new TextEncoder().encode("Plain notes about the harbor."), "notes.txt");
    await v1.instance.waitForStatus("complete");

    const broken = new TextEncoder().encode("%PDF-1.7\n" + "x".repeat(200) + "garbage");
    const v2 = await uploadTracked(user, broken, "notes.pdf", { replaceId: v1.documentId, noRetryDelays: true });
    await v2.instance.waitForStatus("complete");

    const failed = await versionState(v2.versionId);
    expect(failed.status).toBe("failed");
    expect(failed.error_code).not.toBeNull();
    expect(await activeVersionOf(v1.documentId)).toBe(v1.versionId);
    expect(await versionState(v1.versionId)).toMatchObject({ status: "ready" });
    expect(await documentMime(v1.documentId)).toBe("text/plain");
  });
});
