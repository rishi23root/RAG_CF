// Markdown report for one eval run. renderReport is pure: the runner passes in the data, it writes the text.
import { outcomeOf, TARGETS, type MetricKey, type ScoredItem, type Summary } from "./metrics";
import { ELIGIBILITY_MIN, type Triple } from "./sweep";

export interface SweepSection {
  rows: { triple: Triple; summary: Summary; eligible: boolean }[];
  reason: string;
}

export interface ReportData {
  date: string; // YYYY-MM-DD
  target: "local Worker" | "deployed API";
  fakes: boolean;
  wrangler: Triple; // the values in wrangler.jsonc
  chosen: Triple; // the sweep's choice, or the wrangler.jsonc values without a sweep
  summary: Summary; // of the chosen setting
  items: ScoredItem[]; // of the chosen setting
  sweep: SweepSection | null;
}

const pct = (value: number | null): string => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);
const pctTarget = (value: number): string => `${(value * 100).toFixed(0)}%`;
const twoDp = (value: number): string => value.toFixed(2);

/** Escapes a pipe so a value stays in its table cell, and joins lines. */
const cell = (text: string): string => text.replace(/\s*\r?\n\s*/g, " ").replace(/\|/g, "\\|");

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const CHAR_LIMITS = { answer: 160, passage: 100 };

function metricValue(key: MetricKey, summary: Summary): string {
  if (key === "leaked") return summary.leaked === null ? "n/a" : String(summary.leaked);
  return pct(summary[key]);
}

function metricTarget(key: MetricKey): string {
  const target = TARGETS.find((t) => t.key === key);
  if (target === undefined) throw new Error(`no target for ${key}`);
  const shown = key === "leaked" ? String(target.target) : pctTarget(target.target);
  return `${target.op} ${shown}`;
}

function metricsSection(data: ReportData): string[] {
  const { summary } = data;
  const rows = TARGETS.map((t) => {
    const value = metricValue(t.key, summary);
    const result = outcomeOf(t.key, t.key === "leaked" ? summary.leaked : summary[t.key]);
    return `| ${t.label} | ${value} | ${metricTarget(t.key)} | ${result} |`;
  });
  return [
    "## Metrics",
    "",
    "| Metric | Value | Target | Result |",
    "|---|---|---|---|",
    ...rows,
    "",
    `Banner agreement (not a target): ${pct(summary.bannerAgreement)}. Errors: ${summary.errors}.`,
    "",
  ];
}

const METHOD_BULLETS = [
  "- **Retrieval hit rate@8 (lower bound).** Share of answerable questions where every gold entry is found in a passage from the same document (on its page, when the gold entry names one). The public API returns neither the retrieval context nor rerank scores, so this counts gold passages among the passages the API returns: the cited ones, or the closest passages on a refusal. That is a lower bound of the real hit rate@8, so a value below target is \"not proven\", not a failure.",
  "- **Answer accuracy.** Answered or partial questions with every expect value in a sentence that cites the gold passage quoting that value, none of the reject values, a gold passage hit, and (for version questions) only passages from the latest version.",
  "- **Faithfulness of answered questions.** The verifier pass rate: answered questions over answered, partial and verifier-rejected refusals. The manual spot check below reads the answers by hand.",
  "- **Unanswerable questions refused.** Share of unanswerable questions that got a refusal.",
  "- **Answerable questions wrongly refused.** Share of answerable questions that got a refusal.",
  "- **Version questions answered from the latest version.** Version questions that are correct by the accuracy rule above.",
  "- **Refusals that were correct.** Refusals on unanswerable questions over all refusals.",
  "- **Banner agreement (not a target).** Among answered and partial answers, the share where the low-confidence banner matches an answer that is not correct.",
  "- **Leaked content.** Count from the two-account probe: a second account's citations of the first account's documents, its document list naming them, a conversation scoped to them that is accepted, and a chunk of them that is readable.",
];

function methodSection(): string[] {
  return ["## How each metric is measured", "", ...METHOD_BULLETS, ""];
}

function categoriesOf(items: readonly ScoredItem[]): string[] {
  return [...new Set(items.map((i) => i.item.category))];
}

