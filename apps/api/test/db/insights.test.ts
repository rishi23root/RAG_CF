import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseGateThresholds } from "@docchat/rag";
import type { ChatModel, ChatRequest, Reranker } from "@docchat/providers";
import { FakeMarkdownConverter, FakeOcrProvider } from "@docchat/providers/fakes";
import { DocumentDetailSchema, type ChatEvent, type DocumentDetail } from "@docchat/shared";
import { setIngestDepsForTests } from "../../src/lib/ingest-deps";
import { LocalSourceChatModel } from "../../src/lib/local-fakes";
import { answerQuestion } from "../../src/services/answer";
import { generateInsights, markInsightsFailed, setInsightModelsForTests, type InsightDeps } from "../../src/services/insights";
import { createConversation } from "../../src/db/repos/conversations";
import { insertChunks } from "../../src/db/repos/chunks";
import type { Ctx } from "../../src/db/types";
import {
  FakeVectorStore,
  TestEmbedder,
  closeAll,
  makeTextPdf,
  newUser,
  rows,
  uploadTracked,
  versionState,
  type Tracked,
  type User,
} from "./ingest-helpers";

const BASE = "http://localhost:8787";
const THRESHOLDS = parseGateThresholds({ T_REFUSE: "0.20", T_ANSWER: "0.45", RERANK_MIN: "0.10" });
/** Questions containing this word score below the answer threshold, the way an unrelated question does. */
const UNRELATED = "zebra";

const PAGES = [
  "Pick accuracy improved to 99.2 percent, and returns caused by labelling errors halved.",
  "Training completion reached ninety-four percent once the new onboarding path went live.",
  "Harbor lanterns guard the northern quay and are checked every evening.",
];

const SUMMARY =
  "The report covers warehouse accuracy and staff training. Pick accuracy rose during the quarter. Harbor lanterns are checked nightly.";
/** Sentences copied from fixtures/pdfs/text-report.md.snap. */
const SUMMARY_REPORT =
  "Ticket volumes ended the quarter slightly above plan, and response times stayed on target. Staffing held steady across the regional teams, and two open roles were filled in month two. Maintenance backlog fell by a quarter after the weekend rota change took effect in month one.";

const REPORT_PARTS: Parts = {
  summary: SUMMARY_REPORT,
  facts: [
    { text: "Ticket volumes ended the quarter slightly above plan, and response times stayed on target.", from: "Ticket volumes" },
    { text: "Pick accuracy improved to 99.2 percent, and returns caused by labelling errors halved.", from: "99.2" },
    { text: "Training completion reached ninety-four percent once the new onboarding path went live.", from: "ninety-four" },
  ],
  questions: [
    `Where does ${UNRELATED} migrate?`,
    `What does the report say about ${UNRELATED} herds?`,
    "Should the freight contract be renewed on current terms or put out to tender next quarter?",
    "Who will own the budget for the new reporting platform after the project closes?",
    "Does the downside case need its own capital plan?",
    "Which suppliers flagged possible delivery delays next quarter?",
    "What did revenue finish the quarter at?",
    "What is the stretch goal for pick accuracy in month three?",
  ],
};

let vectors: FakeVectorStore;
let embedder: TestEmbedder;
let spy: ReturnType<typeof spyOnLog>;

function spyOnLog() {
  return vi.spyOn(console, "log").mockImplementation(() => {});
}

/** A ChatModel that records every request and answers with `reply`. */
class ScriptedChat implements ChatModel {
  readonly model = "fake-insight-chat";
  readonly requests: ChatRequest[] = [];

  constructor(private readonly reply: (request: ChatRequest) => string | Promise<string>) {}

  async complete(request: ChatRequest): Promise<string> {
    this.requests.push(request);
    return this.reply(request);
  }

  stream(): AsyncIterable<string> {
    throw new Error("not used by insights");
  }
}

/** Scores every passage 0.9, or 0.05 when the query contains UNRELATED. */
class KeywordReranker implements Reranker {
  readonly model = "fake-rerank";
  /** How many times the reranker was called. */
  calls = 0;

