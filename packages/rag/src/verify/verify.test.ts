import { describe, expect, it } from "vitest";
import { renumberCitations, supportsFact, verifyAnswer, type VerifySource } from "./verify";

const src = (n: number, text: string): VerifySource => ({ n, text });

function problemsOf(answer: string, sources: VerifySource[], text: string) {
  const check = verifyAnswer(answer, sources).sentences.find((s) => s.text.includes(text));
  if (!check) throw new Error(`no sentence containing ${text}`);
  return check.problems;
}

describe("verifyAnswer: numbers", () => {
  it("matches a thousands separator against the plain number", () => {
    expect(problemsOf("Revenue was 1,200 units [1].", [src(1, "Revenue was 1200 units.")], "Revenue")).toEqual([]);
  });

  it("matches a NBSP thousands separator", () => {
    const answer = "Revenue was 1\u00A0200 units [1].";
    expect(problemsOf(answer, [src(1, "Revenue was 1,200 units.")], "Revenue")).toEqual([]);
  });

  it("ignores currency symbols and words", () => {
    expect(problemsOf("Revenue was $1,200 [1].", [src(1, "Revenue was USD 1,200.")], "Revenue")).toEqual([]);
  });

  it("matches a percent against 'percent' in the source", () => {
    expect(problemsOf("Growth was 12% [1].", [src(1, "Growth was 12 percent.")], "Growth")).toEqual([]);
  });

  it("does not match a percent against a plain day count", () => {
    expect(problemsOf("Growth was 12% [1].", [src(1, "Growth took 12 days.")], "Growth")).toEqual(["number"]);
  });

  it("normalises a Unicode minus sign", () => {
    expect(problemsOf("It fell to −5 [1].", [src(1, "It fell to -5.")], "fell")).toEqual([]);
  });

  it("matches a date written with the same parts", () => {
    expect(problemsOf("Released 2026-03-01 [1].", [src(1, "Released on 2026-03-01.")], "Released")).toEqual([]);
  });

  it("rejects a date that differs by one day", () => {
    expect(problemsOf("Released 2026-03-02 [1].", [src(1, "Released on 2026-03-01.")], "Released")).toEqual([
      "number",
    ]);
  });

  it("flags an invented number", () => {
    expect(problemsOf("Revenue grew 45 [1].", [src(1, "Revenue grew 12.")], "Revenue")).toEqual(["number"]);
  });

  it("checks a number only against the cited sources", () => {
    const sources = [src(1, "Revenue grew 12."), src(2, "Revenue grew 45 in costs.")];
    expect(problemsOf("Revenue grew 45 [1].", sources, "Revenue")).toEqual(["number"]);
    expect(problemsOf("Revenue grew 45 [2].", sources, "Revenue")).toEqual([]);
  });
});

describe("verifyAnswer: quotes", () => {
  it("passes a double-quoted span that the cited source contains", () => {
    const answer = 'The term "net revenue" applies [1].';
    expect(problemsOf(answer, [src(1, "The term applies to net revenue.")], "term")).toEqual([]);
  });

  it("flags a double-quoted span the cited source does not contain", () => {
    const answer = 'The term "gross margin" applies [1].';
    expect(problemsOf(answer, [src(1, "The term applies to net revenue only.")], "term")).toEqual(["quote"]);
  });

  it("treats curly quotes and straight quotes as the same", () => {
    const answer = "The term “net revenue” applies [1].";
    expect(problemsOf(answer, [src(1, 'The term applies to "Net Revenue".')], "term")).toEqual([]);
  });

  it("treats a curly apostrophe as a straight one", () => {
    const answer = 'The "company’s plan" holds [1].';
    expect(problemsOf(answer, [src(1, "The company's plan is set.")], "plan")).toEqual([]);
  });
});

describe("verifyAnswer: citations", () => {
  it("flags a marker that is not a provided source id as bad_citation", () => {
    const problems = problemsOf("Revenue grew [9].", [src(1, "Revenue grew.")], "Revenue");
    expect(problems).toContain("bad_citation");
    expect(problems).toContain("uncited");
  });

  it("flags an uncited factual sentence as uncited", () => {
    expect(problemsOf("Revenue grew.", [src(1, "Revenue grew.")], "Revenue")).toEqual(["uncited"]);
  });

  it("collects the distinct cited ids in order of first appearance", () => {
    const result = verifyAnswer("Revenue grew [3][1][3].", [src(1, "Revenue grew."), src(3, "x y")]);
    expect(result.sentences[0]?.cited).toEqual([3, 1]);
  });
});

