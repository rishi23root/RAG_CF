import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { newId } from "../../src/lib/ids";
import type { Ctx } from "../../src/db/types";
import * as workspaces from "../../src/db/repos/workspaces";
import * as sources from "../../src/db/repos/sources";
import * as documents from "../../src/db/repos/documents";
import * as chunks from "../../src/db/repos/chunks";
import * as conversations from "../../src/db/repos/conversations";
import * as receipts from "../../src/db/repos/receipts";
import * as system from "../../src/db/repos/system";

// Test storage is shared across tests and files, so every seed uses fresh ids and never assumes an empty table.

interface SeededIds {
  sourceId: string;
  spareSourceId: string;
  documentId: string;
  externalDocumentId: string;
  externalId: string;
  versionId: string;
  freeVersionId: string;
  chunkIds: string[];
  conversationId: string;
  messageId: string;
  citingMessageId: string;
  receiptId: string;
}

const WORKSPACE_TABLES: Array<{ table: string; orderBy: string }> = [
  { table: "sources", orderBy: "id" },
  { table: "documents", orderBy: "id" },
  { table: "document_versions", orderBy: "id" },
  { table: "chunks", orderBy: "id" },
  { table: "insights", orderBy: "version_id" },
  { table: "conversations", orderBy: "id" },
  { table: "messages", orderBy: "id" },
  { table: "deletion_receipts", orderBy: "id" },
];

async function seedCtx(): Promise<Ctx> {
  const userId = newId();
  const workspaceId = newId();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      'insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values (?, ?, ?, 1, ?, ?)',
    ).bind(userId, "Test user", `${userId}@example.test`, now, now),
    env.DB.prepare("insert into workspaces (id, owner_user_id, created_at) values (?, ?, ?)").bind(
      workspaceId,
      userId,
      now,
    ),
  ]);
  return { userId, workspaceId };
}

function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`seed failed: ${what}`);
  return value;
}

async function seedAll(ctx: Ctx): Promise<SeededIds> {
  const source = must(
    await sources.createSource(ctx, { type: "upload", name: "Source" }),
    "source",
  );
  const spare = must(
    await sources.createSource(ctx, { type: "upload", name: "Spare source" }),
    "spare source",
  );
  const doc = must(
    await documents.createDocument(ctx, {
      source_id: source.id,
      title: "Doc",
      mime: "text/plain",
    }),
    "document",
  );
  const externalId = `https://example.test/${newId()}`;
  const external = must(
    await documents.createDocument(ctx, {
      source_id: source.id,
      title: "Web page",
      mime: "text/html",
      external_id: externalId,
    }),
    "external document",
  );
  const version = must(
    await documents.createVersion(ctx, {
      document_id: doc.id,
      version_no: 1,
      filename: "a.txt",
      r2_key: `r2/${newId()}`,
      sha256: "abc",
      size_bytes: 10,
    }),
    "version",
  );
  const freeVersion = must(
    await documents.createVersion(ctx, {
      document_id: doc.id,
      version_no: 2,
      filename: "b.txt",
      r2_key: `r2/${newId()}`,
      sha256: "def",
      size_bytes: 10,
    }),
    "free version",
  );
  const insertedChunks = await chunks.insertChunks(ctx, version.id, [
    { ordinal: 0, kind: "text", text: `first ${newId()}`, token_count: 2 },
    { ordinal: 1, kind: "text", text: `second ${newId()}`, token_count: 2 },
  ]);
  if (insertedChunks.length !== 2) throw new Error("seed failed: chunks");
  must(await chunks.createInsight(ctx, version.id), "insight");
  const conversation = must(
    await conversations.createConversation(ctx, { title: "Chat" }),
    "conversation",
  );
  const message = must(
    await conversations.createMessage(ctx, {
      conversation_id: conversation.id,
      role: "user",
      content: "hello",
    }),
    "message",
  );
  const citing = must(
    await conversations.createMessage(ctx, {
      conversation_id: conversation.id,
      role: "assistant",
      content: "An answer.",
      cited_document_ids: JSON.stringify([doc.id]),
    }),
    "citing message",
  );
  const receipt = must(
    await receipts.createReceipt(ctx, { target_type: "document", target_id: doc.id }),
    "receipt",
  );
  return {
    sourceId: source.id,
    spareSourceId: spare.id,
    documentId: doc.id,
    externalDocumentId: external.id,
    externalId,
    versionId: version.id,
    freeVersionId: freeVersion.id,
    chunkIds: insertedChunks.map((c) => c.id),
    conversationId: conversation.id,
    messageId: message.id,
    citingMessageId: citing.id,
    receiptId: receipt.id,
  };
}

