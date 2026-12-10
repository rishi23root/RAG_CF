import type { ChatModel, ChatRequest, EmbeddingProvider, MarkdownConverter, OcrProvider, Reranker } from "./types";

const DIMENSIONS = 1024;

/** Same text always gives the same 1024-d vector. */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly model = "fake-embed";

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => {
      const vector = new Array<number>(DIMENSIONS).fill(0);
      for (let i = 0; i < text.length; i++) {
        const slot = i % DIMENSIONS;
        vector[slot] = (vector[slot] ?? 0) + text.charCodeAt(i);
      }
      return vector;
    });
  }
}

/** Scores passages in their given order, from 1 down. */
export class FakeReranker implements Reranker {
  readonly model = "fake-rerank";

  async rerank(_query: string, passages: string[]): Promise<{ index: number; score: number }[]> {
    return passages.map((_, index) => ({ index, score: 1 / (index + 1) }));
  }
}

export class FakeChatModel implements ChatModel {
  readonly model = "fake-chat";

  constructor(private readonly reply = "A fake answer.") {}

  async complete(_request: ChatRequest): Promise<string> {
    return this.reply;
  }

  async *stream(_request: ChatRequest): AsyncGenerator<string> {
    for (let i = 0; i < this.reply.length; i += 4) yield this.reply.slice(i, i + 4);
  }
}

export class FakeOcrProvider implements OcrProvider {
  readonly model = "fake-ocr";

  constructor(private readonly reply = "fake transcription") {}

  async transcribe(_image: Uint8Array, _mimeType?: string): Promise<string> {
    return this.reply;
  }
}

export class FakeMarkdownConverter implements MarkdownConverter {
  constructor(private readonly markdown: string) {}

  async toMarkdown(_bytes: Uint8Array, _mimeType: string): Promise<string> {
    return this.markdown;
  }
}
