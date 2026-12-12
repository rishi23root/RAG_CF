import { env } from "cloudflare:workers";
import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  CitationSchema,
  ConversationDetailResponseSchema,
  CreateSourceResponseSchema,
  DeleteDocumentResponseSchema,
  DeletionReceiptSchema,
  REDACTED_ANSWER,
  type Citation,
} from "@docchat/shared";
import { parseGateThresholds } from "@docchat/rag";
import type { ChatRequest } from "@docchat/providers";
import { FakeChatModel, FakeOcrProvider, FakeReranker } from "@docchat/providers/fakes";
import { setIngestDepsForTests } from "../../src/lib/ingest-deps";
import { setImportFetchForTests } from "../../src/lib/ssrf";
import { setInsightModelsForTests } from "../../src/services/insights";
import { closeAll, newUser, rows, TestEmbedder, uploadTracked, type User } from "./ingest-helpers";
import { api, CandidateStore, LexicalReranker, RecordingChat, startChatApp } from "./suite-helpers";

// A citation of a page imported by URL carries the page's URL and the heading it sits under (FR-62). The stream,
// the stored message and a refusal's closest passages carry them; an uploaded file's citation carries neither; a
// deleted page leaves no URL or heading in any stored message. The sync and ingest Workflows, the DELETE Workflow
// and the chat route are the real ones. The page is fetched by a fake; the vectors, embedder and models are fakes.

const CHAT_PORT = 8099;
const PAGE_URL = "https://docs.example.com/pricing";
const PAGE_HEADING = "Pricing Schedule";
const PAGE_HTML = `<!doctype html><html><head><title>Pricing</title></head><body><main><h1>Pricing</h1><h2>${PAGE_HEADING}</h2><p>The monthly fee is 42 units.</p></main></body></html>`;
const QUESTION = "What is the monthly fee?";
const UNVERIFIED_REPLY = "The monthly fee is 99 units. [1]";

// Two headings of about 190 characters each: their path runs past 300 characters.
const LONG_URL = "https://docs.example.com/long-pricing";
const LONG_HEADING_A = `Long section ${"alpha ".repeat(30)}`.trim();
const LONG_HEADING_B = `Long part ${"beta ".repeat(30)}`.trim();
const LONG_HTML = `<!doctype html><html><head><title>Long</title></head><body><main><h1>${LONG_HEADING_A}</h1><h2>${LONG_HEADING_B}</h2><p>The monthly fee is 42 units.</p></main></body></html>`;

const POOL_TEXT = "The pool opens at 7 in the morning.";
const POOL_QUESTION = "Does the pool open in the morning?";

const MINIMAL_INSIGHTS = JSON.stringify({
  summary: "The fee terms are short. They give the monthly amount.",
  outline: [],
  keyFacts: [],
  questions: [],
});

// ---- fake outbound fetch: serves the page for its URL, 404 for the rest ----

const pages = new Map<string, string>();
const fakeFetch = async (input: RequestInfo | URL): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const html = pages.get(url);
  return html === undefined
    ? new Response("Not found", { status: 404 })
    : new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
};

/** Test converter: headings and paragraphs become Markdown lines, every other tag is dropped. */
class HtmlTestConverter {
  async toMarkdown(bytes: Uint8Array, _mimeType: string): Promise<string> {
    return new TextDecoder()
      .decode(bytes)
      .replace(/<h1[^>]*>/gi, "\n# ")
      .replace(/<h2[^>]*>/gi, "\n## ")
      .replace(/<\/?(p|li|h[1-6])[^>]*>/gi, "\n\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&");
  }
}

/** The chat model as the other suites use it, plus a switch that answers with a figure the page does not hold. */
class SwitchableChat extends RecordingChat {
  unverified = false;

  override async complete(request: ChatRequest): Promise<string> {
    return this.unverified ? UNVERIFIED_REPLY : super.complete(request);
  }

  override async *stream(request: ChatRequest): AsyncGenerator<string> {
    if (this.unverified) {
      yield UNVERIFIED_REPLY;
      return;
    }
    yield* super.stream(request);
  }
}

const store = new CandidateStore();
const embedder = new TestEmbedder();
const reranker = new LexicalReranker();
const chatModel = new SwitchableChat();
const chat = startChatApp(CHAT_PORT, { embedder, reranker, chat: chatModel, vectors: store });

let sessions: WorkflowIntrospector[] = [];