async function snapshot(workspaceId: string): Promise<string> {
  const out: Record<string, unknown[]> = {};
  for (const { table, orderBy } of WORKSPACE_TABLES) {
    const result = await env.DB.prepare(
      `select * from ${table} where workspace_id = ? order by ${orderBy}`,
    )
      .bind(workspaceId)
      .all();
    out[table] = result.results;
  }
  return JSON.stringify(out);
}

// "Nothing" means null, false or an empty array: what a repo returns when the row is not in ctx's workspace.
function isNothing(value: unknown): boolean {
  return value === null || value === false || (Array.isArray(value) && value.length === 0);
}

interface IsolationCase {
  name: string;
  kind: "read" | "update" | "delete" | "create";
  run: (ctx: Ctx, a: SeededIds) => Promise<unknown>;
}

const cases: IsolationCase[] = [
  { name: "getSource", kind: "read", run: (ctx, a) => sources.getSource(ctx, a.sourceId) },
  { name: "listSources", kind: "read", run: (ctx) => sources.listSources(ctx) },
  { name: "getLiveSource", kind: "read", run: (ctx, a) => sources.getLiveSource(ctx, a.sourceId) },
  { name: "listLiveSources", kind: "read", run: (ctx) => sources.listLiveSources(ctx) },
  {
    name: "updateSource",
    kind: "update",
    run: (ctx, a) => sources.updateSource(ctx, a.sourceId, { name: "Renamed" }),
  },
  {
    name: "markSourceDeleting",
    kind: "update",
    run: (ctx, a) => sources.markSourceDeleting(ctx, a.sourceId),
  },
  // The spare source has no documents, so the delete is not blocked by documents.source_id.
  {
    name: "deleteSource",
    kind: "delete",
    run: (ctx, a) => sources.deleteSource(ctx, a.spareSourceId),
  },
  {
    name: "createDocument",
    kind: "create",
    run: (ctx, a) =>
      documents.createDocument(ctx, { source_id: a.sourceId, title: "Other", mime: "text/plain" }),
  },
  { name: "getDocument", kind: "read", run: (ctx, a) => documents.getDocument(ctx, a.documentId) },
  { name: "listDocuments", kind: "read", run: (ctx) => documents.listDocuments(ctx) },
  {
    name: "getDocumentByExternalId",
    kind: "read",
    run: (ctx, a) => documents.getDocumentByExternalId(ctx, a.sourceId, a.externalId),
  },
  {
    name: "listDocumentsBySource",
    kind: "read",
    run: (ctx, a) => documents.listDocumentsBySource(ctx, a.sourceId),
  },
  {
    name: "getWorkspaceUsage",
    kind: "read",
    // Usage is always an object, so the owner's non-zero usage is kept and a foreign workspace's zero is "nothing".
    run: async (ctx) => {
      const usage = await documents.getWorkspaceUsage(ctx);
      return usage.documents + usage.bytes > 0 ? usage : null;
    },
  },
  {
    name: "updateDocument",
    kind: "update",
    run: (ctx, a) => documents.updateDocument(ctx, a.documentId, { title: "Renamed" }),
  },
  {
    // raiseLatestVersion returns nothing, so the case reports the document after the raise.
    name: "raiseLatestVersion",
    kind: "update",
    run: async (ctx, a) => {
      await documents.raiseLatestVersion(ctx, a.documentId, 7);
      return documents.getDocument(ctx, a.documentId);
    },
  },
  {
    name: "deleteDocument",
    kind: "delete",
    run: (ctx, a) => documents.deleteDocument(ctx, a.documentId),
  },
  {
    name: "createVersion",
    kind: "create",
    run: (ctx, a) =>
      documents.createVersion(ctx, {
        document_id: a.documentId,
        version_no: 3,
        filename: "c.txt",
        r2_key: `r2/${newId()}`,
        sha256: "ghi",
        size_bytes: 10,
      }),
  },
  { name: "getVersion", kind: "read", run: (ctx, a) => documents.getVersion(ctx, a.versionId) },
  {
    name: "listVersions",
    kind: "read",
    run: (ctx, a) => documents.listVersions(ctx, a.documentId),
  },
  {
    name: "updateVersion",
    kind: "update",
    run: (ctx, a) => documents.updateVersion(ctx, a.versionId, { status: "ready" }),
  },
  {
    name: "deleteVersion",
    kind: "delete",
    run: (ctx, a) => documents.deleteVersion(ctx, a.versionId),
  },
  {
    name: "insertChunks",
    kind: "create",
    run: (ctx, a) =>
      chunks.insertChunks(ctx, a.versionId, [
        { ordinal: 5, kind: "text", text: `extra ${newId()}`, token_count: 2 },
      ]),
  },
  { name: "getChunk", kind: "read", run: (ctx, a) => chunks.getChunk(ctx, a.chunkIds[0] ?? "") },
  { name: "listChunks", kind: "read", run: (ctx, a) => chunks.listChunks(ctx, a.versionId) },
  {
    name: "deleteChunksByVersion",
    kind: "delete",
    run: (ctx, a) => chunks.deleteChunksByVersion(ctx, a.versionId),
  },
  // The free version has no insight yet, so the owner's create succeeds.
  {
    name: "createInsight",
    kind: "create",
    run: (ctx, a) => chunks.createInsight(ctx, a.freeVersionId),
  },
  { name: "getInsight", kind: "read", run: (ctx, a) => chunks.getInsight(ctx, a.versionId) },
  {
    name: "updateInsight",
    kind: "update",
    run: (ctx, a) => chunks.updateInsight(ctx, a.versionId, { status: "ready" }),
  },
  {
    name: "deleteInsight",
    kind: "delete",
    run: (ctx, a) => chunks.deleteInsight(ctx, a.versionId),
  },
  {
    name: "getConversation",
    kind: "read",
    run: (ctx, a) => conversations.getConversation(ctx, a.conversationId),
  },
  { name: "listConversations", kind: "read", run: (ctx) => conversations.listConversations(ctx) },
  {
    name: "updateConversation",
    kind: "update",
    run: (ctx, a) => conversations.updateConversation(ctx, a.conversationId, { title: "Renamed" }),
  },
  {
    name: "deleteConversation",
    kind: "delete",
    run: (ctx, a) => conversations.deleteConversation(ctx, a.conversationId),
  },
  {
    name: "createMessage",
    kind: "create",
    run: (ctx, a) =>
      conversations.createMessage(ctx, {
        conversation_id: a.conversationId,
        role: "user",
        content: "other",
      }),
  },
  { name: "getMessage", kind: "read", run: (ctx, a) => conversations.getMessage(ctx, a.messageId) },
  {
    name: "listMessages",
    kind: "read",
    run: (ctx, a) => conversations.listMessages(ctx, a.conversationId),
  },
  {
    name: "updateMessage",
    kind: "update",
    run: (ctx, a) => conversations.updateMessage(ctx, a.messageId, { content: "edited" }),
  },
  {
    name: "deleteMessage",
    kind: "delete",
    run: (ctx, a) => conversations.deleteMessage(ctx, a.messageId),
  },
  { name: "getReceipt", kind: "read", run: (ctx, a) => receipts.getReceipt(ctx, a.receiptId) },
  {
    name: "updateReceipt",
    kind: "update",
    run: (ctx, a) => receipts.updateReceipt(ctx, a.receiptId, { status: "verified" }),
  },
  {
    name: "beginDocumentDeletion",
    kind: "update",
    run: (ctx, a) => documents.beginDocumentDeletion(ctx, a.documentId),
  },
  {
    name: "countDocumentDerived",
    kind: "read",
    // A count of zero is "nothing" for a foreign workspace; the owner's count is non-zero.
    run: async (ctx, a) => {
      const counted = await chunks.countDocumentDerived(ctx, a.documentId);
      return counted.chunks + counted.insights > 0 ? counted : null;
    },
  },
  {
    name: "deleteDocumentDerived",
    kind: "delete",
    run: async (ctx, a) => {
      const removed = await chunks.deleteDocumentDerived(ctx, a.documentId);
      return removed.chunks + removed.insights > 0 ? removed : null;
    },
  },
  {
    name: "maxOrdinalByVersion",
    kind: "read",
    run: async (ctx, a) => {
      const ordinals = await chunks.maxOrdinalByVersion(ctx, a.documentId);
      return ordinals.size > 0 ? ordinals : null;
    },
  },
  {
    name: "countMessagesCiting",
    kind: "read",
    run: async (ctx, a) => {
      const count = await conversations.countMessagesCiting(ctx, a.documentId);
      return count > 0 ? count : null;
    },
  },
  {
    name: "redactMessagesCiting",
    kind: "update",
    run: async (ctx, a) => {
      const redacted = await conversations.redactMessagesCiting(ctx, a.documentId);
      return redacted > 0 ? redacted : null;
    },
  },
  {
    // deleteDocumentRows returns nothing, so the case reports the document as it was before the delete.
    name: "deleteDocumentRows",
    kind: "delete",
    run: async (ctx, a) => {
      const before = await documents.getDocument(ctx, a.documentId);
      await documents.deleteDocumentRows(ctx, a.documentId);
      return before;
    },
  },
  {
    name: "findReceiptForTarget",
    kind: "read",
    run: (ctx, a) => receipts.findReceiptForTarget(ctx, "document", a.documentId),
  },
];

