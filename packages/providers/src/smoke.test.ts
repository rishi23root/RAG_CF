import { describe, expect, it } from "vitest";
import { FakeChatModel, FakeEmbeddingProvider, FakeReranker } from "./fakes";
import { isLocalDevRequest, runSmokeCheck } from "./smoke";

describe("runSmokeCheck", () => {
  it("returns the embedding length, rerank scores and streamed completion", async () => {
    const result = await runSmokeCheck({
      embedder: new FakeEmbeddingProvider(),
      reranker: new FakeReranker(),
      chat: new FakeChatModel("The sea is wide."),
    });
    expect(result.embeddingLength).toBe(1024);
    expect(result.rerank).toHaveLength(3);
    expect(result.completion).toBe("The sea is wide.");
    expect(result.deltas).toBeGreaterThan(1);
  });

  it("rejects a 1023-length embedding", async () => {
    const short = { model: "short", embed: async () => [new Array<number>(1023).fill(0)] };
    await expect(
      runSmokeCheck({ embedder: short, reranker: new FakeReranker(), chat: new FakeChatModel() }),
    ).rejects.toThrow(/length 1023, expected 1024/);
  });
});

describe("isLocalDevRequest", () => {
  it("is true only when both the app URL and the request host are local", () => {
    expect(isLocalDevRequest("http://localhost:8787", "localhost")).toBe(true);
    expect(isLocalDevRequest("http://127.0.0.1:8787", "127.0.0.1")).toBe(true);
    expect(isLocalDevRequest("http://[::1]:8787", "[::1]")).toBe(true);
  });

  it("is false for a public APP_URL or a public hostname", () => {
    expect(isLocalDevRequest("https://docchat.example.com", "localhost")).toBe(false);
    expect(isLocalDevRequest("http://localhost:8787", "docchat.example.com")).toBe(false);
  });

  it("is false for a malformed APP_URL", () => {
    expect(isLocalDevRequest("not a url", "localhost")).toBe(false);
  });
});
