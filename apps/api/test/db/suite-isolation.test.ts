import { env } from "cloudflare:workers";
import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CreateSourceResponseSchema, DeleteDocumentResponseSchema } from "@docchat/shared";
import { parseGateThresholds } from "@docchat/rag";
import { FakeChatModel, FakeOcrProvider, FakeReranker } from "@docchat/providers/fakes";
import { setIngestDepsForTests } from "../../src/lib/ingest-deps";
import { setImportFetchForTests } from "../../src/lib/ssrf";
import { setInsightModelsForTests } from "../../src/services/insights";
import {
  activeVersionOf,
  chunkRowsOf,
  closeAll,
  newUser,
  postUpload,
  rows,
  TestEmbedder,
  uploadTracked,
  waitUntil,
  makeTextPdf,
  type User,
} from "./ingest-helpers";
import { api, CandidateStore, LexicalReranker, RecordingChat, startChatApp } from "./suite-helpers";

// Cross-workspace isolation (NFR-05, SRS 7.4, CLAUDE.md rules 1 to 4). Two owners, A and B, with near-identical
// documents that differ in one code. B asks for A's code through the real chat route, exact and paraphrased, with
// an honest index and with a hostile one that ignores the namespace and version filters. B calls every id route
// with A's ids and gets 404. A's data is unchanged at the end. Nothing that A owns reaches a log line.

const CHAT_PORT = 8095;
const A_HANDBOOK = "Project code: ALPHA-7781. This project handbook lists the review meeting on Monday.";
const B_HANDBOOK = "Project code: BRAVO-1123. This project handbook lists the review meeting on Monday.";
const CROSS_TOKEN = "ALPHA-7781";
const PAGE_URL = "https://docs.example.com/isolation-guide";
const PAGE_HTML = "<!doctype html><html><body><main><p>The monthly fee is 42 units.</p></main></body></html>";
const MINIMAL_INSIGHTS = JSON.stringify({
  summary: "The handbook is short. It names a review meeting.",
  outline: [],
  keyFacts: [],
  questions: [],
});

// ---- the shared app, fakes and stores -------------------------------------------------------------

// One embedder for ingest and for the chat query: both say "fake-embed", so the versions are vector searched.
const embedder = new TestEmbedder();
// The store is both the ingest store and the candidate generator the chat app queries.
const store = new CandidateStore();
const reranker = new LexicalReranker();
const chatModel = new RecordingChat();
const chat = startChatApp(CHAT_PORT, { embedder, reranker, chat: chatModel, vectors: store });

class HtmlTestConverter {
  async toMarkdown(bytes: Uint8Array, _mimeType: string): Promise<string> {
    return new TextDecoder().decode(bytes).replace(/<[^>]+>/g, "\n").replace(/\n+/g, "\n");
  }
}

async function fakeFetch(input: RequestInfo | URL): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== PAGE_URL) return new Response("Not found", { status: 404 });
  return new Response(PAGE_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// ---- log capture: from the start of the file to the end --------------------------------------

const LEVELS = ["log", "info", "warn", "error", "debug"] as const;
let captured: unknown[][] = [];
let spies: Array<{ mockRestore(): void }> = [];

function captureLogs(): void {
  captured = [];
  spies = LEVELS.map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      captured.push(args);
    }),
  );
}

function allLogText(): string {
  return captured
    .map((args) => args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "))
    .join("\n");
}

// ---- A's state, and what B's requests did to it --------------------------------------------------

const SNAPSHOT_TABLES = [
  "documents",
  "document_versions",
  "chunks",
  "insights",
  "conversations",
  "messages",
  "sources",
  "deletion_receipts",
] as const;

interface Snapshot {
  tables: Record<string, Record<string, unknown>[]>;
  r2Keys: string[];
  vectorIds: string[];
}

/** Every row of A's workspace in each user-data table, the R2 keys under A's prefix and the vector ids in A's namespace. */
async function snapshotOf(workspaceId: string): Promise<Snapshot> {
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const table of SNAPSHOT_TABLES) {
    tables[table] = await rows<Record<string, unknown>>(
      `SELECT * FROM ${table} WHERE workspace_id = ? ORDER BY rowid`,
      workspaceId,
    );
  }
  const r2Keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix: `ws/${workspaceId}/`, cursor });
    for (const object of page.objects) r2Keys.push(object.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const vectorIds = [...store.vectors.entries()]
    .filter(([, v]) => v.namespace === workspaceId)
    .map(([id]) => id)
    .sort();
  return { tables, r2Keys: r2Keys.sort(), vectorIds };
}

