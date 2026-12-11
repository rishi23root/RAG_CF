import { env } from "cloudflare:workers";
import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseGateThresholds } from "@docchat/rag";
import { CreateSourceResponseSchema } from "@docchat/shared";
import { appDeps, LOCAL_FAKES_VAR } from "../../src/lib/deps";
import { setIngestDepsForTests, type IngestDeps } from "../../src/lib/ingest-deps";
import { setImportFetchForTests } from "../../src/lib/ssrf";
import { setInsightModelsForTests } from "../../src/services/insights";
import { activeVersionOf, closeAll, newUser, rows, uploadTracked, versionState, type User } from "./ingest-helpers";
import { api, startChatApp } from "./suite-helpers";

// Local mode end to end: the converter, embedder and vector store come from appDeps with the local switch, and
// the answer comes from the local chat model, which cites source [1]. Each document has its own user, so [1] is
// that document.
const BASE = "http://localhost:8787";
const CHAT_PORT = 8099;
const localEnv = { ...env, APP_URL: BASE, [LOCAL_FAKES_VAR]: "1" } as unknown as typeof env;

const PAGE_URL = "https://docs.example.com/local-harbor-guide";
const PAGE_HTML =
  "<!doctype html><html><head><title>Harbor guide</title><style>.x{}</style></head><body>" +
  "<nav>NAVTEXT</nav><main><h1>Harbor lanterns</h1>" +
  "<p>The harbor lanterns are lit every evening at dusk.</p></main><script>SCRIPTTEXT</script></body></html>";
const PAGE_QUESTION = "When are the harbor lanterns lit?";

// A page that shares one word with the unanswerable question below ("point"), and nothing else.
const WALK_URL = "https://docs.example.com/local-walk-guide";
const WALK_HTML =
  "<!doctype html><html><head><title>Walk guide</title></head><body><main><h1>Harbor walk</h1>" +
  "<p>The point of the harbor walk is the view over the bay.</p></main></body></html>";
const WALK_ANSWERABLE = "Which view does the harbor walk give?";
const WALK_UNANSWERABLE = "What is the boiling point of zorbium?";

const CSV_NAME = "ferry-timetable.csv";
const CSV_TEXT = "Pier,Departure,Ferry\nNorth Pier,06:10,Blue Line\nSouth Quay,18:45,Green Line\n";
const CSV_QUESTION = "Which ferry leaves from the South Quay?";

const local = appDeps(localEnv);
const chat = startChatApp(CHAT_PORT, {
  embedder: local.providers.embedder,
  reranker: local.providers.reranker,
  chat: local.providers.chat,
  vectors: local.vectors,
});

function localDeps(): IngestDeps {
  return {
    parse: { ocr: local.providers.ocr, converter: local.providers.converter },
    embedder: local.providers.embedder,
    vectors: local.vectors,
  };
}

const fakeFetch = async (input: RequestInfo | URL): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const html = url === PAGE_URL ? PAGE_HTML : url === WALK_URL ? WALK_HTML : null;
  if (html === null) return new Response("Not found", { status: 404 });
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
};

let sessions: WorkflowIntrospector[] = [];

beforeEach(() => {
  setImportFetchForTests(fakeFetch);
  setIngestDepsForTests(localDeps);
  // The insight step reads its models from appDeps(env), which is the Workers AI set in this test env.
  setInsightModelsForTests(() => ({
    chat: local.providers.chat,
    reranker: local.providers.reranker,
    thresholds: parseGateThresholds(localEnv),
  }));
});

afterEach(async () => {
  for (const session of sessions) await session.dispose();
  sessions = [];
  await closeAll();
  setImportFetchForTests(null);
  setIngestDepsForTests(null);
  setInsightModelsForTests(null);
});

async function askAbout(user: User, question: string) {
  const conversationId = await chat.newConversation(user);
  return chat.ask(user, conversationId, question);
}

describe("local mode: a document reaches Ready and a question cites it", { timeout: 60_000 }, () => {
  it("an imported web page (HTML)", async () => {
    const user = await newUser();
    const sync = await introspectWorkflow(env.SYNC_WF);
    const ingest = await introspectWorkflow(env.INGEST_WF);
    sessions.push(sync, ingest);

    const res = await api(user, "POST", "/sources", { type: "url", url: PAGE_URL });
    expect(res.status).toBe(202);
    const { sourceId } = CreateSourceResponseSchema.parse(await res.json());
    const [syncRun] = (await sync.get()).slice(-1);
    await syncRun?.waitForStatus("complete");
    const [ingestRun] = (await ingest.get()).slice(-1);
    await ingestRun?.waitForStatus("complete");

    const [doc] = await rows<{ id: string; mime: string }>(
      "SELECT id, mime FROM documents WHERE source_id = ?",
      sourceId,
    );
    expect(doc?.mime).toBe("text/html");
    const versionId = await activeVersionOf(doc?.id ?? "");
    expect((await versionState(versionId ?? "")).status).toBe("ready");

    const answer = await askAbout(user, PAGE_QUESTION);
    expect(answer.citations.some((c) => c.documentId === doc?.id)).toBe(true);
    expect(answer.content).toContain("[1]");
  });

  it("an uploaded CSV file", async () => {
    const user = await newUser();
    const up = await uploadTracked(user, new TextEncoder().encode(CSV_TEXT), CSV_NAME);
    await up.instance.waitForStatus("complete");
    expect((await versionState(up.versionId)).status).toBe("ready");

    const answer = await askAbout(user, CSV_QUESTION);
    expect(answer.citations.some((c) => c.documentId === up.documentId)).toBe(true);
  });
});

describe("local mode: the evidence gate refuses what the document does not say", { timeout: 60_000 }, () => {
  it("refuses a question that shares one word with the page, and answers one the page covers", async () => {
    const user = await newUser();
    const sync = await introspectWorkflow(env.SYNC_WF);
    const ingest = await introspectWorkflow(env.INGEST_WF);
    sessions.push(sync, ingest);

    const res = await api(user, "POST", "/sources", { type: "url", url: WALK_URL });
    expect(res.status).toBe(202);
    const { sourceId } = CreateSourceResponseSchema.parse(await res.json());
    const [syncRun] = (await sync.get()).slice(-1);
    await syncRun?.waitForStatus("complete");
    const [ingestRun] = (await ingest.get()).slice(-1);
    await ingestRun?.waitForStatus("complete");
    const [doc] = await rows<{ id: string }>("SELECT id FROM documents WHERE source_id = ?", sourceId);
    const versionId = await activeVersionOf(doc?.id ?? "");
    expect((await versionState(versionId ?? "")).status).toBe("ready");

    // "boiling" and "zorbium" are missing from the page, so one word in three is found: far below the refuse threshold.
    const unanswerable = await askAbout(user, WALK_UNANSWERABLE);
    expect(unanswerable.status).toBe("refused");

    const answerable = await askAbout(user, WALK_ANSWERABLE);
    expect(["answered", "partial"]).toContain(answerable.status);
    expect(answerable.citations.some((c) => c.documentId === doc?.id)).toBe(true);
  });
});
