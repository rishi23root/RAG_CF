import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ScoredItem, Summary } from "./metrics";
import type { GoldenItem } from "./schema";
import { renderReport, type ReportData } from "./report";
import { readWranglerTriple, type Triple } from "./sweep";

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(EVAL_DIR, "..");

const WRANGLER: Triple = { tRefuse: 0.2, tAnswer: 0.45, rerankMin: 0.1 };

function summary(over: Partial<Summary> = {}): Summary {
  return {
    hitRate: 0.95,
    accuracy: 0.9,
    faithfulness: 1,
    unanswerableRefused: 0.95,
    wronglyRefused: 0.05,
    versionCorrect: 1,
    refusalPrecision: 0.95,
    bannerAgreement: 0.8,
    leaked: 0,
    errors: 0,
    ...over,
  };
}

function item(over: Partial<ScoredItem> & Pick<GoldenItem, "id" | "category">): ScoredItem {
  return {
    item: {
      id: over.id,
      category: over.category,
      question: "Why did vendor costs come in below budget?",
      gold: over.category === "unanswerable" ? [] : [{ doc: "report", contains: "lower rates" }],
      expect: over.category === "unanswerable" ? [] : ["lower rates"],
      reject: [],
    },
    status: "answered",
    unverified: false,
    answer: "Vendor costs were lower [1].",
    passages: [],
    lowConfidence: false,
    passageHit: true,
    correct: true,
    ...over,
  };
}

function data(over: Partial<ReportData> = {}): ReportData {
  return {
    date: "2026-12-11",
    target: "local Worker",
    fakes: false,
    wrangler: WRANGLER,
    chosen: WRANGLER,
    summary: summary(),
    items: [item({ id: "text-01", category: "text" })],
    sweep: null,
    ...over,
  };
}

function metricRow(report: string, label: string): string {
  const line = report.split("\n").find((l) => l.startsWith(`| ${label} |`));
  if (line === undefined) throw new Error(`no table row for ${label}`);
  return line;
}

describe("renderReport metrics table", () => {
  it("shows met, not met, not proven and n/a against each target", () => {
    const report = renderReport(
      data({
        summary: summary({ hitRate: 0.5, accuracy: 0.5, unanswerableRefused: null, leaked: 0 }),
      }),
    );
    expect(metricRow(report, "Retrieval hit rate@8 (lower bound)")).toContain("| not proven |");
    expect(metricRow(report, "Answer accuracy")).toContain("| not met |");
    expect(metricRow(report, "Unanswerable questions refused")).toContain("| n/a |");
    expect(metricRow(report, "Leaked content")).toContain("| met |");
  });

  it("never calls a below-target hit rate a failure", () => {
    const report = renderReport(data({ summary: summary({ hitRate: 0.1 }) }));
    expect(metricRow(report, "Retrieval hit rate@8 (lower bound)")).toContain("not proven");
    expect(report).not.toMatch(/hit rate[^\n]*not met/);
  });

  it("explains that the hit rate is a lower bound, and that below target is not proven", () => {
    const report = renderReport(data());
    expect(report).toContain("lower bound");
    expect(report).toContain("not proven");
  });
});

describe("renderReport chosen triple", () => {
  it("writes the Chosen line and the wrangler.jsonc line with two decimals, marked match", () => {
    const report = renderReport(data());
    expect(report).toContain("\nChosen: T_REFUSE=0.20 T_ANSWER=0.45 RERANK_MIN=0.10\n");
    expect(report).toContain("\nwrangler.jsonc: T_REFUSE=0.20 T_ANSWER=0.45 RERANK_MIN=0.10 (match)\n");
  });

  it("marks differ when the chosen triple is not the wrangler.jsonc one", () => {
    const report = renderReport(
      data({
        chosen: { tRefuse: 0.3, tAnswer: 0.6, rerankMin: 0 },
        sweep: { rows: [], reason: "x" },
      }),
    );
    expect(report).toContain("\nChosen: T_REFUSE=0.30 T_ANSWER=0.60 RERANK_MIN=0.00\n");
    expect(report).toContain("(differ)");
  });

  it("says the sweep was not run in this invocation", () => {
    expect(renderReport(data())).toContain("Not run in this invocation.");
  });
});