describe("verifyAnswer: non-factual sentences", () => {
  it("does not flag a markdown heading", () => {
    const result = verifyAnswer("# Overview\n\nRevenue grew 12% [1].", [src(1, "Revenue grew 12%.")]);
    const heading = result.sentences.find((s) => s.text === "Overview");
    expect(heading?.factual).toBe(false);
    expect(heading?.problems).toEqual([]);
  });

  it("does not flag a table header row", () => {
    const answer = "| Year | Revenue |\n|---|---|\n| 2024 | 12 [1] |";
    const result = verifyAnswer(answer, [src(1, "2024 revenue 12.")]);
    const header = result.sentences.find((s) => s.text.startsWith("Year"));
    expect(header?.factual).toBe(false);
    expect(header?.problems).toEqual([]);
  });

  it("does not flag a not-covered statement", () => {
    const result = verifyAnswer("The sources do not state the price.", [src(1, "Revenue grew.")]);
    expect(result.sentences[0]?.factual).toBe(false);
    expect(result.sentences[0]?.problems).toEqual([]);
  });

  it("treats a sentence with no content words and no numbers as non-factual", () => {
    const result = verifyAnswer("... !", [src(1, "x")]);
    expect(result.sentences.every((s) => !s.factual)).toBe(true);
  });
});

describe("verifyAnswer: lexical support", () => {
  const source = [src(1, "alpha beta gamma delta epsilon")];

  it("accepts a sentence with exactly 40 % of content words in the cited source", () => {
    // content words: alpha, beta, zeta, eta, theta; 2 of 5 supported
    expect(problemsOf("alpha beta zeta eta theta [1].", source, "zeta")).toEqual([]);
  });

  it("flags a sentence just below 40 % of content words in the cited source", () => {
    // 13 distinct content words, 5 supported: 38.5 %
    const answer = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu [1].";
    expect(problemsOf(answer, source, "zeta")).toEqual(["lexical"]);
  });

  it("does not run the lexical check on an uncited sentence", () => {
    expect(problemsOf("zeta eta theta iota kappa.", source, "zeta")).toEqual(["uncited"]);
  });
});

describe("verifyAnswer: verdict", () => {
  const ok = (n: number) => `Revenue grew ${12 * n}% in 2024 [1].`;
  const source = [src(1, "Revenue grew 12% in 2024. Revenue grew 24% in 2024. Revenue grew 36% in 2024.")];

  it("answers when every factual sentence passes", () => {
    const result = verifyAnswer("Revenue grew 12% in 2024 [1].", [src(1, "Revenue grew 12% in 2024.")]);
    expect(result.failed).toEqual([]);
    expect(result.verdict).toBe("answered");
  });

  it("is partial when some but not more than half of the factual sentences fail", () => {
    const answer = `${ok(1)} Costs fell sharply.`;
    const result = verifyAnswer(answer, source);
    expect(result.failed).toEqual([1]);
    expect(result.numberMismatch).toBe(false);
    expect(result.verdict).toBe("partial");
  });

  it("regenerates when more than 50 % of factual sentences fail", () => {
    const answer = "Costs fell sharply. Staff grew quickly. Ren[1] wins.";
    const result = verifyAnswer(answer, source);
    expect(result.failed.length).toBeGreaterThan(1);
    expect(result.verdict).toBe("regenerate");
  });

  it("regenerates on a number mismatch even when most sentences pass", () => {
    const answer = `${ok(1)} ${ok(2)} Revenue grew 99 in 2024 [1].`;
    const result = verifyAnswer(answer, source);
    expect(result.numberMismatch).toBe(true);
    expect(result.verdict).toBe("regenerate");
  });

  it("regenerates when there is no factual sentence", () => {
    expect(verifyAnswer("# Heading\n\nThe sources do not state it.", source).verdict).toBe("regenerate");
    expect(verifyAnswer("", source).verdict).toBe("regenerate");
  });
});

describe("renumberCitations", () => {
  it("renumbers kept markers by first use", () => {
    const result = renumberCitations("A [4]. B [2]. C [4].", new Set([2, 4]));
    expect(result).toEqual({ text: "A [1]. B [2]. C [1].", order: [4, 2] });
  });

  it("removes dropped markers and the space before them", () => {
    const result = renumberCitations("A [1]. B [3]. C [2].", new Set([1, 2]));
    expect(result).toEqual({ text: "A [1]. B. C [2].", order: [1, 2] });
  });

  it("merges duplicates in a run", () => {
    expect(renumberCitations("Revenue [2][2].", new Set([2]))).toEqual({ text: "Revenue [1].", order: [2] });
  });

  it("keeps a [1, 4] group as separate markers", () => {
    expect(renumberCitations("X [1, 4].", new Set([1, 4]))).toEqual({ text: "X [1][2].", order: [1, 4] });
  });

  it("drops a sentence's markers entirely when none are kept", () => {
    expect(renumberCitations("X grew [3].", new Set())).toEqual({ text: "X grew.", order: [] });
  });
});