describe("repositories: workspace isolation", () => {
  it.each(cases)("$name never touches another workspace", async ({ name, run }) => {
    const ctxA = await seedCtx();
    const idsA = await seedAll(ctxA);
    const ctxB = await seedCtx();

    const beforeA = await snapshot(ctxA.workspaceId);
    const beforeB = await snapshot(ctxB.workspaceId);

    const resultB = await run(ctxB, idsA);
    expect(
      isNothing(resultB),
      `${name} from another workspace returned ${JSON.stringify(resultB)}`,
    ).toBe(true);
    expect(await snapshot(ctxA.workspaceId), `${name} changed workspace A`).toBe(beforeA);
    expect(await snapshot(ctxB.workspaceId), `${name} changed workspace B`).toBe(beforeB);

    const resultA = await run(ctxA, idsA);
    expect(isNothing(resultA), `${name} from the owner returned nothing`).toBe(false);
  });
});

// The retrieval reads are covered by their own isolation test in retrieval.test.ts.
const EXEMPT = [
  "getWorkspace",
  "getOrCreateWorkspaceForUser",
  "createSource",
  "createConversation",
  "createReceipt",
  "resolveScope",
  "gateVectorCandidates",
  "ftsSearch",
  "loadGatedChunks",
  "listAdjacentChunks",
  // The system sweep query. It is cross-workspace by design and is tested in delete.test.ts.
  "listStuckDeletions",
  // Pure helper: parses a source row already read. It takes no ctx and touches no D1 table.
  "parseSourceConfig",
];

