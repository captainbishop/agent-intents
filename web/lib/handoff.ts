import { z } from "zod";
import { commissionWorkSchema } from "./catalog.ts";
import type { Artifact, WorkRequest } from "./work.ts";

export const draftingCapability = "commission.communication";
export const handoffTitle = "Extract release details and draft an update";
export const handoffSchema = z.object({
  audience: z.string().trim().min(1).max(80).refine((value) => value.isWellFormed() && !/[\r\n\x00-\x1f\x7f]/.test(value)),
  checklist: commissionWorkSchema.shape.checklist,
}).strict();
export type CommunicationHandoff = z.infer<typeof handoffSchema>;

export function draftingWork(handoff: CommunicationHandoff, artifact: Extract<Artifact, { kind: "fields" }>): WorkRequest {
  return {
    capability: draftingCapability,
    source: JSON.stringify({ task: "Draft an update using these verified release details.", audience: handoff.audience, facts: artifact.fields }),
    checklist: handoff.checklist,
  };
}
