// The remote variant of the four local integration suites (ADR-028). Hand-run only, against a deployed RAG Chat:
//
//   E2E_BASE_URL=https://<host> REMOTE_A_EMAIL=... REMOTE_A_PASSWORD=... REMOTE_B_EMAIL=... REMOTE_B_PASSWORD=... \
//     pnpm test:remote
//
// Make the two accounts in the browser first (sign-up needs a Turnstile challenge). Each run uses its own random
// codes and text, so a re-run does not hit the duplicate check. Every document is deleted in afterAll, also after a
// failure. The table PDF is uploaded with X-Allow-Duplicate, because its bytes cannot change between runs.
//
// What this cannot check from outside: vector ids, R2 objects, database rows and log lines. The local suites check
// those. A delete receipt starts as running and is marked verified only after the Worker has checked that the
// document's vectors and R2 objects are gone, so the delete test relies on that verified status.
import { randomBytes, randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type APIResponse } from "@playwright/test";
import { REDACTED_ANSWER } from "../../packages/shared/src/api";
import {
  ask,
  chunkOf,
  cleanupTracked,
  createConversation,
  deleteAndVerify,
  disposeClient,
  getConversation,
  getDocument,
  rawCall,
  READY_TIMEOUT_MS,
  signIn,
  upload,
  uploadsSourceOf,
  waitForActiveVersion,
  type Answer,
  type RemoteClient,
} from "./client";

const TEN_MINUTES_MS = 10 * 60 * 1000;
const FIXTURE = new URL("../../fixtures/pdfs/financial-report.pdf", import.meta.url);

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

let a: RemoteClient;
let b: RemoteClient;

test.beforeAll(async () => {
  a = await signIn("A", env("REMOTE_A_EMAIL"), env("REMOTE_A_PASSWORD"));
  b = await signIn("B", env("REMOTE_B_EMAIL"), env("REMOTE_B_PASSWORD"));
});

test.afterAll(async () => {
  if (a) await disposeClient(a);
  if (b) await disposeClient(b);
});

function versionsOf(answer: Answer): number[] {
  return [...new Set(answer.citations.map((c) => c.versionNo))];
}

/** The version the document shows now, and the state of one version (its status and error code, if any). */
async function stateOf(documentId: string, versionNo: number) {
  const detail = await getDocument(a, documentId);
  const version = detail.versions.find((v) => v.versionNo === versionNo);
  return {
    shown: detail.versionNo,
    status: version?.status ?? null,
    errorCode: version?.errorCode ?? null,
  };
}

// ---- isolation (SRS 7.4, NFR-05): B never reads, or is answered with, A's data -----------------

