import { describe, expect, it } from "vitest";
import { GATE_LIMITS, decideEvidence, parseGateThresholds, selectEvidence, type GateThresholds } from "./gate";

const thresholds: GateThresholds = { refuse: 0.5, answer: 0.8, rerankMin: 0.2 };

describe("GATE_LIMITS", () => {
  it("keeps at most 8 reranked sources", () => {
    expect(GATE_LIMITS.rerankKeep).toBe(8);
  });
});

describe("parseGateThresholds", () => {
  it("parses the three variables as numbers", () => {
    expect(parseGateThresholds({ T_REFUSE: "0.4", T_ANSWER: "0.75", RERANK_MIN: "0.1" })).toEqual({
      refuse: 0.4,
      answer: 0.75,
      rerankMin: 0.1,
    });
  });

  it("accepts the ends of the 0..1 range", () => {
    expect(parseGateThresholds({ T_REFUSE: "0", T_ANSWER: "1", RERANK_MIN: "1" })).toEqual({
      refuse: 0,
      answer: 1,
      rerankMin: 1,
    });
  });

  it.each(["T_REFUSE", "T_ANSWER", "RERANK_MIN"] as const)("names %s when it is missing", (name) => {
    const env = { T_REFUSE: "0.5", T_ANSWER: "0.8", RERANK_MIN: "0.2", [name]: undefined };
    expect(() => parseGateThresholds(env)).toThrow(name);
  });

  it.each(["T_REFUSE", "T_ANSWER", "RERANK_MIN"] as const)("names %s when it is blank", (name) => {
    const env = { T_REFUSE: "0.5", T_ANSWER: "0.8", RERANK_MIN: "0.2", [name]: "   " };
    expect(() => parseGateThresholds(env)).toThrow(name);
  });

  it.each(["abc", "NaN", "Infinity", "-Infinity"])("rejects the non-finite value %s", (value) => {
    expect(() => parseGateThresholds({ T_REFUSE: value, T_ANSWER: "0.8", RERANK_MIN: "0.2" })).toThrow("T_REFUSE");
  });

  it.each(["-0.1", "1.01", "2"])("rejects %s, outside 0..1", (value) => {
    expect(() => parseGateThresholds({ T_REFUSE: "0.5", T_ANSWER: value, RERANK_MIN: "0.2" })).toThrow("T_ANSWER");
  });
});

describe("decideEvidence", () => {
  it("refuses when there are no scores, even with a rare-term hit", () => {
    expect(decideEvidence({ scores: [], rareTermHit: true }, thresholds)).toBe("refuse");
    expect(decideEvidence({ scores: [], rareTermHit: false }, thresholds)).toBe("refuse");
  });

  it("refuses when the top score is below refuse and there is no rare-term hit", () => {
    expect(decideEvidence({ scores: [0.49], rareTermHit: false }, thresholds)).toBe("refuse");
    expect(decideEvidence({ scores: [0.3, 0.3], rareTermHit: false }, thresholds)).toBe("refuse");
  });

  it("is low when the top score is below refuse but a rare term hits", () => {
    expect(decideEvidence({ scores: [0.49], rareTermHit: true }, thresholds)).toBe("low");
    expect(decideEvidence({ scores: [0.3, 0.3], rareTermHit: true }, thresholds)).toBe("low");
  });

  it("answers when the top score is exactly the answer threshold", () => {
    expect(decideEvidence({ scores: [0.8], rareTermHit: false }, thresholds)).toBe("answer");
  });

  it("answers at or above the answer threshold regardless of support", () => {
    expect(decideEvidence({ scores: [0.9], rareTermHit: false }, thresholds)).toBe("answer");
    expect(decideEvidence({ scores: [0.9, 0.1], rareTermHit: false }, thresholds)).toBe("answer");
  });

  it("answers when the top score is exactly the refuse threshold and a second source is at least refuse", () => {
    expect(decideEvidence({ scores: [0.5, 0.5], rareTermHit: false }, thresholds)).toBe("answer");
    expect(decideEvidence({ scores: [0.6, 0.55], rareTermHit: false }, thresholds)).toBe("answer");
  });

  it("is low when the top score is between refuse and answer with only one source at refuse", () => {
    expect(decideEvidence({ scores: [0.5], rareTermHit: false }, thresholds)).toBe("low");
    expect(decideEvidence({ scores: [0.79, 0.1], rareTermHit: false }, thresholds)).toBe("low");
  });

  it("does not depend on the order of the scores", () => {
    expect(decideEvidence({ scores: [0.1, 0.6, 0.55], rareTermHit: false }, thresholds)).toBe("answer");
  });

  it("changes with the parsed thresholds for the same scores", () => {
    const scores = [0.4];
    const strict = parseGateThresholds({ T_REFUSE: "0.5", T_ANSWER: "0.8", RERANK_MIN: "0.2" });
    const loose = parseGateThresholds({ T_REFUSE: "0.3", T_ANSWER: "0.8", RERANK_MIN: "0.2" });
    expect(decideEvidence({ scores, rareTermHit: false }, strict)).toBe("refuse");
    expect(decideEvidence({ scores, rareTermHit: false }, loose)).toBe("low");

    const answerScores = [0.7];
    const high = parseGateThresholds({ T_REFUSE: "0.5", T_ANSWER: "0.8", RERANK_MIN: "0.2" });
    const low = parseGateThresholds({ T_REFUSE: "0.5", T_ANSWER: "0.6", RERANK_MIN: "0.2" });
    expect(decideEvidence({ scores: answerScores, rareTermHit: false }, high)).toBe("low");
    expect(decideEvidence({ scores: answerScores, rareTermHit: false }, low)).toBe("answer");
  });
});

describe("selectEvidence", () => {
  it("keeps scores exactly at rerankMin and drops those below it", () => {
    const scored = [
      { id: "a", rerankScore: 0.19 },
      { id: "b", rerankScore: 0.2 },
      { id: "c", rerankScore: 0.5 },
    ];
    expect(selectEvidence(scored, 0.2).map((s) => s.id)).toEqual(["c", "b"]);
  });

  it("returns an empty list when nothing reaches rerankMin", () => {
    expect(selectEvidence([{ rerankScore: 0.1 }], 0.2)).toEqual([]);
    expect(selectEvidence([], 0.2)).toEqual([]);
  });

  it("sorts best first and keeps the input order for equal scores", () => {
    const scored = [
      { id: "a", rerankScore: 0.5 },
      { id: "b", rerankScore: 0.9 },
      { id: "c", rerankScore: 0.5 },
      { id: "d", rerankScore: 0.7 },
    ];
    expect(selectEvidence(scored, 0.2).map((s) => s.id)).toEqual(["b", "d", "a", "c"]);
  });

  it("keeps at most rerankKeep sources", () => {
    const scored = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, rerankScore: 0.9 - i * 0.01 }));
    const kept = selectEvidence(scored, 0.2);
    expect(kept).toHaveLength(GATE_LIMITS.rerankKeep);
    expect(kept.map((s) => s.id)).toEqual(scored.slice(0, 8).map((s) => s.id));
  });

  it("does not mutate its input", () => {
    const scored = [
      { id: "a", rerankScore: 0.2 },
      { id: "b", rerankScore: 0.9 },
    ];
    const before = scored.map((s) => ({ ...s }));
    selectEvidence(scored, 0.2);
    expect(scored).toEqual(before);
  });
});
