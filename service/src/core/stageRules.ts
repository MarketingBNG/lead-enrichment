import { ACTIVE_STAGES, type DiscoveryFacts, type Opportunity, type OpportunityStage } from "../schemas/canonical.js";
import type { PolicyConfig } from "../config/schema.js";
import { getPath, isMissingValue } from "./rules.js";

export const PIPELINE: readonly OpportunityStage[] = [
  "discovery", "qualified_opportunity", "demo_presentation", "proposal", "negotiation", "won",
];

function buildTransitions(): Record<OpportunityStage, readonly OpportunityStage[]> {
  const t: Record<string, OpportunityStage[]> = {};
  PIPELINE.forEach((s, i) => {
    const forward = PIPELINE.slice(i + 1);
    t[s] = ACTIVE_STAGES.includes(s) ? [...forward, "lost"] : [...forward];
  });
  t.won = ["delivery_in_progress"];
  t.delivery_in_progress = ["delivery_completed"];
  t.delivery_completed = ["deal_complete"];
  t.deal_complete = [];
  t.lost = ["discovery"];
  return t as Record<OpportunityStage, readonly OpportunityStage[]>;
}

/** Allowed stage moves (spec §6.2). Backward moves inside the pipeline are not allowed. */
export const ALLOWED_TRANSITIONS: Readonly<Record<OpportunityStage, readonly OpportunityStage[]>> = buildTransitions();

/** Records on a legacy (unmapped) stage may enter the canonical pipeline at any active stage or lost. */
export const FROM_LEGACY: readonly OpportunityStage[] = [...ACTIVE_STAGES, "lost"];

export function isAllowedTransition(from: OpportunityStage | null, to: OpportunityStage): boolean {
  return from === null ? FROM_LEGACY.includes(to) : ALLOWED_TRANSITIONS[from].includes(to);
}

/** Dotted evidence paths required for `to` that are empty on the opportunity. */
export function missingEvidence(opp: Opportunity, to: OpportunityStage, stageEvidence: Record<string, string[]>): string[] {
  return (stageEvidence[to] ?? []).filter((p) => isMissingValue(getPath(opp, p)));
}

export interface TransitionCheck { ok: boolean; missing: string[]; reason?: string }

export function canTransition(opp: Opportunity, to: OpportunityStage, policy: Pick<PolicyConfig, "stageEvidence">): TransitionCheck {
  if (opp.stage === to) return { ok: false, missing: [], reason: `already in ${to}` };
  if (!isAllowedTransition(opp.stage, to)) {
    return { ok: false, missing: [], reason: `transition ${opp.stage ?? "legacy"} -> ${to} is not allowed` };
  }
  const missing = missingEvidence(opp, to, policy.stageEvidence);
  return missing.length ? { ok: false, missing, reason: "missing required evidence" } : { ok: true, missing: [] };
}

export interface StageSignals {
  proposalSent: boolean;
  demoDone: boolean;
  termsDiscussed: boolean;
  commitment: boolean;
  lostSignal: boolean;
}

const rank = (s: OpportunityStage | null): number => (s === null ? -1 : PIPELINE.indexOf(s));

/**
 * Suggest (never apply) the furthest forward stage supported by the signals.
 * Returns null when nothing suggests a move or the record is outside the active pipeline.
 */
export function inferStageCandidate(
  opp: Opportunity,
  facts: Partial<DiscoveryFacts>,
  signals: StageSignals,
): { to: OpportunityStage; evidence: string } | null {
  const from = opp.stage;
  const active = from === null || ACTIVE_STAGES.includes(from);
  if (!active) return null;
  if (signals.lostSignal) return { to: "lost", evidence: "Prospect signalled the deal is lost or not proceeding." };

  const merged: Partial<DiscoveryFacts> = { ...opp.discovery, ...facts };
  const cur = rank(from);
  const candidates: { to: OpportunityStage; ok: boolean; evidence: string }[] = [
    { to: "won", ok: signals.commitment && cur >= rank("proposal"), evidence: "Customer gave a verbal or written commitment." },
    { to: "negotiation", ok: signals.termsDiscussed && cur >= rank("demo_presentation"), evidence: "Commercial terms were discussed." },
    { to: "proposal", ok: signals.proposalSent, evidence: "A proposal was sent." },
    { to: "demo_presentation", ok: signals.demoDone, evidence: "A demo or presentation took place." },
    {
      to: "qualified_opportunity",
      ok: !isMissingValue(merged.problemStatement) && !isMissingValue(merged.useCase) && !!merged.timeline &&
        (merged.budgetSignal === "mentioned" || merged.budgetSignal === "confirmed"),
      evidence: "Problem, use case, timeline and budget signal are captured.",
    },
    { to: "discovery", ok: from === null && !isMissingValue(merged.problemStatement), evidence: "A discovery conversation captured the problem." },
  ];
  for (const c of candidates) {
    if (c.ok && rank(c.to) > cur && isAllowedTransition(from, c.to)) return { to: c.to, evidence: c.evidence };
  }
  return null;
}
