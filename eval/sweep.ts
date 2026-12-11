// Threshold sweep: picks T_REFUSE, T_ANSWER and RERANK_MIN by measuring each setting on its own local
// Worker. chooseThresholds is pure; the process handling starts the Worker from the root wrangler.jsonc
// and stops it (its whole process group) before the next setting.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import type { Summary } from "./metrics";

export interface Triple {
  tRefuse: number;
  tAnswer: number;
  rerankMin: number;
}

export const GRID = {
  tRefuse: [0.05, 0.1, 0.2, 0.3, 0.4],
  rerankMin: [0, 0.05, 0.1, 0.2],
  tAnswer: [0.3, 0.45, 0.6],
} as const;

export const ELIGIBILITY_MIN = 0.9;
export const FAKES_REASON = "models are local fakes: calibration not run";
export const NONE_REASON = `no setting met both refusal precision and unanswerable refused at ${ELIGIBILITY_MIN.toFixed(2)} or more; the current setting is kept`;
export const TURNSTILE_TEST_SECRET = "1x0000000000000000000000000000000AA";

export interface SweepRowLike {
  triple: Triple;
  summary: Summary;
}

export interface Choice<R extends SweepRowLike> {
  chosen: Triple;
  eligible: R[];
  reason: string;
}

export function isEligible(summary: Summary): boolean {
  return (
    (summary.refusalPrecision ?? -1) >= ELIGIBILITY_MIN && (summary.unanswerableRefused ?? -1) >= ELIGIBILITY_MIN
  );
}

const orZero = (value: number | null): number => value ?? 0;

function distance(a: Triple, b: Triple): number {
  return Math.abs(a.tRefuse - b.tRefuse) + Math.abs(a.tAnswer - b.tAnswer) + Math.abs(a.rerankMin - b.rerankMin);
}

/** Picks the setting to keep. With fakes it always keeps `current`, whatever the rows say. */
export function chooseThresholds<R extends SweepRowLike>(rows: readonly R[], current: Triple, fakes: boolean): Choice<R> {
  const eligible = rows.filter((row) => isEligible(row.summary));
  if (fakes) return { chosen: current, eligible, reason: FAKES_REASON };
  if (eligible.length === 0) return { chosen: current, eligible, reason: NONE_REASON };
  const [best] = [...eligible].sort(
    (a, b) =>
      orZero(b.summary.accuracy) - orZero(a.summary.accuracy) ||
      orZero(a.summary.wronglyRefused) - orZero(b.summary.wronglyRefused) ||
      orZero(b.summary.bannerAgreement) - orZero(a.summary.bannerAgreement) ||
      distance(a.triple, current) - distance(b.triple, current),
  );
  if (best === undefined) throw new Error("unreachable: eligible rows are not empty");
  return {
    chosen: best.triple,
    eligible,
    reason: `${eligible.length} setting(s) met both targets; the highest accuracy won, then the fewest wrongly refused, then the best banner agreement, then the one closest to the current setting`,
  };
}

const keyOf = (t: Triple): string => `${t.tRefuse.toFixed(2)}|${t.tAnswer.toFixed(2)}|${t.rerankMin.toFixed(2)}`;
const unique = (values: readonly number[]): number[] => [...new Set(values)];

/**
 * Coordinate sweep: vary T_REFUSE holding the others, keep the best; then RERANK_MIN; then T_ANSWER.
 * Each step's candidates include the current value, and no triple is measured twice.
 */
export async function coordinateSweep<R extends SweepRowLike>(
  current: Triple,
  measure: (triple: Triple) => Promise<R>,
  fakes: boolean,
): Promise<{ chosen: Triple; rows: R[]; reason: string }> {
  const measured = new Map<string, R>();
  const run = async (triple: Triple): Promise<R> => {
    const key = keyOf(triple);
    const known = measured.get(key);
    if (known !== undefined) return known;
    const row = await measure(triple);
    measured.set(key, row);
    return row;
  };
  const steps: ((hold: Triple) => Triple[])[] = [
    (hold) => unique([...GRID.tRefuse, current.tRefuse]).map((tRefuse) => ({ ...hold, tRefuse })),
    (hold) => unique([...GRID.rerankMin, current.rerankMin]).map((rerankMin) => ({ ...hold, rerankMin })),
    (hold) => unique([...GRID.tAnswer, current.tAnswer]).map((tAnswer) => ({ ...hold, tAnswer })),
  ];
  let best = current;
  let reason = "";
  for (const candidates of steps) {
    const rows: R[] = [];
    for (const triple of candidates(best)) rows.push(await run(triple));
    const choice = chooseThresholds(rows, best, fakes);
    best = choice.chosen;
    reason = choice.reason;
  }
  const bestRow = measured.get(keyOf(best));
  const finalReason = fakes ? FAKES_REASON : bestRow !== undefined && isEligible(bestRow.summary) ? reason : NONE_REASON;
  return { chosen: best, rows: [...measured.values()], reason: finalReason };
}

