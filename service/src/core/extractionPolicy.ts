import type { Confidence, DiscoveryFacts, } from "../schemas/canonical.js";
import type { EvidenceSpan, ExtractedField } from "../schemas/review.js";
import type { PolicyConfig } from "../config/schema.js";

export interface RawExtractedField {
  field: keyof DiscoveryFacts;
  value: unknown;
  confidence: Confidence;
  evidence: EvidenceSpan[];
}

const CONF_RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };

/**
 * §9 / §11: decide which extracted facts need human validation. Commercially
 * important, non-high confidence, policy "never", or no evidence => validate.
 * Fields with a null/undefined value are dropped.
 */
export function flagForValidation(fields: RawExtractedField[], policy: Pick<PolicyConfig, "extraction">): ExtractedField[] {
  const { commerciallyImportantFields, autoApplyMinConfidence } = policy.extraction;
  const important = new Set(commerciallyImportantFields);
  return fields
    .filter((f) => f.value !== null && f.value !== undefined)
    .map((f) => {
      const evidence = f.evidence ?? [];
      const belowMin = autoApplyMinConfidence !== "never" && CONF_RANK[f.confidence] < CONF_RANK[autoApplyMinConfidence];
      const requiresValidation =
        important.has(f.field) ||
        f.confidence !== "high" ||
        autoApplyMinConfidence === "never" ||
        belowMin ||
        evidence.length === 0;
      return { field: f.field, value: f.value, confidence: f.confidence, evidence, requiresValidation };
    });
}
