// The only file that builds SQL text for workspace tables. Every statement binds ctx.workspaceId.
import { db } from "./client";
import type { Ctx, SqlValue } from "./types";

export type ScopedTable =
  | "sources"
  | "documents"
  | "document_versions"
  | "chunks"
  | "insights"
  | "conversations"
  | "messages"
  | "deletion_receipts";

export interface Parent {
  table: ScopedTable;
  id: string;
}

// Digits are allowed because real columns carry them (r2_key, sha256). Quotes, spaces and punctuation are not.
const IDENT = /^[a-z0-9_]+$/;
const ORDER_BY = /^[a-z_]+( DESC)?(, [a-z_]+( DESC)?)*$/;

function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`invalid identifier: ${name}`);
  return name;
}

function orderBy(clause: string): string {
  if (!ORDER_BY.test(clause)) throw new Error(`invalid order by: ${clause}`);
  return clause;
}

export async function getScoped<T>(
  ctx: Ctx,
  table: ScopedTable,
  id: string,
  idColumn = "id",
): Promise<T | null> {
  const sql = `SELECT * FROM ${ident(table)} WHERE ${ident(idColumn)} = ? AND workspace_id = ?`;
  return db().prepare(sql).bind(id, ctx.workspaceId).first<T>();
}

export async function listScoped<T>(
  ctx: Ctx,
  table: ScopedTable,
  where: Record<string, SqlValue>,
  order: string,
): Promise<T[]> {
  const entries = Object.entries(where);
  const clauses = entries.map(([col]) => ` AND ${ident(col)} = ?`).join("");
  const sql = `SELECT * FROM ${ident(table)} WHERE workspace_id = ?${clauses} ORDER BY ${orderBy(order)}`;
  const values: SqlValue[] = [ctx.workspaceId, ...entries.map(([, value]) => value)];
  const result = await db()
    .prepare(sql)
    .bind(...values)
    .all<T>();
  return result.results;
}

export function insertStatement(
  ctx: Ctx,
  table: ScopedTable,
  row: Record<string, SqlValue>,
  parent?: Parent,
): D1PreparedStatement {
  if (Object.hasOwn(row, "workspace_id")) throw new Error("row must not set workspace_id");
  const cols = Object.keys(row);
  const columnList = ["workspace_id", ...cols].map(ident).join(", ");
  const values: SqlValue[] = [ctx.workspaceId, ...cols.map((col) => row[col] ?? null)];
  const placeholders = values.map(() => "?").join(", ");
  const database = db();

  if (!parent) {
    return database
      .prepare(`INSERT INTO ${ident(table)} (${columnList}) VALUES (${placeholders})`)
      .bind(...values);
  }

  const guard = `WHERE EXISTS (SELECT 1 FROM ${ident(parent.table)} WHERE id = ? AND workspace_id = ?)`;
  return database
    .prepare(`INSERT INTO ${ident(table)} (${columnList}) SELECT ${placeholders} ${guard}`)
    .bind(...values, parent.id, ctx.workspaceId);
}

export async function insertScoped(
  ctx: Ctx,
  table: ScopedTable,
  row: Record<string, SqlValue>,
  parent?: Parent,
): Promise<boolean> {
  const result = await insertStatement(ctx, table, row, parent).run();
  return result.meta.changes > 0;
}

export async function updateScoped(
  ctx: Ctx,
  table: ScopedTable,
  id: string,
  patch: Record<string, SqlValue | undefined>,
  allowed: readonly string[],
  idColumn = "id",
): Promise<boolean> {
  // Only the columns the repository allows may change; the patch type alone does not stop extra keys at run time.
  for (const key of Object.keys(patch)) {
    if (!allowed.includes(key)) throw new Error(`update may not set ${key}`);
  }
  // A row never changes workspace or identity through an update.
  for (const key of ["workspace_id", "id", idColumn]) {
    if (Object.hasOwn(patch, key)) throw new Error(`update may not set ${key}`);
  }
  const entries = Object.entries(patch).filter(
    (entry): entry is [string, SqlValue] => entry[1] !== undefined,
  );
  if (entries.length === 0) return false;
  const assignments = entries.map(([col]) => `${ident(col)} = ?`).join(", ");
  const sql = `UPDATE ${ident(table)} SET ${assignments} WHERE ${ident(idColumn)} = ? AND workspace_id = ?`;
  const values: SqlValue[] = [...entries.map(([, value]) => value), id, ctx.workspaceId];
  const result = await db()
    .prepare(sql)
    .bind(...values)
    .run();
  return result.meta.changes > 0;
}

export async function deleteScoped(
  ctx: Ctx,
  table: ScopedTable,
  where: Record<string, SqlValue>,
): Promise<boolean> {
  const entries = Object.entries(where);
  if (entries.length === 0) throw new Error("deleteScoped needs at least one condition");
  const clauses = entries.map(([col]) => ` AND ${ident(col)} = ?`).join("");
  const sql = `DELETE FROM ${ident(table)} WHERE workspace_id = ?${clauses}`;
  const values: SqlValue[] = [ctx.workspaceId, ...entries.map(([, value]) => value)];
  const result = await db()
    .prepare(sql)
    .bind(...values)
    .run();
  return result.meta.changes > 0;
}
