/**
 * Two-source rule. A fact the gate relies on counts as verified only with 2+ independent websites (different
 * registrable domains) or, for the company itself, an official registry record. A "yes" with fewer sources becomes
 * "likely"; overall confidence is capped by how much was verified. Pure; never invents evidence.
 */
import type { ResearchLlmData, VerificationCheck } from "../schemas/research.js";

/** "https://www.in.linkedin.com/x" -> "linkedin.com"; handles 2-part public suffixes like co.in / com.au. */
export function siteOf(url: string): string | null {
  let host: string;
  try { host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase(); } catch { return null; }
  const parts = host.split(".").filter(Boolean);
  if (parts.length < 2) return null;
  const twoPart = /^(co|com|org|net|gov|ac|edu|gen|firm|ind)$/.test(parts[parts.length - 2]!) && parts[parts.length - 1]!.length === 2;
  return parts.slice(twoPart ? -3 : -2).join(".");
}

export function independentSites(urls: Array<string | null | undefined>): number {
  return new Set(urls.map((u) => (u ? siteOf(u) : null)).filter(Boolean)).size;
}

export function applyTwoSourceRule(o: ResearchLlmData): ResearchLlmData & { check: VerificationCheck } {
  const v = o.verification;
  const registry = v.registry.found === "yes" && !!v.registry.url;
  const enough = (urls: string[]) => independentSites(urls) >= 2;
  const verified: VerificationCheck["verified"] = [];
  const downgraded: VerificationCheck["downgraded"] = [];

  if (o.company.found && (registry || enough(v.companySources))) verified.push("company");
  const presence = (key: "usPresence" | "indiaPresence", urls: string[]) => {
    const val = o.company[key];
    if (val !== "yes" && val !== "likely") return val;
    if (val === "yes" && enough(urls)) { verified.push(key); return val; }
    // No source at all: an unproven claim counts as unknown (no points), one source: likely.
    if (urls.length === 0) { downgraded.push(key); return "unknown" as const; }
    if (val === "yes") downgraded.push(key);
    return "likely" as const;
  };
  const usPresence = presence("usPresence", v.usPresenceSources);
  const indiaPresence = presence("indiaPresence", v.indiaPresenceSources);
  let decisionMaker = o.poc.decisionMaker;
  if (decisionMaker === "yes") {
    if (enough(v.pocRoleSources)) verified.push("pocRole");
    else { downgraded.push("pocRole"); decisionMaker = "likely"; }
  }

  // Confidence is earned: high needs the company + POC role verified; nothing verified = low.
  const order = { low: 0, medium: 1, high: 2 } as const;
  const earned = verified.includes("company") && verified.includes("pocRole") ? "high" : verified.length ? "medium" : "low";
  const confidence = order[o.confidence] <= order[earned] ? o.confidence : earned;

  return {
    ...o,
    company: { ...o.company, usPresence, indiaPresence },
    poc: { ...o.poc, decisionMaker },
    confidence,
    check: { verified, downgraded, registry, aiConfidence: o.confidence },
  };
}
