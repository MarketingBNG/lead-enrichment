/** Structured outputs requested from the LLM. Every output is validated before use (§11). */
import { z } from "zod";
import { Confidence, DiscoveryFacts } from "./canonical.js";

export const LlmTask = z.enum(["brief", "outreach_draft", "discovery_extraction"]);
export type LlmTask = z.infer<typeof LlmTask>;

export const OutreachDraftLlmOutput = z.object({
  subject: z.string().max(120).optional(),
  body: z.string().min(1).max(1500),
  talkingPoints: z.array(z.string()).max(5),
  /** non-empty => draft is blocked/flagged for careful review (§11 high-risk outputs) */
  riskFlags: z.array(z.enum(["unverified_claim", "pricing_commitment", "sensitive_personal_data", "aggressive_tone", "other"])),
});
export type OutreachDraftLlmOutput = z.infer<typeof OutreachDraftLlmOutput>;

export const DiscoveryFieldKey = DiscoveryFacts.keyof();
export type DiscoveryFieldKey = z.infer<typeof DiscoveryFieldKey>;

export const DiscoveryExtractionLlmOutput = z.object({
  fields: z.array(
    z.object({
      field: DiscoveryFieldKey,
      /** string for text/enum/datetime fields, string[] for arrays, null when not discussed */
      value: z.union([z.string(), z.array(z.string()), z.null()]),
      confidence: Confidence,
      evidence: z.array(z.object({ quote: z.string(), speaker: z.string().optional(), startSeconds: z.number().optional() })),
    }),
  ),
  summary: z.string().max(1200),
  actionItems: z.array(z.string()).max(10),
  stageSignals: z.object({
    proposalSent: z.boolean(),
    demoDone: z.boolean(),
    termsDiscussed: z.boolean(),
    commitment: z.boolean(),
    lostSignal: z.boolean(),
  }),
});
export type DiscoveryExtractionLlmOutput = z.infer<typeof DiscoveryExtractionLlmOutput>;
