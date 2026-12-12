import { z } from "zod";
import { runJson, runModel, type CallOptions } from "./run";
import type {
  AiBinding,
  ChatModel,
  ChatRequest,
  EmbeddingProvider,
  MarkdownConverter,
  OcrProvider,
  Providers,
  Reranker,
} from "./types";

const EMBED_BATCH_SIZE = 32;
const OCR_PROMPT =
  "Transcribe exactly. Use Markdown tables for tables. Use [illegible] for unreadable text. Do not summarise or add anything.";

/** The converter picks its parser from the extension. The user's filename is never sent. */
const CONVERTER_EXTENSIONS: Record<string, string> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "text/csv": "csv",
  "text/html": "html",
};

const convertOutput = z.union([
  z.object({ format: z.enum(["markdown", "text"]), data: z.string() }),
  z.object({ format: z.literal("error") }),
]);

const embedOutput = z.object({ data: z.array(z.array(z.number())) });
const rerankOutput = z.object({ response: z.array(z.object({ id: z.number().int().min(0), score: z.number() })) });
const chatOutput = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })),
});
const sseChunk = z.object({
  choices: z.array(z.object({ delta: z.object({ content: z.unknown() }).optional() })).optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown, model: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(`model ${model} returned an unexpected response`);
  return result.data;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** Reads one SSE line. Returns a delta, null for [DONE], or undefined to skip the line. */
function sseDelta(rawLine: string): string | null | undefined {
  const line = rawLine.replace(/\r$/, "");
  if (!line.startsWith("data:")) return undefined;
  const payload = line.slice("data:".length).trim();
  if (payload === "") return undefined;
  if (payload === "[DONE]") return null;
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    throw new Error("model stream returned a malformed event");
  }
  const parsed = sseChunk.safeParse(json);
  const content = parsed.success ? parsed.data.choices?.[0]?.delta?.content : undefined;
  return typeof content === "string" && content !== "" ? content : undefined;
}

class WorkersAiEmbedder implements EmbeddingProvider {
  constructor(
    private readonly ai: AiBinding,
    readonly model: string,
    private readonly options: CallOptions,
  ) {}

  async embed(texts: string[]): Promise<number[][]> {
    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
      const batch = texts.slice(start, start + EMBED_BATCH_SIZE);
      const json = await runJson(this.ai, this.model, { text: batch }, this.options);
      const { data } = parse(embedOutput, json, this.model);
      if (data.length !== batch.length) throw new Error(`model ${this.model} returned the wrong number of vectors`);
      vectors.push(...data);
    }
    return vectors;
  }
}

class WorkersAiReranker implements Reranker {
  constructor(
    private readonly ai: AiBinding,
    readonly model: string,
    private readonly options: CallOptions,
  ) {}

  async rerank(query: string, passages: string[]): Promise<{ index: number; score: number }[]> {
    if (passages.length === 0) return [];
    const json = await runJson(
      this.ai,
      this.model,
      { query, contexts: passages.map((text) => ({ text })), top_k: passages.length },
      this.options,
    );
    const { response } = parse(rerankOutput, json, this.model);
    if (response.some((r) => r.id >= passages.length)) throw new Error(`model ${this.model} returned an unknown index`);
    return response.map((r) => ({ index: r.id, score: r.score })).sort((a, b) => b.score - a.score);
  }
}

interface ChatOptions extends CallOptions {
  reasoningEffort?: string;
}

class WorkersAiChat implements ChatModel {
  constructor(
    private readonly ai: AiBinding,
    readonly model: string,
    private readonly options: ChatOptions,
  ) {}

  private inputs(request: ChatRequest, stream: boolean): Record<string, unknown> {
    const inputs: Record<string, unknown> = { messages: request.messages };
    if (request.maxTokens !== undefined) inputs.max_tokens = request.maxTokens;
    if (request.temperature !== undefined) inputs.temperature = request.temperature;
    if (this.options.reasoningEffort !== undefined) inputs.reasoning_effort = this.options.reasoningEffort;
    if (stream) inputs.stream = true;
    return inputs;
  }