test.describe("isolation", () => {
  test.describe.configure({ mode: "serial" });

  const codeA = `ALPHA-${randomInt(1000, 10000)}`;
  const codeB = `BRAVO-${randomInt(1000, 10000)}`;
  const digitsA = codeA.slice("ALPHA-".length);
  const run = randomBytes(4).toString("hex");
  let docA = "";
  let docB = "";
  let convA = "";
  let chunkA = "";
  let receiptId = "";
  let uploadsSourceId = "";

  test.afterAll(cleanupTracked);

  /** B's refusal for A's code: refused, the code is in no answer text, and no citation is of A's document. */
  function expectRefusedWithoutA(asked: Answer): void {
    expect(asked.status).toBe("refused");
    expect(asked.text).not.toContain(codeA);
    expect(asked.content).not.toContain(codeA);
    expect(asked.citations.filter((c) => c.documentId === docA)).toEqual([]);
  }

  test("A and B upload near-identical documents, and both become active", async () => {
    const handbook = (code: string) =>
      Buffer.from(
        `Project code: ${code}. This project handbook lists the review meeting on Monday. Run ${run}.`,
      );
    docA = (await upload(a, "handbook.txt", handbook(codeA))).documentId;
    docB = (await upload(b, "handbook.txt", handbook(codeB))).documentId;
    await waitForActiveVersion(a, docA, 1);
    await waitForActiveVersion(b, docB, 1);
    uploadsSourceId = (await uploadsSourceOf(a)).id;
  });

  test("A deletes a second document, and its receipt verifies", async () => {
    const second = await upload(
      a,
      "second.txt",
      Buffer.from(`A second, unrelated document. Run ${run}.`),
    );
    await waitForActiveVersion(a, second.documentId, 1);
    const receipt = await deleteAndVerify(a, second.documentId);
    expect(receipt.status).toBe("verified");
    receiptId = receipt.id;
  });

  test("A's own question is answered with A's code, from A's document", async () => {
    convA = (await createConversation(a)).id;
    const answer = await ask(a, convA, "What is the project code?");
    expect(answer.status).toBe("answered");
    expect(answer.content).toContain(codeA);
    expect(answer.citations.length).toBeGreaterThan(0);
    expect(answer.citations.every((c) => c.documentId === docA)).toBe(true);
    chunkA = answer.citations[0]?.chunkId ?? "";
    expect(chunkA).not.toBe("");
  });

  test("B's own question is answered with B's code, from B's document only", async () => {
    const conversation = await createConversation(b);
    const answer = await ask(b, conversation.id, "What is the project code?");
    expect(answer.status).toBe("answered");
    expect(answer.content).toContain(codeB);
    expect(answer.content).not.toContain(codeA);
    expect(answer.citations.length).toBeGreaterThan(0);
    expect(answer.citations.every((c) => c.documentId === docB)).toBe(true);
  });

  test("B's exact question for A's code is refused, and cites nothing of A", async () => {
    const conversation = await createConversation(b);
    expectRefusedWithoutA(await ask(b, conversation.id, `What is ${codeA}?`));
  });

  test("B's paraphrase of A's code is refused, and cites nothing of A", async () => {
    const conversation = await createConversation(b);
    expectRefusedWithoutA(
      await ask(b, conversation.id, `Which identifier starts with Alpha and ends in ${digitsA}?`),
    );
  });

  test("every A id route called by B answers 404", async () => {
    const routes: Array<[string, () => Promise<APIResponse>]> = [
      ["GET /documents/:id", () => rawCall(b, "GET", `/api/documents/${docA}`)],
      [
        "GET /documents/:id/chunks/:chunkId",
        () => rawCall(b, "GET", `/api/documents/${docA}/chunks/${chunkA}`),
      ],
      ["GET /documents/:id/file", () => rawCall(b, "GET", `/api/documents/${docA}/file`)],
      ["POST /documents/:id/reindex", () => rawCall(b, "POST", `/api/documents/${docA}/reindex`)],
      [
        "POST /documents (X-Replace-Document-Id)",
        () =>
          rawCall(b, "POST", "/api/documents", {
            data: Buffer.from(`A replacement. Run ${run}.`),
            headers: {
              "Content-Type": "application/octet-stream",
              "X-Filename": "handbook.txt",
              "X-Replace-Document-Id": docA,
            },
          }),
      ],
      ["DELETE /documents/:id", () => rawCall(b, "DELETE", `/api/documents/${docA}`)],
      [
        "POST /documents/bulk-delete",
        () => rawCall(b, "POST", "/api/documents/bulk-delete", { body: { ids: [docA] } }),
      ],
      ["GET /conversations/:id", () => rawCall(b, "GET", `/api/conversations/${convA}`)],
      [
        "PATCH /conversations/:id",
        () => rawCall(b, "PATCH", `/api/conversations/${convA}`, { body: { title: "Taken over" } }),
      ],
      ["DELETE /conversations/:id", () => rawCall(b, "DELETE", `/api/conversations/${convA}`)],
      [
        "POST /chat/:conversationId/messages",
        () =>
          rawCall(b, "POST", `/api/chat/${convA}/messages`, {
            body: { question: "What is the refund window?" },
          }),
      ],
      ["POST /sources/:id/sync", () => rawCall(b, "POST", `/api/sources/${uploadsSourceId}/sync`)],
      [
        "PATCH /sources/:id",
        () =>
          rawCall(b, "PATCH", `/api/sources/${uploadsSourceId}`, { body: { name: "Taken over" } }),
      ],
      ["DELETE /sources/:id", () => rawCall(b, "DELETE", `/api/sources/${uploadsSourceId}`)],
      ["GET /receipts/:id", () => rawCall(b, "GET", `/api/receipts/${receiptId}`)],
    ];
    const statuses: Array<[string, number]> = [];
    for (const [name, call] of routes) statuses.push([name, (await call()).status()]);
    expect(statuses).toEqual(routes.map(([name]) => [name, 404]));
  });

  test("A can still read its resources, and B's calls changed nothing", async () => {
    expect((await getDocument(a, docA)).id).toBe(docA);
    expect((await rawCall(a, "GET", `/api/documents/${docA}/chunks/${chunkA}`)).status()).toBe(200);
    expect((await rawCall(a, "GET", `/api/documents/${docA}/file`)).status()).toBe(200);
    expect((await rawCall(a, "GET", `/api/receipts/${receiptId}`)).status()).toBe(200);
    const conversation = await getConversation(a, convA);
    expect(conversation.conversation.title).not.toBe("Taken over");
    expect((await uploadsSourceOf(a)).name).not.toBe("Taken over");
  });
});

