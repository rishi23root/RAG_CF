import { env, exports } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { createExecutionContext, introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConversationDetailResponseSchema,
  DeleteDocumentResponseSchema,
  DeletionReceiptSchema,
  REDACTED_ANSWER,
  type DeletionReceipt,
} from "@docchat/shared";
import { setIngestDepsForTests } from "../../src/lib/ingest-deps";
import { newId } from "../../src/lib/ids";
import { createConversation, createMessage } from "../../src/db/repos/conversations";
import { beginDocumentDeletion } from "../../src/db/repos/documents";
import { assertDocumentActive } from "../../src/workflows/ingest";
import { scheduled, sweepDeletions } from "../../src/scheduled";
import type { Ctx } from "../../src/db/types";
import {
  FakeVectorStore,
  TestEmbedder,
  closeAll,
  fakeDeps,
  makeTextPdf,
  newUser,
  rows,
  uploadTracked,
  waitUntil,
  type User,
} from "./ingest-helpers";

const BASE = "http://localhost:8787";

let owner: User;
let other: User;
let ownerCtx: Ctx;
let vectors: FakeVectorStore;
let embedder: TestEmbedder;
function spyOnLog() {
  return vi.spyOn(console, "log").mockImplementation(() => {});
}
let spy: ReturnType<typeof spyOnLog>;
let deleteSession: WorkflowIntrospector | null;

/** Two users for the whole file: sign-up is limited to five a minute. */
beforeAll(async () => {
  owner = await newUser();
  other = await newUser();
  const row = await env.DB.prepare("SELECT owner_user_id FROM workspaces WHERE id = ?")
    .bind(owner.workspaceId)
    .first<{ owner_user_id: string }>();
  if (!row) throw new Error("owner workspace missing");
  ownerCtx = { userId: row.owner_user_id, workspaceId: owner.workspaceId };
});

beforeEach(async () => {
  vectors = new FakeVectorStore();
  embedder = new TestEmbedder();
  spy = spyOnLog();
  setIngestDepsForTests(fakeDeps(embedder, vectors));
  deleteSession = await introspectWorkflow(env.DELETE_WF);
});

afterEach(async () => {
  await closeAll();
  const current = deleteSession;
  deleteSession = null;
  if (current) await current.dispose();
  setIngestDepsForTests(null);
  spy.mockRestore();
});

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

/** Every workflow step runs without its sleeps, for this file's delete and sweep runs. */
async function armDeletes(): Promise<void> {
  if (!deleteSession) throw new Error("delete session missing");
  await deleteSession.modifyAll(async (m) => {
    await m.disableSleeps();
  });
}

/** Polls a delete instance until it completes or errors. */
async function waitForInstance(id: string): Promise<{ status: string; output?: unknown }> {
  let last: { status: string; output?: unknown } = { status: "unknown" };
  await waitUntil(async () => {
    last = await (await env.DELETE_WF.get(id)).status();
    return last.status === "complete" || last.status === "errored";
  }, `delete instance ${id}`);
  return last;
}

/**
 * Waits for the receipt to be verified. Used after a restart, when the instance may still report
 * its previous "complete" status for a moment.
 */
async function waitForVerified(receiptId: string): Promise<void> {
  await waitUntil(async () => (await receiptRow(receiptId))?.status === "verified", `receipt ${receiptId}`);
}

/** The newest receipt id for one document. */
async function latestReceiptId(documentId: string): Promise<string> {
  const [row] = await rows<{ id: string }>(
    "SELECT id FROM deletion_receipts WHERE target_id = ? ORDER BY started_at DESC LIMIT 1",
    documentId,
  );
  if (!row) throw new Error("no receipt for the document");
  return row.id;
}

/** Runs the cron handler once with the 15-minute schedule. */
function cronTick(): Promise<void> {
  return scheduled(
    { cron: "*/15 * * * *", scheduledTime: Date.now() } as ScheduledController,
    env,
    createExecutionContext(),
  );
}

/** A vector store whose deletes are accepted and never applied. */
class NoDeleteStore extends FakeVectorStore {
  override async deleteByIds(_ids: string[]): Promise<void> {
    // A delete the store accepts and never applies.
  }
}