describe("repositories: coverage guard", () => {
  it("every exported repo function has an isolation case, except the exempt ones", () => {
    const exported: string[] = [];
    for (const mod of [workspaces, sources, documents, chunks, conversations, receipts, system]) {
      for (const [key, value] of Object.entries(mod)) {
        if (typeof value === "function") exported.push(key);
      }
    }
    const expected = exported.filter((n) => !EXEMPT.includes(n)).sort();
    const actual = cases.map((c) => c.name).sort();
    expect(actual).toEqual(expected);
  });
});

describe("repositories: getWorkspace", () => {
  it("returns the caller's own workspace and null for a foreign workspace id", async () => {
    const a = await seedCtx();
    const b = await seedCtx();
    const own = await workspaces.getWorkspace(b);
    expect(own?.id).toBe(b.workspaceId);
    expect(
      await workspaces.getWorkspace({ userId: b.userId, workspaceId: a.workspaceId }),
    ).toBeNull();
  });
});

describe("repositories: cascade", () => {
  it("deleting a document removes its versions, chunks, FTS rows and insight", async () => {
    const ctx = await seedCtx();
    const ids = await seedAll(ctx);
    const word = `ftsprobe${newId().toLowerCase()}`;
    await chunks.insertChunks(ctx, ids.versionId, [
      { ordinal: 9, kind: "text", text: `probe ${word}`, token_count: 2 },
    ]);
    const query = "select rowid from chunks_fts where chunks_fts match ?";
    const before = await env.DB.prepare(query).bind(word).all();
    expect(before.results.length).toBe(1);

    expect(await documents.deleteDocument(ctx, ids.documentId)).toBe(true);
    expect(await documents.listVersions(ctx, ids.documentId)).toEqual([]);
    expect(await chunks.listChunks(ctx, ids.versionId)).toEqual([]);
    expect(await chunks.getInsight(ctx, ids.versionId)).toBeNull();
    const after = await env.DB.prepare(query).bind(word).all();
    expect(after.results).toEqual([]);
  });
});

