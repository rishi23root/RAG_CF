import { describe, expect, it } from "vitest";
import { RETRIEVAL_LIMITS } from "./limits";
import { type ExpandableChunk, selectNeighbours } from "./expand";

const chunk = (
  id: string,
  ordinal: number,
  kind: ExpandableChunk["kind"],
  headingPath: string | null,
  tokenCount = 100,
  versionId = "v1",
): ExpandableChunk => ({ id, versionId, ordinal, kind, headingPath, tokenCount });

describe("selectNeighbours", () => {
  it("adds the previous and next table chunks of a table anchor, in that order", () => {
    const t5 = chunk("t5", 5, "table", "Fees");
    const t4 = chunk("t4", 4, "table", "Fees");
    const t6 = chunk("t6", 6, "table", "Fees");
    const out = selectNeighbours([t5], [t6, t4]);

    expect(out).toEqual([
      { anchorId: "t5", chunk: t4 },
      { anchorId: "t5", chunk: t6 },
    ]);
  });

  it("does not add a table under a different heading, even when adjacent", () => {
    const a3 = chunk("a3", 3, "table", "A");
    const b4 = chunk("b4", 4, "table", "B");
    expect(selectNeighbours([a3], [b4])).toEqual([]);
  });

  it("adds a table continuation when both headings are null", () => {
    const t3 = chunk("t3", 3, "table", null);
    const t4 = chunk("t4", 4, "table", null);
    expect(selectNeighbours([t3], [t4])).toEqual([{ anchorId: "t3", chunk: t4 }]);
  });

  it("adds a text neighbour that shares the anchor's heading path", () => {
    const p5 = chunk("p5", 5, "text", "1.2");
    const p4 = chunk("p4", 4, "text", "1.2");
    const p6 = chunk("p6", 6, "text", "1.3");
    const out = selectNeighbours([p5], [p4, p6]);

    expect(out).toEqual([{ anchorId: "p5", chunk: p4 }]);
  });

  it("skips a text neighbour under a different heading", () => {
    const p5 = chunk("p5", 5, "text", "A");
    const p4 = chunk("p4", 4, "text", "B");
    const p6 = chunk("p6", 6, "text", "B");
    expect(selectNeighbours([p5], [p4, p6])).toEqual([]);
  });

  it("skips neighbours from another version", () => {
    const t5 = chunk("t5", 5, "table", "H", 100, "v1");
    const other = chunk("t4", 4, "table", "H", 100, "v2");
    expect(selectNeighbours([t5], [other])).toEqual([]);
  });

  it("never matches on a null heading path", () => {
    const p5 = chunk("p5", 5, "text", null);
    const p4 = chunk("p4", 4, "text", null);
    const p6 = chunk("p6", 6, "text", "H");
    expect(selectNeighbours([p5], [p4, p6])).toEqual([]);

    const anchored = chunk("p7", 7, "text", "H");
    const nullNeighbour = chunk("p6b", 6, "text", null);
    expect(selectNeighbours([anchored], [nullNeighbour])).toEqual([]);
  });

  it("never duplicates a top chunk or a neighbour shared by two anchors", () => {
    // t4 and t5 are both top hits: t5 must not be re-added as t4's neighbour.
    const t4 = chunk("t4", 4, "table", "H");
    const t5 = chunk("t5", 5, "table", "H");
    const t3 = chunk("t3", 3, "table", "H");
    const t6 = chunk("t6", 6, "table", "H");
    const adjacentTop = selectNeighbours([t4, t5], [t3, t5, t6]);
    expect(adjacentTop.map((n) => n.chunk.id)).toEqual(["t3", "t6"]);
    expect(adjacentTop.map((n) => n.anchorId)).toEqual(["t4", "t5"]);

    // t5 is shared by two anchors (t4 next, t6 prev): it is taken once, by the first anchor.
    const shared = selectNeighbours([t4, chunk("t6b", 6, "table", "H")], [t5]);
    expect(shared).toEqual([{ anchorId: "t4", chunk: t5 }]);
  });

  it("respects the token budget and keeps a later small neighbour that fits", () => {
    // Budget 6000 minus 5900 for the anchor leaves 100 tokens.
    const anchor = chunk("t5", 5, "table", "H", 5900);
    const bigPrev = chunk("t4", 4, "table", "H", 150);
    const smallNext = chunk("t6", 6, "table", "H", 50);
    const out = selectNeighbours([anchor], [bigPrev, smallNext]);

    expect(RETRIEVAL_LIMITS.contextTokens).toBe(6000);
    expect(out).toEqual([{ anchorId: "t5", chunk: smallNext }]);
  });

  it("uses an explicit budget when given", () => {
    const anchor = chunk("t5", 5, "table", "H", 10);
    const prev = chunk("t4", 4, "table", "H", 40);
    // Remaining budget is budget minus the anchor's 10 tokens; the neighbour needs 40.
    expect(selectNeighbours([anchor], [prev], 50)).toEqual([{ anchorId: "t5", chunk: prev }]);
    expect(selectNeighbours([anchor], [prev], 49)).toEqual([]);
  });
});
