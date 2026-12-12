// Local-only stand-ins for Workers AI embeddings and Vectorize, used by `wrangler dev --local` (see deps.ts).
// The vector store keeps each vector as one R2 object so it survives across the upload request, the Workflow run and later queries.
// Keys hold ids and numbers only: no chunk text is stored here (CLAUDE.md, rule 5).

import { z } from "zod";
import type { ChatModel, ChatRequest, EmbeddingProvider, MarkdownConverter, Reranker } from "@docchat/providers";
import { INSIGHT_SYSTEM_PROMPT, REWRITE_PROMPT } from "@docchat/rag";
import { splitSentences } from "@docchat/shared";
import type { ChunkVector, ChunkVectorMetadata, VectorStore } from "./vectors";

const DIMENSIONS = 1024;
const PREFIX = "local-vectors/";
const DELETE_BATCH = 1000;

const StoredVectorSchema = z.object({
  namespace: z.string(),
  values: z.array(z.number()),
  metadata: z.object({
    version_id: z.string(),
    document_id: z.string(),
    kind: z.enum(["text", "table", "ocr"]),
    page_start: z.number(),
  }),
});
type StoredVector = z.infer<typeof StoredVectorSchema>;

/** FNV-1a, 32-bit. Fixed constants, so the same token always lands in the same slot. */
function fnv1a(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Bag of hashed words, L2-normalised. Texts that share words score closer by cosine similarity. */
function hashEmbed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const tokens = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0);
  for (const token of tokens) {
    const slot = fnv1a(token) % DIMENSIONS;
    vector[slot] = (vector[slot] ?? 0) + 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((x) => x / norm);
}

export class LocalHashEmbedder implements EmbeddingProvider {
  readonly model = "local-hash";

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(hashEmbed);
  }
}

const STOP_WORDS = new Set([
  "about", "from", "have", "that", "their", "there", "this", "what", "when", "where", "which", "with", "your",
  "does", "into", "will", "than", "much", "many", "more", "over", "are", "can", "how", "who", "why", "was",
  "the", "and", "for", "not", "any", "all", "its", "our", "you", "did", "has", "had", "but", "out", "per",
  "were", "been", "being", "would", "could", "should", "may", "might", "must", "shall", "get", "got", "give",
  "tell", "show", "list", "document", "documents", "say", "says",
]);

/** Lowercase words of three or more characters, or holding a digit, without common question words. */
function contentWords(text: string): string[] {
  const words = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.filter((w) => (w.length >= 3 || /\d/.test(w)) && !STOP_WORDS.has(w));
}

/** The share of the question's content words that the passage contains. */
export function shareOfWords(query: string, passage: string): number {
  const wanted = new Set(contentWords(query));
  if (wanted.size === 0) return 0;
  const have = new Set(contentWords(passage));
  let hits = 0;
  for (const word of wanted) if (have.has(word)) hits += 1;
  return hits / wanted.size;
}

/**
 * Local-only reranker. The score is the share of the question's words the passage holds, squared, so a passage
 * holding a third of the words (0.11) stays under the refuse threshold and half of them (0.25) passes it.
 */
export class LocalOverlapReranker implements Reranker {
  readonly model = "local-overlap";

  async rerank(query: string, passages: string[]): Promise<Array<{ index: number; score: number }>> {
    return passages.map((passage, index) => ({ index, score: shareOfWords(query, passage) ** 2 }));
  }
}

function keyOf(id: string): string {
  return PREFIX + id;
}

