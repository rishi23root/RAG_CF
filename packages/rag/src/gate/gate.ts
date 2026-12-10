// Evidence gate (SRS 6.6, FR-39). Pure: it decides from rerank scores whether the evidence may be sent to the LLM.
// The thresholds come from env (T_REFUSE, T_ANSWER, RERANK_MIN); nothing here hardcodes one.

export const GATE_LIMITS = { rerankKeep: 8 } as const;

/** Sources that must reach refuse before a top score at refuse is trusted (a single strong hit is not enough). */
const MIN_SUPPORTING_SOURCES = 2;

export type GateDecision = "refuse" | "answer" | "low";

export interface GateThresholds {
  refuse: number;
  answer: number;
  rerankMin: number;
}

export interface GateEnv {
  T_REFUSE?: string;
  T_ANSWER?: string;
  RERANK_MIN?: string;
}

function parseUnitInterval(env: GateEnv, name: keyof GateEnv): number {
  const raw = env[name];
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") throw new Error(`${name} is missing or blank; set it to a number from 0 to 1`);
  const value = Number(trimmed);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a finite number from 0 to 1, got "${trimmed}"`);
  if (value < 0 || value > 1) throw new Error(`${name} must be between 0 and 1, got "${trimmed}"`);
  return value;
}

/** Reads the three gate thresholds. A NaN or out-of-range value would silently disable refusals, so it throws. */
export function parseGateThresholds(env: GateEnv): GateThresholds {
  return {
    refuse: parseUnitInterval(env, "T_REFUSE"),
    answer: parseUnitInterval(env, "T_ANSWER"),
    rerankMin: parseUnitInterval(env, "RERANK_MIN"),
  };
}

/** Keeps the candidates at or above rerankMin, best first (stable for ties), at most rerankKeep. Does not mutate the input. */
export function selectEvidence<T extends { rerankScore: number }>(scored: T[], rerankMin: number): T[] {
  return scored
    .filter((s) => s.rerankScore >= rerankMin)
    .sort((a, b) => b.rerankScore - a.rerankScore)
    .slice(0, GATE_LIMITS.rerankKeep);
}

/**
 * Decides from the kept sources' scores. Order matters:
 * no scores -> refuse; top below refuse without a rare-term hit -> refuse; top at or above answer -> answer;
 * top at or above refuse with enough supporting sources -> answer; otherwise low.
 */
export function decideEvidence(
  input: { scores: number[]; rareTermHit: boolean },
  thresholds: GateThresholds,
): GateDecision {
  const { scores, rareTermHit } = input;
  if (scores.length === 0) return "refuse";

  const top = Math.max(...scores);
  if (top < thresholds.refuse && !rareTermHit) return "refuse";
  if (top >= thresholds.answer) return "answer";

  const supporting = scores.filter((s) => s >= thresholds.refuse).length;
  if (top >= thresholds.refuse && supporting >= MIN_SUPPORTING_SOURCES) return "answer";
  return "low";
}