function categorySection(items: readonly ScoredItem[]): string[] {
  const rows = categoriesOf(items).map((category) => {
    const inCategory = items.filter((i) => i.item.category === category);
    const answerable = inCategory.filter((i) => i.item.category !== "unanswerable");
    const hit = answerable.filter((i) => i.passageHit === true).length;
    const correct = answerable.filter((i) => i.correct === true).length;
    const refused = inCategory.filter((i) => i.status === "refused").length;
    const perAnswerable = (n: number) => (answerable.length === 0 ? "n/a" : `${n} of ${answerable.length}`);
    return `| ${category} | ${inCategory.length} | ${perAnswerable(hit)} | ${perAnswerable(correct)} | ${refused} of ${inCategory.length} |`;
  });
  return [
    "## By category",
    "",
    "| Category | Items | Hit | Correct | Refused |",
    "|---|---|---|---|---|",
    ...rows,
    "",
  ];
}

function expectedOf(item: ScoredItem["item"]): string {
  if (item.category === "unanswerable") return "a refusal";
  const parts = [`expect: ${item.expect.join(", ")}`];
  if (item.reject.length > 0) parts.push(`reject: ${item.reject.join(", ")}`);
  return parts.join("; ");
}

const yesNo = (value: boolean | null): string => (value === null ? "n/a" : value ? "yes" : "no");

function failedSection(items: readonly ScoredItem[]): string[] {
  const failed = items.filter((i) => {
    if (i.status === "error") return true;
    if (i.item.category === "unanswerable") return i.status !== "refused";
    return i.correct !== true;
  });
  const rows = failed.map(
    (i) =>
      `| ${cell(i.item.id)} | ${i.item.category} | ${i.status} | ${yesNo(i.passageHit)} | ${cell(expectedOf(i.item))} |`,
  );
  return [
    "## Items that failed",
    "",
    failed.length === 0 ? "None." : "| Item | Category | Status | Passage hit | Expected |",
    ...(failed.length === 0 ? [] : ["|---|---|---|---|---|", ...rows]),
    "",
  ];
}

const ANSWERED = new Set<ScoredItem["status"]>(["answered", "partial"]);

/** Answered or partial items, one per category in turn, in golden order. */
function spotCheckItems(items: readonly ScoredItem[], limit: number): ScoredItem[] {
  const candidates = items.filter((i) => ANSWERED.has(i.status));
  const queues = categoriesOf(candidates).map((category) => candidates.filter((i) => i.item.category === category));
  const picked: ScoredItem[] = [];
  for (let round = 0; picked.length < limit; round++) {
    const next = queues.map((queue) => queue[round]).filter((i): i is ScoredItem => i !== undefined);
    if (next.length === 0) break;
    picked.push(...next.slice(0, limit - picked.length));
  }
  return picked;
}

function spotCheckSection(items: readonly ScoredItem[]): string[] {
  const picked = spotCheckItems(items, 10);
  const header = [
    "## Manual spot check",
    "",
    "Answered and partial items, round-robin across categories. A person reads each answer against its first cited passage and fills in the last column.",
    "",
  ];
  if (picked.length === 0) return [...header, "No answered or partial items.", ""];
  const rows = picked.map((i, index) => {
    const first = i.passages[0];
    const passage =
      first === undefined
        ? "none"
        : first.doc === null
          ? "not a corpus document"
          : clip(oneLine(first.text), CHAR_LIMITS.passage);
    return `| ${index + 1} | ${cell(i.item.id)} | ${cell(i.item.question)} | ${cell(clip(oneLine(i.answer), CHAR_LIMITS.answer))} | ${cell(passage)} |  |`;
  });
  return [
    ...header,
    "| # | Item | Question | Answer | First cited passage | Checked (human) |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
  ];
}

const idList = (ids: readonly string[]): string => (ids.length === 0 ? "none" : ids.join(", "));

/**
 * Plain lines for the chosen values when precision or recall misses 90%. Refusal precision fails when
 * answerable questions were refused; unanswerables refused fails when unanswerable questions were answered.
 */
function precisionLines(data: ReportData): string[] {
  const { refusalPrecision, unanswerableRefused } = data.summary;
  const missed = (v: number | null): boolean => v === null || v < ELIGIBILITY_MIN;
  const lines: string[] = [];
  if (missed(refusalPrecision)) {
    const refusedAnswerable = data.items
      .filter((i) => i.item.category !== "unanswerable" && i.status === "refused")
      .map((i) => i.item.id);
    const tail =
      refusalPrecision === null ? "Nothing was refused." : `Answerable items that were refused: ${idList(refusedAnswerable)}.`;
    lines.push(
      `The chosen values do not show refusal precision of at least ${pctTarget(ELIGIBILITY_MIN)}: refusal precision is ${pct(refusalPrecision)}. ${tail}`,
      "",
    );
  }
  if (missed(unanswerableRefused)) {
    const notRefused = data.items
      .filter((i) => i.item.category === "unanswerable" && i.status !== "refused")
      .map((i) => i.item.id);
    lines.push(
      `The chosen values do not show unanswerables refused of at least ${pctTarget(ELIGIBILITY_MIN)}: unanswerables refused is ${pct(unanswerableRefused)}. Unanswerable items that were not refused: ${idList(notRefused)}.`,
      "",
    );
  }
  return lines;
}

