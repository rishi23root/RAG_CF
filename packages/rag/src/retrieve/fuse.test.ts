import { describe, expect, it } from "vitest";
import { RETRIEVAL_LIMITS } from "./limits";
import { type RankedItem, reciprocalRankFusion } from "./fuse";

const item = (id: string, documentId = `doc-${id}`): RankedItem => ({ id, documentId });

describe("reciprocalRankFusion", () => {
  it("scores by reciprocal rank, orders the result, and reports ranks", () => {
    const a = item("a", "d1");
    const b = item("b", "d2");
    const c = item("c", "d3");
    const out = reciprocalRankFusion([[a, b, c], [c, a]], { k: 60 });

    expect(out.map((f) => f.id)).toEqual(["a", "c", "b"]);
    expect(out[0]?.score).toBeCloseTo(1 / 61 + 1 / 62, 12);
    expect(out[1]?.score).toBeCloseTo(1 / 63 + 1 / 61, 12);
    expect(out[2]?.score).toBeCloseTo(1 / 62, 12);

    expect(out[0]?.ranks).toEqual([1, 2]);
    expect(out[1]?.ranks).toEqual([3, 1]);
    expect(out[2]?.ranks).toEqual([2, 0]);
    expect(out[0]?.documentId).toBe("d1");
  });

  it("uses the RETRIEVAL_LIMITS defaults when no options are given", () => {
    const out = reciprocalRankFusion([[item("a")]]);
    expect(out[0]?.score).toBeCloseTo(1 / (RETRIEVAL_LIMITS.rrfK + 1), 12);
  });

  it("caps the output at 24 items from 30 distinct documents", () => {
    const list = Array.from({ length: 30 }, (_, i) => item(`i${i}`, `doc${i}`));
    const out = reciprocalRankFusion([list]);
    expect(out).toHaveLength(RETRIEVAL_LIMITS.fusedKeep);
    expect(out).toHaveLength(24);
    expect(out[0]?.id).toBe("i0");
    expect(out[23]?.id).toBe("i23");
  });

  it("allows at most 6 items per document and lets other documents fill in", () => {
    const x = Array.from({ length: 10 }, (_, i) => item(`x${i + 1}`, "X"));
    const others = [item("y1", "Y"), item("y2", "Y"), item("y3", "Y")];
    const out = reciprocalRankFusion([[...x, ...others]]);

    const fromX = out.filter((f) => f.documentId === "X");
    expect(fromX).toHaveLength(RETRIEVAL_LIMITS.perDocumentCap);
    expect(fromX).toHaveLength(6);
    expect(out.map((f) => f.id)).toEqual(["x1", "x2", "x3", "x4", "x5", "x6", "y1", "y2", "y3"]);
  });

  it("honours custom k, keep and perDocumentCap", () => {
    const list = [item("a1", "A"), item("a2", "A"), item("b1", "B")];
    const out = reciprocalRankFusion([list], { k: 10, keep: 2, perDocumentCap: 1 });

    expect(out.map((f) => f.id)).toEqual(["a1", "b1"]);
    expect(out[0]?.score).toBeCloseTo(1 / 11, 12);
  });

  it("counts a duplicate id inside one list only at its first position", () => {
    const out = reciprocalRankFusion([[item("a"), item("b"), item("a")]], { k: 60 });

    const a = out.find((f) => f.id === "a");
    const b = out.find((f) => f.id === "b");
    expect(a?.score).toBeCloseTo(1 / 61, 12);
    expect(a?.ranks).toEqual([1]);
    expect(b?.score).toBeCloseTo(1 / 62, 12);
    expect(out.map((f) => f.id)).toEqual(["a", "b"]);
  });

  it("breaks score ties by best rank, then by id, deterministically", () => {
    // k = 0 so scores are 1/rank. "b" (rank 2 in list one) and "a" (rank 4 in
    // both lists) both score exactly 0.5. "b" has the better best rank, so it
    // comes first even though "a" sorts earlier by id. The repeated "g" counts
    // once; its duplicates still occupy list positions, so "a" stays at rank 4.
    const listOne = [item("f", "F1"), item("b", "B"), item("f2", "F2"), item("a", "A")];
    const listTwo = [item("g", "G"), item("g", "G"), item("g", "G"), item("a", "A")];
    const out = reciprocalRankFusion([listOne, listTwo], { k: 0 });
    const order = out.map((f) => f.id);
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("a"));

    // Pure id tie-break: equal scores and equal best rank sort by id, not by insertion.
    const tie = reciprocalRankFusion([[item("b", "B")], [item("a", "A")]], { k: 60 });
    expect(tie.map((f) => f.id)).toEqual(["a", "b"]);
  });

  it("returns an empty array for no input", () => {
    expect(reciprocalRankFusion([])).toEqual([]);
    expect(reciprocalRankFusion([[]])).toEqual([]);
  });
});
