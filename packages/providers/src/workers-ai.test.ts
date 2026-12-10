import { describe, expect, it } from "vitest";
import { FakeMarkdownConverter, FakeOcrProvider } from "./fakes";
import { ModelError } from "./run";
import type { AiBinding } from "./types";
import { createWorkersAiProviders } from "./workers-ai";

type Call = { model: string; inputs: Record<string, unknown>; options: Record<string, unknown> | undefined };

// Fake AI binding: `respond` gets each call and its zero-based index.
function fakeAi(respond: (call: Call, index: number) => Response): { ai: AiBinding; calls: Call[] } {
  const calls: Call[] = [];
  const ai: AiBinding = {
    run: async (model, inputs, options) => {
      const call = { model, inputs, options };
      calls.push(call);
      return respond(call, calls.length - 1);
    },
  };
  return { ai, calls };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const sseBody = (...lines: string[]): Uint8Array => new TextEncoder().encode(lines.join(""));

const streamOf = (chunks: Uint8Array[], onCancel?: () => void): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
      cancel() {
        onCancel?.();
      },
    }),
  );

const ENV = {
  LLM_MODEL: "chat-model",
  LLM_FALLBACK_MODEL: "fallback-model",
  EMBED_MODEL: "embed-model",
  RERANK_MODEL: "rerank-model",
};

function build(ai: AiBinding, overrides: Partial<typeof ENV & { AI_GATEWAY_ID: string }> = {}, sleeps: number[] = []) {
  return createWorkersAiProviders(
    { AI: ai, ...ENV, ...overrides },
    { sleep: async (ms) => void sleeps.push(ms) },
  );
}

describe("shared call helper", () => {
  it("retries a 429 and succeeds on the second attempt", async () => {
    const sleeps: number[] = [];
    const { ai, calls } = fakeAi((_, i) => (i === 0 ? json({ errors: [] }, 429) : json({ data: [[0.5]] })));
    const result = await build(ai, {}, sleeps).embedder.embed(["a"]);
    expect(result).toEqual([[0.5]]);
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([500]);
  });

  it("does not retry a 400 and throws ModelError without the response body", async () => {
    const { ai, calls } = fakeAi(() => json({ secret: "body-text" }, 400));
    const error = await build(ai).embedder.embed(["a"]).catch((e: unknown) => e);
    expect(calls).toHaveLength(1);
    expect(error).toBeInstanceOf(ModelError);
    expect(error).toMatchObject({ status: 400, model: "embed-model" });
    expect((error as Error).message).not.toContain("body-text");
  });

  it("retries 5xx with backoff and stops after four attempts", async () => {
    const sleeps: number[] = [];
    const { ai, calls } = fakeAi(() => json({}, 503));
    const error = await build(ai, {}, sleeps).embedder.embed(["a"]).catch((e: unknown) => e);
    expect(calls).toHaveLength(4);
    expect(sleeps).toEqual([500, 1000, 2000]);
    expect(error).toBeInstanceOf(ModelError);
    expect(error).toMatchObject({ status: 503 });
  });
});