/** Reads the three gate values from the root wrangler.jsonc with a regex. Never writes the file. */
export function readWranglerTriple(jsonc: string): Triple {
  const read = (name: string): number => {
    const match = new RegExp(`"${name}"\\s*:\\s*"([0-9.]+)"`).exec(jsonc);
    if (match?.[1] === undefined) throw new Error(`wrangler.jsonc has no ${name} value`);
    return Number(match[1]);
  };
  return { tRefuse: read("T_REFUSE"), tAnswer: read("T_ANSWER"), rerankMin: read("RERANK_MIN") };
}

// ---- Local Worker processes -------------------------------------------------------------------

export interface WorkerSpec {
  repoRoot: string;
  port: number;
  persistTo: string;
  fakes: boolean;
  secret: string;
  triple: Triple;
  logPath: string;
}

const HEALTH_TIMEOUT_MS = 240_000;
const STOP_TIMEOUT_MS = 10_000;
const running = new Set<number>();
let handlersInstalled = false;

function killRunningSync(): void {
  for (const pid of running) signalGroup(pid, "SIGKILL");
}

function installHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on("exit", killRunningSync);
  process.on("SIGINT", () => {
    killRunningSync();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    killRunningSync();
    process.exit(143);
  });
}

export const baseUrlFor = (port: number): string => `http://localhost:${port}`;

/** True when something accepts a TCP connection on the port (a refused connection is false). */
export function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "localhost", port });
    socket.setTimeout(2_000, () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor(done: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return done();
}

const fmt = (value: number): string => value.toFixed(2);

export function workerArgs(spec: WorkerSpec): string[] {
  const { triple, fakes } = spec;
  return [
    "dev",
    "-c",
    "wrangler.jsonc",
    ...(fakes ? ["--local"] : []),
    "--port",
    String(spec.port),
    "--persist-to",
    spec.persistTo,
    "--var",
    `APP_URL:${baseUrlFor(spec.port)}`,
    ...(fakes ? ["--var", "DOCCHAT_LOCAL_FAKES:1"] : []),
    "--var",
    `T_REFUSE:${fmt(triple.tRefuse)}`,
    "--var",
    `T_ANSWER:${fmt(triple.tAnswer)}`,
    "--var",
    `RERANK_MIN:${fmt(triple.rerankMin)}`,
    "--var",
    `BETTER_AUTH_SECRET:${spec.secret}`,
    "--var",
    `TURNSTILE_SECRET_KEY:${TURNSTILE_TEST_SECRET}`,
  ];
}

/** Applies the local migrations to the persist folder. Output goes to the log file. */
export function migrateLocal(repoRoot: string, persistTo: string, logPath: string): void {
  mkdirSync(join(repoRoot, ".wrangler"), { recursive: true });
  const fd = openSync(logPath, "a");
  try {
    const result = spawnSync(
      join(repoRoot, "node_modules/.bin/wrangler"),
      ["d1", "migrations", "apply", "DB", "--local", "--persist-to", persistTo, "-c", "wrangler.jsonc"],
      { cwd: repoRoot, stdio: ["ignore", fd, fd] },
    );
    if (result.status !== 0) throw new Error(`d1 migrations failed (exit ${result.status}); see the log`);
  } finally {
    closeSync(fd);
  }
}

/**
 * Starts the Worker for one setting, runs `use` against it, then stops its whole process group and waits
 * until the port is free. Also stops it on error and on SIGINT or SIGTERM.
 */
export async function withLocalWorker<T>(spec: WorkerSpec, use: (baseUrl: string) => Promise<T>): Promise<T> {
  if (await portOpen(spec.port)) {
    throw new Error(`port ${spec.port} already answers; stop that server before the sweep`);
  }
  installHandlers();
  mkdirSync(join(spec.repoRoot, ".wrangler"), { recursive: true });
  const fd = openSync(spec.logPath, "a");
  let spawnError: Error | null = null;
  const child = spawn(join(spec.repoRoot, "node_modules/.bin/wrangler"), workerArgs(spec), {
    cwd: spec.repoRoot,
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  child.once("error", (err) => {
    spawnError = err;
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error("wrangler dev did not start; see the log");
  running.add(pid);
  try {
    const base = baseUrlFor(spec.port);
    const until = Date.now() + HEALTH_TIMEOUT_MS;
    for (;;) {
      if (spawnError !== null) throw new Error("wrangler dev could not be run");
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error("wrangler dev exited before the Worker answered; see the log");
      }
      if (await healthy(base)) break;
      if (Date.now() > until) throw new Error("the Worker did not answer its health check in time");
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    return await use(base);
  } finally {
    await stopGroup(pid, spec.port);
    running.delete(pid);
  }
}

async function healthy(base: string): Promise<boolean> {
  try {
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2_000) });
    await res.body?.cancel();
    return res.status === 200;
  } catch {
    return false;
  }
}

async function stopGroup(pid: number, port: number): Promise<void> {
  signalGroup(pid, "SIGTERM");
  const stopped = await waitFor(() => !groupAlive(pid), STOP_TIMEOUT_MS);
  if (!stopped) {
    signalGroup(pid, "SIGKILL");
    if (!(await waitFor(() => !groupAlive(pid), STOP_TIMEOUT_MS))) {
      throw new Error("the Worker's processes did not exit");
    }
  }
  if (!(await waitFor(async () => !(await portOpen(port)), STOP_TIMEOUT_MS))) {
    throw new Error(`port ${port} still answers after the Worker stopped`);
  }
}