beforeAll(() => {
  setImportFetchForTests(fakeFetch);
  setIngestDepsForTests(() => ({
    parse: { ocr: new FakeOcrProvider(), converter: new HtmlTestConverter() },
    embedder,
    vectors: store,
  }));
  setInsightModelsForTests(() => ({
    chat: new FakeChatModel(MINIMAL_INSIGHTS),
    reranker: new FakeReranker(),
    thresholds: parseGateThresholds({ T_REFUSE: "0.20", T_ANSWER: "0.45", RERANK_MIN: "0.10" }),
  }));
});

afterEach(async () => {
  for (const session of sessions) await session.dispose();
  sessions = [];
  await closeAll();
});

afterAll(() => {
  setImportFetchForTests(null);
  setIngestDepsForTests(null);
  setInsightModelsForTests(null);
});

/** Imports a page by URL through the real source route, waits for its sync and ingest, and returns its document. */
async function importPage(user: User, url: string, html: string): Promise<string> {
  const sync = await introspectWorkflow(env.SYNC_WF);
  const ingest = await introspectWorkflow(env.INGEST_WF);
  sessions.push(sync, ingest);
  pages.set(url, html);
  const res = await api(user, "POST", "/sources", { type: "url", url });
  expect(res.status).toBe(202);
  CreateSourceResponseSchema.parse(await res.json());
  const [syncRun] = (await sync.get()).slice(-1);
  await syncRun?.waitForStatus("complete");
  const [ingestRun] = (await ingest.get()).slice(-1);
  await ingestRun?.waitForStatus("complete");
  const [doc] = await rows<{ id: string }>(
    "SELECT id FROM documents WHERE workspace_id = ? AND external_id = ?",
    user.workspaceId,
    url,
  );
  if (!doc) throw new Error("the page made no document");
  return doc.id;
}

/** Uploads a text file and waits until its ingest Workflow has completed. Returns its document id. */
async function uploadText(user: User, text: string, filename: string): Promise<string> {
  const up = await uploadTracked(user, new TextEncoder().encode(text), filename);
  await up.instance.waitForStatus("complete");
  return up.documentId;
}

/** The assistant messages of a conversation, with their citations parsed by CitationSchema. */
async function storedAssistant(user: User, conversationId: string) {
  const detail = ConversationDetailResponseSchema.parse(
    await (await api(user, "GET", `/conversations/${conversationId}`)).json(),
  );
  return detail.messages
    .filter((m) => m.role === "assistant")
    .map((m) => ({ ...m, citations: CitationSchema.array().parse(m.citations) }));
}

function citationFor(citations: Citation[], documentId: string): Citation | undefined {
  return citations.find((c) => c.documentId === documentId);
}