describe("verifyAnswer: non-factual sentences are grounded too", () => {
  it("flags a number in a 'not specified' sentence that no source has, and regenerates", () => {
    const answer =
      "Fees are 30 days [1]. A cancellation fee of 950 euros applies, but the due date is not specified.";
    const sources = [src(1, "Fees are 30 days. The cancellation fee is 200 euros.")];
    const result = verifyAnswer(answer, sources);
    expect(result.sentences[1]?.factual).toBe(false);
    expect(result.sentences[1]?.problems).toEqual(["number"]);
    expect(result.failed).toEqual([1]);
    expect(result.numberMismatch).toBe(true);
    expect(result.verdict).toBe("regenerate");
  });

  it("flags a number in a heading that no source has", () => {
    const answer = "Fees are 30 days [1].\n\n## Late fee: 950 euros";
    const result = verifyAnswer(answer, [src(1, "Fees are 30 days.")]);
    const heading = result.sentences.find((s) => s.text.startsWith("Late fee"));
    expect(heading?.factual).toBe(false);
    expect(heading?.problems).toEqual(["number"]);
    expect(result.numberMismatch).toBe(true);
    expect(result.verdict).toBe("regenerate");
  });

  it("still passes a 'not covered' sentence whose number is in the sources", () => {
    const answer = "Fees are 30 days [1]. The sources do not state a fee of 30 days.";
    const result = verifyAnswer(answer, [src(1, "Fees are 30 days.")]);
    expect(result.sentences[1]?.factual).toBe(false);
    expect(result.sentences[1]?.problems).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.verdict).toBe("answered");
  });

  it("flags a quote in a non-factual sentence that no source has", () => {
    const answer = 'Fees are 30 days [1]. The "late fee" is not specified.';
    const result = verifyAnswer(answer, [src(1, "Fees are 30 days.")]);
    expect(result.sentences[1]?.problems).toEqual(["quote"]);
  });

  it("counts a failed non-factual sentence in the share", () => {
    // 1 factual passing + 1 non-factual failed: share 1 / 2 = 50 %, so partial, not regenerate.
    const answer = 'Fees are 30 days [1]. The sources do not say what the "late fee" is.';
    const result = verifyAnswer(answer, [src(1, "Fees are 30 days.")]);
    expect(result.failed).toEqual([1]);
    expect(result.verdict).toBe("partial");
  });
});

describe("verifyAnswer: lexical share counts occurrences", () => {
  it("fails a sentence whose repeated unsupported words outnumber the supported ones", () => {
    const unsupported = ["zulu", "yankee", "xray", "whiskey", "victor", "uniform"];
    const repeated = unsupported.map((word) => Array(10).fill(word).join(" ")).join(" ");
    const answer = `alpha beta gamma delta ${repeated} [1]`;
    expect(problemsOf(answer, [src(1, "alpha beta gamma delta")], "alpha")).toEqual(["lexical"]);
  });
});

describe("verifyAnswer: Unicode normalisation", () => {
  it("matches a decomposed quote against a composed source", () => {
    const answer = 'The term "Mañana" applies [1].';
    expect(problemsOf(answer, [src(1, "The term applies to Mañana.")], "term")).toEqual([]);
  });

  it("matches a composed quote against a decomposed source", () => {
    const answer = 'The term "Mañana" applies [1].';
    expect(problemsOf(answer, [src(1, "The term applies to Mañana.")], "term")).toEqual([]);
  });
});

describe("verifyAnswer: kept citations", () => {
  it("leaves out a non-factual sentence's marker for a source that does not exist", () => {
    const result = verifyAnswer("Revenue grew 12% [1]. The sources do not say more [9].", [
      src(1, "Revenue grew 12%."),
    ]);
    expect(result.kept).toEqual([1]);
  });

  it("leaves out the ids of a failed sentence unless a passing sentence also cites them", () => {
    const sources = [src(1, "Revenue grew 12%."), src(2, "Revenue grew 12 in total.")];
    const result = verifyAnswer("Revenue grew 12% [1]. Revenue grew 45 [2].", sources);
    expect(result.failed).toEqual([1]);
    expect(result.kept).toEqual([1]);
  });

  it("keeps an id from a failed sentence when a passing sentence also cites it", () => {
    const sources = [src(1, "Revenue grew 12%.")];
    const result = verifyAnswer("Revenue grew 12% [1]. Revenue grew 45 [1].", sources);
    expect(result.failed).toEqual([1]);
    expect(result.kept).toEqual([1]);
  });

  it("lists kept ids in order of first appearance", () => {
    const sources = [src(1, "Revenue grew 12%."), src(3, "Costs were 5.")];
    const result = verifyAnswer("Costs were 5 [3]. Revenue grew 12% [1].", sources);
    expect(result.kept).toEqual([3, 1]);
  });
});

describe("supportsFact", () => {
  const source = "Pick accuracy improved to 99.2 percent, and returns caused by labelling errors halved.";

  it("accepts a fact whose words and numbers are in the source", () => {
    expect(supportsFact("Pick accuracy improved to 99.2 percent.", source)).toBe(true);
  });

  it("rejects a fact with a number the source does not have", () => {
    expect(supportsFact("Pick accuracy improved to 98.7 percent.", source)).toBe(false);
  });

  it("rejects a fact whose words are not in the source", () => {
    expect(supportsFact("Harbor cranes unload ships at dawn.", source)).toBe(false);
  });

  it("rejects an empty fact", () => {
    expect(supportsFact("   ", source)).toBe(false);
  });
});
