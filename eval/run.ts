// `pnpm eval`: runs the golden set against an API over HTTP and writes eval/report.md.
// Without --sweep it runs once against --url. With --sweep it measures each threshold setting on its own
// local Worker and reports the chosen one. Exit 0 when the run completes, whatever the metrics say;
// exit 1 when the harness itself fails. Progress lines hold ids, statuses and counts only.
//
// Accounts: EVAL_EMAIL and EVAL_PASSWORD (optional) name the account the eval signs in to. Use an account
// that is used only for the eval, because documents are matched by title: a document there with the same
// title as a corpus file is reused. EVAL_EMAIL_B and EVAL_PASSWORD_B name the second account for the
// isolation probe. Without them, both accounts are fresh random sign-ups.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ApiClient } from "./client";
import { credsFrom, ensureCorpus, REPO_ROOT, runGolden, openAccount, type Corpus, type Creds } from "./harness";
import { probeIsolation } from "./isolation";
import { summarise, type ScoredItem, type Summary } from "./metrics";
import { renderReport, type ReportData } from "./report";
import { parseGolden } from "./schema";
import {
  baseUrlFor,
  coordinateSweep,
  isEligible,
  migrateLocal,
  readWranglerTriple,
  withLocalWorker,
  type Triple,
} from "./sweep";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const pct = (value: number | null): string => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);
const fmt = (t: Triple): string => `T_REFUSE=${t.tRefuse.toFixed(2)} T_ANSWER=${t.tAnswer.toFixed(2)} RERANK_MIN=${t.rerankMin.toFixed(2)}`;
const sameTriple = (a: Triple, b: Triple): boolean =>
  a.tRefuse === b.tRefuse && a.tAnswer === b.tAnswer && a.rerankMin === b.rerankMin;

function parsePort(text: string): number {
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be a port number");
  return port;
}

interface Row {
  triple: Triple;
  summary: Summary;
  items: ScoredItem[];
}

async function sweepRun(opts: {
  fakes: boolean;
  port: number;
  persistTo: string;
  wrangler: Triple;
  log: (line: string) => void;
  date: string;
}): Promise<ReportData> {
  if (!existsSync(join(REPO_ROOT, "apps/web/.open-next"))) {
    throw new Error("apps/web/.open-next is missing: run pnpm build first, then the sweep");
  }
  const items = parseGolden(readFileSync(join(REPO_ROOT, "eval/golden.jsonl"), "utf8"));
  const base = baseUrlFor(opts.port);
  const client = new ApiClient(base);
  const creds: Creds = credsFrom(process.env, "");
  const creds2: Creds = credsFrom(process.env, "_B");
  const logPath = join(REPO_ROOT, ".wrangler", "eval-sweep.log");
  const secret = randomBytes(32).toString("hex");
  const state: { corpus?: Corpus; leaked?: number | null } = {};

  migrateLocal(REPO_ROOT, opts.persistTo, logPath);
  const result = await coordinateSweep<Row>(
    opts.wrangler,
    (triple) =>
      withLocalWorker(
        {
          repoRoot: REPO_ROOT,
          port: opts.port,
          persistTo: opts.persistTo,
          fakes: opts.fakes,
          secret,
          triple,
          logPath,
        },
        async () => {
          if (state.corpus === undefined) {
            await openAccount(client, creds);
            state.corpus = await ensureCorpus(client, opts.log);
          }
          const run = await runGolden(client, state.corpus, items, opts.log);
          if (state.leaked === undefined) {
            state.leaked = await probeIsolation(base, creds2, state.corpus, items, run.sample, opts.log);
          }
          const summary = summarise(run.scored, state.leaked);
          opts.log(`setting ${fmt(triple)}: accuracy ${pct(summary.accuracy)}, eligible ${isEligible(summary) ? "yes" : "no"}`);
          return { triple, summary, items: run.scored };
        },
      ),
    opts.fakes,
  );

  const chosen = result.rows.find((r) => sameTriple(r.triple, result.chosen));
  if (chosen === undefined) throw new Error("the chosen setting was not measured");
  return {
    date: opts.date,
    target: "local Worker",
    fakes: opts.fakes,
    wrangler: opts.wrangler,
    chosen: result.chosen,
    summary: chosen.summary,
    items: chosen.items,
    sweep: {
      rows: result.rows.map((r) => ({ triple: r.triple, summary: r.summary, eligible: isEligible(r.summary) })),
      reason: result.reason,
    },
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      url: { type: "string", default: "http://localhost:8787" },
      fakes: { type: "boolean", default: false },
      sweep: { type: "boolean", default: false },
      port: { type: "string", default: "8807" },
      "persist-to": { type: "string", default: ".wrangler/state-27" },
      out: { type: "string", default: "eval/report.md" },
    },
    strict: true,
  });
  const log = (line: string): void => console.log(line);
  const date = new Date().toISOString().slice(0, 10);
  const wrangler = readWranglerTriple(readFileSync(join(REPO_ROOT, "wrangler.jsonc"), "utf8"));
  const outPath = resolve(REPO_ROOT, values.out);

  let data: ReportData;
  if (values.sweep) {
    data = await sweepRun({
      fakes: values.fakes,
      port: parsePort(values.port),
      persistTo: resolve(REPO_ROOT, values["persist-to"]),
      wrangler,
      log,
      date,
    });
  } else {
    const url = new URL(values.url);
    const items = parseGolden(readFileSync(join(REPO_ROOT, "eval/golden.jsonl"), "utf8"));
    const client = new ApiClient(url.origin);
    await openAccount(client, credsFrom(process.env, ""));
    const corpus = await ensureCorpus(client, log);
    const run = await runGolden(client, corpus, items, log);
    const leaked = await probeIsolation(url.origin, credsFrom(process.env, "_B"), corpus, items, run.sample, log);
    data = {
      date,
      target: LOCAL_HOSTS.has(url.hostname) ? "local Worker" : "deployed API",
      fakes: values.fakes,
      wrangler,
      chosen: wrangler,
      summary: summarise(run.scored, leaked),
      items: run.scored,
      sweep: null,
    };
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${renderReport(data)}\n`);
  log(`report written: ${values.out}`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : "unknown error";
  console.error(`eval failed: ${message}`);
  process.exitCode = 1;
});
