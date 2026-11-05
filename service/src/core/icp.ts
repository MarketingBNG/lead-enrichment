import type { EnrichedLeadInput, Priority } from "../schemas/canonical.js";
import type { IcpConfig } from "../config/schema.js";
import { evalRule, type Rule } from "./rules.js";
import { validateRequired } from "./normalize.js";

export interface IcpResult {
  qualified: boolean;
  score: number;
  priority: Priority;
  failedGates: { name: string; reason: string }[];
  matchedSignals: string[];
  missingRequired: string[];
}

export function priorityFor(score: number, cfg: Pick<IcpConfig, "priority">): Priority {
  if (score >= cfg.priority.P1) return "P1";
  if (score >= cfg.priority.P2) return "P2";
  return "P3";
}

export function scoreIcp(input: EnrichedLeadInput, cfg: IcpConfig): IcpResult {
  const missingRequired = validateRequired(input, cfg.requiredFields);
  const failedGates = cfg.hardGates
    .filter((g) => !evalRule(g as Rule, input))
    .map((g) => ({ name: g.name, reason: g.failReason }));
  const matched = cfg.signals.filter((s) => evalRule(s as Rule, input));
  const score = Math.max(0, Math.min(100, matched.reduce((sum, s) => sum + s.weight, 0)));
  return {
    qualified: failedGates.length === 0 && missingRequired.length === 0 && score >= cfg.qualifyThreshold,
    score,
    priority: priorityFor(score, cfg),
    failedGates,
    matchedSignals: matched.map((s) => s.name),
    missingRequired,
  };
}
