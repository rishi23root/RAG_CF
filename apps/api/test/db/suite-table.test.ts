import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseGateThresholds, REWRITE_PROMPT } from "@docchat/rag";
import type { ChatMessage, ChatModel, ChatRequest } from "@docchat/providers";
import { FakeChatModel, FakeReranker } from "@docchat/providers/fakes";
import { setIngestDepsForTests } from "../../src/lib/ingest-deps";
import { setInsightModelsForTests } from "../../src/services/insights";
import {
  chunkRowsOf,
  closeAll,
  fakeDeps,
  newUser,
  rows,
  TestEmbedder,
  uploadTracked,
  versionState,
  type User,
} from "./ingest-helpers";
import { CandidateStore, LexicalReranker, startChatApp } from "./suite-helpers";

// Table answers (SRS 7.7): the 40-page financial fixture has a 3-page table with a repeated header and a borderless
// table on page 31. Every table chunk must carry its header row, and a cell must be answered with its exact number
// from the page it is on. The parser and the chunker run for real; the models are fakes. The reader below is a test
// model: it answers from the one numbered source whose table has both the column and the row.

const CHAT_PORT = 8098;
const FILENAME = "financial-report.pdf";
const MINIMAL_INSIGHTS = JSON.stringify({
  summary: "The annual report sets out revenue by region and departmental costs.",
  outline: [],
  keyFacts: [],
  questions: [],
});
const WORD_SLOTS = 1024;
const REGION_HEADER = "| Region | Q1 | Q2 | Q3 | Q4 |";
const DEPARTMENT_HEADER = "| Department | Salaries | Travel | Software |";
const THREE_PAGE_FIRST = 20;
const THREE_PAGE_LAST = 22;
const BORDERLESS_PAGE = 31;

/**
 * Expected cells, written out. Region rows: 120 rows, 40 per page. Department row: Logistics on page 31.
 * `span` is the citation's pageStart and pageEnd as the product gives them today. A cross-page table is cited with
 * the whole table's span, not the page the cell is on: 20-22 for the 3-page table (issue #85). Only the one-page
 * table is cited with its own page.
 */
const CELLS = [
  { question: "What was Q1 revenue for Region Harbor?", page: 20, value: "10,011", span: [20, 22] },
  { question: "What was Q3 revenue for Region West?", page: 21, value: "16,005", span: [20, 22] },
  { question: "What was Q4 revenue for Region Falcon?", page: 22, value: "21,962", span: [20, 22] },
  {
    question: "What were the Software costs for Logistics?",
    page: BORDERLESS_PAGE,
    value: "1,145",
    span: [31, 31],
  },
] as const;

/** The words of `question`, split on everything but letters and digits. */
function wordsOf(question: string): string[] {
  return question.split(/[^\p{L}\p{N}]+/u);
}

/** The question of an answer prompt: the text between "Question: " and the sources. */
function questionOf(user: string): string {
  const start = user.indexOf("Question: ") + "Question: ".length;
  const end = user.indexOf("\n\nSources:");
  return user.slice(start, end === -1 ? undefined : end);
}

/** The numbered sources of an answer prompt, as `[n] (label) text` blocks. */
function sourcesOf(user: string): Array<{ n: number; text: string }> {
  const marker = "\n\nSources:\n\n";
  const start = user.indexOf(marker);
  if (start === -1) return [];
  return user
    .slice(start + marker.length)
    .split(/\n\n(?=\[\d+\] \()/)
    .flatMap((block) => {
      const match = /^\[(\d+)\] \([^)]*\) /.exec(block);
      return match ? [{ n: Number(match[1]), text: block.slice(match[0].length) }] : [];
    });
}

/** The rows of the Markdown tables in a source, header first, with the separator line left out. */
function tableRowsOf(text: string): string[][] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) =>
      line
        .slice(1, line.lastIndexOf("|"))
        .split("|")
        .map((cell) => cell.trim()),
    )
    .filter((cells) => !cells.every((cell) => /^-+$/.test(cell)));
}

/** Test-only reader: one sentence with the citation of the source that holds both the column and the row, else NOT_FOUND. */
class TableReader implements ChatModel {
  readonly model = "test-table-reader";

  async complete(request: ChatRequest): Promise<string> {
    return this.reply(request.messages);
  }

  async *stream(request: ChatRequest): AsyncGenerator<string> {
    yield this.reply(request.messages);
  }

  private reply(messages: ChatMessage[]): string {
    const system = messages.find((m) => m.role === "system")?.content ?? "";
    const user = messages.find((m) => m.role === "user")?.content ?? "";
    const lastQuestion = "Last user question: ";
    if (system === REWRITE_PROMPT) return user.slice(user.lastIndexOf(lastQuestion) + lastQuestion.length);

    const question = questionOf(user);
    const sources = sourcesOf(user);
    const labels = sources.flatMap((s) =>
      tableRowsOf(s.text)
        .slice(1)
        .map((cells) => cells[0] ?? ""),
    );
    const label = labels
      .filter((l) => l !== "" && question.includes(l))
      .sort((a, b) => b.length - a.length)[0];
    if (label === undefined) return "NOT_FOUND";

    for (const source of sources) {
      const [header = [], ...body] = tableRowsOf(source.text);
      const column = header.findIndex(
        (cell, index) => index > 0 && wordsOf(question).includes(cell),
      );
      const row = body.find((cells) => cells[0] === label);
      const value = column > 0 ? row?.[column] : undefined;
      if (value !== undefined) {
        return `${label} ${header[column]} value is ${value} [${source.n}].`;
      }
    }
    return "NOT_FOUND";
  }
}

