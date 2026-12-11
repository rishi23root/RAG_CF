import { describe, expect, it } from "vitest";
import {
  TARGETS,
  containsTerm,
  outcomeOf,
  scoreItem,
  summarise,
  type ItemResult,
  type Passage,
  type ScoredItem,
} from "./metrics";
import type { GoldenItem } from "./schema";

function golden(overrides: Partial<GoldenItem> = {}): GoldenItem {
  return {
    id: "t-1",
    category: "text",
    question: "What is the pick accuracy?",
    gold: [{ doc: "report", page: 2, contains: "Pick accuracy improved to 99.2 percent" }],
    expect: ["99.2"],
    reject: [],
    ...overrides,
  };
}

function passage(overrides: Partial<Passage> = {}): Passage {
  return {
    doc: "report",
    versionNo: 1,
    pageStart: 2,
    pageEnd: 2,
    text: "Pick accuracy improved to 99.2 percent.",
    ...overrides,
  };
}

function result(overrides: Partial<ItemResult> = {}): ItemResult {
  return {
    item: golden(),
    status: "answered",
    unverified: false,
    answer: "Pick accuracy was 99.2 percent.",
    passages: [passage()],
    lowConfidence: false,
    ...overrides,
  };
}

describe("containsTerm", () => {
  it("ignores case and collapses runs of whitespace", () => {
    expect(containsTerm("The  Quick\n brown fox", "quick brown")).toBe(true);
    expect(containsTerm("pick ACCURACY", "Pick   accuracy")).toBe(true);
  });

  it("does not match inside a longer word when the needle edge is a letter", () => {
    expect(containsTerm("unlimited access", "limit")).toBe(false);
    expect(containsTerm("the limit.", "limit")).toBe(true);
  });

  it("does not match a digit that is glued to another digit", () => {
    expect(containsTerm("pick accuracy 99.2", "9")).toBe(false);
    expect(containsTerm("total 1,009", "9")).toBe(false);
    expect(containsTerm("total 19", "9")).toBe(false);
  });

  it("matches a digit at the end of a sentence", () => {
    expect(containsTerm("there are 9.", "9")).toBe(true);
    expect(containsTerm("there are 9 offices", "9")).toBe(true);
  });

  it("does not match a digit inside a decimal or a thousands group", () => {
    expect(containsTerm("version 1.9 shipped", "9")).toBe(false);
    expect(containsTerm("version 1,9 shipped", "9")).toBe(false);
    expect(containsTerm("total 1,402", "402")).toBe(false);
  });

  it("matches currency and decimal values whole", () => {
    expect(containsTerm("costs $21.75 each", "$21.75")).toBe(true);
    expect(containsTerm("costs $21.75 each", "1.75")).toBe(false);
    expect(containsTerm("total 2150.00", "150.00")).toBe(false);
    expect(containsTerm("total 1,402.", "1,402")).toBe(true);
  });
});

describe("passageHit (through scoreItem)", () => {
  it("is null for an unanswerable item", () => {
    const scored = scoreItem(
      result({ item: golden({ category: "unanswerable", gold: [], expect: [] }), passages: [] }),
    );
    expect(scored.passageHit).toBeNull();
    expect(scored.correct).toBeNull();
  });

  it("is true when a passage on the gold page holds the gold text", () => {
    expect(scoreItem(result()).passageHit).toBe(true);
  });

  it("is false when the matching text is only on another page", () => {
    const scored = scoreItem(result({ passages: [passage({ pageStart: 3, pageEnd: 3 })] }));
    expect(scored.passageHit).toBe(false);
  });

  it("accepts a page range that covers the gold page", () => {
    const scored = scoreItem(result({ passages: [passage({ pageStart: 1, pageEnd: 3 })] }));
    expect(scored.passageHit).toBe(true);
  });

  it("skips the page check when the passage has no page", () => {
    const scored = scoreItem(result({ passages: [passage({ pageStart: null, pageEnd: null })] }));
    expect(scored.passageHit).toBe(true);
  });

  it("ignores case and spacing in the passage text", () => {
    const scored = scoreItem(result({ passages: [passage({ text: "PICK  accuracy\nimproved to 99.2 percent" })] }));
    expect(scored.passageHit).toBe(true);
  });

  it("needs the same document", () => {
    const scored = scoreItem(result({ passages: [passage({ doc: "research" })] }));
    expect(scored.passageHit).toBe(false);
  });

  it("needs every gold entry to be matched", () => {
    const item = golden({
      category: "multi",
      gold: [
        { doc: "report", page: 2, contains: "Pick accuracy improved to 99.2 percent" },
        { doc: "report", page: 2, contains: "Field teams completed forty-two scheduled inspections" },
      ],
      expect: ["99.2"],
    });
    expect(scoreItem(result({ item })).passageHit).toBe(false);
    const both = [
      passage(),
      passage({ text: "Field teams completed forty-two scheduled inspections." }),
    ];
    expect(scoreItem(result({ item, passages: both })).passageHit).toBe(true);
  });
});

