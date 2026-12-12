import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

// Runs in the node Vitest project. Proves the no-restricted-syntax rule that keeps raw D1 access inside apps/api/src/db.
const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const eslint = new ESLint({ cwd: repoRoot });

const RULE = "no-restricted-syntax";

async function restrictedMessages(code: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  if (!result) throw new Error(`no lint result for ${filePath}`);
  return result.messages.filter((m) => m.ruleId === RULE).map((m) => m.message);
}

const prepareSnippet = `
declare const env: { DB: { prepare(sql: string): unknown } };
export function run() {
  return env.DB.prepare("select 1");
}
`;

describe("raw D1 access lint guard", () => {
  it("flags DB.prepare outside apps/api/src/db", async () => {
    const messages = await restrictedMessages(prepareSnippet, "apps/api/src/routes/example.ts");
    expect(messages).toHaveLength(1);
  });

  it("flags DB.exec through a member chain outside apps/api/src/db", async () => {
    const code = `
declare const c: { env: { DB: { exec(sql: string): unknown } } };
export function run() {
  return c.env.DB.exec("select 1");
}
`;
    expect(await restrictedMessages(code, "apps/api/src/routes/example.ts")).toHaveLength(1);
  });

  it("flags DB.batch through this.env outside apps/api/src/db", async () => {
    const code = `
export class Holder {
  env = { DB: { batch(_stmts: unknown[]): unknown { return _stmts; } } };
  run() {
    return this.env.DB.batch([]);
  }
}
`;
    expect(await restrictedMessages(code, "apps/api/src/routes/example.ts")).toHaveLength(1);
  });

  it("allows the same DB.prepare call inside apps/api/src/db", async () => {
    expect(await restrictedMessages(prepareSnippet, "apps/api/src/db/example.ts")).toEqual([]);
  });

  it("flags DB.prepare in apps/web", async () => {
    expect(await restrictedMessages(prepareSnippet, "apps/web/app/example.ts")).toHaveLength(1);
  });

  it("flags db() from the client module outside apps/api/src/db", async () => {
    const code = `
import { db } from "../db/client";
export function run() {
  return db().prepare("select 1");
}
`;
    expect(await restrictedMessages(code, "apps/api/src/routes/example.ts")).not.toEqual([]);
  });

  it("flags importing the scoped SQL helpers outside apps/api/src/db", async () => {
    const code = `
import { getScoped } from "../db/scoped";
export const f = getScoped;
`;
    expect(await restrictedMessages(code, "apps/api/src/routes/example.ts")).not.toEqual([]);
  });

  it('flags a computed DB["prepare"] call outside apps/api/src/db', async () => {
    const code = `
declare const env: { DB: { prepare(sql: string): unknown } };
export function run() {
  return env.DB["prepare"]("select 1");
}
`;
    expect(await restrictedMessages(code, "apps/api/src/routes/example.ts")).not.toEqual([]);
  });

  it("flags destructuring prepare off DB outside apps/api/src/db", async () => {
    const code = `
declare const env: { DB: { prepare(sql: string): unknown } };
export function run() {
  const { prepare } = env.DB;
  return prepare("select 1");
}
`;
    expect(await restrictedMessages(code, "apps/api/src/routes/example.ts")).not.toEqual([]);
  });

  it("allows importing the D1 client inside apps/api/src/db", async () => {
    const code = `
import { db } from "../client";
export const handle = db;
`;
    expect(await restrictedMessages(code, "apps/api/src/db/repos/example.ts")).toEqual([]);
  });

  it("allows importing a repository module outside apps/api/src/db", async () => {
    const code = `
import { getSource } from "../db/repos/sources";
export const f = getSource;
`;
    expect(await restrictedMessages(code, "apps/api/src/routes/example.ts")).toEqual([]);
  });
});

// Forms that previously slipped past the rule. Each must be flagged outside apps/api/src/db.
describe("raw D1 access lint guard: wider forms", () => {
  const cases: Array<[string, string]> = [
    [
      "destructured DB from env",
      `
declare const env: { DB: { prepare(sql: string): unknown } };
export function run() {
  const { DB } = env;
  return DB.prepare("select 1");
}
`,
    ],
    [
      "DB copied to a local",
      `
declare const env: { DB: { prepare(sql: string): unknown } };
export function run() {
  const database = env.DB;
  return database.prepare("select 1");
}
`,
    ],
    [
      "withSession chain",
      `
declare const env: { DB: { withSession(): { prepare(sql: string): unknown } } };
export function run() {
  return env.DB.withSession().prepare("select 1");
}
`,
    ],
    [
      "DB destructured as a parameter",
      `
export function f({ DB }: { DB: { prepare(sql: string): unknown } }) {
  return DB.prepare("select 1");
}
`,
    ],
    [
      "string-indexed DB",
      `
declare const env: { DB: { prepare(sql: string): unknown } };
export function run() {
  return env["DB"].prepare("select 1");
}
`,
    ],
    [
      "static import of the client with .js suffix",
      `
import { db } from "../db/client.js";
export const handle = db;
`,
    ],
    [
      "dynamic import of the client",
      `
export async function load() {
  return import("../db/client");
}
`,
    ],
    [
      "re-export of the client",
      `
export { db } from "../db/client";
`,
    ],
  ];

  it.each(cases)("flags %s outside apps/api/src/db", async (_name, code) => {
    expect(await restrictedMessages(code, "apps/api/src/routes/example.ts")).not.toEqual([]);
  });
});