/**
 * Bag-of-words embedding: each word adds one to its slot, so cosine similarity follows the words two texts share.
 * It keeps the model name of TestEmbedder, so retrieval uses these vectors.
 */
class WordEmbedder extends TestEmbedder {
  override async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => {
      const vector = new Array<number>(WORD_SLOTS).fill(0);
      for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
        let hash = 0;
        for (const ch of word) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) % WORD_SLOTS;
        vector[hash] = (vector[hash] ?? 0) + 1;
      }
      return vector;
    });
  }
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
    normA += (a[i] ?? 0) ** 2;
    normB += (b[i] ?? 0) ** 2;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

/**
 * A candidate generator that ranks by similarity to the query vector and returns the best topK, as an index does.
 * Without a ranking every candidate ties, and the fused list then keeps only the first few chunks ingested.
 */
class RankingStore extends CandidateStore {
  override async query(
    namespace: string,
    vector: number[],
    opts: { topK: number; versionIds?: string[] },
  ): Promise<Array<{ id: string; score: number }>> {
    const hits = await super.query(namespace, vector, opts);
    return hits
      .map((hit) => ({ id: hit.id, score: cosine(vector, this.vectors.get(hit.id)?.values ?? []) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, opts.topK);
  }
}

const store = new RankingStore();
const embedder = new WordEmbedder();
const chatEmbedder = new WordEmbedder();
const reranker = new LexicalReranker();
const chat = startChatApp(CHAT_PORT, {
  embedder: chatEmbedder,
  reranker,
  chat: new TableReader(),
  vectors: store,
});

let user: User;
let versionId: string;

beforeAll(async () => {
  setIngestDepsForTests(fakeDeps(embedder, store));
  setInsightModelsForTests(() => ({
    chat: new FakeChatModel(MINIMAL_INSIGHTS),
    reranker: new FakeReranker(),
    thresholds: parseGateThresholds({ T_REFUSE: "0.20", T_ANSWER: "0.45", RERANK_MIN: "0.10" }),
  }));
  user = await newUser();
  const bytes = Uint8Array.from(atob(env.TEST_FINANCIAL_PDF), (c) => c.charCodeAt(0));
  const up = await uploadTracked(user, bytes, FILENAME);
  await up.instance.waitForStatus("complete");
  versionId = up.versionId;
}, 180_000);

afterAll(async () => {
  setIngestDepsForTests(null);
  setInsightModelsForTests(null);
  await closeAll();
});

describe("table PDF: headers and cell numbers (SRS 7.7)", { timeout: 180_000 }, () => {
  it("parses the 40-page fixture and gives every table chunk its header row", async () => {
    expect((await versionState(versionId)).page_count).toBe(40);

    const tables = (await chunkRowsOf(versionId)).filter((c) => c.kind === "table");
    expect(tables.length).toBeGreaterThan(0);
    for (const chunk of tables) {
      const firstRow = chunk.text.split("\n").find((line) => line.startsWith("|"));
      expect([REGION_HEADER, DEPARTMENT_HEADER]).toContain(firstRow);
    }

    const threePage = tables.filter(
      (c) => c.page_start === THREE_PAGE_FIRST && c.page_end === THREE_PAGE_LAST,
    );
    expect(threePage.length).toBeGreaterThanOrEqual(2);
    expect(
      threePage.every((c) => c.text.split("\n").find((l) => l.startsWith("|")) === REGION_HEADER),
    ).toBe(true);
  });

  it.each(CELLS)(
    'answers "$question" with $value, citing pages $span',
    async ({ question, value, span }) => {
      const conversationId = await chat.newConversation(user);
      const asked = await chat.ask(user, conversationId, question);

      expect(asked.status).toBe("answered");
      expect(asked.content).toContain(value);
      expect(asked.citations.length).toBeGreaterThan(0);

      for (const citation of asked.citations) {
        const [cited] = await rows<{ text: string }>(
          "SELECT text FROM chunks WHERE id = ?",
          citation.chunkId,
        );
        expect(cited?.text ?? "").toContain(value);
        expect(citation.pageStart).toBe(span[0]);
        expect(citation.pageEnd).toBe(span[1]);
      }
    },
  );

  // Open gap, issue #85: a cell of the cross-page table is cited with the whole table's span (20-22), not with the
  // page it is on. This expected failure passes while that gap is open. It starts failing once citations name the
  // cell's own page, which is the moment to turn it into a plain test.
  it.fails("cites a cell of the 3-page table with its own page, 21 (open gap, issue #85)", async () => {
    const conversationId = await chat.newConversation(user);
    const asked = await chat.ask(user, conversationId, "What was Q3 revenue for Region West?");

    expect(asked.status).toBe("answered");
    expect(asked.content).toContain("16,005");
    expect(asked.citations.length).toBeGreaterThan(0);
    for (const citation of asked.citations) {
      expect(citation.pageStart).toBe(21);
      expect(citation.pageEnd).toBe(21);
    }
  });
});
