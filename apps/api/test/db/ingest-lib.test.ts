import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { newId } from "../../src/lib/ids";
import { log, workspaceHash } from "../../src/lib/log";
import { visibilityDelaysMs } from "../../src/lib/backoff";
import { createVectorizeStore } from "../../src/lib/vectors";
import { getJson, putJson, deletePrefix } from "../../src/services/storage";
import type { Ctx } from "../../src/db/types";
import * as sources from "../../src/db/repos/sources";
import * as documents from "../../src/db/repos/documents";
import * as chunks from "../../src/db/repos/chunks";
import { activateVersion } from "../../src/db/repos/versions";
import { codeOf } from "../../src/workflows/ingest";

// Test storage is shared across tests and files, so every seed uses fresh ids and never assumes an empty table.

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

async function seedDocument(ctx: Ctx) {
  const source = must(await sources.createSource(ctx, { type: "upload", name: "Source" }), "source");
  const doc = must(
    await documents.createDocument(ctx, { source_id: source.id, title: "Doc", mime: "text/plain" }),
    "document",
  );
  return { source, doc };
}

function versionInput(documentId: string, versionNo: number, status: "ready" | "indexing" | "queued") {
  return {
    document_id: documentId,
    version_no: versionNo,
    filename: "a.txt",
    r2_key: `r2/${newId()}`,
    sha256: "abc",
    size_bytes: 10,
    status,
  };
}