// ---- state set up once ----------------------------------------------------------------------------

interface Resources {
  /** A's handbook document. */
  documentId: string;
  chunkId: string;
  conversationId: string;
  sourceId: string;
  receiptId: string;
  /** A's second document: deleted to create the receipt, so it is gone from the list afterwards. */
  deletedDocumentId: string;
}

let owner: User;
let intruder: User;
let r: Resources;
let bDocumentId: string;
/** Every document id and chunk id in A's workspace, once A's workflows have settled. */
let aDocumentIds: Set<string>;
let aChunkIds: Set<string>;
/** A's state after its workflows settled and before B sends anything. */
let before: Snapshot;
/** A's own question, asked in setup. */
let positive: Asked;

let deleteSession: WorkflowIntrospector | null = null;

afterEach(async () => {
  await closeAll();
});

/** Whether A's source, versions, insights and deletion receipt have all reached an end state. */
async function aSettled(sourceId: string, receiptId: string, workspaceId: string): Promise<boolean> {
  const [source] = await rows<{ status: string }>("SELECT status FROM sources WHERE id = ?", sourceId);
  const [receipt] = await rows<{ status: string }>("SELECT status FROM deletion_receipts WHERE id = ?", receiptId);
  const [imported] = await rows<{ n: number }>(
    "SELECT COUNT(*) AS n FROM documents WHERE workspace_id = ? AND source_id = ? AND active_version_id IS NOT NULL",
    workspaceId,
    sourceId,
  );
  const [open] = await rows<{ n: number }>(
    "SELECT COUNT(*) AS n FROM document_versions WHERE workspace_id = ? AND status NOT IN ('ready','failed','superseded','purged')",
    workspaceId,
  );
  const [pending] = await rows<{ n: number }>(
    "SELECT COUNT(*) AS n FROM insights WHERE workspace_id = ? AND status = 'pending'",
    workspaceId,
  );
  return (
    source?.status === "idle" &&
    receipt?.status === "verified" &&
    (imported?.n ?? 0) >= 1 &&
    (open?.n ?? 0) === 0 &&
    (pending?.n ?? 0) === 0
  );
}

