import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadBetterAuthCrypto, seedDemo, type BetterAuthCrypto, type SeedDeps } from "./seed-demo";
import type { Runner } from "./infra/run";

const CORPUS = fileURLToPath(new URL("../demo/corpus", import.meta.url));
const ORIGIN = "http://localhost:8808";
const EMAIL = "demo@example.com";
const PASSWORD = "correct-horse-battery-9";
const OTHER_PASSWORD = "some-other-password-1";

type Version = { versionNo: number; status: string; errorCode?: string };
type Doc = { id: string; filename: string; versions: Version[] };
type State = {
  user: { id: string; email: string; isDemo: number; hash: string } | null;
  docs: Doc[];
  uploads: Array<{ filename: string; replaceId: string | null; bytes: string }>;
};

/** A fake of the D1 CLI: it answers the SELECT and records what it was asked to run. */
function fakeDatabase(state: State, statements: string[], args: string[][]): Runner {
  return async (_command, commandArgs) => {
    args.push(commandArgs);
    const file = commandArgs[commandArgs.indexOf("--file") + 1] ?? "";
    const sql = readFileSync(file, "utf8");
    statements.push(sql);
    if (sql.startsWith("SELECT")) {
      const email = /'([^']*)'/.exec(sql)?.[1];
      const rows =
        state.user && state.user.email === email
          ? [{ id: state.user.id, is_demo: state.user.isDemo }]
          : [];
      return JSON.stringify([{ results: rows, success: true, meta: {} }]);
    }
    if (sql.includes('INSERT INTO "user"')) {
      const id = /VALUES \('([^']+)', 'Demo'/.exec(sql)?.[1] ?? "";
      const hash = /'credential', '[^']*', '([^']*)'/.exec(sql)?.[1] ?? "";
      state.user = { id, email: EMAIL, isDemo: 1, hash };
    }
    if (sql.startsWith('UPDATE "user" SET is_demo = 1') && state.user) state.user.isDemo = 1;
    return JSON.stringify([{ results: [], success: true, meta: {} }]);
  };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

/** A fake of the app's API for the seed's calls. Documents are ready at once, so no polling happens. */
function fakeApp(state: State, origins: string[]): SeedDeps["fetch"] {
  let counter = 0;
  const summary = (doc: Doc) => {
    const latest = doc.versions[doc.versions.length - 1] ?? { versionNo: 1, status: "ready" };
    return {
      id: doc.id,
      title: doc.filename,
      filename: doc.filename,
      mime: "text/markdown",
      source: "upload",
      status: latest.status,
      progress: 1,
      versionNo: latest.versionNo,
      sizeBytes: 10,
      pageCount: null,
      hasActiveVersion: true,
      createdAt: 1,
      updatedAt: 1,
    };
  };
  const detail = (doc: Doc) => ({
    ...summary(doc),
    versions: doc.versions.map((v) => ({
      id: `${doc.id}-v${v.versionNo}`,
      versionNo: v.versionNo,
      filename: doc.filename,
      status: v.status,
      progress: 1,
      pagesDone: 0,
      pageCount: null,
      sizeBytes: 10,
      errorCode: v.errorCode ?? null,
      createdAt: 1,
      activatedAt: 1,
    })),
    warnings: [],
    insights: null,
  });
  return async (input, init) => {
    const url = new URL(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    origins.push(headers.Origin ?? "");
    const cookie = headers.Cookie ?? "";
    const path = url.pathname;
    if (path === "/api/auth/sign-in/email") {
      const body = JSON.parse(String(init?.body)) as { email: string; password: string };
      const ok =
        state.user !== null &&
        body.email === state.user.email &&
        (await betterAuth.verifyPassword({ hash: state.user.hash, password: body.password }));
      return ok
        ? json({ user: { id: "u" } }, 200, {
            "Set-Cookie": "__Secure-better-auth.session_token=tok; Path=/; HttpOnly",
          })
        : json({ error: { code: "INVALID_EMAIL_OR_PASSWORD", message: "x", requestId: "r" } }, 401);
    }
    if (path === "/api/me") {
      return cookie.includes("session_token=tok")
        ? json({
            user: { id: "u", email: EMAIL, isDemo: true },
            workspace: { id: "w", name: "My documents" },
          })
        : json({ error: { code: "UNAUTHENTICATED", message: "x", requestId: "r" } }, 401);
    }
    if (path === "/api/documents" && init?.method === "GET") {
      return json({ items: state.docs.map(summary) });
    }
    if (path === "/api/documents" && init?.method === "POST") {
      const filename = decodeURIComponent(headers["X-Filename"] ?? "");
      const replaceId = headers["X-Replace-Document-Id"] ?? null;
      const bytes = Buffer.from(init.body as Uint8Array).toString("utf8");
      state.uploads.push({ filename, replaceId, bytes });
      counter += 1;
      if (replaceId) {
        const doc = state.docs.find((d) => d.id === replaceId);
        const versionNo = (doc?.versions.at(-1)?.versionNo ?? 0) + 1;
        doc?.versions.push({ versionNo, status: "ready" });
        return json({ documentId: replaceId, versionId: `v${counter}`, versionNo }, 202);
      }
      const id = `DOC${String(counter).padStart(23, "0")}`;
      state.docs.push({ id, filename, versions: [{ versionNo: 1, status: "ready" }] });
      return json({ documentId: id, versionId: `v${counter}`, versionNo: 1 }, 202);
    }
    const documentMatch = /^\/api\/documents\/([^/]+)$/.exec(path);
    if (documentMatch) {
      const doc = state.docs.find((d) => d.id === documentMatch[1]);
      return doc
        ? json(detail(doc))
        : json({ error: { code: "NOT_FOUND", message: "x", requestId: "r" } }, 404);
    }
    return json({ error: { code: "NOT_FOUND", message: "x", requestId: "r" } }, 404);
  };
}

// The real Better Auth functions, so hashes and the fake sign-in agree with the API.
const betterAuth: BetterAuthCrypto = await loadBetterAuthCrypto();

let tmpRoot: string;
let logs: string[];
let state: State;
let statements: string[];
let commands: string[][];
let origins: string[];

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "docchat-seed-test-"));
  logs = [];
  state = { user: null, docs: [], uploads: [] };
  statements = [];
  commands = [];
  origins = [];
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function deps(env: Record<string, string | undefined>): SeedDeps {
  return {
    env: { DEMO_SEED_EMAIL: EMAIL, DEMO_SEED_PASSWORD: PASSWORD, ...env },
    run: fakeDatabase(state, statements, commands),
    crypto: betterAuth,
    fetch: fakeApp(state, origins),
    sleep: async () => {},
    log: (line) => logs.push(line),
    corpusDir: CORPUS,
    tmpRoot,
  };
}