describe("log", () => {
  it("keeps allow-listed fields and drops undefined ones", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      log("ingest.test", { workspaceId: "ws1", count: 3, status: "ok", documentId: undefined });
      expect(spy).toHaveBeenCalledTimes(1);
      const parsed: unknown = JSON.parse(String(spy.mock.calls[0]?.[0]));
      expect(parsed).toEqual({ event: "ingest.test", workspaceHash: workspaceHash("ws1"), count: 3, status: "ok" });
    } finally {
      spy.mockRestore();
    }
  });

  it("throws on text, filename and url, names the keys and never their values", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      // The cast reaches the run-time check: these keys are outside the allow-list the type enforces.
      const fields = {
        workspaceId: "ws1",
        text: "private document body",
        filename: "secret.pdf",
        url: "https://example.test/private",
      } as unknown as Parameters<typeof log>[1];
      let message = "";
      try {
        log("ingest.test", fields);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain("text");
      expect(message).toContain("filename");
      expect(message).toContain("url");
      expect(message).not.toContain("private document body");
      expect(message).not.toContain("secret.pdf");
      expect(message).not.toContain("example.test");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("visibilityDelaysMs", () => {
  it("uses the default schedule, summing to ten minutes with no delay above two minutes", () => {
    const delays = visibilityDelaysMs();
    expect(delays).toEqual([5000, 10000, 20000, 40000, 80000, 120000, 120000, 120000, 85000]);
    expect(delays.reduce((sum, d) => sum + d, 0)).toBe(600000);
    expect(Math.max(...delays)).toBeLessThanOrEqual(120000);
  });
});

describe("storage JSON and prefix helpers", () => {
  it("round-trips JSON and returns null for a missing key", async () => {
    const key = `test/${newId()}/doc.json`;
    await putJson(key, { a: 1, b: ["x"] });
    expect(await getJson(key)).toEqual({ a: 1, b: ["x"] });
    expect(await getJson(`test/${newId()}/missing.json`)).toBeNull();
  });

  it("deletePrefix removes every key under the prefix and leaves the rest", async () => {
    const prefix = `test/${newId()}/`;
    const outside = `test/${newId()}-other/outside`;
    await env.FILES.put(`${prefix}a`, "1");
    await env.FILES.put(`${prefix}tmp/b`, "2");
    await env.FILES.put(`${prefix}c`, "3");
    await env.FILES.put(outside, "4");
    expect(await deletePrefix(prefix)).toBe(3);
    expect(await env.FILES.head(`${prefix}a`)).toBeNull();
    expect(await env.FILES.head(`${prefix}tmp/b`)).toBeNull();
    expect(await env.FILES.head(outside)).not.toBeNull();
  });
});

describe("insertChunks with ids and grouping", () => {
  it("stores the ids it is given", async () => {
    const ctx = await seedCtx();
    const { doc } = await seedDocument(ctx);
    const version = must(await documents.createVersion(ctx, versionInput(doc.id, 1, "queued")), "version");
    const explicit = [newId(), newId()];
    const stored = await chunks.insertChunks(ctx, version.id, [
      { id: explicit[0], ordinal: 0, kind: "text", text: "one", token_count: 1 },
      { id: explicit[1], ordinal: 1, kind: "text", text: "two", token_count: 1 },
    ]);
    expect(stored.map((c) => c.id)).toEqual(explicit);
    const listed = await chunks.listChunks(ctx, version.id);
    expect(listed.map((c) => c.id).sort()).toEqual([...explicit].sort());
  });

  it("stores all 250 chunks across groups", async () => {
    const ctx = await seedCtx();
    const { doc } = await seedDocument(ctx);
    const version = must(await documents.createVersion(ctx, versionInput(doc.id, 1, "queued")), "version");
    const input = Array.from({ length: 250 }, (_, i) => ({
      ordinal: i,
      kind: "text" as const,
      text: `chunk ${i}`,
      token_count: 2,
    }));
    const stored = await chunks.insertChunks(ctx, version.id, input);
    expect(stored).toHaveLength(250);
    expect(await chunks.listChunks(ctx, version.id)).toHaveLength(250);
  });
});

describe("activateVersion", () => {
  // Builds a document with v1 ready and active, then v2 indexing and latest.
  async function activeWithV2() {
    const ctx = await seedCtx();
    const { doc } = await seedDocument(ctx);
    const v1 = must(await documents.createVersion(ctx, versionInput(doc.id, 1, "ready")), "v1");
    expect(await documents.updateDocument(ctx, doc.id, { latest_version_no: 1 })).toBe(true);
    expect(await activateVersion(ctx, doc.id, v1.id, 1000)).toBe(true);
    const v2 = must(await documents.createVersion(ctx, versionInput(doc.id, 2, "indexing")), "v2");
    expect(await documents.updateDocument(ctx, doc.id, { latest_version_no: 2 })).toBe(true);
    return { ctx, docId: doc.id, v1, v2 };
  }

  it("activates the latest version and supersedes the previous one", async () => {
    const { ctx, docId, v1, v2 } = await activeWithV2();
    expect(await activateVersion(ctx, docId, v2.id, 2000)).toBe(true);

    const doc = must(await documents.getDocument(ctx, docId), "doc");
    expect(doc.active_version_id).toBe(v2.id);

    const after2 = must(await documents.getVersion(ctx, v2.id), "v2 after");
    expect(after2.status).toBe("ready");
    expect(after2.progress).toBe(100);
    expect(after2.activated_at).not.toBeNull();

    const after1 = must(await documents.getVersion(ctx, v1.id), "v1 after");
    expect(after1.status).toBe("superseded");
    expect(after1.superseded_at).not.toBeNull();
  });

  it("does nothing while the document is being deleted", async () => {
    const { ctx, docId, v1, v2 } = await activeWithV2();
    expect(await documents.updateDocument(ctx, docId, { state: "deleting" })).toBe(true);
    expect(await activateVersion(ctx, docId, v2.id, 2000)).toBe(false);

    const doc = must(await documents.getDocument(ctx, docId), "doc");
    expect(doc.active_version_id).toBe(v1.id);
    expect((await documents.getVersion(ctx, v1.id))?.status).toBe("ready");
    expect((await documents.getVersion(ctx, v2.id))?.status).toBe("indexing");
  });

  it("does nothing when a newer version exists", async () => {
    const { ctx, docId, v1, v2 } = await activeWithV2();
    const v3 = must(await documents.createVersion(ctx, versionInput(docId, 3, "queued")), "v3");
    expect(await documents.updateDocument(ctx, docId, { latest_version_no: 3 })).toBe(true);
    expect(await activateVersion(ctx, docId, v2.id, 2000)).toBe(false);

    const doc = must(await documents.getDocument(ctx, docId), "doc");
    expect(doc.active_version_id).toBe(v1.id);
    expect((await documents.getVersion(ctx, v1.id))?.status).toBe("ready");
    expect((await documents.getVersion(ctx, v2.id))?.status).toBe("indexing");
    expect((await documents.getVersion(ctx, v3.id))?.status).toBe("queued");
  });

  it("does nothing when another workspace asks with these ids", async () => {
    const { ctx, docId, v1, v2 } = await activeWithV2();
    const other = await seedCtx();
    expect(await activateVersion(other, docId, v2.id, 2000)).toBe(false);

    const doc = must(await documents.getDocument(ctx, docId), "doc");
    expect(doc.active_version_id).toBe(v1.id);
    expect((await documents.getVersion(ctx, v1.id))?.status).toBe("ready");
    expect((await documents.getVersion(ctx, v2.id))?.status).toBe("indexing");
  });

  it("activates a version whose number is not recorded yet, and records its number", async () => {
    // The v2 Workflow can finish before the route records latest_version_no = 2.
    const ctx = await seedCtx();
    const { doc } = await seedDocument(ctx);
    const v1 = must(await documents.createVersion(ctx, versionInput(doc.id, 1, "ready")), "v1");
    expect(await documents.updateDocument(ctx, doc.id, { latest_version_no: 1 })).toBe(true);
    expect(await activateVersion(ctx, doc.id, v1.id, 1000)).toBe(true);
    const v2 = must(await documents.createVersion(ctx, versionInput(doc.id, 2, "indexing")), "v2");

    expect(await activateVersion(ctx, doc.id, v2.id, 2000)).toBe(true);
    const after = must(await documents.getDocument(ctx, doc.id), "doc");
    expect(after.active_version_id).toBe(v2.id);
    expect(after.latest_version_no).toBe(2);
    expect((await documents.getVersion(ctx, v2.id))?.status).toBe("ready");
    expect((await documents.getVersion(ctx, v1.id))?.status).toBe("superseded");
  });

  it("keeps the highest recorded number, so an older version cannot activate after a newer one", async () => {
    const { ctx, docId, v2 } = await activeWithV2();
    const v3 = must(await documents.createVersion(ctx, versionInput(docId, 3, "queued")), "v3");
    await documents.raiseLatestVersion(ctx, docId, 3);
    await documents.raiseLatestVersion(ctx, docId, 2);

    expect((await documents.getDocument(ctx, docId))?.latest_version_no).toBe(3);
    expect(await activateVersion(ctx, docId, v2.id, 2000)).toBe(false);
    expect(await activateVersion(ctx, docId, v3.id, 3000)).toBe(true);
  });
});

describe("createVectorizeStore", () => {
  it("upserts with the namespace and exactly four metadata keys", async () => {
    const upserted: unknown[] = [];
    const fake = {
      upsert: async (vectors: unknown[]) => {
        upserted.push(...vectors);
        return { mutationId: "mut-1" };
      },
    };
    const store = createVectorizeStore(fake as unknown as VectorizeIndex);
    const mutationId = await store.upsert("ws-1", [
      {
        id: "chunk-1",
        values: [0.1, 0.2],
        // An extra key passed through a cast must not reach the index.
        metadata: {
          version_id: "v-1",
          document_id: "d-1",
          kind: "text",
          page_start: 0,
          text: "must not be stored",
        } as unknown as { version_id: string; document_id: string; kind: "text"; page_start: number },
      },
    ]);
    expect(mutationId).toBe("mut-1");
    expect(upserted).toEqual([
      {
        id: "chunk-1",
        values: [0.1, 0.2],
        namespace: "ws-1",
        metadata: { version_id: "v-1", document_id: "d-1", kind: "text", page_start: 0 },
      },
    ]);
  });
});

describe("codeOf", () => {
  it("keeps a bare error code", () => {
    expect(codeOf(new Error("ENCRYPTED_PDF"), "parse")).toBe("ENCRYPTED_PDF");
  });

  // The Workflows engine prefixes the message of a thrown error with its class name.
  it("keeps the code after the engine's class-name prefix", () => {
    expect(codeOf(new Error("NonRetryableError: ENCRYPTED_PDF"), "parse")).toBe("ENCRYPTED_PDF");
    expect(codeOf(new Error("NonRetryableError: NO_TEXT"), "parse")).toBe("NO_TEXT");
  });

  it("falls back to the stage's code for a message that is not a code", () => {
    expect(codeOf(new Error("NonRetryableError: something unrelated"), "parse")).toBe("PARSE_ERROR");
    expect(codeOf(new Error("ENCRYPTED_PDF is not the end of this"), "embed")).toBe("EMBED_ERROR");
    expect(codeOf("ENCRYPTED_PDF", "parse")).toBe("PARSE_ERROR");
  });
});
