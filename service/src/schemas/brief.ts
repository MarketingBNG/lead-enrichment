/** §8 Pre-call intelligence brief: decision-useful, readable in under 2 minutes. */
import { z } from "zod";
import { IsoDateTime, RecordRef } from "./canonical.js";

export const PreCallBrief = z.object({
  record: RecordRef,
  who: z.object({ name: z.string(), role: z.string().optional(), company: z.string(), accountOwner: z.string().optional() }),
  whyNow: z.array(z.string()).max(3),
  /** AI-generated; UI must label it "Hypothesis" */
  hypothesis: z.string().max(400),
  history: z.array(z.object({ at: z.string(), type: z.string(), outcome: z.string().optional() })).max(5),
  openTasks: z.array(z.object({ subject: z.string(), dueAt: z.string() })).max(5),
  opener: z.string().max(400), // 1-3 sentences, suggested draft, not a script
  questions: z.array(z.string()).min(3).max(6),
  watchOuts: z.array(z.string()).max(4),
  goal: z.string(),
  generatedAt: IsoDateTime,
  provenance: z.object({ hypothesis: z.literal("generated"), opener: z.literal("generated"), questions: z.enum(["generated", "playbook"]) }),
});
export type PreCallBrief = z.infer<typeof PreCallBrief>;

/** What the LLM returns; the brief builder merges it with CRM facts. */
export const BriefLlmOutput = z.object({
  whyNow: z.array(z.string()).max(3),
  hypothesis: z.string().max(400),
  opener: z.string().max(400),
  questions: z.array(z.string()).min(3).max(6),
  watchOuts: z.array(z.string()).max(4),
});
export type BriefLlmOutput = z.infer<typeof BriefLlmOutput>;