describe("repositories: identifiers", () => {
  it("updateScoped rejects a column name that is not a plain identifier", async () => {
    const ctx = await seedCtx();
    const ids = await seedAll(ctx);
    await expect(
      sources.updateSource(ctx, ids.sourceId, { ["name = 'x' --"]: "y" } as never),
    ).rejects.toThrow();
  });

  it("updates refuse columns the repository does not allow", async () => {
    const ctxA = await seedCtx();
    const idsA = await seedAll(ctxA);
    const before = await snapshot(ctxA.workspaceId);

    await expect(
      documents.updateDocument(ctxA, idsA.documentId, {
        active_version_id: idsA.versionId,
      } as never),
    ).rejects.toThrow();
    await expect(
      conversations.updateMessage(ctxA, idsA.messageId, { conversation_id: newId() } as never),
    ).rejects.toThrow();
    await expect(
      documents.updateVersion(ctxA, idsA.versionId, { document_id: newId() } as never),
    ).rejects.toThrow();

    expect(await snapshot(ctxA.workspaceId)).toBe(before);
  });

  it("updateScoped refuses to change workspace_id or the id column", async () => {
    const ctxA = await seedCtx();
    const idsA = await seedAll(ctxA);
    const ctxB = await seedCtx();
    await seedAll(ctxB);

    const beforeA = await snapshot(ctxA.workspaceId);
    const beforeB = await snapshot(ctxB.workspaceId);

    await expect(
      sources.updateSource(ctxA, idsA.sourceId, { workspace_id: ctxB.workspaceId } as never),
    ).rejects.toThrow();
    await expect(
      sources.updateSource(ctxA, idsA.sourceId, { id: newId() } as never),
    ).rejects.toThrow();
    await expect(
      chunks.updateInsight(ctxA, idsA.versionId, { version_id: idsA.freeVersionId } as never),
    ).rejects.toThrow();

    expect(await snapshot(ctxA.workspaceId)).toBe(beforeA);
    expect(await snapshot(ctxB.workspaceId)).toBe(beforeB);
  });
});

describe("repositories: guarded inserts", () => {
  it("insertChunks into a missing version returns nothing and writes nothing", async () => {
    const ctxA = await seedCtx();
    await seedAll(ctxA);
    const before = await snapshot(ctxA.workspaceId);

    const rows = await chunks.insertChunks(ctxA, newId(), [
      { ordinal: 0, kind: "text", text: "orphan", token_count: 1 },
    ]);
    expect(rows).toEqual([]);
    expect(await snapshot(ctxA.workspaceId)).toBe(before);
  });

  it("insertChunks returns no row when the version is deleted before the batch runs", async () => {
    const ctxA = await seedCtx();
    const idsA = await seedAll(ctxA);

    // Stage the race: the version is still there for the read, and gone when the inserts run.
    const realBatch = env.DB.batch.bind(env.DB);
    const batch = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
      await env.DB.prepare("delete from document_versions where id = ?")
        .bind(idsA.freeVersionId)
        .run();
      return realBatch(statements);
    });
    try {
      const rows = await chunks.insertChunks(ctxA, idsA.freeVersionId, [
        { ordinal: 0, kind: "text", text: `late ${newId()}`, token_count: 2 },
      ]);
      expect(batch).toHaveBeenCalledTimes(1);
      expect(rows).toEqual([]);
    } finally {
      batch.mockRestore();
    }
    const stored = await env.DB.prepare("select count(*) as n from chunks where version_id = ?")
      .bind(idsA.freeVersionId)
      .first<{ n: number }>();
    expect(stored?.n).toBe(0);
  });
});

describe("repositories: deleteDocumentRows", () => {
  it("leaves an active document and its versions alone", async () => {
    const ctx = await seedCtx();
    const ids = await seedAll(ctx);
    await documents.deleteDocumentRows(ctx, ids.documentId);
    expect(await documents.getDocument(ctx, ids.documentId)).not.toBeNull();
    expect((await documents.listVersions(ctx, ids.documentId)).length).toBe(2);
  });
});
