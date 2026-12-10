import type { AiBinding } from "./types";

export class ModelError extends Error {
  readonly status: number;
  readonly model: string;

  constructor(model: string, status: number) {
    super(`model ${model} failed with status ${status}`);
    this.name = "ModelError";
    this.status = status;
    this.model = model;
  }
}

export type Sleep = (ms: number) => Promise<void>;

export interface CallOptions {
  gatewayId?: string;
  sleep?: Sleep;
}

const BACKOFF_MS = [500, 1000, 2000];

const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs a model and returns the raw Response. Retries 429 and 5xx, never other statuses. */
export async function runModel(
  ai: AiBinding,
  model: string,
  inputs: Record<string, unknown>,
  options: CallOptions = {},
): Promise<Response> {
  const sleep = options.sleep ?? defaultSleep;
  const gateway = options.gatewayId
    ? { gateway: { id: options.gatewayId, skipCache: true, collectLog: false } }
    : {};

  for (let attempt = 0; ; attempt++) {
    const result = await ai.run(model, inputs, { returnRawResponse: true, ...gateway });
    if (!(result instanceof Response)) throw new Error(`model ${model} returned no response`);
    if (result.ok) return result;

    await result.body?.cancel();
    const retryable = result.status === 429 || result.status >= 500;
    if (!retryable || attempt >= BACKOFF_MS.length) throw new ModelError(model, result.status);
    await sleep(BACKOFF_MS[attempt] ?? 0);
  }
}

/** Runs a model and parses its JSON body. The shape is checked by the caller. */
export async function runJson(
  ai: AiBinding,
  model: string,
  inputs: Record<string, unknown>,
  options: CallOptions = {},
): Promise<unknown> {
  return (await runModel(ai, model, inputs, options)).json();
}