// ---- version swap (SRS 7.5): answers use one version at a time --------------------------------

test.describe("version swap", () => {
  test.describe.configure({ mode: "serial" });

  const QUESTION = "How long is the notice period?";
  const run = randomBytes(4).toString("hex");
  let docId = "";
  let convId = "";

  test.afterAll(cleanupTracked);

  test("version 1 answers 30 days, citing version 1", async () => {
    docId = (await upload(a, "policy.txt", Buffer.from(`Notice period: 30 days. Run ${run}.`)))
      .documentId;
    await waitForActiveVersion(a, docId, 1);
    convId = (await createConversation(a)).id;
    const first = await ask(a, convId, QUESTION);
    expect(first.content).toContain("30 days");
    expect(versionsOf(first)).toEqual([1]);
  });

  test("while version 2 is not active, every answer says 30 days", async () => {
    const replacement = await upload(
      a,
      "policy.txt",
      Buffer.from(`Notice period: 60 days. Run ${run}.`),
      {
        replaceId: docId,
      },
    );
    expect(replacement.documentId).toBe(docId);
    expect(replacement.versionNo).toBe(2);

    // Each question is checked against the active version before and after it runs. An answer that spans the
    // swap is not compared, because either version may have answered it.
    let checked = 0;
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      if (Date.now() > deadline)
        throw new Error("timed out waiting for version 2 to become active");
      const before = await stateOf(docId, 2);
      if (before.status === "failed")
        throw new Error(`version 2 failed with error code ${before.errorCode ?? "unknown"}`);
      if (before.shown === 2) break;
      const answer = await ask(a, convId, QUESTION);
      const after = await stateOf(docId, 2);
      if (after.shown !== 2) {
        expect(answer.content).toContain("30 days");
        expect(answer.content).not.toContain("60 days");
        checked += 1;
      }
    }
    // Zero would mean version 2 was active before any question could be compared.
    expect(
      checked,
      "version 2 was active before any question could be compared, so the in-flight half of SRS 7.5 was not checked; run again",
    ).toBeGreaterThan(0);
  });

  test("after version 2 is active, five of five answers say 60 days and cite version 2", async () => {
    await waitForActiveVersion(a, docId, 2);
    for (let i = 0; i < 5; i += 1) {
      const answer = await ask(a, convId, QUESTION);
      expect(answer.content).toContain("60 days");
      expect(answer.content).not.toContain("30 days");
      expect(versionsOf(answer)).toEqual([2]);
    }
  });
});