  async rerank(query: string, passages: string[]): Promise<{ index: number; score: number }[]> {
    this.calls += 1;
    const score = query.toLowerCase().includes(UNRELATED) ? 0.05 : 0.9;
    return passages.map((_, index) => ({ index, score }));
  }
}

/** The number of the excerpt whose text holds `needle`, read from the labels of the prompt. */
function excerptOf(request: ChatRequest, needle: string): number {
  const user = request.messages.find((m) => m.role === "user")?.content ?? "";
  let current = 0;
  for (const line of user.split("\n")) {
    const label = /^\[(\d+)\] \(/.exec(line);
    if (label) current = Number(label[1]);
    else if (line.includes(needle)) return current;
  }
  throw new Error("needle is in no excerpt");
}

interface Parts {
  summary: string;
  facts: Array<{ text: string; from: string }>;
  questions: string[];
}

/** A well-formed insight reply whose sources are found in the request. */
function replyWith(parts: Parts): (request: ChatRequest) => string {
  return (request) =>
    JSON.stringify({
      summary: parts.summary,
      outline: [{ title: "Quality", source: excerptOf(request, "Pick accuracy") }],
      keyFacts: parts.facts.map((f) => ({ text: f.text, source: excerptOf(request, f.from) })),
      questions: parts.questions,
    });
}

const GOOD_PARTS: Parts = {
  summary: SUMMARY,
  facts: [
    { text: "Pick accuracy improved to 99.2 percent, and returns caused by labelling errors halved.", from: "99.2" },
    { text: "Training completion reached ninety-four percent once the new onboarding path went live.", from: "ninety-four" },
    { text: "Harbor lanterns guard the northern quay and are checked every evening.", from: "Harbor lanterns" },
  ],
  questions: [
    `Where does ${UNRELATED} migrate?`,
    `What does the report say about ${UNRELATED} herds?`,
    "What improved pick accuracy this quarter?",
    "How was training completion described?",
    "What guards the northern quay?",
    "Which lanterns are checked every evening?",
    "What happened to returns caused by labelling errors?",
    "What reached ninety-four percent?",
  ],
};

function installModels(chat: ChatModel): void {
  setInsightModelsForTests(() => ({ chat, reranker: new KeywordReranker(), thresholds: THRESHOLDS }));
}

function depsFor(chat: ChatModel, reranker: Reranker = new KeywordReranker()): InsightDeps {
  return { chat, reranker, thresholds: THRESHOLDS, embedder, vectors };
}

function ctxOf(user: User): Ctx {
  return { workspaceId: user.workspaceId, userId: "" };
}

/** Uploads a PDF with the scripted model installed, and waits until the version is ready. */
async function readyDocument(
  user: User,
  chat: ChatModel,
  bytes: Uint8Array = makeTextPdf(PAGES),
  filename = "guide.pdf",
): Promise<Tracked> {
  installModels(chat);
  const up = await uploadTracked(user, bytes, filename);
  await up.instance.waitForStatus("complete");
  expect((await versionState(up.versionId)).status).toBe("ready");
  return up;
}

async function getDocument(user: User, documentId: string): Promise<DocumentDetail> {
  const res = await exports.default.fetch(
    new Request(`${BASE}/api/documents/${documentId}`, {
      headers: { Cookie: user.cookie, Origin: BASE, "CF-Connecting-IP": user.ip },
    }),
  );
  expect(res.status).toBe(200);
  return DocumentDetailSchema.parse(await res.json());
}

interface InsightRowState {
  status: string;
  summary: string | null;
  outline_json: string | null;
  key_facts_json: string | null;
  questions_json: string | null;
}

async function insightRowsOf(versionId: string): Promise<InsightRowState[]> {
  return rows<InsightRowState>(
    "SELECT status, summary, outline_json, key_facts_json, questions_json FROM insights WHERE version_id = ?",
    versionId,
  );
}

/** The `insights.*` lines of the log, parsed. */
function insightLines(): Record<string, unknown>[] {
  return spy.mock.calls
    .map((call) => String(call[0]))
    .filter((text) => text.includes('"event":"insights.'))
    .map((text) => JSON.parse(text) as Record<string, unknown>);
}

beforeEach(() => {
  vectors = new FakeVectorStore();
  embedder = new TestEmbedder();
  spy = spyOnLog();
  setIngestDepsForTests(() => ({
    parse: { ocr: new FakeOcrProvider(), converter: new FakeMarkdownConverter("") },
    embedder,
    vectors,
  }));
});

afterEach(async () => {
  await closeAll();
  setIngestDepsForTests(null);
  setInsightModelsForTests(null);
  spy.mockRestore();
});

describe("document insights", { timeout: 90_000 }, () => {
  it("returns a summary, verified key facts with pages, and five answerable questions for the fixture report", async () => {
    const user = await newUser();
    const report = Uint8Array.from(atob(env.TEST_REPORT_PDF), (c) => c.charCodeAt(0));
    const up = await readyDocument(user, new ScriptedChat(replyWith(REPORT_PARTS)), report, "text-report.pdf");

    const detail = await getDocument(user, up.documentId);
    expect(detail.insights?.status).toBe("ready");
    expect(detail.insights?.summary).toBeTruthy();
    const facts = detail.insights?.keyFacts ?? [];
    expect(facts.length).toBeGreaterThanOrEqual(3);
    for (const fact of facts) {
      expect(fact.page).not.toBeNull();
      expect(fact.chunkId).toMatch(new RegExp(`^${up.versionId}-`));
    }
    expect(facts.every((fact) => fact.page === 1)).toBe(false);
    expect(detail.insights?.questions).toHaveLength(5);
    expect(detail.insights?.questions.some((q) => q.includes(UNRELATED))).toBe(false);
    expect(detail.insights?.outline[0]?.title).toBe("Quality");
  });

  it("drops a key fact whose number is not in its excerpt", async () => {
    const user = await newUser();
    const wrong = "Pick accuracy improved to 98.7 percent, and returns caused by labelling errors halved.";
    const chat = new ScriptedChat(
      replyWith({
        ...GOOD_PARTS,
        facts: [{ text: wrong, from: "99.2" }, GOOD_PARTS.facts[0]!],
      }),
    );
    const up = await readyDocument(user, chat);

    const detail = await getDocument(user, up.documentId);
    expect(detail.insights?.status).toBe("ready");
    expect(detail.insights?.keyFacts.map((f) => f.text)).toEqual([GOOD_PARTS.facts[0]!.text]);
  });

  it("marks invalid output failed, keeps the version ready, and still answers over the document", async () => {
    const user = await newUser();
    const up = await readyDocument(user, new ScriptedChat(() => "Sorry, here is the overview as prose."));

    const detail = await getDocument(user, up.documentId);
    expect(detail.insights).toEqual({ status: "failed", summary: null, outline: [], keyFacts: [], questions: [] });
    expect((await versionState(up.versionId)).status).toBe("ready");

    const ctx = ctxOf(user);
    const conversation = await createConversation(ctx);
    const events: ChatEvent[] = [];
    const deps = {
      providers: { chat: new LocalSourceChatModel(), fallbackChat: new LocalSourceChatModel(), reranker: new KeywordReranker(), embedder },
      vectors,
      thresholds: THRESHOLDS,
      timing: { firstTokenMs: 5_000, rewriteMs: 1_000 },
    };
    await answerQuestion(ctx, deps, { conversationId: conversation.id, question: "What improved pick accuracy?", documentIds: [up.documentId] }, (e) =>
      events.push(e),
    );
    const verdict = events.find((e) => e.event === "verdict");
    expect(verdict?.event === "verdict" && verdict.data.status).toBe("answered");
  });

  it("sends at most 40 excerpts to the model", async () => {
    const user = await newUser();
    const up = await readyDocument(user, new ScriptedChat(replyWith(GOOD_PARTS)));
    // Small chunks with no headings: the cap of 40 decides, not the token budget.
    await insertChunks(
      ctxOf(user),
      up.versionId,
      Array.from({ length: 100 }, (_, i) => ({
        id: `${up.versionId}-extra-${i}`,
        ordinal: 100 + i,
        kind: "text" as const,
        text: `Extra excerpt ${i} repeats filler wording about the warehouse.`,
        token_count: 50,
        page_start: 1,
      })),
    );

    const chat = new ScriptedChat(replyWith(GOOD_PARTS));
    expect(await generateInsights(ctxOf(user), depsFor(chat), { documentId: up.documentId, versionId: up.versionId })).toBe(
      "ready",
    );
    expect(chat.requests).toHaveLength(1);
    const prompt = chat.requests[0]?.messages.find((m) => m.role === "user")?.content ?? "";
    expect(prompt.match(/^\[\d+\] \(/gm)?.length).toBe(40);
  });

  it("keeps one insight row when the same version is generated again", async () => {
    const user = await newUser();
    const up = await readyDocument(user, new ScriptedChat(replyWith(GOOD_PARTS)));
    const ctx = ctxOf(user);
    const target = { documentId: up.documentId, versionId: up.versionId };

    const second = "Second overview is new. It replaces the first one. Pick accuracy is the focus.";
    const again = new ScriptedChat(replyWith({ ...GOOD_PARTS, summary: second }));
    expect(await generateInsights(ctx, depsFor(again), target)).toBe("ready");

    const stored = await insightRowsOf(up.versionId);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.summary).toBe(second);
    expect(stored[0]?.status).toBe("ready");
  });

  it("clears the old content while a re-run is pending", async () => {
    const user = await newUser();
    const up = await readyDocument(user, new ScriptedChat(replyWith(GOOD_PARTS)));
    const target = { documentId: up.documentId, versionId: up.versionId };

    // What a reader sees while the model runs: the row as the re-run left it.
    let during: InsightRowState[] = [];
    const again = new ScriptedChat(async (request) => {
      during = await insightRowsOf(up.versionId);
      return replyWith(GOOD_PARTS)(request);
    });
    expect(await generateInsights(ctxOf(user), depsFor(again), target)).toBe("ready");

    expect(during).toEqual([
      { status: "pending", summary: null, outline_json: null, key_facts_json: null, questions_json: null },
    ]);
  });

  it("checks at most ten candidate questions", async () => {
    const user = await newUser();
    const up = await readyDocument(user, new ScriptedChat(replyWith(GOOD_PARTS)));
    // Every candidate matches document words, so retrieval runs, and every one scores below the threshold.
    const questions = Array.from({ length: 50 }, (_, i) => `Where does ${UNRELATED} pick accuracy stand, round ${i}?`);
    const reranker = new KeywordReranker();
    const chat = new ScriptedChat(() => JSON.stringify({ summary: SUMMARY, outline: [], keyFacts: [], questions }));

    const outcome = await generateInsights(ctxOf(user), depsFor(chat, reranker), {
      documentId: up.documentId,
      versionId: up.versionId,
    });

    expect(outcome).toBe("ready");
    expect(reranker.calls).toBeLessThanOrEqual(10);
    expect(reranker.calls).toBeGreaterThan(0);
    const stored = await insightRowsOf(up.versionId);
    expect(JSON.parse(stored[0]?.questions_json ?? "null")).toEqual([]);
  });

  it("saves nothing for a failed run when the version is replaced while the model is thinking", async () => {
    const user = await newUser();
    const up = await readyDocument(user, new ScriptedChat(() => "not json"));
    expect((await insightRowsOf(up.versionId))[0]?.status).toBe("failed");

    const thinking = new ScriptedChat(async () => {
      // The document stops pointing at this version while the model runs.
      await env.DB.prepare("UPDATE documents SET active_version_id = NULL WHERE id = ?").bind(up.documentId).run();
      return "not json";
    });
    const outcome = await generateInsights(ctxOf(user), depsFor(thinking), { documentId: up.documentId, versionId: up.versionId });

    expect(outcome).toBe("skipped");
    expect(await insightRowsOf(up.versionId)).toEqual([]);
  });

  it("skips another workspace's ctx without calling the model or changing the row", async () => {
    const owner = await newUser();
    const up = await readyDocument(owner, new ScriptedChat(replyWith(GOOD_PARTS)));
    const before = await insightRowsOf(up.versionId);

    const stranger = await newUser();
    const chat = new ScriptedChat(replyWith(GOOD_PARTS));
    const outcome = await generateInsights(ctxOf(stranger), depsFor(chat), { documentId: up.documentId, versionId: up.versionId });

    expect(outcome).toBe("skipped");
    expect(chat.requests).toHaveLength(0);
    expect(await insightRowsOf(up.versionId)).toEqual(before);
  });

  it("saves nothing for a version that is no longer active", async () => {
    const user = await newUser();
    const first = await readyDocument(user, new ScriptedChat(replyWith(GOOD_PARTS)));
    installModels(new ScriptedChat(replyWith(GOOD_PARTS)));
    // Different bytes, or the upload is refused as a duplicate of the first version.
    const second = await uploadTracked(user, makeTextPdf(PAGES.slice(0, 2)), "guide.pdf", { replaceId: first.documentId });
    await second.instance.waitForStatus("complete");

    const chat = new ScriptedChat(replyWith(GOOD_PARTS));
    const outcome = await generateInsights(ctxOf(user), depsFor(chat), { documentId: first.documentId, versionId: first.versionId });
    expect(outcome).toBe("skipped");
    expect(chat.requests).toHaveLength(0);
    expect(await insightRowsOf(first.versionId)).toEqual([]);
  });

  it("saves nothing when the version is replaced while the model is thinking", async () => {
    const user = await newUser();
    const up = await readyDocument(user, new ScriptedChat(() => "not json"));
    expect((await insightRowsOf(up.versionId))[0]?.status).toBe("failed");

    const thinking = new ScriptedChat(async (request) => {
      // The document stops pointing at this version while the model runs.
      await env.DB.prepare("UPDATE documents SET active_version_id = NULL WHERE id = ?").bind(up.documentId).run();
      return replyWith(GOOD_PARTS)(request);
    });
    const outcome = await generateInsights(ctxOf(user), depsFor(thinking), { documentId: up.documentId, versionId: up.versionId });

    expect(outcome).toBe("skipped");
    expect(await insightRowsOf(up.versionId)).toEqual([]);
  });

  it("keeps no row when the failure fallback runs for a version that is no longer active", async () => {
    const user = await newUser();
    const up = await readyDocument(user, new ScriptedChat(replyWith(GOOD_PARTS)));
    const target = { documentId: up.documentId, versionId: up.versionId };

    await markInsightsFailed(ctxOf(user), target);
    expect((await insightRowsOf(up.versionId))[0]?.status).toBe("failed");

    await env.DB.prepare("UPDATE documents SET active_version_id = NULL WHERE id = ?").bind(up.documentId).run();
    await markInsightsFailed(ctxOf(user), target);
    expect(await insightRowsOf(up.versionId)).toEqual([]);
  });

  it("logs counts and ids only, never summary, fact or question text", async () => {
    const user = await newUser();
    const up = await readyDocument(user, new ScriptedChat(replyWith(GOOD_PARTS)));

    const lines = insightLines();
    expect(lines.some((l) => l.event === "insights.done" && l.status === "ready" && l.versionId === up.versionId)).toBe(true);

    const logged = spy.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).not.toContain(SUMMARY);
    expect(logged).not.toContain("Pick accuracy improved");
    expect(logged).not.toContain("What improved pick accuracy");
    expect(logged).not.toContain("Harbor lanterns");
    expect(logged).not.toContain("Quality");
    expect(logged).not.toContain("guide.pdf");
  });
});