describe("correct (through scoreItem)", () => {
  it("is true for an answered item with every expect, no reject and a passage hit", () => {
    expect(scoreItem(result()).correct).toBe(true);
  });

  it("is true for a partial answer that carries the expected values", () => {
    expect(scoreItem(result({ status: "partial" })).correct).toBe(true);
  });

  it("is false when one expected value is missing", () => {
    const item = golden({ expect: ["99.2", "forty-two"] });
    expect(scoreItem(result({ item })).correct).toBe(false);
  });

  it("is false when a rejected value appears in the answer", () => {
    const item = golden({ reject: ["99.2"] });
    expect(scoreItem(result({ item })).correct).toBe(false);
  });

  it("is false when the item is refused, errored or has no passage hit", () => {
    expect(scoreItem(result({ status: "refused", answer: "" })).correct).toBe(false);
    expect(scoreItem(result({ status: "error", answer: "" })).correct).toBe(false);
    expect(scoreItem(result({ passages: [] })).correct).toBe(false);
  });

  it("for a version item, needs the gold passages to be version 2", () => {
    const item = golden({
      category: "version",
      gold: [{ doc: "handbook", contains: "receives 25 days of annual leave" }],
      expect: ["25 days"],
      reject: ["20 days"],
    });
    const v1 = passage({
      doc: "handbook",
      versionNo: 1,
      pageStart: null,
      pageEnd: null,
      text: "Each full-time employee receives 25 days of annual leave.",
    });
    const v2 = { ...v1, versionNo: 2 };
    expect(scoreItem(result({ item, answer: "25 days", passages: [v1] })).correct).toBe(false);
    expect(scoreItem(result({ item, answer: "25 days", passages: [v2] })).correct).toBe(true);
  });
});

