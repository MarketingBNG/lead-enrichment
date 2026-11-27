/**
 * Plain-language state of a lead's research and enrichment, kept free of React and imports so it can be unit-tested.
 * Rule: never imply a lead was researched when it was not, and never say "Enriched" when no phone or email was found.
 */

export const SKIP_SHORT = "Research skipped · not enough info";
export const SKIP_TITLE = "Research skipped: not enough info";

type SkipInput = { status?: string; formOnly?: boolean; individual?: boolean; noCompany?: boolean; gate?: string | null; reasons?: string[] } | null | undefined;

/** Set when the lead was judged from the form alone (no AI research ran). `ready` = it still counts as ready to call. */
export function researchSkip(r: SkipInput): { ready: boolean; reason: string } | null {
  if (!r || !r.formOnly) return null;
  const reasons = r.reasons ?? [];
  const noCompany = r.noCompany ?? (reasons.includes("insufficient_data") ? true : undefined);
  const reason = reasons.includes("name_unreadable") ? "no readable name"
    : reasons.includes("junk_lead") ? "the lead details are not real"
      : r.individual || reasons.includes("insufficient_data") || reasons.includes("no_real_company") || reasons.includes("generic_company")
        ? (noCompany === false ? "the company name is not a real company and there is no website to research" : "no company name and no website to research")
        : "too little information to research";
  return { ready: r.gate === "pass", reason };
}

type EnrichInput = { status?: string; lastEnrichedAt?: string | null } | null | undefined;

/** lastEnrichedAt is only set when a provider gave an email or phone. A finished run without one is "Enriched · no contact found". */
export function enrichmentState(e: EnrichInput): "pending" | "contact" | "no_contact" | "not_found" | "none" {
  if (e?.status === "requested") return "pending";
  if (e?.lastEnrichedAt) return "contact";
  if (e?.status === "done") return "no_contact";
  if (e?.status === "not_found") return "not_found";
  return "none";
}

export const NO_CONTACT_LABEL = "Enriched · no contact found";