describe("citations of web pages carry the URL and the heading (FR-62)", { timeout: 180_000 }, () => {
  it("(a) a streamed citation, the stored message and a refusal's closest passage carry url and headingPath", async () => {
    const user = await newUser();
    const documentId = await importPage(user, PAGE_URL, PAGE_HTML);

    const conversationId = await chat.newConversation(user);
    const answer = await chat.ask(user, conversationId, QUESTION);
    expect(answer.status).toBe("answered");
    const streamed = citationFor(answer.citations, documentId);
    expect(streamed?.url).toBe(PAGE_URL);
    expect(streamed?.headingPath).toContain(PAGE_HEADING);

    const [assistant] = await storedAssistant(user, conversationId);
    const stored = citationFor(assistant?.citations ?? [], documentId);
    expect(stored).toMatchObject({ url: PAGE_URL });
    expect(stored?.headingPath).toContain(PAGE_HEADING);

    // A refusal shows the closest passages; the verifier rejects the figure, so the answer is refused.
    // A new conversation, so the follow-up rewrite does not run on the unverified reply.
    const refusalConversation = await chat.newConversation(user);
    chatModel.unverified = true;
    let refused: Awaited<ReturnType<typeof chat.ask>>;
    try {
      refused = await chat.ask(user, refusalConversation, QUESTION);
    } finally {
      chatModel.unverified = false;
    }
    expect(refused.status).toBe("refused");
    expect(citationFor(refused.citations, documentId)).toMatchObject({ url: PAGE_URL });
    const [refusal] = await storedAssistant(user, refusalConversation);
    expect(citationFor(refusal?.citations ?? [], documentId)).toMatchObject({ url: PAGE_URL });
  });

  it("(b) a citation of an uploaded text file has neither url nor headingPath", async () => {
    const user = await newUser();
    const documentId = await uploadText(user, POOL_TEXT, "pool.txt");

    const conversationId = await chat.newConversation(user);
    const answer = await chat.ask(user, conversationId, POOL_QUESTION);
    const streamed = citationFor(answer.citations, documentId);
    expect(streamed).toBeDefined();
    expect(streamed).not.toHaveProperty("url");
    expect(streamed).not.toHaveProperty("headingPath");

    const [assistant] = await storedAssistant(user, conversationId);
    const stored = citationFor(assistant?.citations ?? [], documentId);
    expect(stored).toBeDefined();
    expect(stored).not.toHaveProperty("url");
    expect(stored).not.toHaveProperty("headingPath");
  });

  it("(c) a heading path over 300 characters is cut to 300 keeping its end, and the citation still parses", async () => {
    const user = await newUser();
    const documentId = await importPage(user, LONG_URL, LONG_HTML);

    const conversationId = await chat.newConversation(user);
    const answer = await chat.ask(user, conversationId, QUESTION);
    expect(answer.status).toBe("answered");
    const cited = citationFor(answer.citations, documentId);
    expect(cited?.url).toBe(LONG_URL);
    expect(cited?.headingPath).toBeDefined();
    const headingPath = cited?.headingPath ?? "";
    expect(headingPath.length).toBe(300);
    expect(headingPath.startsWith("…")).toBe(true);
    expect(headingPath.endsWith(LONG_HEADING_B)).toBe(true);
    expect(() => CitationSchema.parse(cited)).not.toThrow();
  });

  it("(d) after the imported page is deleted, no stored message holds its URL or its headings", async () => {
    const user = await newUser();
    const documentId = await importPage(user, PAGE_URL, PAGE_HTML);
    const conversationId = await chat.newConversation(user);
    const answer = await chat.ask(user, conversationId, QUESTION);
    expect(citationFor(answer.citations, documentId)?.url).toBe(PAGE_URL);

    const deleteSession = await introspectWorkflow(env.DELETE_WF);
    sessions.push(deleteSession);
    await deleteSession.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    const res = await api(user, "DELETE", `/documents/${documentId}`);
    expect(res.status).toBe(202);
    const { receiptId } = DeleteDocumentResponseSchema.parse(await res.json());
    const instance = (await deleteSession.get()).at(-1);
    if (!instance) throw new Error("no delete instance");
    await instance.waitForStatus("complete");
    const receipt = DeletionReceiptSchema.parse(await (await api(user, "GET", `/receipts/${receiptId}`)).json());
    expect(receipt.status).toBe("verified");

    const messages = await rows<Record<string, unknown>>(
      "SELECT * FROM messages WHERE workspace_id = ?",
      user.workspaceId,
    );
    const [assistant] = messages.filter((m) => m.role === "assistant");
    expect(assistant).toMatchObject({ status: "redacted", citations_json: null, content: REDACTED_ANSWER });
    const everything = JSON.stringify(messages);
    expect(everything).not.toContain(PAGE_URL);
    expect(everything).not.toContain(PAGE_HEADING);
  });

  it("(e) a stored address that CitationSchema refuses gives the citation neither field, and the event still parses", async () => {
    const user = await newUser();
    const documentId = await importPage(user, PAGE_URL, PAGE_HTML);
    // An address past the 2048-character limit, written straight into D1 as a corrupt value would be.
    const tooLong = `https://docs.example.com/${"a".repeat(2100)}`;
    await env.DB.prepare("UPDATE documents SET external_id = ? WHERE id = ?").bind(tooLong, documentId).run();

    const conversationId = await chat.newConversation(user);
    const answer = await chat.ask(user, conversationId, QUESTION);
    expect(answer.status).toBe("answered");
    // The whole citations event must parse, or the web client drops every citation in it.
    expect(() => CitationSchema.array().parse(answer.citations)).not.toThrow();
    const cited = citationFor(answer.citations, documentId);
    expect(cited).toBeDefined();
    expect(cited).not.toHaveProperty("url");
    expect(cited).not.toHaveProperty("headingPath");

    const [assistant] = await storedAssistant(user, conversationId);
    const stored = citationFor(assistant?.citations ?? [], documentId);
    expect(stored).toBeDefined();
    expect(stored).not.toHaveProperty("url");
    expect(stored).not.toHaveProperty("headingPath");
  });
});
