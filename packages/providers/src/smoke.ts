import type { ChatModel, EmbeddingProvider, Providers, Reranker } from "./types";

export const EMBEDDING_DIMENSIONS = 1024;

const EMBED_SENTENCE = "DocChat smoke test sentence.";
const RERANK_QUERY = "What is the capital of France?";
const RERANK_PASSAGES = ["Paris is the capital of France.", "Bananas are yellow.", "The Nile is a long river."];
const CHAT_PROMPT = "Reply with one short sentence about the sea.";

export interface SmokeResult {
  embeddingLength: number;
  rerank: { index: number; score: number }[];
  completion: string;
  deltas: number;
}

export async function runSmokeCheck(
  providers: Pick<Providers, "embedder" | "reranker" | "chat">,
): Promise<SmokeResult> {
  const embedder: EmbeddingProvider = providers.embedder;
  const reranker: Reranker = providers.reranker;
  const chat: ChatModel = providers.chat;

  const [vector] = await embedder.embed([EMBED_SENTENCE]);
  const embeddingLength = vector?.length ?? 0;
  if (embeddingLength !== EMBEDDING_DIMENSIONS) {
    throw new Error(`embedding length ${embeddingLength}, expected ${EMBEDDING_DIMENSIONS}`);
  }

  const rerank = await reranker.rerank(RERANK_QUERY, RERANK_PASSAGES);
  if (rerank.length !== RERANK_PASSAGES.length || rerank.some((r) => r.score < 0 || r.score > 1)) {
    throw new Error("rerank returned unexpected scores");
  }

  const parts: string[] = [];
  for await (const delta of chat.stream({ messages: [{ role: "user", content: CHAT_PROMPT }], maxTokens: 256 })) {
    parts.push(delta);
  }

  return { embeddingLength, rerank, completion: parts.join(""), deltas: parts.length };
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** True only when both the app URL's host and the request host are local. */
export function isLocalDevRequest(appUrl: string, hostname: string): boolean {
  let appHost: string;
  try {
    appHost = new URL(appUrl).hostname;
  } catch {
    return false;
  }
  return LOCAL_HOSTS.has(appHost) && LOCAL_HOSTS.has(hostname);
}
