import type { ParseProviders } from "@docchat/rag/parse";
import type { EmbeddingProvider } from "@docchat/providers";
import { appDeps } from "./deps";
import { log } from "./log";
import type { VectorStore } from "./vectors";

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
  const d = appDeps(env);
  if (d.local) log("deps.local", { status: "local-fakes" });
  return {
    parse: { ocr: d.providers.ocr, converter: d.providers.converter },
    embedder: d.providers.embedder,
    vectors: d.vectors,
  };
}