const ARGS = ["--url", ORIGIN, "--persist-to", "/scratch/state"];

/** Every secret-bearing value the run could print or pass on a command line. */
function secrets(): string[] {
  return [EMAIL, PASSWORD, state.user?.hash ?? "\u0000"].filter((value) => value !== "\u0000");
}

/** Fills the account with the three corpus documents at full version. */
function fullDemoAccount(): void {
  state.user = { id: "USER00000000000000000000000", email: EMAIL, isDemo: 1, hash: "" };
  state.docs = [
    {
      id: "DOCANNUAL000000000000000001",
      filename: "annual-operations-report.md",
      versions: [{ versionNo: 1, status: "ready" }],
    },
    {
      id: "DOCMANUAL000000000000000001",
      filename: "equipment-user-manual.md",
      versions: [{ versionNo: 1, status: "ready" }],
    },
    {
      id: "DOCTRAVEL000000000000000001",
      filename: "travel-policy.md",
      versions: [
        { versionNo: 1, status: "ready" },
        { versionNo: 2, status: "ready" },
      ],
    },
  ];
}

describe("seedDemo", () => {
  it("does nothing when the account and all three documents already exist, so a second run adds nothing", async () => {
    fullDemoAccount();
    state.user!.hash = await betterAuth.hashPassword(PASSWORD);

    const first = await seedDemo(ARGS, deps({}));
    const second = await seedDemo(ARGS, deps({}));

    expect(first).toBe(0);
    expect(second).toBe(0);
    expect(state.uploads).toHaveLength(0);
    expect(statements.some((sql) => /^\s*(INSERT|UPDATE)\b/m.test(sql))).toBe(false);
    expect(logs.filter((line) => line.endsWith("already present"))).toHaveLength(6);
    expect(logs.at(-1)).toBe("Demo account ready with 3 documents.");
  });

  it("creates an is_demo account with a password hash and keeps every secret off the command line and out of the log", async () => {
    const code = await seedDemo(ARGS, deps({}));

    expect(code).toBe(0);
    const insert = statements.find((sql) => sql.includes('INSERT INTO "user"')) ?? "";
    expect(insert).toMatch(/VALUES \('[^']+', 'Demo', '[^']+', 0, NULL, '[^']+', '[^']+', 1\);/);
    expect(state.user?.isDemo).toBe(1);
    expect(state.user?.hash).toMatch(/.+/);
    expect(
      await betterAuth.verifyPassword({ hash: state.user?.hash ?? "", password: PASSWORD }),
    ).toBe(true);

    const everything = [...commands.flat(), ...logs].join("\n");
    for (const secret of secrets()) {
      expect(everything).not.toContain(secret);
    }
    // The statements went through a file in a folder that was removed afterwards.
    expect(readdirSync(tmpRoot)).toEqual([]);
    expect(state.uploads.map((upload) => upload.filename)).toEqual([
      "annual-operations-report.md",
      "equipment-user-manual.md",
      "travel-policy.md",
      "travel-policy.md",
    ]);
    expect(logs).toContain("travel-policy.md: created, then updated to v2");
  });

  it("replaces a policy at version 1 with one upload of version 2", async () => {
    fullDemoAccount();
    state.user!.hash = await betterAuth.hashPassword(PASSWORD);
    state.docs[2]!.versions = [{ versionNo: 1, status: "ready" }];

    const code = await seedDemo(ARGS, deps({}));

    expect(code).toBe(0);
    expect(state.uploads).toHaveLength(1);
    const [upload] = state.uploads;
    expect(upload?.replaceId).toBe("DOCTRAVEL000000000000000001");
    expect(upload?.bytes).toBe(readFileSync(join(CORPUS, "travel-policy-v2.md"), "utf8"));
    expect(logs).toContain("travel-policy.md: updated to v2");
  });

  it("exits 1 and names DEMO_SEED_PASSWORD when it is missing", async () => {
    const code = await seedDemo(ARGS, deps({ DEMO_SEED_PASSWORD: undefined }));

    expect(code).toBe(1);
    expect(logs.join("\n")).toContain("DEMO_SEED_PASSWORD");
    expect(commands).toHaveLength(0);
  });

  it("exits 1 and names DEMO_SEED_EMAIL, without the value, when the email is invalid", async () => {
    const code = await seedDemo(ARGS, deps({ DEMO_SEED_EMAIL: "not-an-email" }));

    expect(code).toBe(1);
    expect(logs.join("\n")).toContain("DEMO_SEED_EMAIL");
    expect(logs.join("\n")).not.toContain("not-an-email");
    expect(commands).toHaveLength(0);
  });

  it("refuses a password shorter than 10 characters, naming the variable", async () => {
    const code = await seedDemo(ARGS, deps({ DEMO_SEED_PASSWORD: "short" }));

    expect(code).toBe(1);
    expect(logs.join("\n")).toContain("DEMO_SEED_PASSWORD");
    expect(logs.join("\n")).not.toContain("short");
  });

  it("reports a wrong password for an existing account and exits 1", async () => {
    fullDemoAccount();
    state.user!.hash = await betterAuth.hashPassword(OTHER_PASSWORD);

    const code = await seedDemo(ARGS, deps({}));

    expect(code).toBe(1);
    expect(logs).toContain(
      "Sign-in as the demo account failed (HTTP 401). If the account already existed, DEMO_SEED_PASSWORD must be its password.",
    );
    expect(state.uploads).toHaveLength(0);
  });

  it("reports a document that failed and exits 1", async () => {
    fullDemoAccount();
    state.user!.hash = await betterAuth.hashPassword(PASSWORD);
    state.docs[1]!.versions = [{ versionNo: 1, status: "failed", errorCode: "PARSE_FAILED" }];

    const code = await seedDemo(ARGS, deps({}));

    expect(code).toBe(1);
    expect(logs).toContain("equipment-user-manual.md: failed (error code PARSE_FAILED)");
  });

  it("points a non-local URL at the remote database, with no --env or --persist-to", async () => {
    await seedDemo(["--url", "https://docchat.example.test"], deps({}));

    const first = commands[0] ?? [];
    expect(first).toContain("--remote");
    expect(first).not.toContain("--local");
    expect(first).not.toContain("--env");
    expect(first).not.toContain("--persist-to");
    expect(origins.every((origin) => origin === "https://docchat.example.test")).toBe(true);
  });

  it("uses the local database for localhost, the same one pnpm dev migrates", async () => {
    await seedDemo(ARGS, deps({}));

    const first = commands[0] ?? [];
    expect(first).toEqual(
      expect.arrayContaining(["--local", "--env", "dev", "--persist-to", "/scratch/state"]),
    );
  });
});