function sweepSection(data: ReportData): string[] {
  const lines = ["## Threshold sweep", ""];
  if (data.sweep === null) {
    lines.push("Not run in this invocation.", "");
  } else {
    lines.push(
      "| T_REFUSE | T_ANSWER | RERANK_MIN | accuracy | refusal precision | unanswerable refused | wrongly refused | banner agreement | eligible |",
      "|---|---|---|---|---|---|---|---|---|",
      ...data.sweep.rows.map(
        (r) =>
          `| ${twoDp(r.triple.tRefuse)} | ${twoDp(r.triple.tAnswer)} | ${twoDp(r.triple.rerankMin)} | ${pct(r.summary.accuracy)} | ${pct(r.summary.refusalPrecision)} | ${pct(r.summary.unanswerableRefused)} | ${pct(r.summary.wronglyRefused)} | ${pct(r.summary.bannerAgreement)} | ${r.eligible ? "yes" : "no"} |`,
      ),
      "",
      `A setting is eligible when refusal precision and unanswerable refused are both at least ${pctTarget(ELIGIBILITY_MIN)}. The sweep varies T_REFUSE first, holding the others at their wrangler.jsonc values, then RERANK_MIN, then T_ANSWER, each step holding the best setting so far. Among the eligible settings it picks the highest accuracy, then the fewest wrongly refused, then the best banner agreement (none counts as zero), then the setting closest to wrangler.jsonc.`,
      "",
      `Reason: ${data.sweep.reason}.`,
      "",
    );
  }
  lines.push(...precisionLines(data));
  lines.push(
    `Chosen: T_REFUSE=${twoDp(data.chosen.tRefuse)} T_ANSWER=${twoDp(data.chosen.tAnswer)} RERANK_MIN=${twoDp(data.chosen.rerankMin)}`,
    "",
  );
  const same =
    data.chosen.tRefuse === data.wrangler.tRefuse &&
    data.chosen.tAnswer === data.wrangler.tAnswer &&
    data.chosen.rerankMin === data.wrangler.rerankMin;
  lines.push(
    `wrangler.jsonc: T_REFUSE=${twoDp(data.wrangler.tRefuse)} T_ANSWER=${twoDp(data.wrangler.tAnswer)} RERANK_MIN=${twoDp(data.wrangler.rerankMin)} (${same ? "match" : "differ"})`,
    "",
  );
  return lines;
}

function notRunSection(data: ReportData): string[] {
  const calibration: string[] = [];
  if (data.fakes) {
    calibration.push(
      "- Threshold calibration on real models. The sweep in this run ranks fake-model scores. Calibration on real models needs a Worker that reaches real Workers AI and Vectorize, which the local `--local` run does not.",
    );
  } else if (data.sweep === null) {
    calibration.push(
      "- Threshold calibration: no sweep ran in this invocation, so the chosen values are the wrangler.jsonc values.",
    );
  }
  const bullets = data.fakes
    ? [
        "- Quality of answers and citations on the real models the server is configured to use.",
        ...calibration,
        "- Query-rewrite latency on real models.",
        "- The manual spot check: the rows above are for a person to fill in, and fake answers say nothing about quality.",
        "- A run against a deployed API.",
      ]
    : [...calibration, "- The manual spot check: the rows above are for a person to fill in.", "- Query-rewrite latency."];
  return ["## Not run", "", ...bullets, ""];
}

function header(data: ReportData): string[] {
  return [
    "# DocChat golden eval report",
    "",
    `- Date: ${data.date}`,
    `- Target: ${data.target}`,
    `- Models: ${data.fakes ? "local fakes" : "as configured on the server"}`,
    "",
    ...(data.fakes
      ? [
          "**These numbers come from fake models (hashed-word embeddings, a position-based reranker, a first-sentence answerer). They show that the harness runs end to end and say nothing about answer quality.**",
          "",
        ]
      : []),
  ];
}

export function renderReport(data: ReportData): string {
  return [
    ...header(data),
    ...metricsSection(data),
    ...methodSection(),
    ...categorySection(data.items),
    ...failedSection(data.items),
    ...sweepSection(data),
    ...spotCheckSection(data.items),
    ...notRunSection(data),
  ].join("\n");
}
