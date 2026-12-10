import type { WorkflowStep } from "cloudflare:workers";

export interface SpikeParams {
  /** R2 key of a small object the step reads to prove bindings work inside the Workflow. */
  key: string;
}

/** ADR-009 spike body shared by the three Workflow classes: one durable step that reads R2. */
export async function readObjectSize(
  env: CloudflareEnv,
  step: WorkflowStep,
  params: SpikeParams,
): Promise<{ size: number }> {
  return step.do("read-r2-object", async () => {
    const object = await env.FILES.get(params.key);
    if (!object) throw new Error("spike object missing");
    const size = (await object.arrayBuffer()).byteLength;
    return { size };
  });
}