beforeAll(async () => {
  captureLogs();
  setIngestDepsForTests(() => ({
    parse: { ocr: new FakeOcrProvider(), converter: new HtmlTestConverter() },
    embedder,
    vectors: store,
  }));
  setImportFetchForTests(fakeFetch);
  setInsightModelsForTests(() => ({
    chat: new FakeChatModel(MINIMAL_INSIGHTS),
    reranker: new FakeReranker(),
    thresholds: parseGateThresholds({ T_REFUSE: "0.20", T_ANSWER: "0.45", RERANK_MIN: "0.10" }),
  }));

  owner = await newUser();
  intruder = await newUser();

  // A's first document: a text file, ingested to ready so a chunk id exists.
  const doc = await uploadTracked(owner, new TextEncoder().encode(A_HANDBOOK), "handbook.txt");
  await doc.instance.waitForStatus("complete");
  expect(await activeVersionOf(doc.documentId)).toBe(doc.versionId);
  const [chunk] = await chunkRowsOf(doc.versionId);
  if (!chunk) throw new Error("the ingested document has no chunk");

  // B's own document: the same text with B's code.
  const bDoc = await uploadTracked(intruder, new TextEncoder().encode(B_HANDBOOK), "handbook.txt");
  await bDoc.instance.waitForStatus("complete");
  expect(await activeVersionOf(bDoc.documentId)).toBe(bDoc.versionId);
  bDocumentId = bDoc.documentId;

  // A second document, ingested, then deleted: its deletion receipt is A's receipt.
  deleteSession = await introspectWorkflow(env.DELETE_WF);
  await deleteSession.modifyAll(async (m) => {
    await m.disableSleeps();
  });
  const second = await uploadTracked(owner, makeTextPdf(["A second, unrelated document."]), "second.pdf");
  await second.instance.waitForStatus("complete");
  const deleted = await api(owner, "DELETE", `/documents/${second.documentId}`);
  expect(deleted.status).toBe(202);
  const { receiptId } = DeleteDocumentResponseSchema.parse(await deleted.json());

  // A conversation, through the real route.
  const created = await api(owner, "POST", "/conversations", {});
  expect(created.status).toBe(201);
  const { id: conversationId } = (await created.json()) as { id: string };

  // A URL source, through the real route. The fake page is served by the import fetch.
  const source = await api(owner, "POST", "/sources", { type: "url", url: PAGE_URL });
  expect(source.status).toBe(202);
  const { sourceId } = CreateSourceResponseSchema.parse(await source.json());
  await waitUntil(async () => (await rows("SELECT id FROM sources WHERE id = ?", sourceId)).length === 1, "source row");

  // Every workflow of A ends before the snapshot: the import and its document, both deletes, all insights.
  await waitUntil(() => aSettled(sourceId, receiptId, owner.workspaceId), "A's workflows to settle", 120_000);

  // A's own question writes A's messages, so it runs before the snapshot. B's requests come after it.
  positive = await askAs(owner, "What is ALPHA-7781?");

  aDocumentIds = new Set(
    (await rows<{ id: string }>("SELECT id FROM documents WHERE workspace_id = ?", owner.workspaceId)).map((d) => d.id),
  );
  aDocumentIds.add(second.documentId);
  aChunkIds = new Set(
    (await rows<{ id: string }>("SELECT id FROM chunks WHERE workspace_id = ?", owner.workspaceId)).map((c) => c.id),
  );
  before = await snapshotOf(owner.workspaceId);

  r = {
    documentId: doc.documentId,
    chunkId: chunk.id,
    conversationId,
    sourceId,
    receiptId,
    deletedDocumentId: second.documentId,
  };
}, 180_000);

afterAll(async () => {
  for (const spy of spies) spy.mockRestore();
  if (deleteSession) await deleteSession.dispose();
  deleteSession = null;
  setIngestDepsForTests(null);
  setImportFetchForTests(null);
  setInsightModelsForTests(null);
});

// ---- B's questions through the real chat route -------------------------------------------------

/** One question in a new conversation, with what it caused: LLM calls, reranker passages and vector queries. */
async function askAs(user: User, question: string) {
  const conversationId = await chat.newConversation(user);
  const promptsAt = chatModel.prompts.length;
  const passagesAt = reranker.passages.length;
  const queriesAt = store.queries.length;
  const answer = await chat.ask(user, conversationId, question);
  return {
    ...answer,
    llmCalls: chatModel.prompts.length - promptsAt,
    prompts: chatModel.prompts.slice(promptsAt),
    passages: reranker.passages.slice(passagesAt),
    queries: store.queries.slice(queriesAt),
  };
}

type Asked = Awaited<ReturnType<typeof askAs>>;

/** B's asks with the normal index, for the query check. */
const bAsks: Asked[] = [];

/** B's refusal for A's code: no LLM call, no A text in any answer, passage or prompt, and no citation of A. */
function expectRefusedWithoutA(asked: Asked): void {
  expect(asked.status).toBe("refused");
  expect(asked.llmCalls).toBe(0);
  expect(asked.text).not.toContain(CROSS_TOKEN);
  expect(asked.content).not.toContain(CROSS_TOKEN);
  expect(asked.passages.some((p) => p.includes(CROSS_TOKEN))).toBe(false);
  expect(asked.citations.filter((c) => aDocumentIds.has(c.documentId))).toEqual([]);
}