describe("embeddings", () => {
  it("embeds 70 texts in batches of 32, 32 and 6 and keeps the order", async () => {
    const { ai, calls } = fakeAi((call) => json({ data: (call.inputs.text as string[]).map((t) => [Number(t)]) }));
    const texts = Array.from({ length: 70 }, (_, i) => String(i));
    const vectors = await build(ai).embedder.embed(texts);
    expect(calls.map((c) => (c.inputs.text as string[]).length)).toEqual([32, 32, 6]);
    expect(vectors).toEqual(texts.map((t) => [Number(t)]));
  });

  it("returns [] without calling the binding for empty input", async () => {
    const { ai, calls } = fakeAi(() => json({}));
    expect(await build(ai).embedder.embed([])).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("throws when the output count differs from the input count", async () => {
    const { ai } = fakeAi(() => json({ data: [[1]] }));
    await expect(build(ai).embedder.embed(["a", "b"])).rejects.toThrow();
  });
});

describe("reranker", () => {
  it("maps passage ids to indexes and sorts by score, highest first", async () => {
    const { ai, calls } = fakeAi(() =>
      json({
        response: [
          { id: 0, score: 0.2 },
          { id: 2, score: 0.9 },
          { id: 1, score: 0.5 },
        ],
      }),
    );
    const ranked = await build(ai).reranker.rerank("q", ["p0", "p1", "p2"]);
    expect(ranked).toEqual([
      { index: 2, score: 0.9 },
      { index: 1, score: 0.5 },
      { index: 0, score: 0.2 },
    ]);
    expect(calls[0]?.inputs).toStrictEqual({
      query: "q",
      contexts: [{ text: "p0" }, { text: "p1" }, { text: "p2" }],
      top_k: 3,
    });
  });

  it("returns [] without calling the binding for no passages", async () => {
    const { ai, calls } = fakeAi(() => json({}));
    expect(await build(ai).reranker.rerank("q", [])).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe("chat", () => {
  it("omits undefined inputs and sends reasoning_effort for chat only", async () => {
    const { ai, calls } = fakeAi(() => json({ choices: [{ message: { content: "Hi" } }] }));
    const providers = build(ai);
    const messages = [{ role: "user" as const, content: "hello" }];
    expect(await providers.chat.complete({ messages, maxTokens: 10 })).toBe("Hi");
    await providers.fallbackChat.complete({ messages });
    expect(calls[0]?.inputs).toStrictEqual({ messages, max_tokens: 10, reasoning_effort: "low" });
    expect(calls[1]?.model).toBe("fallback-model");
    expect(calls[1]?.inputs).toStrictEqual({ messages });
  });

  it("throws when the completion content is null", async () => {
    const { ai } = fakeAi(() => json({ choices: [{ message: { content: null } }] }));
    await expect(build(ai).chat.complete({ messages: [{ role: "user", content: "x" }] })).rejects.toThrow();
  });

  it("yields SSE deltas in order when every byte arrives in its own chunk", async () => {
    const body = sseBody(
      'data: {"choices":[{"delta":{"content":"Hé"}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"€ "}}]}\n\n',
      "data: [DONE]\n\n",
    );
    const chunks = Array.from(body, (byte) => new Uint8Array([byte]));
    const { ai, calls } = fakeAi(() => streamOf(chunks));
    const deltas: string[] = [];
    for await (const delta of build(ai).chat.stream({ messages: [{ role: "user", content: "x" }] })) {
      deltas.push(delta);
    }
    expect(deltas).toEqual(["Hé", "€ "]);
    expect(calls[0]?.inputs.stream).toBe(true);
  });

  it("throws when the stream yields no text", async () => {
    const { ai } = fakeAi(() => streamOf([sseBody("data: [DONE]\n\n")]));
    const run = async () => {
      for await (const _ of build(ai).chat.stream({ messages: [{ role: "user", content: "x" }] })) {
        // nothing to read
      }
    };
    await expect(run()).rejects.toThrow();
  });

  it("cancels the body when the consumer stops early", async () => {
    let cancelled = false;
    const { ai } = fakeAi(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(sseBody('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    );
    for await (const _ of build(ai).chat.stream({ messages: [{ role: "user", content: "x" }] })) {
      break;
    }
    expect(cancelled).toBe(true);
  });
});

describe("ocr", () => {
  it("sends the image as a data URL with the fixed prompt on the fallback model", async () => {
    const { ai, calls } = fakeAi(() => json({ choices: [{ message: { content: "text" } }] }));
    expect(await build(ai).ocr.transcribe(new Uint8Array([1, 2, 3]), "image/jpeg")).toBe("text");
    expect(calls[0]).toMatchObject({ model: "fallback-model" });
    expect(calls[0]?.inputs).toStrictEqual({
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Transcribe exactly. Use Markdown tables for tables. Use [illegible] for unreadable text. Do not summarise or add anything.",
            },
            { type: "image_url", image_url: { url: "data:image/jpeg;base64,AQID" } },
          ],
        },
      ],
      max_tokens: 4096,
      temperature: 0,
    });
  });

  it("defaults the mime type to image/png", async () => {
    const { ai, calls } = fakeAi(() => json({ choices: [{ message: { content: "t" } }] }));
    await build(ai).ocr.transcribe(new Uint8Array([1, 2, 3]));
    const messages = calls[0]?.inputs.messages as { content: { image_url?: { url: string } }[] }[];
    expect(messages[0]?.content[1]?.image_url?.url.startsWith("data:image/png;base64,")).toBe(true);
  });
});

describe("ocr prompt and blank pages", () => {
  it("requires verbatim transcription, Markdown tables and [illegible]", async () => {
    const { ai, calls } = fakeAi(() => json({ choices: [{ message: { content: "t" } }] }));
    await build(ai).ocr.transcribe(new Uint8Array([1]));
    const messages = calls[0]?.inputs.messages as { content: { type: string; text?: string }[] }[];
    const prompt = messages[0]?.content.find((part) => part.type === "text")?.text;
    expect(prompt).toContain("Transcribe exactly");
    expect(prompt).toContain("Do not summarise");
    expect(prompt).toContain("Markdown tables");
    expect(prompt).toContain("[illegible]");
  });

  it.each([null, ""])("returns an empty string for %j content", async (content) => {
    const { ai } = fakeAi(() => json({ choices: [{ message: { content } }] }));
    expect(await build(ai).ocr.transcribe(new Uint8Array([1]))).toBe("");
  });

  it.each([{}, { choices: [] }, { choices: [{ message: {} }] }])("throws for the response %j", async (body) => {
    const { ai } = fakeAi(() => json(body));
    await expect(build(ai).ocr.transcribe(new Uint8Array([1]))).rejects.toThrow();
  });

  it("throws for an HTTP error", async () => {
    const { ai } = fakeAi(() => json({}, 400));
    await expect(build(ai).ocr.transcribe(new Uint8Array([1]))).rejects.toBeInstanceOf(ModelError);
  });
});

describe("markdown converter", () => {
  type File = { name: string; blob: Blob };

  function converterFor(result: unknown) {
    const calls: { file: File; options: unknown }[] = [];
    const ai: AiBinding = {
      run: async () => json({}),
      toMarkdown: async (file, options) => {
        calls.push({ file, options });
        return result;
      },
    };
    return { converter: build(ai).converter, calls };
  }

  it.each([
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "document.docx"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "document.xlsx"],
    ["application/vnd.ms-excel", "document.xls"],
    ["application/vnd.oasis.opendocument.text", "document.odt"],
    ["application/vnd.oasis.opendocument.spreadsheet", "document.ods"],
    ["text/csv", "document.csv"],
    ["text/html", "document.html"],
    ["application/pdf", "document.pdf"],
  ])("names a %s file %s", async (mimeType, name) => {
    const { converter, calls } = converterFor({ format: "markdown", data: "body" });
    expect(await converter.toMarkdown(new Uint8Array([1, 2, 3]), mimeType)).toBe("body");
    expect(calls[0]?.file.name).toBe(name);
    expect(calls[0]?.file.blob.type).toBe(mimeType);
    expect([...new Uint8Array(await calls[0]!.file.blob.arrayBuffer())]).toEqual([1, 2, 3]);
    expect(calls[0]?.options).toStrictEqual({ conversionOptions: { pdf: { metadata: false } } });
  });

  it("strips a leading heading equal to the file name, and no other", async () => {
    const named = converterFor({ format: "markdown", data: "# document.csv\n\n## Sheet\n" });
    expect(await named.converter.toMarkdown(new Uint8Array(), "text/csv")).toBe("## Sheet\n");
    const other = converterFor({ format: "text", data: "# Title\nx" });
    expect(await other.converter.toMarkdown(new Uint8Array(), "text/csv")).toBe("# Title\nx");
  });

  it.each([{ format: "error", error: "secret content" }, { format: "markdown" }, null])(
    "throws without the service's text for %j",
    async (result) => {
      const { converter } = converterFor(result);
      const error = await converter.toMarkdown(new Uint8Array(), "text/csv").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain("secret content");
    },
  );

  it("throws for an unknown mime type", async () => {
    const { converter, calls } = converterFor({ format: "markdown", data: "x" });
    await expect(converter.toMarkdown(new Uint8Array(), "image/gif")).rejects.toThrow("image/gif");
    expect(calls).toHaveLength(0);
  });
});

describe("fakes", () => {
  it("return the replies they were built with", async () => {
    expect(await new FakeMarkdownConverter("# x").toMarkdown(new Uint8Array(), "text/csv")).toBe("# x");
    expect(await new FakeOcrProvider("page text").transcribe(new Uint8Array())).toBe("page text");
    expect(await new FakeOcrProvider().transcribe(new Uint8Array())).toBe("fake transcription");
  });
});

describe("gateway and model ids", () => {
  it("sends the gateway option only when AI_GATEWAY_ID is set", async () => {
    const withGateway = fakeAi(() => json({ data: [[1]] }));
    await build(withGateway.ai, { AI_GATEWAY_ID: "gw" }).embedder.embed(["a"]);
    expect(withGateway.calls[0]?.options).toStrictEqual({
      returnRawResponse: true,
      gateway: { id: "gw", skipCache: true, collectLog: false },
    });

    const withoutGateway = fakeAi(() => json({ data: [[1]] }));
    await build(withoutGateway.ai).embedder.embed(["a"]);
    expect(withoutGateway.calls[0]?.options).not.toHaveProperty("gateway");
  });

  it("sends the model ids from env", async () => {
    const { ai, calls } = fakeAi((call) => {
      if (call.model === "embed-b") return json({ data: [[1]] });
      if (call.model === "rerank-b") return json({ response: [{ id: 0, score: 1 }] });
      return json({ choices: [{ message: { content: "ok" } }] });
    });
    const providers = createWorkersAiProviders({
      AI: ai,
      LLM_MODEL: "chat-b",
      LLM_FALLBACK_MODEL: "fallback-b",
      EMBED_MODEL: "embed-b",
      RERANK_MODEL: "rerank-b",
    });
    await providers.embedder.embed(["a"]);
    await providers.reranker.rerank("q", ["p"]);
    await providers.chat.complete({ messages: [{ role: "user", content: "x" }] });
    expect(calls.map((c) => c.model)).toEqual(["embed-b", "rerank-b", "chat-b"]);
    expect(providers.embedder.model).toBe("embed-b");
    expect(providers.reranker.model).toBe("rerank-b");
    expect(providers.chat.model).toBe("chat-b");
    expect(providers.fallbackChat.model).toBe("fallback-b");
    expect(providers.ocr.model).toBe("fallback-b");
  });
});
