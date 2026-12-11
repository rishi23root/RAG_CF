import { describe, expect, it } from "vitest";
import type { Summary } from "./metrics";
import { chooseThresholds, coordinateSweep, type Triple } from "./sweep";

const current: Triple = { tRefuse: 0.2, tAnswer: 0.45, rerankMin: 0.1 };

function summary(over: Partial<Summary> = {}): Summary {
  return {
    hitRate: 0.9,
    accuracy: 0.8,
    faithfulness: 1,
    unanswerableRefused: 0.95,
    wronglyRefused: 0.05,
    versionCorrect: 1,
    refusalPrecision: 0.95,
    bannerAgreement: 0.5,
    leaked: 0,
    errors: 0,
    ...over,
  };
}

function row(triple: Partial<Triple>, over: Partial<Summary> = {}) {
  return { triple: { ...current, ...triple }, summary: summary(over) };
}

const FAKES_REASON = "models are local fakes: calibration not run";

describe("chooseThresholds", () => {
  it("only considers settings with refusal precision and unanswerable refused at 0.90 or more", () => {
    const rows = [
      row({ tRefuse: 0.05 }, { accuracy: 0.99, refusalPrecision: 0.89 }),
      row({ tRefuse: 0.1 }, { accuracy: 0.99, unanswerableRefused: 0.89 }),
      row({ tRefuse: 0.3 }, { accuracy: 0.7 }),
    ];
    const choice = chooseThresholds(rows, current, false);
    expect(choice.chosen).toEqual(rows[2]?.triple);
    expect(choice.eligible).toHaveLength(1);
  });

  it("a null refusal precision (no refusals) is not eligible", () => {
    const rows = [row({ tRefuse: 0.3 }, { refusalPrecision: null })];
    expect(chooseThresholds(rows, current, false).eligible).toEqual([]);
  });

  it("chooses the highest accuracy first", () => {
    const rows = [row({ tRefuse: 0.3 }, { accuracy: 0.8 }), row({ tRefuse: 0.4 }, { accuracy: 0.9 })];
    expect(chooseThresholds(rows, current, false).chosen).toEqual(rows[1]?.triple);
  });

  it("breaks an accuracy tie with the lowest wrongly refused", () => {
    const rows = [
      row({ tRefuse: 0.3 }, { accuracy: 0.8, wronglyRefused: 0.1 }),
      row({ tRefuse: 0.4 }, { accuracy: 0.8, wronglyRefused: 0.02 }),
    ];
    expect(chooseThresholds(rows, current, false).chosen).toEqual(rows[1]?.triple);
  });

  it("breaks a further tie with the highest banner agreement, a null counting as zero", () => {
    const rows = [
      row({ tRefuse: 0.3 }, { bannerAgreement: null }),
      row({ tRefuse: 0.4 }, { bannerAgreement: 0.6 }),
    ];
    expect(chooseThresholds(rows, current, false).chosen).toEqual(rows[1]?.triple);
  });

  it("breaks the last tie with the setting closest to the current one", () => {
    const rows = [
      row({ tRefuse: 0.4, tAnswer: 0.6, rerankMin: 0 }),
      row({ tRefuse: 0.3, tAnswer: 0.45, rerankMin: 0.1 }),
    ];
    expect(chooseThresholds(rows, current, false).chosen).toEqual(rows[1]?.triple);
  });

  it("keeps the current setting, and says so, when no setting meets both targets", () => {
    const rows = [row({ tRefuse: 0.05 }, { refusalPrecision: 0.5 }), row({ tRefuse: 0.4 }, { unanswerableRefused: 0.5 })];
    const choice = chooseThresholds(rows, current, false);
    expect(choice.chosen).toEqual(current);
    expect(choice.eligible).toEqual([]);
    expect(choice.reason).toMatch(/no setting met both/);
  });

  it("with fakes, always keeps the current setting, whatever the rows say", () => {
    const rows = [row({ tRefuse: 0.4 }, { accuracy: 1, refusalPrecision: 1, unanswerableRefused: 1 })];
    const choice = chooseThresholds(rows, current, true);
    expect(choice.chosen).toEqual(current);
    expect(choice.reason).toBe(FAKES_REASON);
  });
});

describe("coordinateSweep", () => {
  it("measures each triple once, includes the current triple and ends on a measured setting", async () => {
    const measured: string[] = [];
    const result = await coordinateSweep(
      current,
      async (t) => {
        measured.push(`${t.tRefuse}|${t.tAnswer}|${t.rerankMin}`);
        return row(t, { accuracy: 0.5 });
      },
      true,
    );
    expect(new Set(measured).size).toBe(measured.length);
    expect(measured).toContain("0.2|0.45|0.1");
    expect(result.chosen).toEqual(current);
    expect(result.rows.map((r) => r.triple)).toHaveLength(measured.length);
  });

  it("walks T_REFUSE, then RERANK_MIN, then T_ANSWER, holding the best so far", async () => {
    const measured: Triple[] = [];
    const result = await coordinateSweep(
      current,
      async (t) => {
        measured.push(t);
        // Only T_REFUSE 0.3 meets both targets, and it has the best accuracy.
        const good = t.tRefuse === 0.3;
        return row(t, { accuracy: good ? 0.9 : 0.5, refusalPrecision: good ? 0.95 : 0.2 });
      },
      false,
    );
    expect(result.chosen.tRefuse).toBe(0.3);
    expect(measured.slice(0, 5).map((t) => t.tRefuse)).toEqual([0.05, 0.1, 0.2, 0.3, 0.4]);
    // Later steps hold T_REFUSE at the chosen 0.3.
    expect(measured.slice(5).every((t) => t.tRefuse === 0.3)).toBe(true);
  });
});