describe("renderReport header and escaping", () => {
  it("states the date, target and models, and never prints a URL or an email", () => {
    const report = renderReport(data({ target: "deployed API" }));
    expect(report).toContain("2026-12-11");
    expect(report).toContain("deployed API");
    expect(report).toContain("as configured on the server");
    expect(report).not.toMatch(/https?:\/\//);
    expect(report).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.-]+/); // an email address; "hit rate@8" is not one
  });

  it("warns in bold, with the three limits, when the run used local fakes", () => {
    const report = renderReport(data({ fakes: true, target: "local Worker" }));
    expect(report).toContain("**");
    expect(report).toContain("fake models");
    expect(report).toContain("hashed-word embeddings");
    expect(report).toContain("position-based reranker");
    expect(report).toContain("first-sentence answerer");
    expect(report).toContain("local fakes");
  });

  it("escapes a pipe in an answer so the table keeps its columns", () => {
    const report = renderReport(
      data({
        items: [item({ id: "text-01", category: "text", answer: "Costs a | b were low [1]." })],
      }),
    );
    expect(report).toContain("Costs a \\| b were low [1].");
  });

  it("keeps the spot-check answer at most 160 characters and the passage at most 100", () => {
    const long = "word ".repeat(80);
    const report = renderReport(
      data({
        items: [
          item({
            id: "text-01",
            category: "text",
            answer: long,
            passages: [{ n: 1, doc: "report", versionNo: 1, pageStart: 1, pageEnd: 1, text: "p".repeat(300) }],
          }),
        ],
      }),
    );
    const row = report.split("\n").find((l) => l.startsWith("| 1 |"));
    expect(row).toBeDefined();
    const cells = (row ?? "").split(" | ");
    expect(cells.some((c) => c.length > 160 + 2)).toBe(false);
  });
});

describe("renderReport sections", () => {
  it("has every section in order", () => {
    const headings = [
      "## Metrics",
      "## How each metric is measured",
      "## By category",
      "## Items that failed",
      "## Threshold sweep",
      "## Manual spot check",
      "## Not run",
    ];
    const report = renderReport(data());
    let last = -1;
    for (const heading of headings) {
      const at = report.indexOf(heading);
      expect(at, heading).toBeGreaterThan(last);
      last = at;
    }
  });

  it("lists the failing items with their status and expected values", () => {
    const report = renderReport(
      data({
        items: [
          item({ id: "text-02", category: "text", correct: false, status: "partial" }),
          item({ id: "unans-01", category: "unanswerable", status: "answered", correct: null, passageHit: null }),
        ],
      }),
    );
    const failed = report.slice(report.indexOf("## Items that failed"), report.indexOf("## Threshold sweep"));
    expect(failed).toContain("text-02");
    expect(failed).toContain("unans-01");
    expect(failed).toContain("lower rates");
  });

  it("spot-checks answered and partial items round-robin across categories, in golden order", () => {
    const report = renderReport(
      data({
        items: [
          item({ id: "text-01", category: "text" }),
          item({ id: "text-02", category: "text" }),
          item({ id: "table-01", category: "table" }),
          item({ id: "table-02", category: "table" }),
          item({ id: "refused-01", category: "text", status: "refused" }),
        ],
      }),
    );
    const spot = report.slice(report.indexOf("## Manual spot check"), report.indexOf("## Not run"));
    const ids = [...spot.matchAll(/^\| \d+ \| ([a-z]+-\d+) \|/gm)].map((m) => m[1]);
    expect(ids).toEqual(["text-01", "table-01", "text-02", "table-02"]);
    expect(spot).toContain("Checked (human)");
  });

  it("lists what was not run with fakes", () => {
    const report = renderReport(data({ fakes: true }));
    const notRun = report.slice(report.indexOf("## Not run"));
    expect(notRun).toContain("real models");
    expect(notRun).toMatch(/threshold calibration/i);
    expect(notRun).toMatch(/query-rewrite latency/i);
    expect(notRun).toContain("manual spot check");
    expect(notRun).toContain("deployed API");
  });
});

describe("committed eval/report.md", () => {
  it("has a Chosen triple equal to the wrangler.jsonc T_REFUSE, T_ANSWER and RERANK_MIN", () => {
    const wrangler = readWranglerTriple(readFileSync(join(REPO_ROOT, "wrangler.jsonc"), "utf8"));
    const report = readFileSync(join(EVAL_DIR, "report.md"), "utf8");
    const chosen = report.split("\n").find((l) => l.startsWith("Chosen: "));
    expect(chosen).toBe(
      `Chosen: T_REFUSE=${wrangler.tRefuse.toFixed(2)} T_ANSWER=${wrangler.tAnswer.toFixed(2)} RERANK_MIN=${wrangler.rerankMin.toFixed(2)}`,
    );
  });
});