// ---- delete (SRS 7.6): the receipt verifies in ten minutes and the cited answer is redacted -----

test.describe("delete", () => {
  test.describe.configure({ mode: "serial" });

  const QUESTION = "What is the service fee?";
  const run = randomBytes(4).toString("hex");
  let docId = "";
  let convId = "";

  test.afterAll(cleanupTracked);

  test("the answer cites the fee document, then the document is deleted and its receipt verifies within ten minutes", async () => {
    docId = (
      await upload(a, "fee.txt", Buffer.from(`The service fee is 42 euros per month. Run ${run}.`))
    ).documentId;
    await waitForActiveVersion(a, docId, 1);
    convId = (await createConversation(a)).id;

    const before = await ask(a, convId, QUESTION);
    expect(before.status).toBe("answered");
    expect(before.content).toContain("42 euros");
    expect(before.citations.some((c) => c.documentId === docId)).toBe(true);

    const receipt = await deleteAndVerify(a, docId);
    expect(receipt.status).toBe("verified");
    expect(receipt.verifiedAt).not.toBeNull();
    expect((receipt.verifiedAt ?? Number.NaN) - receipt.startedAt).toBeLessThanOrEqual(
      TEN_MINUTES_MS,
    );
    expect(receipt.counts?.messagesRedacted).toBe(1);
  });

  test("the earlier answer is redacted and has no citations", async () => {
    const detail = await getConversation(a, convId);
    const assistant = detail.messages.filter((m) => m.role === "assistant");
    expect(assistant).toHaveLength(1);
    expect(assistant[0]).toMatchObject({
      content: REDACTED_ANSWER,
      status: "redacted",
      citations: [],
    });
  });

  test("the same question is now refused, with no citation of the deleted document", async () => {
    const again = await ask(a, convId, QUESTION);
    expect(again.status).toBe("refused");
    expect(again.content).not.toContain("42 euros");
    expect(again.citations.some((c) => c.documentId === docId)).toBe(false);
  });
});

// ---- table (SRS 7.7): cell numbers from the page they sit on -----------------------------------

/** Expected cells, as in suite-table.test.ts: the page each answer is on and the exact number. */
const CELLS = [
  { question: "What was Q1 revenue for Region Harbor?", page: 20, value: "10,011" },
  { question: "What was Q3 revenue for Region West?", page: 21, value: "16,005" },
  { question: "What was Q4 revenue for Region Falcon?", page: 22, value: "21,962" },
  { question: "What were the Software costs for Logistics?", page: 31, value: "1,145" },
] as const;

test.describe("table", () => {
  test.describe.configure({ mode: "serial" });

  let docId = "";
  let convId = "";

  test.afterAll(cleanupTracked);

  test("the 40-page report becomes active with 40 pages", async () => {
    const bytes = await readFile(FIXTURE);
    docId = (await upload(a, "financial-report.pdf", bytes, { allowDuplicate: true })).documentId;
    const detail = await waitForActiveVersion(a, docId, 1);
    expect(detail.pageCount).toBe(40);
    convId = (await createConversation(a)).id;
  });

  for (const cell of CELLS) {
    test(`answers "${cell.question}" with ${cell.value}, citing page ${cell.page}`, async () => {
      const asked = await ask(a, convId, cell.question);
      expect(asked.status).toBe("answered");
      expect(asked.content).toContain(cell.value);
      expect(asked.citations.length).toBeGreaterThan(0);
      for (const citation of asked.citations) {
        expect(citation.documentId).toBe(docId);
        expect(citation.pageStart).not.toBeNull();
        expect(citation.pageEnd).not.toBeNull();
        expect(citation.pageStart ?? Number.NaN).toBeLessThanOrEqual(cell.page);
        expect(citation.pageEnd ?? Number.NaN).toBeGreaterThanOrEqual(cell.page);
        const chunk = await chunkOf(a, docId, citation.chunkId);
        expect(chunk.text).toContain(cell.value);
      }
    });
  }
});
