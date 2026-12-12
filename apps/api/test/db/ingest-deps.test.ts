import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { appDeps, LOCAL_FAKES_VAR, useLocalFakes } from "../../src/lib/deps";
import { LocalHashEmbedder, createLocalVectorStore, queryLocalVectors } from "../../src/lib/local-fakes";
import { newId } from "../../src/lib/ids";
import type { ChunkVector } from "../../src/lib/vectors";

const DEPLOYED = "https://docchat.example.com";
const LOCAL = "http://localhost:8787";

// The local store writes to the shared test bucket, so every test uses fresh namespaces and version ids.
function vector(id: string, values: number[], versionId: string): ChunkVector {
  return { id, values, metadata: { version_id: versionId, document_id: "doc-1", kind: "text", page_start: 1 } };
}

function unit(index: number): number[] {
  const values = new Array<number>(1024).fill(0);
  values[index] = 1;
  return values;
}

describe("useLocalFakes", () => {
  it("is true only for the exact value 1 with a local APP_URL", () => {
    expect(useLocalFakes({ [LOCAL_FAKES_VAR]: "1", APP_URL: LOCAL })).toBe(true);
    expect(useLocalFakes({ [LOCAL_FAKES_VAR]: "1", APP_URL: "http://127.0.0.1:8787" })).toBe(true);
    expect(useLocalFakes({ [LOCAL_FAKES_VAR]: "1", APP_URL: "http://[::1]:8787" })).toBe(true);
  });

  it("is false for a deployed APP_URL even when the switch is 1", () => {
    expect(useLocalFakes({ [LOCAL_FAKES_VAR]: "1", APP_URL: DEPLOYED })).toBe(false);
  });

  it("is false for any other value of the switch", () => {
    for (const value of [undefined, "", "true", "0", " 1"]) {
      expect(useLocalFakes({ [LOCAL_FAKES_VAR]: value, APP_URL: LOCAL })).toBe(false);
    }
  });

  it("is false for a missing or invalid APP_URL", () => {
    expect(useLocalFakes({ [LOCAL_FAKES_VAR]: "1" })).toBe(false);
    expect(useLocalFakes({ [LOCAL_FAKES_VAR]: "1", APP_URL: "not a url" })).toBe(false);
  });
});

describe("appDeps", () => {
  it("the committed config does not set the local switch, so the real providers are used", () => {
    // The test env is built from the root wrangler.jsonc. Local fakes must never be switched on there.
    const committed: Record<string, unknown> = { ...env };
    expect(committed[LOCAL_FAKES_VAR]).toBeUndefined();
    expect(appDeps(env).local).toBe(false);
  });

  it("uses the real providers when the env is deployed-like, even with the switch set", () => {
    const deployed = { ...env, APP_URL: DEPLOYED, [LOCAL_FAKES_VAR]: "1" } as unknown as typeof env;
    const deps = appDeps(deployed);
    expect(deps.local).toBe(false);
    expect(deps.providers.embedder.model).toBe(env.EMBED_MODEL);
  });

  it("uses local fakes only with the switch and a local APP_URL", () => {
    const local = { ...env, APP_URL: LOCAL, [LOCAL_FAKES_VAR]: "1" } as unknown as typeof env;
    const deps = appDeps(local);
    expect(deps.local).toBe(true);
    expect(deps.providers.embedder.model).toBe("local-hash");
    expect(deps.providers.reranker.model).toBe("local-overlap");
  });

  it("the local converter refuses PDF and office conversion", async () => {
    const local = { ...env, APP_URL: LOCAL, [LOCAL_FAKES_VAR]: "1" } as unknown as typeof env;
    const converter = appDeps(local).providers.converter;
    await expect(converter.toMarkdown(new Uint8Array(), "application/pdf")).rejects.toThrow(
      "converter unavailable in local mode",
    );
  });
});

describe("LocalHashEmbedder", () => {
  it("returns unit-length 1024-d vectors, deterministically", async () => {
    const embedder = new LocalHashEmbedder();
    const [a, b] = await embedder.embed(["Harbor lanterns at night.", "Harbor lanterns at night."]);
    expect(a).toHaveLength(1024);
    expect(Math.hypot(...(a ?? []))).toBeCloseTo(1, 10);
    expect(a).toEqual(b);
  });

  it("scores texts that share words closer", async () => {
    const [query, related, unrelated] = await new LocalHashEmbedder().embed([
      "harbor lanterns",
      "lanterns at the harbor",
      "tide tables",
    ]);
    const dot = (x: number[] = [], y: number[] = []) => x.reduce((sum, v, i) => sum + v * (y[i] ?? 0), 0);
    expect(dot(query, related)).toBeGreaterThan(dot(query, unrelated));
  });
});

describe("createLocalVectorStore", () => {
  it("persists across store instances, counts per version, and never returns text", async () => {
    const nsA = `ns-${newId()}`;
    const nsB = `ns-${newId()}`;
    const v1 = `v1-${newId()}`;
    const v2 = `v2-${newId()}`;
    const ids = [`${v1}-0`, `${v1}-1`, `${v2}-0`];
    const store = createLocalVectorStore(env.FILES);
    await store.upsert(nsA, [
      vector(ids[0]!, unit(0), v1),
      vector(ids[1]!, unit(1), v1),
      vector(ids[2]!, unit(2), v2),
    ]);
    const otherId = `${newId()}-0`;
    await store.upsert(nsB, [vector(otherId, unit(3), v1)]);

    // A new instance over the same bucket sees the vectors, like a later request or Workflow run would.
    const later = createLocalVectorStore(env.FILES);
    expect((await later.getByIds([...ids, "missing-id"])).sort()).toEqual([...ids].sort());
    expect(await later.countVersion(nsA, v1, unit(0))).toBe(2);
    expect(await later.countVersion(nsA, v2, unit(0))).toBe(1);
    expect(await later.countVersion(nsB, v1, unit(0))).toBe(1);

    const stored = await env.FILES.get(`local-vectors/${ids[0]}`);
    const json = (await stored?.json()) as Record<string, unknown>;
    expect(Object.keys(json).sort()).toEqual(["metadata", "namespace", "values"]);
    expect(Object.keys(json.metadata as object).sort()).toEqual(["document_id", "kind", "page_start", "version_id"]);
    expect(JSON.stringify(json)).not.toContain('"text":');

    const hits = await queryLocalVectors(env.FILES, nsA, unit(1), 5);
    expect(hits[0]?.id).toBe(ids[1]);
    expect(hits).toHaveLength(3);
    expect(hits[0]?.score).toBeCloseTo(1, 10);
    expect(hits.some((h) => h.id === otherId)).toBe(false);

    await later.deleteByIds(ids);
    expect(await later.getByIds(ids)).toEqual([]);
    expect(await later.countVersion(nsA, v1, unit(0))).toBe(0);
    expect(await store.getByIds([otherId])).toEqual([otherId]);
  });
});