  async complete(request: ChatRequest): Promise<string> {
    const json = await runJson(this.ai, this.model, this.inputs(request, false), this.options);
    const content = parse(chatOutput, json, this.model).choices[0]?.message.content;
    if (!content) throw new Error(`model ${this.model} returned no content`);
    return content;
  }

  async *stream(request: ChatRequest): AsyncGenerator<string> {
    const response = await runModel(this.ai, this.model, this.inputs(request, true), this.options);
    if (!response.body) throw new Error(`model ${this.model} returned no stream`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let yielded = false;
    let finished = false;
    try {
      while (!finished) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const lines = buffer.split("\n");
        buffer = done ? "" : (lines.pop() ?? "");
        for (const line of lines) {
          const delta = sseDelta(line);
          if (delta === null) {
            finished = true;
            break;
          }
          if (delta !== undefined) {
            yielded = true;
            yield delta;
          }
        }
        if (done) break;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    if (!yielded) throw new Error(`model ${this.model} streamed no text`);
  }
}

class WorkersAiOcr implements OcrProvider {
  constructor(
    private readonly ai: AiBinding,
    readonly model: string,
    private readonly options: CallOptions,
  ) {}

  async transcribe(image: Uint8Array, mimeType = "image/png"): Promise<string> {
    const content = [
      { type: "text", text: OCR_PROMPT },
      { type: "image_url", image_url: { url: `data:${mimeType};base64,${toBase64(image)}` } },
    ];
    const inputs = { messages: [{ role: "user", content }], max_tokens: 4096, temperature: 0 };
    const json = await runJson(this.ai, this.model, inputs, this.options);
    const choice = parse(chatOutput, json, this.model).choices[0];
    if (!choice) throw new Error(`model ${this.model} returned an unexpected response`);
    return choice.message.content ?? "";
  }
}

class WorkersAiConverter implements MarkdownConverter {
  constructor(private readonly ai: AiBinding) {}

  async toMarkdown(bytes: Uint8Array, mimeType: string): Promise<string> {
    const extension = CONVERTER_EXTENSIONS[mimeType];
    if (!extension) throw new Error(`unsupported mime type: ${mimeType}`);
    if (!this.ai.toMarkdown) throw new Error("the AI binding cannot convert to markdown");
    const name = `document.${extension}`;
    const response = await this.ai.toMarkdown(
      { name, blob: new Blob([new Uint8Array(bytes)], { type: mimeType }) },
      { conversionOptions: { pdf: { metadata: false } } },
    );
    const parsed = convertOutput.safeParse(response);
    if (!parsed.success) throw new Error("markdown conversion returned an unexpected response");
    if (parsed.data.format === "error") throw new Error("markdown conversion failed");
    // The service titles its output with the file name, which is not part of the document.
    const { data } = parsed.data;
    const [first = "", ...rest] = data.split("\n");
    return first.trim() === `# ${name}` ? rest.join("\n").replace(/^(\r?\n)+/, "") : data;
  }
}

export interface WorkersAiEnv {
  AI: AiBinding;
  LLM_MODEL: string;
  LLM_FALLBACK_MODEL: string;
  EMBED_MODEL: string;
  RERANK_MODEL: string;
  AI_GATEWAY_ID?: string;
}

export interface WorkersAiOptions {
  sleep?: CallOptions["sleep"];
}

export function createWorkersAiProviders(env: WorkersAiEnv, options: WorkersAiOptions = {}): Providers {
  const call: CallOptions = { gatewayId: env.AI_GATEWAY_ID || undefined, sleep: options.sleep };
  return {
    embedder: new WorkersAiEmbedder(env.AI, env.EMBED_MODEL, call),
    reranker: new WorkersAiReranker(env.AI, env.RERANK_MODEL, call),
    chat: new WorkersAiChat(env.AI, env.LLM_MODEL, { ...call, reasoningEffort: "low" }),
    fallbackChat: new WorkersAiChat(env.AI, env.LLM_FALLBACK_MODEL, call),
    ocr: new WorkersAiOcr(env.AI, env.LLM_FALLBACK_MODEL, call),
    converter: new WorkersAiConverter(env.AI),
  };
}
