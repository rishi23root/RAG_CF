import type { ParseProviders } from "@docchat/rag/parse";
import { createWorkersAiProviders, type AiBinding, type EmbeddingProvider } from "@docchat/providers";
import { createVectorizeStore, type VectorStore } from "./vectors";

export interface IngestDeps {
  parse: ParseProviders;
  embedder: EmbeddingProvider;
  vectors: VectorStore;
}

let override: ((env: CloudflareEnv) => IngestDeps) | null = null;

/** Tests only: replaces the real providers. Pass null to restore. */
export function setIngestDepsForTests(factory: ((env: CloudflareEnv) => IngestDeps) | null): void {
  override = factory;
}

export function ingestDeps(env: CloudflareEnv): IngestDeps {
  if (override) return override(env);
  const gatewayId = (env as { AI_GATEWAY_ID?: string }).AI_GATEWAY_ID;
  const p = createWorkersAiProviders({
    AI: env.AI as unknown as AiBinding,
    LLM_MODEL: env.LLM_MODEL,
    LLM_FALLBACK_MODEL: env.LLM_FALLBACK_MODEL,
    EMBED_MODEL: env.EMBED_MODEL,
    RERANK_MODEL: env.RERANK_MODEL,
    AI_GATEWAY_ID: gatewayId,
  });
  return {
    parse: { ocr: p.ocr, converter: p.converter },
    embedder: p.embedder,
    vectors: createVectorizeStore(env.VECTORS),
  };
}
