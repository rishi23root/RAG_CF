import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { newId } from "../../src/lib/ids";

// Test storage is shared across tests and files, so every seed uses fresh ids and never assumes an empty table.

interface Workspace {
  userId: string;
  workspaceId: string;
  documentId: string;
  versionId: string;
}

async function seedWorkspace(): Promise<Workspace> {
  const userId = newId();
  const workspaceId = newId();
  const sourceId = newId();
  const documentId = newId();
  const versionId = newId();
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
    env.DB.prepare(
      "insert into sources (id, workspace_id, type, name, created_at) values (?, ?, 'upload', 'Test source', ?)",
    ).bind(sourceId, workspaceId, now),
    env.DB.prepare(
      "insert into documents (id, workspace_id, source_id, title, mime, created_at, updated_at) values (?, ?, ?, 'Test doc', 'text/plain', ?, ?)",
    ).bind(documentId, workspaceId, sourceId, now, now),
    env.DB.prepare(
      "insert into document_versions (id, workspace_id, document_id, version_no, filename, sha256, size_bytes, status, created_at) values (?, ?, ?, 1, 'test.txt', 'abc', 10, 'ready', ?)",
    ).bind(versionId, workspaceId, documentId, now),
  ]);
  return { userId, workspaceId, documentId, versionId };
}

async function seedChunk(text: string): Promise<{ chunkId: string; rowid: number }> {
  const { workspaceId, documentId, versionId } = await seedWorkspace();
  const chunkId = newId();
  await env.DB.prepare(
    "insert into chunks (id, workspace_id, document_id, version_id, ordinal, kind, text, token_count) values (?, ?, ?, ?, 0, 'text', ?, 3)",
  )
    .bind(chunkId, workspaceId, documentId, versionId, text)
    .run();
  const row = await env.DB.prepare("select rowid from chunks where id = ?")
    .bind(chunkId)
    .first<{ rowid: number }>();
  if (!row) throw new Error("seeded chunk not found");
  return { chunkId, rowid: row.rowid };
}

async function schemaNames(type: "table" | "index" | "trigger"): Promise<Set<string>> {
  const result = await env.DB.prepare("select name from sqlite_master where type = ?")
    .bind(type)
    .all<{ name: string }>();
  return new Set(result.results.map((r) => r.name));
}

describe("schema", () => {
  it("every table exists", async () => {
    const tables = await schemaNames("table");
    for (const t of [
      "user",
      "session",
      "account",
      "verification",
      "workspaces",
      "sources",
      "documents",
      "document_versions",
      "chunks",
      "chunks_fts",
      "insights",
      "conversations",
      "messages",
      "deletion_receipts",
    ]) {
      expect(tables.has(t), `table ${t}`).toBe(true);
    }
  });

  it("every index exists", async () => {
    const indexes = await schemaNames("index");
    for (const i of [
      "session_userId_idx",
      "account_userId_idx",
      "verification_identifier_idx",
      "ux_workspaces_owner",
      "ix_sources_ws",
      "ix_documents_ws",
      "ux_documents_ext",
      "ix_versions_ws",
      "ix_chunks_version",
      "ix_chunks_ws",
      "ix_conv_ws",
      "ix_msg_conv",
      "ix_insights_ws",
      "ix_msg_ws",
      "ix_receipts_ws",
    ]) {
      expect(indexes.has(i), `index ${i}`).toBe(true);
    }
  });

  it("fts triggers exist", async () => {
    const triggers = await schemaNames("trigger");
    expect(triggers.has("chunks_ai")).toBe(true);
    expect(triggers.has("chunks_ad")).toBe(true);
  });

  it("a chunk is found by chunks_fts MATCH and gone after delete", async () => {
    const word = `ftsprobe${newId().toLowerCase()}`;
    const { chunkId, rowid } = await seedChunk(`The quarterly ${word} figure is stated here.`);

    const query = "select rowid from chunks_fts where chunks_fts match ?";
    const found = await env.DB.prepare(query).bind(word).all<{ rowid: number }>();
    expect(found.results.map((r) => r.rowid)).toEqual([rowid]);

    await env.DB.prepare("delete from chunks where id = ?").bind(chunkId).run();
    const gone = await env.DB.prepare(query).bind(word).all<{ rowid: number }>();
    expect(gone.results).toEqual([]);
  });

  it("one workspace per owner", async () => {
    const { userId } = await seedWorkspace();
    const insert = env.DB.prepare(
      "insert into workspaces (id, owner_user_id, created_at) values (?, ?, ?)",
    );
    await expect(insert.bind(newId(), userId, Date.now()).run()).rejects.toThrow(/UNIQUE/i);
  });

  it("version numbers are unique per document", async () => {
    const { workspaceId, documentId } = await seedWorkspace();
    const insert = env.DB.prepare(
      "insert into document_versions (id, workspace_id, document_id, version_no, filename, sha256, size_bytes, status, created_at) values (?, ?, ?, 1, 'dup.txt', 'def', 10, 'ready', ?)",
    );
    await expect(insert.bind(newId(), workspaceId, documentId, Date.now()).run()).rejects.toThrow(
      /UNIQUE/i,
    );
  });
});