/** Every stored vector under the prefix, page by page. */
async function* allStored(bucket: R2Bucket): AsyncGenerator<{ id: string; stored: StoredVector }> {
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: PREFIX, cursor });
    for (const object of page.objects) {
      const body = await bucket.get(object.key);
      if (!body) continue;
      const stored = StoredVectorSchema.parse(await body.json());
      yield { id: object.key.slice(PREFIX.length), stored };
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

/** Brute-force cosine search over one namespace, highest score first. For local dev only. */
export async function queryLocalVectors(
  bucket: R2Bucket,
  namespace: string,
  vector: number[],
  topK: number,
): Promise<Array<{ id: string; score: number; metadata: ChunkVectorMetadata }>> {
  const scored: Array<{ id: string; score: number; metadata: ChunkVectorMetadata }> = [];
  for await (const { id, stored } of allStored(bucket)) {
    if (stored.namespace !== namespace) continue;
    scored.push({ id, score: cosine(vector, stored.values), metadata: stored.metadata });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

export function createLocalVectorStore(bucket: R2Bucket): VectorStore {
  return {
    async upsert(namespace, vectors: ChunkVector[]) {
      await Promise.all(
        vectors.map((v) => {
          const stored: StoredVector = {
            namespace,
            values: v.values,
            metadata: {
              version_id: v.metadata.version_id,
              document_id: v.metadata.document_id,
              kind: v.metadata.kind,
              page_start: v.metadata.page_start,
            },
          };
          return bucket.put(keyOf(v.id), JSON.stringify(stored));
        }),
      );
      return null;
    },

    async getByIds(ids) {
      const found = await Promise.all(ids.map(async (id) => ((await bucket.head(keyOf(id))) === null ? null : id)));
      return found.filter((id): id is string => id !== null);
    },

    async countVersion(namespace, versionId, _probe) {
      let count = 0;
      for await (const { stored } of allStored(bucket)) {
        if (stored.namespace === namespace && stored.metadata.version_id === versionId) count += 1;
      }
      return count;
    },

    async query(namespace, vector, opts) {
      const all = await queryLocalVectors(bucket, namespace, vector, Number.MAX_SAFE_INTEGER);
      const allowed = opts.versionIds ? new Set(opts.versionIds) : null;
      return all
        .filter((m) => allowed === null || allowed.has(m.metadata.version_id))
        .slice(0, opts.topK)
        .map((m) => ({ id: m.id, score: m.score }));
    },

    async deleteByIds(ids) {
      const keys = ids.map(keyOf);
      for (let start = 0; start < keys.length; start += DELETE_BATCH) {
        await bucket.delete(keys.slice(start, start + DELETE_BATCH));
      }
    },
  };
}

const REWRITE_MARKER = "Last user question: ";
const SOURCE_ONE = /(?:^|\n)\[1\] \(/;
const NEXT_SOURCE = /\n\n\[\d+\] \(/;
const LABEL = /^\[1\] \(.*?\) /;
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;
const SEPARATOR_OR_BLANK = /^[\s|:-]*$/;

/** The text of source [1] in the answer prompt: everything after its label, up to the next source. */
function firstSourceBody(user: string): string | null {
  const start = user.search(SOURCE_ONE);
  if (start < 0) return null;
  const rest = user.slice(start).replace(/^\n/, "");
  const end = rest.search(NEXT_SOURCE);
  const block = end < 0 ? rest : rest.slice(0, end);
  return block.replace(LABEL, "");
}

/**
 * The first sentence of the first line that is prose. Headings, table rows, separator rows and blank lines
 * are skipped, and a list marker is removed before the line is read. Null when there is no prose.
 */
export function firstProseSentence(body: string): string | null {
  for (const raw of body.split("\n")) {
    const line = raw.replace(LIST_MARKER, "").trim();
    if (line.startsWith("#") || line.startsWith("|") || SEPARATOR_OR_BLANK.test(line)) continue;
    const sentence = line.split(/(?<=[.!?])\s/)[0] ?? line;
    if (sentence.length > 0) return sentence;
  }
  return null;
}

const EXCERPT_LABEL = /^\[(\d+)\] \(([^)]*)\)(?: (.+))?$/;
const SUMMARY_FACTS = 4;
const FACT_LIMIT = 8;
const FACT_MIN_WORDS = 5;

interface Excerpt {
  n: number;
  heading: string | null;
  table: boolean;
  lines: string[];
}

/** The excerpts of an insight prompt: each `[n] (...) heading` label starts one, and its text follows. */
function excerptsOf(user: string): Excerpt[] {
  const excerpts: Excerpt[] = [];
  let current: Excerpt | null = null;
  for (const line of user.split("\n")) {
    const label = EXCERPT_LABEL.exec(line);
    if (label) {
      current = {
        n: Number(label[1]),
        heading: label[3] ?? null,
        table: (label[2] ?? "").endsWith(", table"),
        lines: [],
      };
      excerpts.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return excerpts;
}

/** Prose sentences of an excerpt: no headings, no table rows, no questions. Tables give none. */
function proseOf(excerpt: Excerpt): string[] {
  if (excerpt.table) return [];
  const prose = excerpt.lines.filter((line) => !/^\s*(#|\|)/.test(line)).join("\n");
  return splitSentences(prose)
    .map((sentence) => sentence.text)
    .filter((text) => !text.endsWith("?"));
}

/**
 * A valid insight reply built only from the excerpts: the first sentences as the summary, sentences of
 * five or more words as key facts (round-robin over the excerpts), each heading as an outline entry.
 */
function insightReply(user: string): string {
  const excerpts = excerptsOf(user);
  const prose = excerpts.map((excerpt) => ({ n: excerpt.n, sentences: proseOf(excerpt) }));
  const summary = prose.flatMap((p) => p.sentences).slice(0, SUMMARY_FACTS).join(" ");

  const candidates = prose.map((p) => ({
    n: p.n,
    sentences: p.sentences.filter((s) => s.split(/\s+/).length >= FACT_MIN_WORDS),
  }));
  const keyFacts: Array<{ text: string; source: number }> = [];
  for (let i = 0; keyFacts.length < FACT_LIMIT; i += 1) {
    let any = false;
    for (const candidate of candidates) {
      const text = candidate.sentences[i];
      if (text === undefined) continue;
      any = true;
      if (keyFacts.length < FACT_LIMIT) keyFacts.push({ text, source: candidate.n });
    }
    if (!any) break;
  }

  const outline: Array<{ title: string; source: number }> = [];
  for (const excerpt of excerpts) {
    if (excerpt.heading && !outline.some((item) => item.title === excerpt.heading)) {
      outline.push({ title: excerpt.heading, source: excerpt.n });
    }
  }

  const questions = keyFacts.map(
    (fact) => `What does the document say about ${fact.text.split(/\s+/).slice(0, 6).join(" ").replace(/[.!?,;:]+$/, "")}?`,
  );
  return JSON.stringify({ summary, outline, keyFacts, questions });
}

/**
 * Local-only chat model. It answers with the first prose sentence of source [1], cited [1]. The rewrite prompt
 * gets the question back as the query. With no prose in source [1] it says NOT_FOUND. Deterministic, no network.
 */
export class LocalSourceChatModel implements ChatModel {
  readonly model = "local-source-chat";

  async complete(request: ChatRequest): Promise<string> {
    return this.reply(request);
  }

  async *stream(request: ChatRequest): AsyncGenerator<string> {
    const text = this.reply(request);
    for (let i = 0; i < text.length; i += 4) yield text.slice(i, i + 4);
  }

  private reply(request: ChatRequest): string {
    const system = request.messages.find((m) => m.role === "system")?.content ?? "";
    const user = request.messages.find((m) => m.role === "user")?.content ?? "";
    if (system === INSIGHT_SYSTEM_PROMPT) return insightReply(user);
    if (system === REWRITE_PROMPT) {
      const at = user.lastIndexOf(REWRITE_MARKER);
      return (at >= 0 ? user.slice(at + REWRITE_MARKER.length) : user).trim();
    }
    const body = firstSourceBody(user);
    const sentence = body === null ? null : firstProseSentence(body);
    return sentence === null ? "NOT_FOUND" : `${sentence} [1]`;
  }
}

// ---- local converter: HTML and CSV only. Workers AI does PDF and office files; locally they stay unavailable. ----

const LOCAL_CONVERTER_UNAVAILABLE = "converter unavailable in local mode";
const LIST_PREFIX = "- ";
const HEADING = /^h([1-6])$/;
const VOID_TAGS = new Set(["br", "hr"]);
// Text inside these is not content. Pass 1 of the HTML conversion removes them before any text is read.
// iframe, noembed and noframes hold raw text: a script inside them is text, so they are dropped whole.
const DROPPED_TAGS = ["script", "style", "noscript", "template", "title", "svg", "iframe", "noembed", "noframes"];
// Block boundaries keep text apart. `head` is not listed: it holds no block content to separate.
const BLOCK_TAGS = new Set([
  "p", "div", "section", "article", "main", "header", "footer", "nav", "aside", "h1", "h2", "h3", "h4", "h5", "h6",
  "ul", "ol", "li", "dl", "dt", "dd", "blockquote", "pre", "figure", "figcaption", "form", "hr", "br", "table",
  "caption", "tr", "td", "th", "body",
]);
const NAMED_ENTITIES = new Map([
  ["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["nbsp", " "], ["ndash", "–"],
  ["mdash", "—"], ["hellip", "…"], ["lsquo", "‘"], ["rsquo", "’"], ["ldquo", "“"], ["rdquo", "”"],
]);
const ENTITY = /&(?:#(\d+)|#x([\da-fA-F]+)|([A-Za-z]+));/g;
const removeElement = {
  element(el: Element): void {
    el.remove();
  },
};

interface OutBlock {
  text: string;
  list: boolean;
}

interface Table {
  rows: string[][];
  row: string[] | null;
  cell: string[] | null;
  depth: number;
}

/** Pipe-table Markdown. The first row is the header; rows are padded to the widest; a `|` in a cell is escaped. */
export function tableMarkdown(rows: string[][]): string {
  const width = rows.reduce((widest, row) => Math.max(widest, row.length), 0);
  if (rows.length === 0 || width === 0) return "";
  const line = (cells: string[]): string =>
    `| ${Array.from({ length: width }, (_, i) => (cells[i] ?? "").replace(/\|/g, "\\|")).join(" | ")} |`;
  const separator = `| ${Array.from({ length: width }, () => "---").join(" | ")} |`;
  return [line(rows[0] ?? []), separator, ...rows.slice(1).map(line)].join("\n");
}

/** RFC 4180 rows: quoted cells with `""` escapes, commas and line breaks inside quotes, CRLF, CR or LF between rows. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text.charAt(i + 1) === '"') {
        cell += '"';
        i += 1;
      } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text.charAt(i + 1) === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();

/** One pass, so `&amp;lt;` becomes `&lt;`. Unknown names and out-of-range code points stay as written. */
function decodeEntities(text: string): string {
  return text.replace(ENTITY, (whole: string, decimal?: string, hex?: string, name?: string) => {
    if (name !== undefined) return NAMED_ENTITIES.get(name) ?? whole;
    const code = decimal !== undefined ? Number(decimal) : Number.parseInt(hex ?? "", 16);
    // Zero and surrogates are not characters a string can carry as UTF-8; they stay as written.
    const isChar = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return isChar ? String.fromCodePoint(code) : whole;
  });
}

/**
 * HTML to Markdown with HTMLRewriter. Text is collected as raw chunks and cut at block boundaries, so an entity
 * split across chunks is decoded whole. End tags are used when present; anything still open at the end is flushed.
 */
async function htmlToMarkdown(html: string): Promise<string> {
  let drop = new HTMLRewriter();
  for (const tag of DROPPED_TAGS) drop = drop.on(tag, removeElement);
  const kept = await drop.transform(new Response(html)).text();

  const blocks: OutBlock[] = [];
  let text = "";
  let prefix = "";
  let table: Table | null = null;

  // Text since the last boundary: into the open table cell, else a block of its own.
  const flush = (): void => {
    const piece = collapse(decodeEntities(text));
    text = "";
    if (piece === "") return;
    if (table?.cell) table.cell.push(piece);
    else blocks.push({ text: prefix + piece, list: prefix === LIST_PREFIX });
  };
  const closeCell = (): void => {
    if (!table?.cell) return;
    table.row ??= [];
    table.row.push(table.cell.join(" "));
    table.cell = null;
  };
  const closeRow = (): void => {
    closeCell();
    if (!table?.row) return;
    // A row of empty cells is layout, such as a wrapper cell around a nested table: it is not a row of the table.
    if (table.row.some((cell) => cell !== "")) table.rows.push(table.row);
    table.row = null;
  };
  const emitTable = (): void => {
    closeRow();
    const markdown = tableMarkdown(table?.rows ?? []);
    table = null;
    if (markdown !== "") blocks.push({ text: markdown, list: false });
  };

  const openBlock = (tag: string): void => {
    flush();
    const heading = HEADING.exec(tag);
    if (tag === "table") {
      // A nested table adds its rows and cells to the outer table: only the depth changes.
      if (table) table.depth += 1;
      else table = { rows: [], row: null, cell: null, depth: 1 };
    } else if (tag === "tr" && table) {
      closeRow();
      table.row = [];
    } else if ((tag === "td" || tag === "th") && table) {
      closeCell();
      table.row ??= [];
      table.cell = [];
    } else if (heading) prefix = "#".repeat(Number(heading[1])) + " ";
    else if (tag === "li") prefix = LIST_PREFIX;
  };
  const closeBlock = (tag: string): void => {
    flush();
    if (tag === "table" && table) {
      table.depth -= 1;
      if (table.depth === 0) emitTable();
    } else if (HEADING.test(tag) || tag === "li") prefix = "";
  };

  const rewriter = new HTMLRewriter()
    .on("*", {
      element(el) {
        const tag = el.tagName.toLowerCase();
        if (!BLOCK_TAGS.has(tag)) return;
        openBlock(tag);
        if (!VOID_TAGS.has(tag)) el.onEndTag(() => closeBlock(tag));
      },
    })
    .onDocument({
      text(chunk) {
        text += chunk.text;
      },
    });
  await rewriter.transform(new Response(kept)).text();
  flush();
  if (table) emitTable();

  // Consecutive list items join with one newline; every other block is separated by a blank line.
  let markdown = "";
  blocks.forEach((block, i) => {
    if (i > 0) markdown += blocks[i - 1]?.list && block.list ? "\n" : "\n\n";
    markdown += block.text;
  });
  return markdown;
}

/** Converts HTML and CSV to Markdown in local mode. Every other type fails, as the Workers AI converter does for unknown types. */
export class LocalMarkdownConverter implements MarkdownConverter {
  async toMarkdown(bytes: Uint8Array, mimeType: string): Promise<string> {
    if (mimeType === "text/html") return htmlToMarkdown(new TextDecoder().decode(bytes));
    if (mimeType === "text/csv") {
      const rows = parseCsv(new TextDecoder().decode(bytes))
        .map((row) => row.map(collapse))
        .filter((row) => row.some((cell) => cell !== ""));
      return tableMarkdown(rows);
    }
    throw new Error(LOCAL_CONVERTER_UNAVAILABLE);
  }
}