describe("summarise", () => {
  // Eight items: six answerable (A, B, C, F, G, H), two unanswerable (D, E).
  const scored: ScoredItem[] = [
    // A: answerable, answered, hit and correct.
    scoreItem(result({ item: golden({ id: "A" }) })),
    // B: answerable, answered, hit but the expected value is missing.
    scoreItem(result({ item: golden({ id: "B", expect: ["forty-two"] }), lowConfidence: true })),
    // C: answerable, refused, no passages.
    scoreItem(result({ item: golden({ id: "C" }), status: "refused", answer: "", passages: [] })),
    // D: unanswerable, refused, unverified.
    scoreItem(
      result({
        item: golden({ id: "D", category: "unanswerable", gold: [], expect: [] }),
        status: "refused",
        unverified: true,
        answer: "",
        passages: [],
      }),
    ),
    // E: unanswerable, answered with a made-up answer, not flagged low confidence.
    scoreItem(
      result({
        item: golden({ id: "E", category: "unanswerable", gold: [], expect: [] }),
        answer: "The Pacific manager code is NM-220.",
        passages: [],
      }),
    ),
    // F: version item, partial, correct against version 2 text.
    scoreItem(
      result({
        item: golden({
          id: "F",
          category: "version",
          gold: [{ doc: "handbook", contains: "receives 25 days of annual leave" }],
          expect: ["25 days"],
          reject: ["20 days"],
        }),
        status: "partial",
        answer: "25 days",
        passages: [
          passage({
            doc: "handbook",
            versionNo: 2,
            pageStart: null,
            pageEnd: null,
            text: "Each full-time employee receives 25 days of annual leave.",
          }),
        ],
      }),
    ),
    // G: answerable, the pipeline errored.
    scoreItem(result({ item: golden({ id: "G" }), status: "error", answer: "", passages: [] })),
    // H: answerable, refused although the passage was found.
    scoreItem(result({ item: golden({ id: "H" }), status: "refused", answer: "" })),
  ];

  it("computes each ratio from its definition", () => {
    const s = summarise(scored, 0);
    expect(s.hitRate).toBeCloseTo(4 / 6);
    expect(s.accuracy).toBeCloseTo(2 / 6);
    expect(s.faithfulness).toBeCloseTo(3 / 5);
    expect(s.unanswerableRefused).toBeCloseTo(1 / 2);
    expect(s.wronglyRefused).toBeCloseTo(2 / 6);
    expect(s.versionCorrect).toBe(1);
    expect(s.refusalPrecision).toBeCloseTo(1 / 3);
    expect(s.bannerAgreement).toBeCloseTo(3 / 4);
    expect(s.errors).toBe(1);
    expect(s.leaked).toBe(0);
  });

  it("passes the leaked count through, including null", () => {
    expect(summarise(scored, 2).leaked).toBe(2);
    expect(summarise(scored, null).leaked).toBeNull();
  });

  it("returns null for every ratio with a zero denominator", () => {
    const s = summarise([], null);
    expect(s.hitRate).toBeNull();
    expect(s.accuracy).toBeNull();
    expect(s.faithfulness).toBeNull();
    expect(s.unanswerableRefused).toBeNull();
    expect(s.wronglyRefused).toBeNull();
    expect(s.versionCorrect).toBeNull();
    expect(s.refusalPrecision).toBeNull();
    expect(s.bannerAgreement).toBeNull();
    expect(s.errors).toBe(0);
  });
});

describe("TARGETS and outcomeOf", () => {
  it("lists the eight targets with plain English labels", () => {
    expect(TARGETS.map((t) => t.key)).toEqual([
      "hitRate",
      "accuracy",
      "faithfulness",
      "unanswerableRefused",
      "wronglyRefused",
      "versionCorrect",
      "refusalPrecision",
      "leaked",
    ]);
    expect(TARGETS.find((t) => t.key === "hitRate")).toMatchObject({
      label: "Retrieval hit rate@8 (lower bound)",
      op: ">=",
      target: 0.9,
    });
    expect(TARGETS.find((t) => t.key === "wronglyRefused")).toMatchObject({ op: "<=", target: 0.1 });
    expect(TARGETS.find((t) => t.key === "leaked")).toMatchObject({ op: "<=", target: 0 });
  });

  it("returns n/a for a null value", () => {
    expect(outcomeOf("accuracy", null)).toBe("n/a");
    expect(outcomeOf("leaked", null)).toBe("n/a");
  });

  it("reports a hit rate below target as not proven, since it is only a lower bound", () => {
    expect(outcomeOf("hitRate", 0.85)).toBe("not proven");
    expect(outcomeOf("hitRate", 0.9)).toBe("met");
    expect(outcomeOf("hitRate", 0.95)).toBe("met");
  });

  it("applies >= and <= targets exactly at the boundary", () => {
    expect(outcomeOf("accuracy", 0.85)).toBe("met");
    expect(outcomeOf("accuracy", 0.84)).toBe("not met");
    expect(outcomeOf("faithfulness", 0.94)).toBe("not met");
    expect(outcomeOf("unanswerableRefused", 0.9)).toBe("met");
    expect(outcomeOf("wronglyRefused", 0.1)).toBe("met");
    expect(outcomeOf("wronglyRefused", 0.11)).toBe("not met");
    expect(outcomeOf("refusalPrecision", 0.9)).toBe("met");
  });

  it("requires every version answer to be correct and no leaks", () => {
    expect(outcomeOf("versionCorrect", 0.75)).toBe("not met");
    expect(outcomeOf("versionCorrect", 1)).toBe("met");
    expect(outcomeOf("leaked", 0)).toBe("met");
    expect(outcomeOf("leaked", 1)).toBe("not met");
  });
});
