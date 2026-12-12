export interface AiBinding {
  run(model: string, inputs: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
  toMarkdown?(
    file: { name: string; blob: Blob },
    options?: { conversionOptions?: { pdf?: { metadata?: boolean } } },
  ): Promise<unknown>;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
}

export interface EmbeddingProvider {
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
}

/** Scores sorted by score, highest first. `index` points into the passages array. */
export interface Reranker {
  readonly model: string;
  rerank(query: string, passages: string[]): Promise<{ index: number; score: number }[]>;
}

export interface ChatModel {
  readonly model: string;
  complete(request: ChatRequest): Promise<string>;
  /** Yields text deltas. */
  stream(request: ChatRequest): AsyncIterable<string>;
}

export interface OcrProvider {
  readonly model: string;
  transcribe(image: Uint8Array, mimeType?: string): Promise<string>;
}

export interface MarkdownConverter {
  toMarkdown(bytes: Uint8Array, mimeType: string): Promise<string>;
}

export interface Providers {
  embedder: EmbeddingProvider;
  reranker: Reranker;
  chat: ChatModel;
  fallbackChat: ChatModel;
  ocr: OcrProvider;
  converter: MarkdownConverter;
}