describe("renderReport precision and recall lines", () => {
  const sweepRows = { rows: [], reason: "x" };
  const sweepText = (report: string): string =>
    report.slice(report.indexOf("## Threshold sweep"), report.indexOf("## Manual spot check"));
  const refused = (id: string) => item({ id, category: "unanswerable", status: "refused", correct: null, passageHit: null });
  const answerableRefused = (id: string) => item({ id, category: "text", status: "refused", correct: false, passageHit: false });

  it("names the answerable items that were refused when refusal precision is low", () => {
    const items = [
      ...["unans-01", "unans-02", "unans-03", "unans-04", "unans-05", "unans-06"].map(refused),
      ...["text-01", "text-02", "text-03", "text-04"].map(answerableRefused),
    ];
    const report = renderReport(
      data({ summary: summary({ refusalPrecision: 0.6, unanswerableRefused: 1 }), items, sweep: sweepRows }),
    );
    const line = sweepText(report).split("\n").find((l) => l.includes("do not show refusal precision of at least 90%"));
    expect(line).toContain("refusal precision is 60.0%");
    expect(line).toContain("Answerable items that were refused: text-01, text-02, text-03, text-04.");
    expect(line).not.toContain("unans-");
    expect(sweepText(report)).not.toContain("do not show unanswerables refused");
  });

  it("says nothing was refused when refusal precision is n/a", () => {
    const report = renderReport(
      data({
        summary: summary({ refusalPrecision: null, unanswerableRefused: 0 }),
        items: [item({ id: "unans-01", category: "unanswerable", status: "answered", correct: null, passageHit: null })],
      }),
    );
    const line = sweepText(report).split("\n").find((l) => l.includes("do not show refusal precision of at least 90%"));
    expect(line).toContain("refusal precision is n/a");
    expect(line).toContain("Nothing was refused.");
  });

  it("lists the unanswerable items that were not refused when unanswerables refused is low", () => {
    const report = renderReport(
      data({
        summary: summary({ refusalPrecision: 1, unanswerableRefused: 0.5 }),
        items: [
          item({ id: "unans-01", category: "unanswerable", status: "answered", correct: null, passageHit: null }),
          refused("unans-02"),
        ],
        sweep: sweepRows,
      }),
    );
    const line = sweepText(report).split("\n").find((l) => l.includes("do not show unanswerables refused of at least 90%"));
    expect(line).toContain("unanswerables refused is 50.0%");
    expect(line).toContain("Unanswerable items that were not refused: unans-01.");
    expect(line).not.toContain("unans-02");
    expect(sweepText(report)).not.toContain("do not show refusal precision");
  });

  it("gives neither line when both targets are met", () => {
    const report = renderReport(data({ summary: summary({ refusalPrecision: 0.9, unanswerableRefused: 0.9 }) }));
    expect(report).not.toContain("do not show refusal precision");
    expect(report).not.toContain("do not show unanswerables refused");
  });
});

describe("renderReport Not run lists threshold calibration", () => {
  function notRun(report: string): string {
    return report.slice(report.indexOf("## Not run"));
  }

  it("when no sweep ran, with real models too", () => {
    expect(notRun(renderReport(data({ fakes: false, sweep: null })))).toMatch(/threshold calibration/i);
  });

  it("not when a sweep ran with real models", () => {
    expect(notRun(renderReport(data({ fakes: false, sweep: { rows: [], reason: "x" } })))).not.toMatch(
      /threshold calibration/i,
    );
  });

  it("with fakes, says calibration on real models needs a Worker that reaches real Workers AI and Vectorize", () => {
    const text = notRun(renderReport(data({ fakes: true, sweep: { rows: [], reason: "x" } })));
    expect(text).toMatch(/threshold calibration/i);
    expect(text).toContain("Workers AI");
    expect(text).toContain("Vectorize");
    expect(text).toContain("--local");
  });
});

describe("renderReport spot check and passages outside the corpus", () => {
  it("never prints the text of a passage whose document is not in the corpus", () => {
    const report = renderReport(
      data({
        items: [
          item({
            id: "text-01",
            category: "text",
            answer: "Costs were low [1].",
            passages: [{ n: 1, doc: null, versionNo: 1, pageStart: null, pageEnd: null, text: "PRIVATE OUTSIDE TEXT" }],
          }),
        ],
      }),
    );
    expect(report).not.toContain("PRIVATE OUTSIDE TEXT");
    const row = report.split("\n").find((l) => l.startsWith("| 1 | text-01 |"));
    expect(row).toContain("not a corpus document");
  });
});
