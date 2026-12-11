import { describe, expect, it } from "vitest";
import { smoke, type SmokeDeps } from "./smoke";

const LOCAL = "http://localhost:8808";
const REMOTE = "https://docchat.example.test";
const EMAIL = "demo@example.com";
const PASSWORD = "correct-horse-battery-9";

interface Options {
  health?: number;
  spike?: number;
  /** The status the answer to the question about the uploaded file gets. */
  answerable?: "answered" | "refused";
  /** The status the answer to the unanswerable question gets. */
  unanswerable?: "answered" | "refused";
  /** Whether deleting the conversation fails. */
  conversationDeleteFails?: boolean;
}

interface Trace {
  uploads: Array<{ id: string; filename: string; bytes: string }>;
  deletes: string[];
  conversationDeletes: string[];
  calls: string[];
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
const notFound = () => json({ error: { code: "NOT_FOUND", message: "x", requestId: "r" } }, 404);

/** A fake of the running app, enough for the smoke steps. Documents are ready at once. */
function fakeApp(options: Options, trace: Trace): SmokeDeps["fetch"] {
  let counter = 0;
  const ready = (id: string, filename: string) => ({
    id,
    title: filename,
    filename,
    mime: "text/plain",
    source: "upload",
    status: "ready",
    progress: 1,
    versionNo: 1,
    sizeBytes: 10,
    pageCount: null,
    hasActiveVersion: true,
    createdAt: 1,
    updatedAt: 1,
    versions: [
      {
        id: `${id}-v1`,
        versionNo: 1,
        filename,
        status: "ready",
        progress: 1,
        pagesDone: 0,
        pageCount: null,
        sizeBytes: 10,
        errorCode: null,
        createdAt: 1,
        activatedAt: 1,
      },
    ],
    warnings: [],
    insights: null,
  });
  return async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    trace.calls.push(`${method} ${path}`);
    if (path === "/api/health") return json({ ok: true }, options.health ?? 200);
    if (path === "/api/spike/wf/ingest" || path === "/spike/wf")
      return options.spike ? json({}, options.spike) : notFound();
    if (path === "/api/dev/smoke") return notFound();
    if (path === "/api/auth/sign-in/email") {
      const body = JSON.parse(String(init?.body)) as { email: string; password: string };
      return body.password === PASSWORD && body.email === EMAIL
        ? json({ user: { id: "u" } }, 200, {
            "Set-Cookie": "__Secure-better-auth.session_token=tok; Path=/",
          })
        : json({ error: { code: "INVALID_EMAIL_OR_PASSWORD", message: "x", requestId: "r" } }, 401);
    }
    if (path === "/api/me") {
      return (headers.Cookie ?? "").includes("session_token=tok")
        ? json({
            user: { id: "u", email: EMAIL, isDemo: true },
            workspace: { id: "w", name: "My documents" },
          })
        : json({ error: { code: "UNAUTHENTICATED", message: "x", requestId: "r" } }, 401);
    }
    if (path === "/api/documents" && method === "POST") {
      counter += 1;
      const id = `DOC${String(counter).padStart(23, "0")}`;
      const filename = decodeURIComponent(headers["X-Filename"] ?? "");
      trace.uploads.push({
        id,
        filename,
        bytes: Buffer.from(init?.body as Uint8Array).toString("utf8"),
      });
      return json({ documentId: id, versionId: `v${counter}`, versionNo: 1 }, 202);
    }
    const doc = /^\/api\/documents\/([^/]+)$/.exec(path);
    if (doc && method === "GET") {
      const found = trace.uploads.find((u) => u.id === doc[1]);
      return found ? json(ready(found.id, found.filename)) : notFound();
    }
    if (doc && method === "DELETE") {
      const id = doc[1] ?? "";
      trace.deletes.push(id);
      return json({ receiptId: `RCP${id}` }, 202);
    }
    if (path.startsWith("/api/receipts/") && method === "GET") {
      return json({
        id: path.split("/").at(-1),
        targetType: "document",
        targetId: "x",
        status: "verified",
        counts: null,
        startedAt: 1,
        verifiedAt: 2,
        summary: "",
      });
    }
    if (path === "/api/conversations" && method === "POST") {
      return json(
        {
          id: "CONV0000000000000000000000",
          title: "Untitled",
          scope: { all: true },
          createdAt: 1,
          updatedAt: 1,
        },
        201,
      );
    }
    const conversation = /^\/api\/conversations\/([^/]+)$/.exec(path);
    if (conversation && method === "DELETE") {
      trace.conversationDeletes.push(conversation[1] ?? "");
      return options.conversationDeleteFails
        ? json({ error: { code: "INTERNAL", message: "x", requestId: "r" } }, 500)
        : new Response(null, { status: 204 });
    }
    const chat = /^\/api\/chat\/[^/]+\/messages$/.exec(path);
    if (chat && method === "POST") {
      const question = (JSON.parse(String(init?.body)) as { question: string }).question;
      const answerable = question.includes("smoke check code");
      const status = answerable
        ? (options.answerable ?? "answered")
        : (options.unanswerable ?? "refused");
      const citation = trace.uploads.at(-1);
      const citations =
        answerable && status === "answered" && citation
          ? [
              {
                n: 1,
                documentId: citation.id,
                versionId: "v1",
                versionNo: 1,
                title: citation.filename,
                pageStart: null,
                pageEnd: null,
                chunkId: "c1",
                kind: "text",
                snippet: citation.bytes.slice(0, 80),
                source: "text",
              },
            ]
          : [];
      const body = [
        `event: verdict\ndata: ${JSON.stringify({ status })}\n\n`,
        `event: citations\ndata: ${JSON.stringify({ citations })}\n\n`,
        `event: done\ndata: ${JSON.stringify({ messageId: "m1" })}\n\n`,
      ].join("");
      return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    return notFound();
  };
}

function run(
  options: Options,
  url = LOCAL,
  env: Record<string, string | undefined> = {},
  flags: string[] = [],
) {
  const trace: Trace = { uploads: [], deletes: [], conversationDeletes: [], calls: [] };
  const logs: string[] = [];
  const deps: SmokeDeps = {
    env: { DEMO_SEED_EMAIL: EMAIL, DEMO_SEED_PASSWORD: PASSWORD, ...env },
    fetch: fakeApp(options, trace),
    sleep: async () => {},
    log: (line) => logs.push(line),
  };
  return { trace, logs, code: () => smoke(["--url", url, ...flags], deps) };
}

describe("smoke", () => {
  it("passes every step on a passing app and deletes its upload with a verified receipt", async () => {
    const { trace, logs, code } = run({});

    expect(await code()).toBe(0);
    expect(logs).toEqual([
      "ok   health",
      "ok   spike routes are gone",
      "skip dev smoke route is closed (local URL)",
      "ok   demo sign-in",
      "ok   upload",
      "ok   ready",
      "ok   answerable question",
      "ok   unanswerable question",
      "ok   delete with verified receipt",
      "ok   clean up",
    ]);
    expect(trace.deletes).toEqual(trace.uploads.map((u) => u.id));
    expect(trace.conversationDeletes).toHaveLength(1);
  });

  it("with --local-fakes on a local URL, skips the unanswerable step and passes", async () => {
    const { trace, logs, code } = run({}, LOCAL, {}, ["--local-fakes"]);

    expect(await code()).toBe(0);
    expect(logs).toContain(
      "skip unanswerable question (local fakes: the fake reranker passes every question)",
    );
    expect(
      logs.some((line) => line.includes("unanswerable question") && line.startsWith("ok")),
    ).toBe(false);
    // Only the answerable question is asked, and the upload is still deleted with a verified receipt.
    expect(trace.calls.filter((call) => call.endsWith("/messages"))).toHaveLength(1);
    expect(trace.deletes).toHaveLength(1);
    expect(logs.at(-1)).toBe("ok   clean up");
  });

  it("with --local-fakes on a public URL, exits 1 before any request", async () => {
    const { trace, logs, code } = run({}, REMOTE, {}, ["--local-fakes"]);

    expect(await code()).toBe(1);
    expect(logs).toEqual(["--local-fakes is only for a local URL"]);
    expect(trace.calls).toHaveLength(0);
  });

  it("without --local-fakes on a local URL, the unanswerable step still runs", async () => {
    const { logs, code } = run({}, LOCAL);

    expect(await code()).toBe(0);
    expect(logs).toContain("ok   unanswerable question");
    expect(logs.some((line) => line.startsWith("skip unanswerable"))).toBe(false);
  });

  it("checks that the dev smoke route is closed on a deployed URL", async () => {
    const { logs, code } = run({}, REMOTE);

    expect(await code()).toBe(0);
    expect(logs).toContain("ok   dev smoke route is closed");
  });

  it("names each upload uniquely, so the duplicate check never refuses a second run", async () => {
    const first = run({});
    const second = run({});
    await first.code();
    await second.code();

    const [a] = first.trace.uploads;
    const [b] = second.trace.uploads;
    expect(a?.filename).toMatch(/^smoke-[0-9A-HJKMNP-TV-Z]{26}\.txt$/);
    expect(a?.filename).not.toBe(b?.filename);
    expect(a?.bytes).not.toBe(b?.bytes);
  });

  it("fails at health on a 500, and uploads nothing", async () => {
    const { trace, logs, code } = run({ health: 500 });

    expect(await code()).toBe(1);
    expect(logs.some((line) => line.startsWith("FAIL health"))).toBe(true);
    expect(logs).toContain("FAIL health: GET /api/health answered HTTP 500, expected 200");
    expect(trace.uploads).toHaveLength(0);
  });

  it("fails when the spike route still answers", async () => {
    const { trace, logs, code } = run({ spike: 200 });

    expect(await code()).toBe(1);
    expect(logs.some((line) => line.startsWith("FAIL spike routes are gone"))).toBe(true);
    expect(trace.uploads).toHaveLength(0);
  });

  it("fails on a refused answer for the answerable question, and still deletes the upload", async () => {
    const { trace, logs, code } = run({ answerable: "refused" });

    expect(await code()).toBe(1);
    expect(logs).toContain(
      "FAIL answerable question: the answer status was refused, expected answered or partial",
    );
    expect(trace.deletes).toHaveLength(1);
    expect(trace.conversationDeletes).toHaveLength(1);
  });

  it("fails on an answer to the unanswerable question and still deletes the upload", async () => {
    const { trace, logs, code } = run({ unanswerable: "answered" });

    expect(await code()).toBe(1);
    expect(logs.some((line) => line.startsWith("FAIL unanswerable question"))).toBe(true);
    expect(trace.deletes).toHaveLength(1);
  });

  it("treats a failed conversation clean-up as a warning, not a failure", async () => {
    const { logs, code } = run({ conversationDeleteFails: true });

    expect(await code()).toBe(0);
    expect(logs.some((line) => line.startsWith("warn clean up"))).toBe(true);
    expect(logs.some((line) => line.startsWith("FAIL"))).toBe(false);
  });

  it("fails at sign-in with the status and error code only", async () => {
    const { trace, logs, code } = run({}, LOCAL, { DEMO_SEED_PASSWORD: "wrong-password-value" });

    expect(await code()).toBe(1);
    expect(logs).toContain(
      "FAIL demo sign-in: sign-in failed with HTTP 401 (INVALID_EMAIL_OR_PASSWORD)",
    );
    expect(trace.uploads).toHaveLength(0);
  });

  it("exits 1 and names DEMO_SEED_PASSWORD when it is missing, before any request", async () => {
    const { trace, logs, code } = run({}, LOCAL, { DEMO_SEED_PASSWORD: undefined });

    expect(await code()).toBe(1);
    expect(logs.join("\n")).toContain("DEMO_SEED_PASSWORD");
    expect(trace.calls).toHaveLength(0);
  });

  it("never prints the email, the password or the answer text", async () => {
    const { logs, code } = run({});
    await code();

    const printed = logs.join("\n");
    expect(printed).not.toContain(EMAIL);
    expect(printed).not.toContain(PASSWORD);
    expect(printed).not.toContain("smoke check code");
  });
});
