import { createWorkersAiProviders, isLocalDevRequest, type AiBinding, type Providers } from "@docchat/providers";
import { FakeOcrProvider, FakeReranker } from "@docchat/providers/fakes";
import { createLocalVectorStore, LocalHashEmbedder, LocalSourceChatModel } from "./local-fakes";
import { createVectorizeStore, type VectorStore } from "./vectors";

/** Explicit local switch. Only the exact value "1" counts, and only with a local APP_URL (see useLocalFakes). */
export const LOCAL_FAKES_VAR = "DOCCHAT_LOCAL_FAKES";

export interface AppDeps {
  providers: Providers;
  vectors: VectorStore;
  /** True when local fakes are in use. Always false in a deployed environment. */
  local: boolean;
}

/** True only when the switch is exactly "1" AND APP_URL points at localhost, 127.0.0.1 or [::1]. */
export function useLocalFakes(env: { APP_URL?: string; [LOCAL_FAKES_VAR]?: string }): boolean {
  if (env[LOCAL_FAKES_VAR] !== "1") return false;
  const appUrl = env.APP_URL;
  if (typeof appUrl !== "string") return false;
  let hostname: string;
  try {
    hostname = new URL(appUrl).hostname;
  } catch {
    return false;
  }
  return isLocalDevRequest(appUrl, hostname);
}

// Local converter: PDF/DOCX conversion needs Workers AI toMarkdown, which local mode does not have.
const UNAVAILABLE_CONVERTER = {
  toMarkdown(): Promise<string> {
    return Promise.reject(new Error("converter unavailable in local mode"));
  },
};

export function appDeps(env: CloudflareEnv): AppDeps {
  if (useLocalFakes(env)) {
    const providers: Providers = {
      embedder: new LocalHashEmbedder(),
      reranker: new FakeReranker(),
      chat: new LocalSourceChatModel(),
      fallbackChat: new LocalSourceChatModel(),
      ocr: new FakeOcrProvider(""),
      converter: UNAVAILABLE_CONVERTER,
    };
    return { providers, vectors: createLocalVectorStore(env.FILES), local: true };
  }
  const gatewayId = (env as { AI_GATEWAY_ID?: string }).AI_GATEWAY_ID;
  const providers = createWorkersAiProviders({
    AI: env.AI as unknown as AiBinding,
    LLM_MODEL: env.LLM_MODEL,
    LLM_FALLBACK_MODEL: env.LLM_FALLBACK_MODEL,
    EMBED_MODEL: env.EMBED_MODEL,
    RERANK_MODEL: env.RERANK_MODEL,
    AI_GATEWAY_ID: gatewayId,
  });
  return { providers, vectors: createVectorizeStore(env.VECTORS), local: false };
}