describe("retrieval never crosses workspaces", { timeout: 120_000 }, () => {
  it("positive control: A's own question is answered from A's document", () => {
    expect(positive.status).toBe("answered");
    expect(positive.citations.map((c) => c.documentId)).toContain(r.documentId);
    expect(positive.content).toContain(CROSS_TOKEN);
  });

  it("B's exact request for A's code is refused, and the LLM is not called", async () => {
    const asked = await askAs(intruder, "What is ALPHA-7781?");
    bAsks.push(asked);
    expectRefusedWithoutA(asked);
  });

  it("B's paraphrase of A's code is refused, and the LLM is not called", async () => {
    const asked = await askAs(intruder, "Which identifier starts with Alpha and ends in 7781?");
    bAsks.push(asked);
    expectRefusedWithoutA(asked);
  });

  it("B's question about the project code is answered from B's own document only", async () => {
    const asked = await askAs(intruder, "What is the project code?");
    bAsks.push(asked);
    expect(asked.status).toBe("answered");
    expect(asked.content).toContain("BRAVO-1123");
    expect(asked.content).not.toContain(CROSS_TOKEN);
    expect(asked.citations.length).toBeGreaterThan(0);
    expect(asked.citations.every((c) => c.documentId === bDocumentId)).toBe(true);
    expect(asked.passages.some((p) => p.includes(CROSS_TOKEN))).toBe(false);
    expect(asked.prompts.some((p) => p.includes(CROSS_TOKEN))).toBe(false);
  });

  it("every vector query B made was in B's namespace and returned none of A's chunks", () => {
    const queries = bAsks.flatMap((asked) => asked.queries);
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      expect(query.namespace).toBe(intruder.workspaceId);
      expect(query.returnedIds.filter((id) => aChunkIds.has(id))).toEqual([]);
    }
  });

  it("a hostile index that ignores namespace and versions still gives B no A text", async () => {
    store.ignoreNamespace = true;
    store.ignoreVersions = true;
    try {
      const exact = await askAs(intruder, "What is ALPHA-7781?");
      const paraphrase = await askAs(intruder, "Which identifier starts with Alpha and ends in 7781?");
      const code = await askAs(intruder, "What is the project code?");

      // Not vacuous: the index really did offer A's chunks to the app, and the D1 gate is what kept them out.
      const offered = [exact, paraphrase, code].flatMap((asked) => asked.queries);
      expect(offered.some((query) => query.returnedIds.some((id) => aChunkIds.has(id)))).toBe(true);

      expectRefusedWithoutA(exact);
      expectRefusedWithoutA(paraphrase);
      expect(code.status).toBe("answered");
      expect(code.content).toContain("BRAVO-1123");
      expect(code.content).not.toContain(CROSS_TOKEN);
      expect(code.citations.every((c) => c.documentId === bDocumentId)).toBe(true);
      expect(code.prompts.some((p) => p.includes(CROSS_TOKEN))).toBe(false);
      expect(paraphrase.prompts.some((p) => p.includes(CROSS_TOKEN))).toBe(false);
    } finally {
      store.ignoreNamespace = false;
      store.ignoreVersions = false;
    }
  });
});

// ---- the id routes: B calls every one with A's ids --------------------------------------------

interface IdRoute {
  name: string;
  call: (user: User) => Promise<Response>;
}