async function receiptOf(user: User, receiptId: string): Promise<DeletionReceipt> {
  const res = await api(user, "GET", `/receipts/${receiptId}`);
  expect(res.status).toBe(200);
  return DeletionReceiptSchema.parse(await res.json());
}

async function receiptRow(receiptId: string) {
  const [row] = await rows<{ status: string; counts_json: string | null; verified_at: number | null }>(
    "SELECT status, counts_json, verified_at FROM deletion_receipts WHERE id = ?",
    receiptId,
  );
  return row;
}

async function documentState(documentId: string): Promise<string | undefined> {
  const [row] = await rows<{ state: string }>("SELECT state FROM documents WHERE id = ?", documentId);
  return row?.state;
}

async function countRows(sql: string, bind: string): Promise<number> {
  const [row] = await rows<{ n: number }>(sql, bind);
  return row?.n ?? 0;
}

/** Uploads a PDF and waits until its ingestion has completed. */
async function ingestedDocument(user: User, pages: string[], filename: string) {
  const up = await uploadTracked(user, makeTextPdf(pages), filename, { noSleeps: true });
  await up.instance.waitForStatus("complete");
  return up;
}

/** Deletes through the route, waits for the Workflow and returns the receipt id. */
async function deleteThroughRoute(user: User, documentId: string): Promise<string> {
  await armDeletes();
  const res = await api(user, "DELETE", `/documents/${documentId}`);
  expect(res.status).toBe(202);
  const { receiptId } = DeleteDocumentResponseSchema.parse(await res.json());
  const instance = (await deleteSession?.get())?.at(-1);
  if (!instance) throw new Error("no delete instance");
  await instance.waitForStatus("complete");
  return receiptId;
}

