import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  BulkDeleteResponseSchema,
  DeleteDocumentResponseSchema,
  DeletionCountsSchema,
  DeletionReceiptSchema,
  DocumentListResponseSchema,
  UploadResponseSchema,
  receiptSummary,
  type UploadResponse,
} from "@docchat/shared";
import { makeTextPdf, newUser, postUpload, rows, type User } from "./ingest-helpers";

const BASE = "http://localhost:8787";
const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

let owner: User;
let other: User;

beforeAll(async () => {
  owner = await newUser();
  other = await newUser();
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

let uploads = 0;
/** Each upload has unique bytes, so the duplicate check never refuses it. */
async function upload(user: User, filename = "contract.pdf"): Promise<UploadResponse> {
  uploads += 1;
  const res = await postUpload(user, makeTextPdf([`Passage ${uploads} ${Date.now()}`]), filename);
  expect(res.status).toBe(202);
  return UploadResponseSchema.parse(await res.json());
}

async function stateOf(documentId: string): Promise<string | undefined> {
  const [row] = await rows<{ state: string }>("SELECT state FROM documents WHERE id = ?", documentId);
  return row?.state;
}

describe("DELETE /api/documents/:id", () => {
  it("returns 202 with a receipt, hides the document and exposes a running receipt", async () => {
    const doc = await upload(owner, "secret-contract.pdf");
    const res = await api(owner, "DELETE", `/documents/${doc.documentId}`);
    expect(res.status).toBe(202);
    const { receiptId } = DeleteDocumentResponseSchema.parse(await res.json());

    // The Workflow runs for real and may already have removed the row, so either state is valid here.
    const state = await stateOf(doc.documentId);
    expect(state === undefined || state === "deleting").toBe(true);
    const list = DocumentListResponseSchema.parse(await (await api(owner, "GET", "/documents")).json());
    expect(list.items.map((item) => item.id)).not.toContain(doc.documentId);
    expect((await api(owner, "GET", `/documents/${doc.documentId}`)).status).toBe(404);

    const receiptRes = await api(owner, "GET", `/receipts/${receiptId}`);
    expect(receiptRes.status).toBe(200);
    const text = await receiptRes.text();
    expect(text).not.toContain("secret-contract");
    const receipt = DeletionReceiptSchema.parse(JSON.parse(text));
    // The Workflow may have verified the receipt already. It must never be failed here.
    expect(["running", "verified"]).toContain(receipt.status);
    expect(receipt.counts === null || DeletionCountsSchema.safeParse(receipt.counts).success).toBe(true);
    expect(receipt).toMatchObject({
      id: receiptId,
      targetType: "document",
      targetId: doc.documentId,
    });
    if (receipt.status === "running") expect(receipt.summary).toBe("Deleting…");
  });

  it("is idempotent: a repeat DELETE returns the same receipt and keeps one receipt row", async () => {
    const doc = await upload(owner);
    const first = DeleteDocumentResponseSchema.parse(
      await (await api(owner, "DELETE", `/documents/${doc.documentId}`)).json(),
    );
    const second = await api(owner, "DELETE", `/documents/${doc.documentId}`);
    expect(second.status).toBe(202);
    expect(DeleteDocumentResponseSchema.parse(await second.json()).receiptId).toBe(first.receiptId);

    const receiptRows = await rows<{ id: string }>(
      "SELECT id FROM deletion_receipts WHERE workspace_id = ? AND target_type = 'document' AND target_id = ?",
      owner.workspaceId,
      doc.documentId,
    );
    expect(receiptRows).toHaveLength(1);
  });

  it("gives 404 for another workspace's document and leaves it active", async () => {
    const doc = await upload(owner);
    const res = await api(other, "DELETE", `/documents/${doc.documentId}`);
    expect(res.status).toBe(404);
    expect(await stateOf(doc.documentId)).toBe("active");
  });

  it("gives 404 for another workspace's receipt, and for a malformed id", async () => {
    const doc = await upload(owner);
    const { receiptId } = DeleteDocumentResponseSchema.parse(
      await (await api(owner, "DELETE", `/documents/${doc.documentId}`)).json(),
    );
    expect((await api(other, "GET", `/receipts/${receiptId}`)).status).toBe(404);
    expect((await api(owner, "GET", "/receipts/does-not-exist")).status).toBe(404);
    expect((await api(owner, "DELETE", "/documents/not-a-ulid")).status).toBe(404);
  });
});

describe("POST /api/documents/bulk-delete", () => {
  it("returns 202 with one receipt per document and marks both deleting", async () => {
    const first = await upload(owner);
    const second = await upload(owner);
    const res = await api(owner, "POST", "/documents/bulk-delete", {
      ids: [first.documentId, second.documentId],
    });
    expect(res.status).toBe(202);
    const { receiptIds } = BulkDeleteResponseSchema.parse(await res.json());
    expect(receiptIds).toHaveLength(2);
    expect(new Set(receiptIds).size).toBe(2);
    expect(await stateOf(first.documentId)).toBe("deleting");
    expect(await stateOf(second.documentId)).toBe("deleting");
  });

  it("rejects more than 50 ids with 400", async () => {
    const ids = Array.from({ length: 51 }, (_, i) => String(i).padStart(26, ULID_ALPHABET[0]));
    const res = await api(owner, "POST", "/documents/bulk-delete", { ids });
    expect(res.status).toBe(400);
  });

  it("rejects an empty id list with 400", async () => {
    const res = await api(owner, "POST", "/documents/bulk-delete", { ids: [] });
    expect(res.status).toBe(400);
  });

  it("returns 404 and changes nothing when one id is another workspace's", async () => {
    const own = await upload(owner);
    const foreign = await upload(other);
    const res = await api(owner, "POST", "/documents/bulk-delete", {
      ids: [own.documentId, foreign.documentId],
    });
    expect(res.status).toBe(404);
    expect(await stateOf(own.documentId)).toBe("active");
    expect(await stateOf(foreign.documentId)).toBe("active");
  });
});

describe("receiptSummary", () => {
  it("says a running deletion is in progress", () => {
    expect(receiptSummary({ status: "running", counts: null })).toBe("Deleting…");
  });

  it("says a failed receipt will be retried", () => {
    expect(receiptSummary({ status: "failed", counts: null })).toBe(
      "Deletion could not be verified yet. It will be retried.",
    );
  });

  it("lists the verified counts in order, with singular and plural forms", () => {
    expect(
      receiptSummary({
        status: "verified",
        counts: { r2Objects: 1, vectors: 212, chunks: 212, insights: 1, versions: 1, messagesRedacted: 3 },
      }),
    ).toBe("Deleted and verified: 1 stored file, 212 passages, 212 vectors, summary, 3 chat answers redacted.");
  });

  it("says only 'Deleted and verified.' when there are no counts", () => {
    expect(receiptSummary({ status: "verified", counts: null })).toBe("Deleted and verified.");
  });
});