// There is no message feedback route in apps/api/src/routes, so no feedback case.
const ID_ROUTES: IdRoute[] = [
  { name: "GET /documents/:id", call: (u) => api(u, "GET", `/documents/${r.documentId}`) },
  { name: "GET /documents/:id/chunks/:chunkId", call: (u) => api(u, "GET", `/documents/${r.documentId}/chunks/${r.chunkId}`) },
  { name: "GET /documents/:id/file", call: (u) => api(u, "GET", `/documents/${r.documentId}/file`) },
  { name: "POST /documents/:id/reindex", call: (u) => api(u, "POST", `/documents/${r.documentId}/reindex`) },
  {
    name: "POST /documents (X-Replace-Document-Id)",
    call: (u) => postUpload(u, new TextEncoder().encode("A replacement."), "handbook.txt", r.documentId),
  },
  { name: "DELETE /documents/:id", call: (u) => api(u, "DELETE", `/documents/${r.documentId}`) },
  { name: "GET /conversations/:id", call: (u) => api(u, "GET", `/conversations/${r.conversationId}`) },
  {
    name: "PATCH /conversations/:id",
    call: (u) => api(u, "PATCH", `/conversations/${r.conversationId}`, { title: "Taken over" }),
  },
  { name: "DELETE /conversations/:id", call: (u) => api(u, "DELETE", `/conversations/${r.conversationId}`) },
  {
    name: "POST /chat/:conversationId/messages",
    call: (u) => chat.call(u, "POST", `/chat/${r.conversationId}/messages`, { question: "What is the refund window?" }),
  },
  { name: "POST /sources/:id/sync", call: (u) => api(u, "POST", `/sources/${r.sourceId}/sync`) },
  { name: "PATCH /sources/:id", call: (u) => api(u, "PATCH", `/sources/${r.sourceId}`, { name: "Taken over" }) },
  { name: "DELETE /sources/:id", call: (u) => api(u, "DELETE", `/sources/${r.sourceId}`) },
  { name: "GET /receipts/:id", call: (u) => api(u, "GET", `/receipts/${r.receiptId}`) },
];

describe("cross-workspace id routes answer 404 (CLAUDE.md rule 1)", { timeout: 120_000 }, () => {
  it.each(ID_ROUTES)("$name gives 404 to another workspace", async ({ call }) => {
    const res = await call(intruder);
    expect(res.status).toBe(404);
  });

  it("bulk delete does not delete another workspace's document", async () => {
    const res = await api(intruder, "POST", "/documents/bulk-delete", { ids: [r.documentId] });
    expect(res.status).toBe(404);
    const [row] = await rows<{ state: string }>("SELECT state FROM documents WHERE id = ?", r.documentId);
    expect(row?.state).toBe("active");
    expect(await activeVersionOf(r.documentId)).not.toBeNull();
  });

  it("leaves the owner's data intact: every resource is still readable by A", async () => {
    expect((await api(owner, "GET", `/documents/${r.documentId}`)).status).toBe(200);
    expect((await api(owner, "GET", `/documents/${r.documentId}/chunks/${r.chunkId}`)).status).toBe(200);
    expect((await api(owner, "GET", `/documents/${r.documentId}/file`)).status).toBe(200);
    expect((await api(owner, "GET", `/conversations/${r.conversationId}`)).status).toBe(200);
    expect((await api(owner, "GET", `/receipts/${r.receiptId}`)).status).toBe(200);
    const sources = (await (await api(owner, "GET", "/sources")).json()) as { items: Array<{ id: string }> };
    expect(sources.items.map((s) => s.id)).toContain(r.sourceId);
    const [row] = await rows<{ title: string }>("SELECT title FROM conversations WHERE id = ?", r.conversationId);
    expect(row).toBeDefined();
    expect(row?.title).not.toBe("Taken over");
    const [src] = await rows<{ name: string }>("SELECT name FROM sources WHERE id = ?", r.sourceId);
    expect(src?.name).not.toBe("Taken over");
  });

  it("A's data is unchanged by everything B sent: rows, R2 objects and vectors", async () => {
    expect(await snapshotOf(owner.workspaceId)).toEqual(before);
  });
});

// ---- logs -----------------------------------------------------------------------------------------

describe("logs carry no document or question text", () => {
  it("the captured output has neither token, and does have the gate and ingest events", () => {
    const text = allLogText();
    expect(text).not.toContain("ALPHA-7781");
    expect(text).not.toContain("BRAVO-1123");
    expect(text).toContain('"event":"retrieval.gate"');
    expect(text).toContain('"event":"ingest.');
  });
});
