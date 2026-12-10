import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { readObjectSize, type SpikeParams } from "./spike-step";

/** Spike version (T-02A, ADR-009). The real steps replace this body later. */
export class DeleteDocumentWorkflow extends WorkflowEntrypoint<CloudflareEnv, SpikeParams> {
  override async run(event: WorkflowEvent<SpikeParams>, step: WorkflowStep) {
    return readObjectSize(this.env, step, event.payload);
  }
}