describe("verified hard delete (T-21)", { timeout: 120_000 }, () => {
  it("removes every trace of the document, verifies it and redacts the chat (SRS 7.6)", async () => {
    const up = await ingestedDocument(
      owner,
      ["The service fee is 42 euros per month.", "The contract term is twelve months."],
      "report.pdf",
    );
    const chunkIds = (await rows<{ id: string }>("SELECT id FROM chunks WHERE version_id = ?", up.versionId)).map(
      (r) => r.id,
    );
    const vectorIds = vectors.idsOf(up.versionId);
    const prefix = `ws/${owner.workspaceId}/doc/${up.documentId}/`;
    const r2Count = (await env.FILES.list({ prefix })).objects.length;
    expect(chunkIds.length).toBeGreaterThan(0);
    expect(vectorIds.sort()).toEqual([...chunkIds].sort());

    const conversation = await createConversation(ownerCtx);
    await createMessage(ownerCtx, { conversation_id: conversation.id, role: "user", content: "What is the fee?" });
    const cited = await createMessage(ownerCtx, {
      conversation_id: conversation.id,
      role: "assistant",
      content: "The fee is 42 euros per month [1].",
      citations_json: JSON.stringify([{ n: 1, documentId: up.documentId, snippet: "The service fee is 42 euros per month." }]),
      cited_document_ids: JSON.stringify([up.documentId]),
    });
    const elsewhere = await createConversation(ownerCtx, { title: "Other" });
    const unrelated = await createMessage(ownerCtx, {
      conversation_id: elsewhere.id,
      role: "assistant",
      content: "Something else [1].",
      citations_json: JSON.stringify([{ n: 1, documentId: newId(), snippet: "Unrelated." }]),
      cited_document_ids: JSON.stringify([newId()]),
    });
    if (!cited || !unrelated) throw new Error("seed failed");

    // Straight after the DELETE the document is hidden from the list and marked deleting.
    await armDeletes();
    const res = await api(owner, "DELETE", `/documents/${up.documentId}`);
    expect(res.status).toBe(202);
    const { receiptId } = DeleteDocumentResponseSchema.parse(await res.json());
    const instance = (await deleteSession?.get())?.at(-1);
    if (!instance) throw new Error("no delete instance");
    await instance.waitForStatus("complete");

    const receiptRes = await api(owner, "GET", `/receipts/${receiptId}`);
    const receiptText = await receiptRes.text();
    expect(receiptText).not.toContain("report.pdf");
    expect(receiptText).not.toContain("fee");
    const receipt = DeletionReceiptSchema.parse(JSON.parse(receiptText));
    expect(receipt.status).toBe("verified");
    expect(receipt.verifiedAt).not.toBeNull();
    expect(receipt.summary.startsWith("Deleted and verified:")).toBe(true);
    expect(receipt.counts).toEqual({
      r2Objects: r2Count,
      vectors: vectorIds.length,
      chunks: chunkIds.length,
      insights: 1,
      versions: 1,
      messagesRedacted: 1,
    });

    expect(await countRows("SELECT COUNT(*) AS n FROM chunks WHERE document_id = ?", up.documentId)).toBe(0);
    expect(await countRows("SELECT COUNT(*) AS n FROM insights WHERE document_id = ?", up.documentId)).toBe(0);
    expect(await countRows("SELECT COUNT(*) AS n FROM document_versions WHERE document_id = ?", up.documentId)).toBe(0);
    expect(await countRows("SELECT COUNT(*) AS n FROM documents WHERE id = ?", up.documentId)).toBe(0);
    const fts = await rows<{ n: number }>("SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'fee'");
    expect(fts[0]?.n).toBe(0);
    expect((await env.FILES.list({ prefix })).objects).toEqual([]);
    expect(vectorIds.some((id) => vectors.vectors.has(id))).toBe(false);
    expect([...vectors.vectors.values()].some((v) => v.metadata.document_id === up.documentId)).toBe(false);

    const detail = ConversationDetailResponseSchema.parse(
      await (await api(owner, "GET", `/conversations/${conversation.id}`)).json(),
    );
    expect(detail.conversation.title).toBe("Untitled");
    const redacted = detail.messages.find((m) => m.id === cited.id);
    expect(redacted).toMatchObject({ content: REDACTED_ANSWER, status: "redacted", citations: [] });

    const otherDetail = ConversationDetailResponseSchema.parse(
      await (await api(owner, "GET", `/conversations/${elsewhere.id}`)).json(),
    );
    expect(otherDetail.messages.find((m) => m.id === unrelated.id)).toMatchObject({
      content: "Something else [1].",
      status: "answered",
      citations: [{ n: 1, documentId: expect.any(String), snippet: "Unrelated." }],
    });

    // The log lines never carry the filename or the text.
    const logged = spy.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).not.toContain("report.pdf");
    expect(logged).not.toContain("service fee");
    expect(logged).toContain(`"event":"delete.verified"`);
  });

  it("a document being deleted is hidden from the list and marked deleting before the Workflow finishes", async () => {
    const up = await ingestedDocument(owner, ["Quiet page about lighthouses."], "lighthouse.pdf");
    const ctx = ownerCtx;
    const begun = await beginDocumentDeletion(ctx, up.documentId);
    expect(begun?.created).toBe(true);

    const list = await (await api(owner, "GET", "/documents")).json();
    const ids = (list as { items: Array<{ id: string }> }).items.map((item) => item.id);
    expect(ids).not.toContain(up.documentId);
    expect(await documentState(up.documentId)).toBe("deleting");
  });

  it("a repeated run on a verified receipt is a no-op and leaves the receipt unchanged", async () => {
    const up = await ingestedDocument(owner, ["Page about the harbour and its piers."], "harbour.pdf");
    const receiptId = await deleteThroughRoute(owner, up.documentId);
    const before = await receiptRow(receiptId);
    expect(before?.status).toBe("verified");

    const rerunId = newId();
    await armDeletes();
    await env.DELETE_WF.create({
      id: rerunId,
      params: { workspaceId: owner.workspaceId, documentId: up.documentId, receiptId },
    });
    const status = await waitForInstance(rerunId);
    expect(status.status).toBe("complete");
    expect(status.output).toEqual({ status: "skipped" });
    expect(await receiptRow(receiptId)).toEqual(before);
  });

  it("a deletion whose vectors never disappear is never verified and stays deleting", async () => {
    const up = await ingestedDocument(owner, ["A passage that the store will refuse to forget."], "stuck.pdf");
    const stuck = new NoDeleteStore();
    for (const [id, value] of vectors.vectors) stuck.vectors.set(id, value);
    setIngestDepsForTests(fakeDeps(embedder, stuck));

    const receiptId = await deleteThroughRoute(owner, up.documentId);
    const receipt = await receiptOf(owner, receiptId);
    expect(receipt.status).toBe("failed");
    expect(receipt.verifiedAt).toBeNull();
    expect(await documentState(up.documentId)).toBe("deleting");
    expect(stuck.vectors.size).toBeGreaterThan(0);
  });

  it("the sweeper starts a missing run, and the cron handler does the same for a later one", async () => {
    const first = await ingestedDocument(owner, ["Sweep page one about tides."], "tides.pdf");
    const second = await ingestedDocument(owner, ["Sweep page two about winds."], "winds.pdf");
    await armDeletes();

    // Only the first document is stuck, so the sweep can only have started it.
    await beginDocumentDeletion(ownerCtx, first.documentId);
    await env.DB.prepare("UPDATE documents SET updated_at = 0 WHERE id = ?").bind(first.documentId).run();
    await sweepDeletions(env);
    const firstId = await latestReceiptId(first.documentId);
    await waitForVerified(firstId);
    expect((await waitForInstance(firstId)).status).toBe("complete");
    expect(await documentState(first.documentId)).toBeUndefined();

    // Now only the second is stuck, so the cron handler is what starts it.
    await beginDocumentDeletion(ownerCtx, second.documentId);
    await env.DB.prepare("UPDATE documents SET updated_at = 0 WHERE id = ?").bind(second.documentId).run();
    await cronTick();
    const secondId = await latestReceiptId(second.documentId);
    await waitForVerified(secondId);
    expect((await waitForInstance(secondId)).status).toBe("complete");
    expect(await documentState(second.documentId)).toBeUndefined();
  });

  it("the cron handler restarts a run that finished without verifying, once the store works again", async () => {
    const up = await ingestedDocument(owner, ["A passage that needs a second attempt."], "retry.pdf");
    const stuck = new NoDeleteStore();
    for (const [id, value] of vectors.vectors) stuck.vectors.set(id, value);
    setIngestDepsForTests(fakeDeps(embedder, stuck));
    const receiptId = await deleteThroughRoute(owner, up.documentId);
    expect((await receiptOf(owner, receiptId)).status).toBe("failed");

    setIngestDepsForTests(fakeDeps(embedder, vectors));
    await env.DB.prepare("UPDATE documents SET updated_at = 0 WHERE id = ?").bind(up.documentId).run();
    await armDeletes();
    await cronTick();
    await waitForVerified(receiptId);
    expect((await receiptOf(owner, receiptId)).status).toBe("verified");
    expect(await documentState(up.documentId)).toBeUndefined();
  });

  it("a malformed receipt id is the same 404 as an unknown one", async () => {
    expect((await api(owner, "GET", "/receipts/not-a-ulid")).status).toBe(404);
  });

  it("another user cannot delete the document or read its receipt", async () => {
    const up = await ingestedDocument(owner, ["Private page about orchards."], "orchard.pdf");
    const foreign = await api(other, "DELETE", `/documents/${up.documentId}`);
    expect(foreign.status).toBe(404);
    expect(await documentState(up.documentId)).toBe("active");

    const begun = await beginDocumentDeletion(ownerCtx, up.documentId);
    if (!begun) throw new Error("begin failed");
    expect((await api(other, "GET", `/receipts/${begun.receiptId}`)).status).toBe(404);
    expect((await api(owner, "GET", `/receipts/${begun.receiptId}`)).status).toBe(200);
  });

  it("ingestion refuses a document that is being deleted, and accepts an active one", async () => {
    const up = await ingestedDocument(owner, ["Guard page about ferries."], "ferry.pdf");
    await expect(assertDocumentActive(ownerCtx, up.documentId)).resolves.toBeUndefined();

    await env.DB.prepare("UPDATE documents SET state = 'deleting' WHERE id = ?").bind(up.documentId).run();
    const failure = await assertDocumentActive(ownerCtx, up.documentId).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(NonRetryableError);
    expect((failure as Error).message).toBe("DOCUMENT_DELETED");
  });
});
