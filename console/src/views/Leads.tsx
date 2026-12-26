import { useEffect, useRef, useState, type FormEvent } from "react";
import { AssignmentCard } from "./Calls";
import { ResearchBrief } from "./LeadDetail";
import { OUTCOME_LABEL } from "../allocation";
import { ChevronLeft, ChevronRight, ExternalLink, Loader2, Mail, Phone, RefreshCw, Search, Plus, SlidersHorizontal, Sparkles, Telescope, X, ArrowDownUp, MoreHorizontal } from "lucide-react";
import { DateFilter } from "./DateFilter";
import { api } from "../api";
import { href, navigate, useRoute } from "../router";
import type { BulkResult, DmClass, EnqueueResult, EnrichmentUsage, EvaluateResult, LeadRow, Me, ResearchSummary } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SortHead, useSort, type SortState } from "@/components/ui/sort-head";
import { BottomSheetContent, Dialog, DialogDescription, DialogTitle, SidePanelContent } from "@/components/ui/dialog";
import { bestContact, LocalTimeChip, MobileContactBar, telNumber, whatsappNumber } from "../contact";
import { MessageCircle } from "lucide-react";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuItem, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { lastContactLabel } from "../lastContact";
import { BeforeYouCall } from "./BeforeYouCall";
import { SeenBefore } from "./SeenBefore";
import { zohoLeadUrl } from "../zoho";
import { enrichmentState, NO_CONTACT_LABEL, researchSkip, SKIP_SHORT, SKIP_TITLE } from "../researchState";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** Re-runs `reload` every `ms` while `active` (research or enrichment still running), so the page updates itself. */
export function usePollWhile(active: boolean, reload: () => void, ms = 4000) {
  const fn = useRef(reload);
  fn.current = reload;
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => fn.current(), ms);
    return () => clearInterval(t);
  }, [active, ms]);
}

export const PROVIDER_LABEL: Record<string, string> = { apollo: "Apollo", clay: "Clay" };

/** Same rule as the service: lead forms turn Hindi/decorative letters into "?" before Zoho stores them. */
export function isUnreadableName(name: string): boolean {
  const t = name.trim();
  if (!t) return false;
  if ((t.match(/\?/g) ?? []).length >= 2) return true;
  return (t.match(/\p{L}/gu) ?? []).length / t.replace(/\s/g, "").length < 0.5;
}

export function leadName(l: Pick<LeadRow, "firstName" | "lastName"> & { email?: string }): string {
  const n = [l.firstName, l.lastName].filter(Boolean).join(" ");
  if (n && isUnreadableName(n)) {
    const hint = l.email?.split("@")[0];
    return hint ? `Name unreadable (${hint})` : "Name unreadable in Zoho";
  }
  return n || "(no name)";
}

function usedFor(u: EnrichmentUsage, provider: string, bucket?: string): number {
  return u.used.filter((x) => x.provider === provider && (!bucket || x.bucket === bucket)).reduce((a, x) => a + x.used, 0);
}

/** True when every active provider has used its on-demand cap today. */
export function onDemandCapped(u?: EnrichmentUsage): boolean {
  if (!u || u.providers.length === 0) return false;
  return u.providers.every((p) => usedFor(u, p, "on_demand") >= u.caps.on_demand);
}

const PART_LABEL: Record<string, string> = {
  company: "Company facts", poc: "Contact verdict", decisionMakers: "Decision makers", financeHead: "Finance head", triggers: "Triggers", outreach: "Outreach",
};
/** Overall and per-part accuracy from reps' thumbs up / down. null until someone has given feedback. */
export function accuracyOf(u?: EnrichmentUsage): { pct: number; n: number; parts: string[] } | null {
  const acc = u?.research?.accuracy;
  if (!acc) return null;
  let c = 0, n = 0;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(acc)) {
    const t = v.correct + v.wrong;
    if (!t) continue;
    c += v.correct; n += t;
    parts.push(`${PART_LABEL[k] ?? k}: ${Math.round((100 * v.correct) / t)}% (${v.correct}/${t})`);
  }
  return n ? { pct: Math.round((100 * c) / n), n, parts } : null;
}

export function usageTooltip(u?: EnrichmentUsage): string {
  if (!u) return "";
  if (u.providers.length === 0) return "Apollo and Clay are not connected. Ask an admin to set them up.";
  return u.providers
    .map((p) => `${PROVIDER_LABEL[p] ?? p}: by hand ${usedFor(u, p, "on_demand")}/${u.caps.on_demand}, new leads ${usedFor(u, p, "new")}/${u.caps.new}, old leads ${usedFor(u, p, "backfill")}/${u.caps.backfill}`)
    .join("\n") + `\nDaily limits reset at 5:30 AM India time (today is ${u.day}).`
    + (u.research?.enabled
      ? `\nResearch (${u.research.model}): ${u.research.usedThisMonth}/${u.research.caps.monthly} this month; today by hand ${usedFor(u, "research", "on_demand")}/${u.research.caps.on_demand}, new leads ${usedFor(u, "research", "new")}/${u.research.caps.new}, old leads ${usedFor(u, "research", "backfill")}/${u.research.caps.backfill}.`
      : "")
    + (u.strategy === "waterfall" ? "\nApollo runs first; Clay only when Apollo finds nothing or key fields are missing." : "")
    + ((a) => (a ? `\nAI accuracy from reps' 👍/👎:\n${a.parts.map((p) => `• ${p}`).join("\n")}` : ""))(accuracyOf(u));
}

/** Wraps a (possibly disabled) control in a tooltip; the span keeps hover working on disabled buttons. */
export function WithTip({ tip, children }: { tip?: string; children: React.ReactNode }) {
  if (!tip) return <>{children}</>;
  return (
    <Tooltip>
      <TooltipTrigger asChild><span className="inline-flex" tabIndex={-1}>{children}</span></TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

/** Hover on desktop, tap on phones (hover doesn't exist on touch). Esc / tap outside closes. */
export function TapTip({ tip, children }: { tip: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <button type="button" aria-label={tip} onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}
          className="cursor-help text-left underline decoration-dotted decoration-muted-foreground/50 underline-offset-4 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent onPointerDownOutside={() => setOpen(false)}>{tip}</TooltipContent>
    </Tooltip>
  );
}

/** Credits used (Apollo / Clay today, research this month) and AI accuracy, as badges. In the account menu for managers and admins. */
export function UsageBadges({ usage }: { usage: EnrichmentUsage }) {
  if (usage.providers.length === 0) return <Badge tone="warn">Enrichment off: no provider configured</Badge>;
  const total = usage.caps.new + usage.caps.backfill + usage.caps.on_demand;
  const au = usage.research?.audit;
  const a = accuracyOf(usage);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {usage.providers.map((p) => {
        const used = usedFor(usage, p);
        return (
          <Badge key={p} tone={used >= total ? "danger" : used >= total * 0.8 ? "warn" : "neutral"}>
            {PROVIDER_LABEL[p] ?? p} {used}/{total}
          </Badge>
        );
      })}
      {usage.research?.enabled && (
        <Badge tone={!usage.research.available || usage.research.paused ? "warn" : usage.research.usedThisMonth >= usage.research.caps.monthly ? "danger" : "neutral"}>
          {!usage.research.available ? "Research off (no AI key)" : usage.research.paused ? "Research paused by a manager" : `Research ${usage.research.usedThisMonth}/${usage.research.caps.monthly} this month`}
        </Badge>
      )}
      {au && au.pct !== null && (
        <span title={`Weekly AI fact check (${new Date(au.at).toLocaleDateString()}): ${au.sampled} leads, ${au.confirmed} claims confirmed, ${au.contradicted} wrong, ${au.unverified} could not be checked.${au.wrong.length ? "\nWrong:\n" + au.wrong.slice(0, 5).map((w) => `• ${w.claim} (${w.note})`).join("\n") : ""}`}>
          <Badge tone={au.pct >= 90 ? "ok" : au.pct >= 75 ? "warn" : "danger"}>Weekly fact check: {au.pct}% correct</Badge>
        </span>
      )}
      {a && <Badge tone={a.pct >= 85 ? "ok" : a.pct >= 70 ? "warn" : "danger"}>AI accuracy {a.pct}% ({a.n} rep ratings)</Badge>}
    </div>
  );
}

export function EnrichmentBadge({ status, lastEnrichedAt }: { status?: string; lastEnrichedAt?: string | null }) {
  if (status === "requested") return <Badge tone="info">Finding contact…</Badge>;
  if (lastEnrichedAt) return <Badge tone="ok">Enriched {fmtDate(lastEnrichedAt)}</Badge>;
  if (status === "done") return <Badge tone="warn">{NO_CONTACT_LABEL}</Badge>;
  if (status === "not_found") return <Badge>No contact found</Badge>;
  return <Badge>Not enriched</Badge>;
}

export function enqueueMessage(r: EnqueueResult): string {
  switch (r.status) {
    case "queued": {
      const names = r.providers.filter((p) => p.status === "queued").map((p) => PROVIDER_LABEL[p.provider] ?? p.provider);
      return `Queued for ${names.join(" and ") || "enrichment"}.`;
    }
    case "capped": return "Today's enrichment cap is reached. Try again tomorrow.";
    case "user_capped": return "You've reached your own enrichment limit for today. Try again tomorrow.";
    case "too_soon": return "This lead was enriched in the last 3 days. Try again after that.";
    case "skipped_recent": return "Enriched recently; skipped to save credits.";
    case "already_requested": return "Already requested today.";
    case "excluded": return "Leads with this Zoho status (for example Dead Lead) are not enriched.";
    case "no_providers": return "No enrichment provider is configured.";
    case "not_found": return "Lead not found in Zoho.";
    case "research_required": return "Research this lead first. Credits are only spent on leads that pass.";
    case "gate_hold": return `Held: ${uniqReasons(r.gate?.reasons).map(reasonLabel).join(", ") || "not worth calling yet"}. A manager can still use "Enrich anyway".`;
    default: return `Could not start (${String(r.status).replace(/_/g, " ")}). Try again.`;
  }
}

export const REASON_LABEL: Record<string, string> = {
  not_decision_maker: "not a decision maker",
  dm_unknown: "role unknown",
  influencer: "influencer, not the buyer",
  insufficient_data: "no company or domain",
  off_service: "came from a trademark or hiring campaign (a service we do not sell)",
  job_seeker: "job seeker or student",
  pre_score_below_min: "low fit score",
  company_not_found: "company not found",
  research_failed: "research failed (a manager can run it again)",
  apollo_title_conflict: "Apollo lists a junior title; check the role",
  apollo_says_senior: "Apollo lists this person as founder / CEO / director; check the role",
  apollo_knows_company: "research did not find the company, but Apollo lists it; check the company",
  too_large: "company too large",
  public_company: "publicly listed company",
  no_us_presence: "no US presence found",
  no_real_company: "no real company (e.g. self-employed)",
  no_us_link: "no US link found (US presence unknown, no cross-border signs)",
  junk_lead: "junk lead (test record, fake email, city or placeholder as company, or a business name as the person)",
  company_inactive: "company closed per registry (struck off / dissolved)",
  company_status_unclear: "registry status unclear (sources disagree or say nothing clear): check the company",
  company_found_by_name: "no company in Zoho; research found a registered company by the person's name: check it is theirs",
  fact_check_failed: "fact check showed the company is closed or a different business, or its registry record is another company's",
  needs_review: "needs a person to check (details could not be confirmed)",
  name_unreadable: "name unreadable in Zoho: check who this person is",
  "gate:not_job_seeker": "job seeker or student",
  bank_account_only: "not a fit: only wants a US bank account, no India link",
  visa_only: "not a fit: visa / immigration ask only",
  wealth_management_only: "not a fit: wealth management ask only",
  non_profit_or_course: "not a fit: NGO, charity, coaching or course seller",
  no_contact: "no phone or email: nobody to call",
  generic_company: "generic company name (e.g. Self Employed) with a business domain: check",
  domain_mismatch: "website does not match the company name: check",
  local_india_only: "not a fit: small local business selling only in India, no US link",
  website_not_live: "website does not load or is for sale",
  company_mismatch: "research found a different business than the lead's: check who this is",
  big_company_employee: "works at a big company and is not a decision maker there: probably an employee, not a buyer: check",
  research_inconsistent: "the research contradicts itself (e.g. company marked found but the summary says it was not): check",
};
export const SIGNAL_LABEL: Record<string, string> = {
  apollo_knows_company: "Company listed in Apollo", clay_knows_company: "Company listed in Clay", apollo_title_overrides: "Senior title in Apollo", pdl_title: "Title from People Data Labs", clay_title: "Title from Clay",
  bundled_ask: "Bundled / multi-service ask", investor_driven: "Investor or funding requirement", timeline_soon: "Wants to start now / 30 days",
  timeline_exploring: "Only exploring", referral: "Referral", compliance_gap: "Compliance filing gap", incorporation_track: "Wants US company", website_not_live: "Website down", website_coming_soon: "Site coming soon", company_mismatch: "Different company found", source_converts: "Source converts well", source_weak: "Weak source", corporate_email: "Company email", revenue_1m: "Revenue $1M+", revenue_5m: "Revenue $5M+", revenue_over_min: "Revenue over $150k",
  us_hiring: "Hiring in the US", idea_stage_no_site: "Idea stage, no website", individual_track: "Individual (own company / own tax)",
  referral_partner: "Referral partner (CA / lawyer)",
  other_decision_maker: "Decision maker found at the company", find_decision_maker: "Strong company: find the decision maker", big_employer: "Big employer",
};
export const SERVICE_LABEL: Record<string, string> = {
  incorporation: "Incorporation", tax_accounting: "Tax & accounting", virtual_office: "Virtual office", compliance: "Compliance",
  bank_account: "Bank account", canada: "Canada", cfo: "CFO", all: "All services",
};
export const SOURCE_LABEL: Record<string, string> = {
  meta: "Meta", linkedin: "LinkedIn", google: "Google", website: "Website", landing_page: "Landing page", referral: "Referral",
  calendly: "Calendly", event: "Event", call: "Call", other: "Other", unknown: "Unknown",
};
/** 1–3 word tag for table cells; the full REASON_LABEL shows on hover. */
const REASON_SHORT: Record<string, string> = {
  not_decision_maker: "Not decision maker", dm_unknown: "Role unknown", influencer: "Influencer, not buyer",
  insufficient_data: "Missing company", off_service: "Not our service", job_seeker: "Job seeker", "gate:not_job_seeker": "Job seeker",
  pre_score_below_min: "Low fit score", company_not_found: "Company not found", research_failed: "Research failed",
  apollo_title_conflict: "Check role (Apollo: junior)", apollo_says_senior: "Check role (Apollo: senior)", apollo_knows_company: "Check company (in Apollo)", too_large: "Too large", public_company: "Public company",
  no_us_presence: "No US presence", no_real_company: "No real company", no_us_link: "No US link",
  junk_lead: "Junk lead", company_inactive: "Company closed", company_status_unclear: "Check company status", company_found_by_name: "Check company (found by name)", fact_check_failed: "Failed fact check",
  needs_review: "Needs a person to check", name_unreadable: "Name unreadable", bank_account_only: "Bank account only",
  visa_only: "Visa only", wealth_management_only: "Wealth mgmt only", non_profit_or_course: "NGO / course",
  no_contact: "No contact", generic_company: "Generic company name", domain_mismatch: "Website ≠ company", local_india_only: "Local, India only", website_not_live: "Website down", company_mismatch: "Different company found",
  big_company_employee: "Big-company employee", research_inconsistent: "Research contradicts itself",
};
export const reasonShort = (r: string) => REASON_SHORT[r] ?? reasonTitle(r);
export const reasonLabel = (r: string) => REASON_LABEL[r] ?? r.replace(/_/g, " ");
/** Reason codes with the same label shown once (e.g. job_seeker and gate:not_job_seeker). */
export const uniqReasons = (rs: string[] = []) => { const seen = new Set<string>(); return rs.filter((r) => {
  if (r === "needs_review" && rs.includes("dm_unknown")) return false; /* "Role unknown" already says a person checks it */ const k = reasonLabel(r); if (seen.has(k)) return false; seen.add(k); return true; }); };
/** Same, starting with a capital letter (table cells and lists). */
export const reasonTitle = (r: string) => { const s = reasonLabel(r); return s.charAt(0).toUpperCase() + s.slice(1); };
export const DM_LABEL: Record<DmClass, string> = {
  decision_maker: "Decision maker", influencer: "Influencer", not_decision_maker: "Not a decision maker", unknown: "Role unknown",
};
/** P1/P2/P3 from the pre-score shown to sales as tier A/B/C. */
export const tierOf = (p?: string | null) => (p === "P1" ? "A" : p === "P2" ? "B" : p === "P3" ? "C" : undefined);
/** The server's short tier-reason words, said plainly on screen (old research rows keep the old words, so this maps both). */
const TIER_WORDS: Array<[string, string]> = [
  ["no strong signal (good fit only)", "no strong buying signal (fit alone is not enough)"],
  ["company not proven (no registry match or live site)", "company not verified (not in a company registry and no working website)"],
  ["role not backed by 2 sources", "job title confirmed by only 1 source (2 needed)"],
  ["still contactable", "nothing strong in its favour yet"],
  ["clear service need", "good fit"],
  ["fit score below Tier A", "fit score too low for Tier A"],
  ["weak fit", "poor fit for our services"],
  ["low fit score", "fit score too low"],
];
export const plainTierReason = (s?: string | null): string | undefined => (s ? TIER_WORDS.reduce((t, [a, b]) => t.split(a).join(b), s) : undefined);

export const TRIGGER_LABEL: Record<string, string> = {
  funding: "Raised funding", finance_hiring: "Hiring in finance", us_expansion: "US expansion", india_expansion: "India expansion",
  leadership_change: "Finance leadership change", compliance_issue: "Compliance issue", compliance_gap: "Compliance filing gap", us_hiring: "Hiring in the US", acquisition: "Acquisition", other: "Other trigger",
};

/** Buying-trigger, no-finance-head and decision-maker count chips next to the gate badge. */
export function SignalChips({ research }: { research?: ResearchSummary }) {
  if (!research) return null;
  const t = research.triggers ?? [];
  return (
    <span className="ml-1 inline-flex flex-wrap gap-1.5 align-middle">
      {t.length > 0 && <WithTip tip={t.map((x) => `• ${TRIGGER_LABEL[x] ?? x}`).join("\n")}><Badge tone="info">{t.length} buying signal{t.length > 1 ? "s" : ""}</Badge></WithTip>}
      {research.noFinanceHead && <Badge tone="info">No CFO in house</Badge>}
      {(research.decisionMakers ?? 0) > 0 && <Badge tone="neutral">{research.decisionMakers} decision maker{research.decisionMakers! > 1 ? "s" : ""} found</Badge>}
    </span>
  );
}

export function GateBadge({ research }: { research?: ResearchSummary }) {
  if (!research || research.status === "none") return <span className="text-xs text-muted-foreground">Not researched</span>;
  if (research.status === "requested" && !research.gate) return <Badge tone="info" className="whitespace-nowrap">Researching…</Badge>;
  const skip = researchSkip(research);
  if (research.gate === "pass" && skip) {
    const tier = tierOf(research.priority);
    return <TapTip tip={`No AI research was run: ${skip.reason}.\nTier${tier ? ` ${tier}` : ""} and fit score come from the form answers only.`}><Badge tone="warn" className="whitespace-normal">{tier ? `Tier ${tier} · ` : ""}{SKIP_SHORT}</Badge></TapTip>;
  }
  if (research.gate === "pass") {
    const tier = tierOf(research.priority);
    return <Badge tone="ok">{tier ? `Tier ${tier} · ` : ""}Fit {research.preScore ?? "?"}{research.dm === "decision_maker" ? " · Decision maker" : ""}</Badge>;
  }
  if (research.gate === "hold") {
    const first = research.reasons[0];
    return (
      <WithTip tip={`${skip ? "No AI research was run (held on the form answers).\n" : ""}Held before spending credits:\n${uniqReasons(research.reasons).map((r) => `• ${reasonLabel(r)}`).join("\n")}`}>
        <Badge tone={research.status === "failed" ? "danger" : "warn"} className="max-w-full whitespace-normal text-left">Held: {first ? reasonLabel(first) : "not worth calling yet"}</Badge>
      </WithTip>
    );
  }
  if (research.status === "failed") return <Badge tone="danger" className="whitespace-nowrap">Research failed</Badge>;
  return <span className="text-xs text-muted-foreground">—</span>;
}

/** Plain-language list of what holds a lead, from the live config. */
export function gateRules(u?: EnrichmentUsage): string[] {
  const g = u?.gate;
  if (!g?.enabled) return [];
  return [
    "The contact is not a decision maker (owner, founder, director, CXO or head of finance)" + (g.treatUnknownDmAs === "hold" ? ", or the role cannot be verified" : ""),
    `Fit score below ${g.minPreScore} out of 100`,
    ...(g.requireUsPresence ? ["Research found clear evidence of no US presence (India-only). If US presence is just unknown, the lead still passes"] : []),
    ...(g.maxEmployees ? [`More than ${g.maxEmployees.toLocaleString()} employees (they usually have an in-house finance team)`] : []),
    ...(g.holdPublicCompanies ? ["Publicly listed company"] : []),
    "No company or website, or a job seeker or student",
  ];
}

export function GateRules({ usage }: { usage?: EnrichmentUsage }) {
  const rules = gateRules(usage);
  if (rules.length === 0) return null;
  return (
    <details className="mb-4 rounded-md border bg-card p-3 text-sm">
      <summary className="cursor-pointer font-medium">When is a lead held before spending Apollo or Clay credits?</summary>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">{rules.map((r) => <li key={r}>{r}</li>)}</ul>
      <p className="mt-2 text-xs text-muted-foreground">A manager can still enrich a held lead with "Enrich anyway". It is recorded with their name.</p>
    </details>
  );
}

export function evaluateMessage(r: EvaluateResult): string {
  switch (r.status) {
    case "queued": return "Researching the company and contact. Credits are spent only if the lead passes.";
    case "held": return `Held: ${uniqReasons(r.gate?.reasons).map(reasonLabel).join(", ")}. No credits spent.`;
    case "passed": return r.enrichment ? `Ready to call. ${enqueueMessage(r.enrichment)}` : "Ready to call.";
    case "research_capped": return r.paused ? "Research is paused by a manager. It starts again when they resume it." : "Research limit reached for now (daily or monthly). Try again later.";
    case "skipped_recent": return "Researched recently; skipped to save cost.";
    case "already_requested": return "Already researched today.";
    case "excluded": return "Leads with this Zoho status (for example Dead Lead) are not researched.";
    case "not_found": return "Lead not found in Zoho.";
    default: return `Could not start (${String(r.status).replace(/_/g, " ")}). Try again.`;
  }
}

export function toastEvaluate(r: EvaluateResult) {
  const m = evaluateMessage(r);
  toastOk(r.status === "queued" || r.status === "passed" ? "Research started" : "Research", m);
}

/** Toast for an enqueue result: queued is a success, everything else is informational. */
export function toastEnqueue(r: EnqueueResult) {
  const m = enqueueMessage(r);
  if (r.status === "queued") toastOk("Enrichment queued", m);
  else toastOk("Enrichment not queued", m);
}

/** Research first; Enrich only for passed leads; "Enrich anyway" overrides a hold (audited). */
export function LeadActions({ lead, usage, onDone, compact = true, canOverride = false }: { lead: LeadRow; usage?: EnrichmentUsage; onDone: () => void; compact?: boolean; /** Manager or admin: may enrich a held lead and research a skipped one. */ canOverride?: boolean }) {
  const [busy, setBusy] = useState<"research" | "enrich" | null>(null);
  const [msg, setMsg] = useState<string>();
  const gateOn = usage?.gate?.enabled ?? false;
  const r = lead.research;
  const capped = onDemandCapped(usage);
  const off = usage !== undefined && usage.providers.length === 0;
  const enriching = lead.enrichment?.status === "requested";
  const [excluded, setExcluded] = useState(false);
  const run = async (kind: "research" | "enrich", override = false) => {
    setBusy(kind); setMsg(undefined);
    try {
      if (kind === "research") {
        // override here = a manager's "Research anyway" on a lead whose status is normally skipped.
        const x = await api.researchLead(lead.id, override, override);
        setExcluded(x.status === "excluded"); setMsg(evaluateMessage(x)); toastEvaluate(x);
      }
      else { const x = await api.enrichLead(lead.id, { override }); setMsg(enqueueMessage(x)); toastEnqueue(x); }
      onDone();
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); toastError(e, kind === "research" ? "Research failed" : "Enrichment failed"); }
    finally { setBusy(null); }
  };
  const spin = (k: string) => busy === k;
  const researchBtn = (
    <Button size="sm" variant="outline" aria-label={`Research ${leadName(lead)}`} disabled={busy !== null || r?.status === "requested"} onClick={() => run("research")}>
      {spin("research") ? <Loader2 className="animate-spin" /> : <Telescope />}{r?.status === "requested" ? "Researching…" : "Research"}
    </Button>
  );
  const enrichBtn = (label: string, override: boolean) => (
    <WithTip tip={capped ? `Daily on-demand cap reached.\n${usageTooltip(usage)}` : override ? "Spends Apollo/Clay credits even though research held this lead. Recorded with your name." : usageTooltip(usage)}>
      <Button size="sm" variant={override ? "secondary" : "outline"} aria-label={`${label} ${leadName(lead)}`}
        disabled={busy !== null || capped || off || enriching} onClick={() => run("enrich", override)}>
        {spin("enrich") ? <Loader2 className="animate-spin" /> : <Sparkles />}{enriching ? "Enriching…" : label}
      </Button>
    </WithTip>
  );
  let buttons: React.ReactNode;
  // Everyone can enrich a lead that passed research (their own leads, inside the daily limits). A held lead: managers and
  // admins can enrich anyway; a salesperson can research it again.
  if (!gateOn) buttons = enrichBtn("Enrich", false);
  else if (!r || r.status === "none" || r.status === "requested") buttons = researchBtn;
  else if (r.gate === "pass") buttons = enrichBtn("Enrich", false);
  else if (!canOverride) buttons = researchBtn;
  else buttons = <>{enrichBtn("Enrich anyway", true)}{!compact && researchBtn}</>;
  // Say why Enrich is greyed out (a tooltip alone never shows on touch screens).
  const showsEnrich = !gateOn || (!!r && (r.gate === "pass" || (r.gate === "hold" && canOverride)));
  const whyOff = !compact && showsEnrich ? (capped ? "Daily on-demand limit reached." : off ? "No enrichment provider is set up." : enriching ? "Enrichment is already running." : null) : null;
  const anyway = canOverride && excluded && (
    <WithTip tip="This lead's status is normally skipped. Runs research now (and enrichment if it passes). Logged with your name.">
      <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => run("research", true)}>
        {spin("research") ? <Loader2 className="animate-spin" /> : <Telescope />}Research anyway
      </Button>
    </WithTip>
  );
  return (
    <div className="flex flex-wrap items-center gap-2">
      {buttons}{anyway}
      {whyOff && <span className="basis-full text-xs text-muted-foreground">{whyOff}</span>}
      {msg && <span className="text-xs text-muted-foreground" role="status">{msg}</span>}
    </div>
  );
}

/** One plain word for where the lead stands. */
export function Verdict({ research, offService = false }: { research?: ResearchSummary; offService?: boolean }) {
  if (!research || research.status === "none") return <span className="text-sm text-muted-foreground">Not researched</span>;
  if (research.status === "requested") return <Badge tone="info">Researching…</Badge>;
  const skip = researchSkip(research);
  if (research.gate === "pass" && skip) {
    const t = tierOf(research.priority);
    return <TapTip tip={`No AI research was run: ${skip.reason}.`}><Badge tone="warn" className="whitespace-normal">{t ? `Tier ${t} · ` : ""}{SKIP_SHORT}</Badge></TapTip>;
  }
  if (research.gate === "pass") {
    const t = tierOf(research.priority);
    const b = <Badge tone="ok" className="whitespace-nowrap">Ready to call{t ? ` · Tier ${t}` : ""}</Badge>;
    return research.tierReason ? <TapTip tip={plainTierReason(research.tierReason)!}>{b}</TapTip> : b;
  }
  if (research.gate === "hold" && offService && research.status !== "failed") return <TapTip tip="Came from a trademark or hiring campaign (a service we do not sell)"><Badge tone="neutral" className="whitespace-nowrap">Not our service</Badge></TapTip>;
  if (research.gate === "hold") return <Badge tone={research.status === "failed" ? "danger" : "warn"} className="whitespace-nowrap">{research.reviewed === "reject" ? "Held · rejected" : "Held"}</Badge>;
  if (research.status === "failed") return <Badge tone="danger">Research failed</Badge>;
  return <span className="text-sm text-muted-foreground">—</span>;
}

type Factors = { headline: string; rule?: string; good: string[]; bad: string[]; unknown: string[] };

/** Every reason behind the verdict, sorted into what helped, what hurt and what is still unknown. */
export type TitleRole = { title: string; dm: DmClass } | null | undefined;

/** role = the job title from enrichment or Zoho, classified on the server by the gate's title rules; used only when research left the role open. */
export function whyFactors(r: ResearchSummary, role?: TitleRole): Factors {
  const good: string[] = [], bad: string[] = [], unknown: string[] = [];
  const passed = r.gate === "pass";
  const t = tierOf(r.priority);
  const skip = researchSkip(r);
  const headline = passed && skip ? SKIP_TITLE : passed
    ? `Ready to call${t ? ` · Tier ${t}` : ""}${t === "A" ? ": call first" : ""}`
    : r.reviewed === "reject" ? "Held: rejected by a person" : "Held: not worth calling yet";
  if (r.reviewed === "approve") good.push(`Approved by ${r.reviewedBy ?? "a person"}`);
  if (r.reviewed === "reject") bad.push(`Rejected by ${r.reviewedBy ?? "a person"}`);
  if (r.dm === "decision_maker") good.push(skip ? "Decision maker by title or form (research did not check)" : "Decision maker confirmed");
  else if (r.dm === "influencer") unknown.push("Influencer, not the final decision maker");
  else if (r.dm === "not_decision_maker") bad.push("Not a decision maker");
  else if (role?.dm === "decision_maker") good.push(`Decision maker by title: ${role.title}`);
  else if (r.dm === "unknown") unknown.push(role ? `Role not confirmed (title: ${role.title})` : "Role not confirmed");
  for (const x of r.triggers ?? []) good.push(TRIGGER_LABEL[x] ?? x);
  if (r.noFinanceHead) good.push("No in-house CFO or finance head");
  if ((r.decisionMakers ?? 0) > 0 && r.dm !== "decision_maker") good.push(`${r.decisionMakers} decision maker${r.decisionMakers! > 1 ? "s" : ""} found at the company`);
  if (r.formOnly) (r.individual ? unknown : good).push(r.individual ? "No company: individual, from the form" : "Judged from the website form only");
  if (r.companyDoubt) bad.push("Company or website not confirmed");
  // A title that shows a decision maker answers "role unknown": don't also list it as a hurt.
  const titleDm = !r.dm || r.dm === "unknown" ? role?.dm === "decision_maker" : false;
  for (const x of uniqReasons(r.reasons)) if (!(titleDm && /dm_unknown|role_unknown/.test(x))) bad.push(reasonTitle(x));
  if (r.reviewed === "approve") for (const x of r.heldFor ?? []) unknown.push(`Was held for: ${reasonLabel(x)}`);
  if (passed && !(r.triggers ?? []).length && !r.noFinanceHead) unknown.push("No buying signal found");
  const uniq = (a: string[]) => [...new Set(a)];
  const rule = skip ? [`No AI research was run: ${skip.reason}.`, passed && t ? `Tier ${t} is judged from the form answers only.` : "", plainTierReason(r.tierReason) ?? ""].filter(Boolean).join(" ") : plainTierReason(r.tierReason);
  return { headline, rule, good: uniq(good), bad: uniq(bad.filter((b) => !good.includes(b))), unknown: uniq(unknown) };
}

const factorTip = (f: Factors) => [f.headline, f.rule, ...f.good.map((x) => `✓ ${x}`), ...f.bad.map((x) => `✗ ${x}`), ...f.unknown.map((x) => `? ${x}`)].filter(Boolean).join(String.fromCharCode(10));

/** Table cell: the main reason, then how many points helped / hurt (full list on hover or tap). */
const OFF_SERVICE_WHY = "Not our service (trademark or hiring campaign)";
/** Held leads from trademark / hiring campaigns lead with that reason (older research rows do not carry it). */
const withOffService = (f: ReturnType<typeof whyFactors>, research: ResearchSummary, offService: boolean) =>
  offService && research.gate === "hold" && !f.bad.includes(OFF_SERVICE_WHY) ? { ...f, headline: "Not our service: a trademark or hiring campaign lead", rule: undefined, bad: [OFF_SERVICE_WHY, ...f.bad] } : f;
export function Why({ research, role, offService = false }: { research?: ResearchSummary; role?: TitleRole; offService?: boolean }) {
  if (!research || research.status === "none" || (research.status === "requested" && !research.gate)) return <span className="text-muted-foreground">—</span>;
  if (!research.gate) return <span className="text-muted-foreground">—</span>;
  const f = withOffService(whyFactors(research, role), research, offService);
  if (research.gate === "pass" && researchSkip(research)) return <TapTip tip={factorTip(f)}><span className="text-amber-700 dark:text-amber-400">{SKIP_TITLE}</span></TapTip>;
  const lead = research.gate === "pass" ? (f.good[0] ? { ok: true, text: f.good[0] } : null) : (f.bad[0] ? { ok: false, text: f.bad[0] } : null);
  const moreGood = f.good.length - (lead?.ok ? 1 : 0), moreBad = f.bad.length - (lead && !lead.ok ? 1 : 0);
  return (
    <TapTip tip={factorTip(f)}>
      <span className="inline-flex flex-wrap items-center gap-x-1.5">
        {lead ? <span><span className={lead.ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-600 dark:text-red-400"} aria-hidden>{lead.ok ? "✓" : "✗"}</span> {lead.text}</span> : <span className="text-muted-foreground">No strong reason found</span>}
        {moreGood > 0 && <span className="text-xs text-emerald-600 dark:text-emerald-400">+{moreGood} more {moreGood > 1 ? "reasons" : "reason"}</span>}
        {moreBad > 0 && <span className="text-xs text-red-600 dark:text-red-400">{moreBad} {moreBad > 1 ? "concerns" : "concern"}</span>}
      </span>
    </TapTip>
  );
}

function FactorList({ title, items, mark, tone }: { title: string; items: string[]; mark: string; tone: string }) {
  if (!items.length) return null;
  return (
    <div>
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</p>
      <ul className="mt-1 space-y-1">
        {items.map((x) => <li key={x} className="flex gap-2 text-sm"><span className={`shrink-0 font-bold ${tone}`} aria-hidden>{mark}</span><span className="min-w-0 break-words">{x}</span></li>)}
      </ul>
    </div>
  );
}

/** Full lead page: the verdict and every reason behind it, grouped. */
export function WhyCard({ research, role, offService = false }: { research?: ResearchSummary; role?: TitleRole; offService?: boolean }) {
  if (!research || research.status === "none") return <p className="text-sm text-muted-foreground">Not researched yet. Click Research to find out if this lead is worth calling.</p>;
  if (research.status === "requested" && !research.gate) return <Badge tone="info">Researching…</Badge>;
  if (!research.gate) return <Verdict research={research} />;
  const f = withOffService(whyFactors(research, role), research, offService);
  const passed = research.gate === "pass";
  const skipped = passed && !!researchSkip(research);
  const ok = <FactorList title="Helps" items={f.good} mark="✓" tone="text-emerald-600 dark:text-emerald-400" />;
  const no = <FactorList title="Hurts" items={f.bad} mark="✗" tone="text-red-600 dark:text-red-400" />;
  return (
    <section aria-label="Why this lead" className={`rounded-lg border p-4 ${passed && !skipped ? "border-emerald-500/40 bg-emerald-500/5" : "border-amber-500/40 bg-amber-500/5"}`}>
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Why this lead</p>
      <p className="mt-1 text-base font-bold">{f.headline}</p>
      {f.rule && <p className="text-sm text-muted-foreground">{f.rule}</p>}
      <div className="mt-3 space-y-3">
        {passed ? <>{ok}{no}</> : <>{no}{ok}</>}
        <FactorList title="Not sure yet" items={f.unknown} mark="?" tone="text-muted-foreground" />
      </div>
    </section>
  );
}

/** One status badge per lead: the most urgent thing first (researching, closed, follow-up due, waiting to be called, then the research result, then the Zoho status). */
function LeadStatus({ l }: { l: LeadRow }) {
  // The tier always shows beside the status (the research verdict badge already carries it).
  const t = l.research?.gate === "pass" ? tierOf(l.research.priority) : undefined;
  // A call booked in Zoho for a coming day is shown beside the status, whatever that is.
  const later = l.bookedCall?.state === "later" && !l.assignment?.closed ? l.bookedCall.at : null;
  const main = later
    ? <span className="inline-flex flex-wrap items-center gap-1"><LeadStatusMain l={l} /><span title="A call is booked in Zoho; the lead waits until then"><Badge tone="neutral" className="whitespace-normal text-left">Call booked · {fmtDay(later)}, {fmtTime(later)}</Badge></span></span>
    : <LeadStatusMain l={l} />;
  const verdictShown = !!l.research && l.research.status !== "none" && !(l.research.status === "requested" || l.research.rerunning) && !l.closedInZoho && !(l.assignment?.closed && l.assignment.outcome) && !l.followUp?.due && !l.action && !l.research.lastRunFailed;
  if (t && !verdictShown) return <span className="inline-flex flex-wrap items-center gap-1">{main}<Badge tone={t === "A" ? "ok" : t === "B" ? "info" : "neutral"}>Tier {t}</Badge></span>;
  // A lead to call (waiting badge shown): also say what research made of it, so a held or never-researched lead is clear at a glance.
  if (l.action && !verdictShown && !(l.research?.status === "requested" || l.research?.rerunning)) {
    const r = l.research;
    const extra = !r || r.status === "none" ? <span className="text-xs text-muted-foreground">Not researched</span>
      : r.gate === "hold" ? <TapTip tip={`Held by research:\n${uniqReasons(r.reasons).map((x) => `• ${reasonLabel(x)}`).join("\n")}`}><Badge tone="neutral">Held</Badge></TapTip>
      : null;
    if (extra) return <span className="inline-flex flex-wrap items-center gap-1">{main}{extra}</span>;
  }
  return main;
}
/** Needs action: other leads with the same phone number (the person is listed once, as this lead). */
function SameNumber({ n }: { n?: number }) {
  if (!n) return null;
  return <div className="text-xs text-muted-foreground" title="These leads have the same phone number: one call covers them">+{n} other lead{n > 1 ? "s" : ""}, same number</div>;
}
/** A status from a link, in any case or short form ("untouched", "cnr"), as Zoho names it; anything else as given. */
function canonicalStatus(s: string): string {
  const k = s.trim().toLowerCase();
  const short: Record<string, string> = { untouched: "Untouched Lead", cnr: "Not Reachable", "not reachable": "Not Reachable", "follow-up": "Follow-up", followup: "Follow-up", dead: "Dead Lead", "dead lead": "Dead Lead", "untouched lead": "Untouched Lead" };
  return short[k] ?? s;
}
function LeadStatusMain({ l }: { l: LeadRow }) {
  const r = l.research;
  if (r?.status === "requested" || r?.rerunning) return <Badge tone="info">Researching…</Badge>;
  if (l.closedInZoho) return <Badge tone="neutral">Closed in Zoho</Badge>;
  if (l.assignment?.closed && l.assignment.outcome) return <Badge tone="neutral">{OUTCOME_LABEL[l.assignment.outcome]}</Badge>;
  if (l.action?.kind === "update_status" || l.action?.kind === "booked_call") return <ActionBadge a={l.action} />;
  if (l.followUp?.due) return <span title={l.followUp.lastCallAt ? `One call on ${fmtDay(l.followUp.lastCallAt)}, none since` : undefined}><Badge tone="warn">Follow-up due</Badge></span>;
  if (l.action) return <ActionBadge a={l.action} />;
  if (r?.lastRunFailed) return <TapTip tip="The latest re-research failed; this result is from the earlier research."><Badge tone="danger">Re-research failed</Badge></TapTip>;
  if (r && r.status !== "none") return <Verdict research={r} offService={!!l.offService} />;
  return <ZohoStatus lead={l} />;
}

function ContactCell({ lead }: { lead: LeadRow }) {
  if (lead.enrichment?.status === "requested") return <span className="text-xs text-muted-foreground">Finding contact…</span>;
  const found = enrichmentState(lead.enrichment) === "contact";
  const noContact = enrichmentState(lead.enrichment) === "no_contact";
  return (
    <span className="inline-flex flex-col items-start gap-1 text-muted-foreground">
     <span className="inline-flex items-center gap-2">
      <Mail className={`h-4 w-4 ${lead.email ? "text-foreground" : "opacity-30"}`} aria-label={lead.email ? "Has email" : "No email"} />
      {lead.phone && telNumber(lead.phone)
        ? <a href={`tel:${telNumber(lead.phone)}`} onClick={(e) => e.stopPropagation()} title={`Call ${lead.phone}`} aria-label={`Call ${lead.phone}`} className="-m-2 inline-flex h-10 w-10 items-center justify-center rounded-md text-foreground hover:bg-accent hover:text-primary sm:m-0 sm:h-6 sm:w-6"><Phone className="h-4 w-4" /></a>
        : <Phone className="h-4 w-4 opacity-30" aria-label="No phone" />}
     </span>
      {found && <Badge tone="ok">Enriched</Badge>}
      {noContact && <Badge tone="warn" className="max-w-[6rem] whitespace-normal text-left leading-tight sm:max-w-[8rem]">{NO_CONTACT_LABEL}</Badge>}
      {enrichmentState(lead.enrichment) === "not_found" && <span className="text-xs">No contact found</span>}
    </span>
  );
}

/** Phone view: one big call card per lead. Tap the card to open the lead; Call and WhatsApp work without opening it. */
function LeadCard({ l, open, onOpen, selectMode, picked, onPick }: { l: LeadRow; open: boolean; onOpen: () => void; selectMode: boolean; picked: boolean; onPick: () => void }) {
  const phone = l.phone && telNumber(l.phone) ? l.phone : undefined;
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  const why = l.research && l.research.gate ? <Why research={l.research} role={l.titleRole} offService={!!l.offService} /> : null;
  return (
    <div role="button" tabIndex={0} aria-label={`Open ${leadName(l)}`} onClick={() => (selectMode ? onPick() : onOpen())}
      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); selectMode ? onPick() : onOpen(); } }}
      className={`rounded-lg border bg-card p-3 shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${open || picked ? "border-primary bg-accent/50" : ""}`}>
      <div className="flex items-start gap-3">
        {selectMode && <div className="-m-1 p-1" onClick={stop}><Checkbox aria-label={`Select ${leadName(l)}`} className="h-6 w-6" checked={picked} onCheckedChange={onPick} /></div>}
        <div className="min-w-0 flex-1">
          <div className="break-words text-base font-semibold leading-snug">{leadName(l)}</div>
          <div className="break-words text-sm text-muted-foreground">{l.company || "No company"}{l.title ? ` · ${l.title}` : ""}</div>
          <SameNumber n={l.sameNumber} />
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <LeadStatus l={l} />
        <LocalTimeChip className="inline-flex max-w-full" phone={phone} country={l.country} />
      </div>
      {why && <div className="mt-1.5 text-sm" onClick={stop}>{why}</div>}
      <div className="mt-1.5 text-xs text-muted-foreground">{lastContactLabel(l.lastActivityAt)}</div>
      <div className="mt-3 grid grid-cols-2 gap-2" onClick={stop}>
        {phone ? (
          <>
            <Button variant="default" className="h-11 min-h-[44px]" asChild><a href={`tel:${telNumber(phone)}`}><Phone />Call</a></Button>
            <Button variant="outline" className="h-11 min-h-[44px]" asChild><a href={`https://wa.me/${whatsappNumber(phone)}`} target="_blank" rel="noopener noreferrer"><MessageCircle />WhatsApp</a></Button>
          </>
        ) : <p className="col-span-2 text-sm text-muted-foreground">No phone yet. Tap the card to find a contact.</p>}
      </div>
    </div>
  );
}


/** "3 of 12" with Previous / Next over the leads in the list as shown (tab, filters, sort, page). j/k or arrow keys on desktop. */
function LeadNav({ ids, current, onGo }: { ids: string[]; current: string; onGo: (id: string) => void }) {
  const i = ids.indexOf(current);
  const prev = i > 0 ? ids[i - 1] : undefined, nextId = i >= 0 && i < ids.length - 1 ? ids[i + 1] : undefined;
  const go = useRef(onGo); go.current = onGo;
  const p = useRef<string | undefined>(); p.current = prev;
  const n = useRef<string | undefined>(); n.current = nextId;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.defaultPrevented) return;
      if (!window.matchMedia("(min-width: 640px)").matches) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.closest('[role="tab"],[role="slider"],[role="listbox"],[role="menu"]'))) return;
      const k = e.key;
      const target = k === "ArrowRight" ? n.current : k === "ArrowLeft" ? p.current : undefined;
      if (target) { e.preventDefault(); go.current(target); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // No bar: left / right arrow keys move to the previous / next lead.
  return null;
}

/** Lead details beside the list (Apollo/Attio style): no page change, Esc closes. */
function LeadPanel({ id, row, usage, onChanged, inline = false, canManage = false }: { id: string; row?: LeadRow; usage?: EnrichmentUsage; onChanged: () => void; inline?: boolean; canManage?: boolean }) {
  const Title = inline ? "h2" : DialogTitle;
  const Desc = inline ? "p" : DialogDescription;
  const d = useAsync(() => api.getLead(id), [id]);
  const running = d.data?.research?.latest?.status === "requested" || d.data?.history[0]?.status === "requested" || row?.research?.status === "requested";
  usePollWhile(!!running, d.refresh); // quiet: the open panel keeps its scroll and shows the result when research finishes
  if (!d.data) return <div className="p-6"><Title className="sr-only">Lead</Title>{d.error ? <ErrorBox error={d.error} /> : <Loading rows={6} />}</div>;
  const { research } = d.data;
  const lead = { ...d.data.lead, research: d.data.lead.research ?? row?.research };
  const fullPage = href(`/leads/${id}`, { tab: "research" });
  return (
    <div className={inline ? undefined : "min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-color:hsl(var(--muted-foreground)/0.35)_transparent] [scrollbar-width:thin]"}>
      <div className="border-b p-6">
        <div className="flex items-start gap-3 pr-8">
          <div className="min-w-0 flex-1">
            <Title className="text-2xl font-bold leading-tight">{leadName(lead)}</Title>
            <Desc className={[lead.title, lead.company].some(Boolean) ? "mt-1 text-base text-foreground/80" : "sr-only"}>{[lead.title, lead.company].filter(Boolean).join(" · ") || "No title or company yet"}</Desc>
            <p className="mt-1 text-sm text-muted-foreground">{[(lead.createdAt ?? row?.createdAt) ? `Added ${fmtDay(lead.createdAt ?? row?.createdAt)}` : "", (row?.ownerName ?? lead.ownerName) ? `Owner: ${row?.ownerName ?? lead.ownerName}` : "", row?.assignment?.rep && !row.assignment.closed && row.assignment.rep !== (row?.ownerName ?? lead.ownerName) ? `With: ${row.assignment.rep}` : ""].filter(Boolean).join(" · ")}</p>
          </div>
          {!inline && <Button size="sm" variant="outline" className="shrink-0" asChild><a href={fullPage} target="_blank" rel="noopener"><ExternalLink />Full details</a></Button>}
        </div>
        <div className="mt-3"><LeadStatusPicker key={lead.id} lead={lead} onChanged={() => { d.refresh(); onChanged(); }} /></div>
        <SeenBefore className="mt-4" related={d.data.related} canOpen />
        <div className="mt-4"><BeforeYouCall brief lead={{ ...lead, form: lead.form ?? row?.form }} research={lead.research} data={research?.lastDone?.data} fields={d.data.profile?.fields} role={lead.titleRole ?? row?.titleRole} lastContactAt={lead.lastActivityAt ?? row?.lastActivityAt} phoneBar={!canManage} showZoho={false} /></div>
        <div className="mt-4 flex flex-wrap items-start gap-2">
          <LeadActions lead={lead} usage={usage} onDone={() => { d.reload(); onChanged(); }} compact={false} canOverride={canManage} />
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button size="sm" variant="outline" className="h-11 w-11 p-0 sm:h-8 sm:w-8" aria-label="More actions"><MoreHorizontal /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => navigate(`/leads/${id}`, { tab: "research" })}><ExternalLink />Open full page</DropdownMenuItem>
              {zohoLeadUrl(lead.id) && <DropdownMenuItem onSelect={() => window.open(zohoLeadUrl(lead.id)!, "_blank", "noopener,noreferrer")}><ExternalLink />Open in Zoho</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {lead.research?.gate && <div className="mt-4"><WhyCard research={lead.research} role={lead.titleRole ?? row?.titleRole} offService={!!(lead.offService ?? row?.offService)} /></div>}
        <div className="mt-4"><ResearchBrief rec={research?.lastDone} leadId={id} revealed={d.data.revealedContacts ?? []} reload={d.reload} canSpend={canManage} /></div>
        <AssignmentCard leadId={id} canManage={canManage} />
        <p className="mt-4 text-sm text-muted-foreground">
          Sources, outreach ideas, call history and Zoho fields: <a className="font-medium text-primary underline-offset-4 hover:underline" href={fullPage} target="_blank" rel="noopener">open full details</a>.
        </p>
      </div>
      {!canManage && <MobileContactBar mode="sticky" {...bestContact(lead, d.data.profile?.fields)} zohoId={lead.id} />}
    </div>
  );
}

type GateFilter = "action" | "cold" | "pass" | "formonly" | "stale" | "hold" | "offservice" | "review" | "pending" | "none";
type Filters = { search?: string; enriched?: "yes" | "no"; gate?: GateFilter; tier?: "A" | "B" | "C"; from?: string; to?: string; owner?: string; service?: string; source?: string; zsource?: string; followup?: "due"; called?: "1"; status?: string; open?: "1"; sort?: SortKey };
type SortKey = "newest" | "oldest" | "tier" | "score" | "timer" | "longwait";
const ACTION_SORTS: Array<[SortKey, string]> = [["newest", "Newest first"], ["longwait", "Longest wait first"]];
const SORTS: Array<[SortKey, string]> = [["newest", "Newest first"], ["oldest", "Oldest first"], ["tier", "Tier (A first)"], ["score", "Fit score (high first)"], ["timer", "Call deadline (soonest first)"]];

/** Calendar days in India time (Zoho's Created_Time is filtered the same way on the server). */
const istDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const addDays = (day: string, n: number) => istDay(new Date(Date.parse(`${day}T12:00:00+05:30`) + n * 86_400_000));
type Range = "all" | "today" | "yesterday" | "7d" | "30d" | "month" | "lastmonth" | "custom";
const RANGE_LABEL: Record<Range, string> = {
  all: "Any date", today: "Today", yesterday: "Yesterday", "7d": "Last 7 days", "30d": "Last 30 days", month: "This month", lastmonth: "Last month", custom: "Pick dates…",
};
function rangeDates(r: Range): { from?: string; to?: string } {
  const today = istDay(new Date());
  const m0 = `${today.slice(0, 7)}-01`;
  switch (r) {
    case "today": return { from: today, to: today };
    case "yesterday": { const y = addDays(today, -1); return { from: y, to: y }; }
    case "7d": return { from: addDays(today, -6), to: today };
    case "30d": return { from: addDays(today, -29), to: today };
    case "month": return { from: m0, to: today };
    case "lastmonth": { const end = addDays(m0, -1); return { from: `${end.slice(0, 7)}-01`, to: end }; }
    default: return {};
  }
}
const fmtDay = (iso?: string) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
};
const fmtTime = (iso?: string) => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
};
/** Needs-action tab: how long the lead has waited. Red for Untouched 1+ day or a booked call nobody made; amber for CNR / Follow-up. */
function ActionBadge({ a }: { a?: LeadRow["action"] }) {
  if (!a) return null;
  const d = a.days === null ? "" : a.days === 0 ? "today" : a.days === 1 ? "1 day" : `${a.days} days`;
  if (a.kind === "update_status") {
    return <span title="A call is logged, but Zoho still says Untouched Lead. Set the status in Zoho (for example Not Reachable or Follow-up)."><Badge tone="warn" className="whitespace-nowrap max-sm:whitespace-normal">Called · update status in Zoho</Badge></span>;
  }
  if (a.kind === "booked_call" && a.booked) {
    const missed = a.booked.state === "missed", at = a.booked.at;
    return <span title={missed ? "A call was booked in Zoho for this time and no call has been made since" : "A call is booked in Zoho for this time"}><Badge tone={missed ? "danger" : "warn"} className="whitespace-normal text-left">{missed ? `Booked call missed · ${fmtDay(at)}, ${fmtTime(at)}` : `${fmtDay(at) === fmtDay(new Date().toISOString()) ? "Call booked today" : `Call booked · ${fmtDay(at)}`} · ${fmtTime(at)}`}</Badge></span>;
  }
  const text = a.kind === "untouched" ? (d ? (d === "today" ? "Untouched today" : `Untouched ${d}`) : "Untouched") : d ? (d === "today" ? "No call today" : `No call for ${d}`) : "No call yet";
  return <span title={a.kind === "untouched" ? "Added to Zoho and not contacted yet" : "Days since the last call or contact"}><Badge tone={a.urgent ? "danger" : "warn"} className="whitespace-nowrap max-sm:whitespace-normal">{text}</Badge></span>;
}
/** Zoho lead status as sales calls it: Untouched / CNR / Dead (others shown as Zoho names them). */
const ZOHO_STATUS: Record<string, { label: string; tone: "info" | "warn" | "neutral" }> = {
  "Untouched Lead": { label: "Untouched", tone: "info" }, "Not Reachable": { label: "CNR", tone: "warn" }, "Dead Lead": { label: "Dead", tone: "neutral" },
};
function ZohoStatus({ lead }: { lead: { rawStatus?: string; legacyStatus?: string; status: string | null } }) {
  const raw = lead.rawStatus ?? lead.legacyStatus ?? lead.status ?? "";
  if (!raw) return null;
  const s = ZOHO_STATUS[raw] ?? { label: raw, tone: "neutral" as const };
  return <span title={`Zoho status: ${raw}`} className="inline-flex min-w-0 max-w-full"><Badge tone={s.tone} className="max-sm:whitespace-normal max-sm:break-words">{s.label}</Badge></span>;
}
/**
 * The lead's status as a picker (the Zoho Lead Status list). Saves at once. While Zoho is read-only the status is kept in Sales OS
 * and the line under it says what Zoho still shows; it is written to Zoho when writing is switched on.
 */
export function LeadStatusPicker({ lead, onChanged }: { lead: { id: string; rawStatus?: string; legacyStatus?: string; status: string | null; converted?: boolean; statusWaiting?: LeadRow["statusWaiting"] }; onChanged: () => void }) {
  const opts = useAsync(() => api.leadOptions().catch(() => ({ statuses: [] as string[], sources: [] as string[] })), []);
  const [saving, setSaving] = useState<string>();
  // The status just saved, shown until the reloaded lead carries it.
  const [picked, setPicked] = useState<string>();
  const [waiting, setWaiting] = useState(lead.statusWaiting);
  const shown = lead.rawStatus ?? lead.legacyStatus ?? "";
  const current = saving ?? picked ?? shown;
  useEffect(() => { setWaiting(lead.statusWaiting); }, [lead.statusWaiting?.at, lead.statusWaiting?.zohoStatus]);
  useEffect(() => { setPicked(undefined); }, [lead.id, shown]);
  if (lead.converted) return <ZohoStatus lead={lead} />;
  const list = [...new Set([...(opts.data?.statuses ?? []), ...(current ? [current] : [])])];
  const pick = async (to: string) => {
    if (to === current || saving) return;
    setSaving(to);
    try {
      const r = await api.setLeadStatus(lead.id, to);
      setPicked(to);
      toastOk(`Status: ${to}`, r.waitingForZoho ? "Saved in Sales OS. Zoho will show it once updates to Zoho are switched on." : undefined);
      onChanged();
    } catch (e) { toastError(e, "Status not saved"); }
    finally { setSaving(undefined); }
  };
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-muted-foreground" id={`st-${lead.id}`}>Status</span>
        <Select value={current || "__none"} onValueChange={(v) => { if (v !== "__none") void pick(v); }} disabled={!!saving || !list.length}>
          <SelectTrigger aria-labelledby={`st-${lead.id}`} className="h-11 w-auto min-w-[11rem] max-w-full gap-2 sm:h-8">
            {saving ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" /> : null}
            <SelectValue placeholder="No status" />
          </SelectTrigger>
          <SelectContent>
            {!current && <SelectItem value="__none" disabled>No status</SelectItem>}
            {list.map((s) => <SelectItem key={s} value={s}>{s}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      {waiting && !saving && !picked && (
        <p className="mt-1 text-xs text-muted-foreground">Saved in Sales OS. Zoho still shows {waiting.zohoStatus ?? "no status"}; it is updated when writing to Zoho is switched on.</p>
      )}
    </div>
  );
}
const TABS: Array<{ key: "" | GateFilter; label: string }> = [
  { key: "action", label: "Needs action" }, { key: "pass", label: "Ready to call" }, { key: "formonly", label: "Ready · research skipped" }, { key: "stale", label: "Ready, added 30+ days ago" }, { key: "hold", label: "Held" }, { key: "offservice", label: "Not our service" }, { key: "pending", label: "Researching" },
  { key: "review", label: "Needs review" }, { key: "cold", label: "Cold: quiet 90+ days" }, { key: "none", label: "Not researched" }, { key: "", label: "All leads" },
];
/** The tabs in 4 groups: the group row stays short, the open group's views show as small chips under it. */
const TAB_GROUPS: Array<{ label: string; hint: string; keys: Array<"" | GateFilter> }> = [
  { label: "To call", hint: "Leads to work now", keys: ["action", "pass", "formonly", "stale"] },
  { label: "Held", hint: "Not worth calling yet, or not our service", keys: ["hold", "review", "cold", "offservice"] },
  { label: "Research", hint: "Not researched yet, or research running", keys: ["none", "pending"] },
  { label: "All leads", hint: "Every lead", keys: [""] },
];
const VIEW_HINT: Record<string, string> = {
  action: "Untouched, not reachable or follow-up due: call these. Ready leads first, then not researched, then held. One entry per phone number; junk and leads with no phone are left out.",
  pass: "Researched and worth a call, best first.",
  formonly: "Worth a call; research was skipped (not enough info).",
  stale: "Ready leads that were added to Zoho 30+ days ago.",
  hold: "Not worth calling yet; the Why column says why.",
  review: "Unclear leads waiting for a person to decide.",
  cold: "Not Reachable, Follow-up or booked-call leads with nothing on them for 90 days: no call, contact, booked call or follow-up task. Kept out of Needs action and Today. One entry per phone number.",
  offservice: "Trademark or hiring campaign leads: a service we don't sell.",
  none: "Not researched yet. Tick leads and press Research to start.",
  pending: "Research is running now.",
  "": "Every lead from Zoho.",
};
/** Small views that only show when they have leads (or are open). */
const HIDE_WHEN_EMPTY = new Set<"" | GateFilter>(["formonly", "stale", "offservice", "pending"]);

/** Type to search owners (native datalist); clearing the box shows all owners. */
function OwnerPicker({ owners, value, onChange }: { owners: { id: string; name: string }[]; value?: string; onChange: (id?: string) => void }) {
  const nameOf = (id?: string) => owners.find((o) => o.id === id)?.name ?? "";
  const [text, setText] = useState(nameOf(value));
  useEffect(() => { setText(nameOf(value)); }, [value, owners.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const pick = (t: string) => {
    setText(t);
    if (!t.trim()) return onChange(undefined);
    const hit = owners.find((o) => o.name.toLowerCase() === t.trim().toLowerCase());
    if (hit) onChange(hit.id);
  };
  return (
    <>
      <Input id="l-owner" list="l-owner-list" className="h-9 w-full" placeholder="Any owner" title="Type to search owners" value={text}
        onChange={(e) => pick(e.target.value)} aria-label="Lead owner" />
      <datalist id="l-owner-list">{owners.map((o) => <option key={o.id} value={o.name} />)}</datalist>
    </>
  );
}

/** Compact filter: a dashed pill when unset, a filled pill showing the value when set (picking "Any" clears it). */
function PillSelect({ label, value, options, onChange, block = false }: { label: string; value?: string; options: Array<[string, string]>; onChange: (v?: string) => void; block?: boolean }) {
  const on = value !== undefined && value !== "";
  return (
    <Select value={on ? value : "__any"} onValueChange={(v) => onChange(v === "__any" ? undefined : v)}>
      <SelectTrigger aria-label={label}
        className={`h-8 gap-1 rounded-full px-3 text-sm [&>svg]:h-3.5 [&>svg]:w-3.5 ${block ? "w-full justify-between" : "w-auto"} ${on ? "border-primary/40 bg-primary/10 font-medium text-primary" : "border-dashed text-muted-foreground"}`}>
        <span>{on ? options.find(([k]) => k === value)?.[1] ?? value : label}</span>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="__any">{/^any\b/i.test(label) ? label : `Any ${label.toLowerCase()}`}</SelectItem>
        {options.map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}
/** One-tap chip choices for the Filters panel; tapping the picked chip again clears it. */
function ChipChoice({ value, options, onChange, anyLabel = "Any" }: { value?: string; options: Array<[string, string]>; onChange: (v?: string) => void; anyLabel?: string }) {
  const chip = (on: boolean) => `inline-flex h-9 items-center rounded-full border px-3.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${on ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background text-foreground hover:bg-secondary"}`;
  return (
    <div className="flex flex-wrap gap-2">
      <button type="button" aria-pressed={!value} className={chip(!value)} onClick={() => onChange(undefined)}>{anyLabel}</button>
      {options.map(([k, l]) => <button key={k} type="button" aria-pressed={value === k} className={chip(value === k)} onClick={() => onChange(value === k ? undefined : k)}>{l}</button>)}
    </div>
  );
}
function FilterSection({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="grid gap-2"><h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>{children}</section>;
}
function PillToggle({ on, onClick, children, block = false }: { on: boolean; onClick: () => void; children: React.ReactNode; block?: boolean }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick}
      className={`h-8 rounded-full border px-3 text-sm transition-colors ${block ? "w-full" : ""} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${on ? "border-primary/40 bg-primary/10 font-medium text-primary" : "border-dashed text-muted-foreground hover:text-foreground"}`}>
      {children}
    </button>
  );
}

/** "12 queued, 3 already done, 1 capped": only the states that happened. */
export function bulkSummary(r: BulkResult): string {
  const c = r.counts, label: Array<[number, string]> = [
    [c.queued, "started"], [c.done, "done"], [c.already_done, "done earlier"], [c.capped, "not run (daily limit reached)"], [c.paused ?? 0, "not run (paused)"], [c.skipped, "skipped"], [c.not_found, "lead not found"], [c.failed, "failed"]];
  return label.filter(([n]) => n > 0).map(([n, t]) => `${n} ${t}`).join(", ") || "Nothing to do";
}

/** Small status next to Refresh: when the list last updated, and how many new leads came in while it was open. */
function UpdatedHint({ at, newCount, auto }: { at: number | null; newCount: number; auto: boolean }) {
  const [, setNow] = useState(0);
  useEffect(() => { const t = setInterval(() => setNow((n) => n + 1), 20_000); return () => clearInterval(t); }, []);
  if (at === null) return null;
  const mins = Math.floor((Date.now() - at) / 60_000);
  const when = mins < 1 ? "just now" : `${mins} min ago`;
  return (
    <span className="text-xs text-muted-foreground" role="status" aria-live="polite" title={auto ? "This list refreshes by itself every 15 seconds" : "Auto-refresh is paused on this view (page 2+ or search)"}>
      {newCount > 0 && <span className="mr-2 font-semibold text-emerald-700 dark:text-emerald-400">{newCount} new lead{newCount === 1 ? "" : "s"}</span>}
      Updated {when}
    </span>
  );
}

export function LeadsPage({ me }: { me: Me }) {
  // Opens on this month (matches the tab counts); the date pill's x shows every month.
  const query = useRoute().query;
  const q = query.get("gate");
  const GATES = ["action", "cold", "pass", "formonly", "stale", "hold", "offservice", "review", "pending", "none"] as const;
  const tabKey = `sos-leads-tab:${me.id}`;
  const pickGate = (v: string | null | undefined): "" | GateFilter | undefined => (v === "all" ? "" : GATES.find((g) => g === v));
  // Which tab opens: the link, else the user's last tab, else (below) the first tab that has work.
  const fromUrl = pickGate(q);
  const fromStore = (() => { if (fromUrl !== undefined) return undefined; try { return pickGate(localStorage.getItem(tabKey)); } catch { return undefined; } })();
  // A link that carries any filter (owner, status, open, dates, range) keeps exactly that view: no first-visit pick.
  const linkHasFilter = ["owner", "status", "zsource", "followup", "called", "open", "from", "to", "range"].some((k) => query.get(k));
  const [autoPick, setAutoPick] = useState(fromUrl === undefined && fromStore === undefined && !linkHasFilter);
  const initialGate: "" | GateFilter = fromUrl ?? fromStore ?? "pass";
  // Filters can come from the link (Manager tiles, owner workload): owner, status, open, range=all or from / to dates.
  const urlDay = (k: string) => { const v = query.get(k); return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined; };
  const urlFrom = urlDay("from"), urlTo = urlDay("to");
  const noDates = !urlFrom && !urlTo && (query.get("range") === "all" || (!autoPick && (initialGate === "action" || initialGate === "cold" || initialGate === "stale")));
  const [range, setRange] = useState<Range>(urlFrom || urlTo ? "custom" : noDates ? "all" : "month");
  const owners = useAsync(() => (me.role === "salesperson" ? Promise.resolve([]) : api.leadOwners()), [me.role]);
  // Every Zoho status and Lead Source; the three working statuses stay first-class if the list cannot be read.
  const zohoOptions = useAsync(() => api.leadOptions().catch(() => ({ statuses: [] as string[], sources: [] as string[], sourceCounts: {} as Record<string, number> })), []);
  const [search, setSearch] = useState("");
  const [applied, setApplied] = useState<Filters>(() => ({
    ...(initialGate ? { gate: initialGate } : {}),
    ...(urlFrom || urlTo ? { ...(urlFrom ? { from: urlFrom } : {}), ...(urlTo ? { to: urlTo } : {}) } : noDates ? {} : rangeDates("month")),
    ...(me.role !== "salesperson" && query.get("owner") ? { owner: query.get("owner")! } : {}),
    ...(query.get("status") ? { status: canonicalStatus(query.get("status")!) } : {}),
    ...(query.get("zsource") ? { zsource: query.get("zsource")! } : {}),
    ...(query.get("followup") === "due" ? { followup: "due" as const } : {}),
    ...(query.get("called") === "1" ? { called: "1" as const } : {}),
    ...(query.get("open") === "1" ? { open: "1" as const } : {}),
  }));
  const [open, setOpen] = useState<string | null>(query.get("lead"));
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors[cursors.length - 1];
  const canManage = me.role !== "salesperson";
  // Chosen leads for the bulk bar (managers and admins). Cleared whenever the list changes.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState<"research" | "enrich" | null>(null);
  const leads = useAsync(() => api.listLeads({ ...applied, cursor }), [JSON.stringify(applied), cursor]);
  const usage = useAsync(() => api.enrichmentUsage(), []);
  useEffect(() => { setPicked(new Set()); }, [JSON.stringify(applied), cursor]);
  const reloadAll = () => { leads.reload(); usage.reload(); counts.reload(); };
  const running = (leads.data?.items ?? []).some((l) => l.research?.status === "requested" || l.enrichment?.status === "requested");
  // While research runs, poll the page and credits only; the tab counts (a full scan) refresh every 30 s at most.
  const lastCounts = useRef(0);
  usePollWhile(running, () => { leads.refresh(); usage.refresh(); if (Date.now() - lastCounts.current > 30_000) { lastCounts.current = Date.now(); counts.refresh(); } });
  // Quiet auto-refresh: every 15 s and when the tab comes back, only on page 1 with no search and no bulk job running.
  const autoOn = cursors.length === 0 && !applied.search && !bulkBusy;
  const autoRefresh = () => {
    if (document.visibilityState !== "visible") return;
    leads.refresh();
    if (Date.now() - lastCounts.current > 30_000) { lastCounts.current = Date.now(); counts.refresh(); }
  };
  const autoRef = useRef(autoRefresh);
  autoRef.current = autoRefresh;
  useEffect(() => {
    if (!autoOn) return;
    const t = setInterval(() => autoRef.current(), 15_000);
    const onVis = () => { if (document.visibilityState === "visible") autoRef.current(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", onVis); };
  }, [autoOn]);
  // "Updated just now" / "N new leads": watch which lead ids this view has already shown.
  const seen = useRef<{ key: string; ids: Set<string> }>({ key: "", ids: new Set() });
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [newCount, setNewCount] = useState(0);
  useEffect(() => {
    if (!leads.data || leads.loading) return; // wait for the data that matches the current filters
    const key = JSON.stringify(applied) + (cursor ?? "");
    const ids = leads.data.items.map((l) => l.id);
    if (seen.current.key !== key) { seen.current = { key, ids: new Set(ids) }; setNewCount(0); }
    else {
      const fresh = ids.filter((i) => !seen.current.ids.has(i));
      if (fresh.length) { fresh.forEach((i) => seen.current.ids.add(i)); setNewCount((c) => c + fresh.length); }
    }
    setUpdatedAt(Date.now());
  }, [leads.data, leads.loading]); // eslint-disable-line react-hooks/exhaustive-deps
  const autoLive = useRef(autoPick);
  const set = (f: Filters) => {
    setCursors([]); setApplied(f); setAutoPick(false); autoLive.current = false;
    if (f.gate !== applied.gate) { try { localStorage.setItem(tabKey, f.gate ?? "all"); } catch { /* remembering the tab is a convenience only */ } }
  };
  // First visit (no link, no saved tab): open on the first tab with work: Needs action, Ready to call, Not researched.
  useEffect(() => {
    if (!autoPick) return;
    let dead = false;
    const month = rangeDates("month");
    Promise.all([api.leadCounts({}), api.leadCounts(month)]).then(([all, mo]) => {
      if (dead || !autoLive.current) return;
      autoLive.current = false; setAutoPick(false);
      if (all.counts.action > 0) { setRange("all"); setApplied((a) => { const { from: _f, to: _t, ...rest } = a; return { ...rest, gate: "action" }; }); }
      else if (mo.counts.pass === 0 && mo.counts.none > 0) setApplied((a) => ({ ...a, gate: "none" }));
    }).catch(() => { if (!dead) setAutoPick(false); });
    return () => { dead = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Keep the address bar in step with the link-able filters, so a reload or a shared link shows the same view.
  useEffect(() => {
    try {
      const u = new URL(window.location.href);
      const before = u.search;
      for (const k of ["owner", "status", "zsource", "followup", "called", "open", "from", "to", "range", "gate"]) u.searchParams.delete(k);
      if (applied.gate !== undefined) u.searchParams.set("gate", applied.gate || "all");
      if (applied.owner) u.searchParams.set("owner", applied.owner);
      if (applied.status) u.searchParams.set("status", applied.status);
      if (applied.zsource) u.searchParams.set("zsource", applied.zsource);
      if (applied.followup) u.searchParams.set("followup", applied.followup);
      if (applied.called) u.searchParams.set("called", applied.called);
      if (applied.open) u.searchParams.set("open", "1");
      const month = rangeDates("month");
      if (!applied.from && !applied.to) u.searchParams.set("range", "all");
      else if (applied.from !== month.from || applied.to !== month.to) { if (applied.from) u.searchParams.set("from", applied.from); if (applied.to) u.searchParams.set("to", applied.to); }
      if (u.search !== before) window.history.replaceState(window.history.state, "", u.pathname + u.search + u.hash);
    } catch { /* address bar sync is a convenience only */ }
  }, [applied.owner, applied.status, applied.zsource, applied.followup, applied.called, applied.open, applied.from, applied.to, applied.gate]);
  const tab = applied.gate ?? "";
  // Tab counts follow every filter except the tab itself (date, tier, service, source, owner, search, contact, follow-up).
  const { gate: _g, sort: _s, ...countFilters } = applied; // sort never changes the counts
  const counts = useAsync(() => api.leadCounts(countFilters), [JSON.stringify(countFilters)]);
  const count = (k: "" | GateFilter): number | undefined => (counts.loading && !counts.data ? undefined : counts.data?.counts[(k || "all") as keyof typeof counts.data.counts]);

  const ownerName = (id?: string) => owners.data?.find((o) => o.id === id)?.name ?? leads.data?.items.find((l) => l.ownerId === id)?.ownerName ?? "Unknown owner";
  const without = (...ks: Array<keyof Filters>) => { const f = { ...applied }; for (const k of ks) delete f[k]; return f; };
  const active: Array<{ key: string; label: string; short?: string; clear: () => void }> = [
    ...(applied.search ? [{ key: "search", label: `Search: ${applied.search}`, clear: () => { setSearch(""); set(without("search")); } }] : []),
    ...(applied.from || applied.to ? [{ key: "date", label: range !== "custom" && range !== "all" ? RANGE_LABEL[range] : `${applied.from ?? "…"} to ${applied.to ?? "…"}`, clear: () => { setRange("all"); set(without("from", "to")); } }] : []),
    ...(applied.tier ? [{ key: "tier", label: `Tier ${applied.tier}`, clear: () => set(without("tier")) }] : []),
    ...(applied.service ? [{ key: "service", label: SERVICE_LABEL[applied.service] ?? applied.service, clear: () => set(without("service")) }] : []),
    ...(applied.source ? [{ key: "source", label: SOURCE_LABEL[applied.source] ?? applied.source, clear: () => set(without("source")) }] : []),
    ...(applied.owner ? [{ key: "owner", label: owners.loading && !owners.data ? "Owner…" : ownerName(applied.owner), clear: () => set(without("owner")) }] : []),
    ...(applied.enriched === "yes" ? [{ key: "enriched", label: "Has phone or email", clear: () => set(without("enriched")) }] : []),
    ...(applied.followup ? [{ key: "followup", label: "Follow-up due", clear: () => set(without("followup")) }] : []),
    ...(applied.called ? [{ key: "called", label: "Called, Zoho status not updated", clear: () => set(without("called")) }] : []),
    ...(applied.zsource ? [{ key: "zsource", label: `Zoho source: ${applied.zsource === "-" ? "None" : applied.zsource}`, short: applied.zsource === "-" ? "No source" : applied.zsource, clear: () => set(without("zsource")) }] : []),
    ...(applied.status ? [{ key: "status", label: `Status: ${applied.status === "-" ? "No status" : ZOHO_STATUS[applied.status]?.label ?? applied.status}`, short: applied.status === "-" ? "No status" : ZOHO_STATUS[applied.status]?.label ?? applied.status, clear: () => set(without("status")) }] : []),
    ...(applied.open ? [{ key: "open", label: "Open leads only", clear: () => set(without("open")) }] : []),
  ];
  // Phones: filters live in a bottom sheet. The sheet edits a draft; Apply copies it into the real filters.
  const [sheetOpen, setSheetOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [draft, setDraft] = useState<Filters>({});
  const SHEET_KEYS = ["from", "to", "tier", "service", "source", "zsource", "owner", "status", "enriched", "followup", "called"] as const;
  const filterChips = active.filter((a) => a.key !== "search");
  const openSheet = () => { setDraft({ ...applied }); setCustomOpen(false); setSheetOpen(true); };
  const applySheet = () => {
    const next: Filters = { ...applied };
    for (const k of SHEET_KEYS) { (next as Record<string, unknown>)[k] = draft[k]; if (draft[k] === undefined) delete next[k]; }
    if (next.from !== applied.from || next.to !== applied.to) setRange(next.from || next.to ? "custom" : "all");
    set(next); setSheetOpen(false);
  };
  const clearSheet = () => {
    const next: Filters = { ...applied };
    for (const k of SHEET_KEYS) delete next[k];
    setRange("all"); set(next); setSheetOpen(false);
  };
  const ownerOptions: Array<[string, string]> = [...(owners.data ?? []).map((o) => [o.id, o.name] as [string, string]), ...(applied.owner && !owners.data?.some((o) => o.id === applied.owner) ? [[applied.owner, ownerName(applied.owner)] as [string, string]] : [])];
  const BASE_STATUSES: Array<[string, string]> = [["Untouched Lead", "Untouched"], ["Not Reachable", "CNR"], ["Follow-up", "Follow-up"]];
  const zStatuses = zohoOptions.data?.statuses ?? [];
  const statusOptions: Array<[string, string]> = [...BASE_STATUSES, ...zStatuses.filter((s) => !BASE_STATUSES.some(([k]) => k === s)).map((s) => [s, ZOHO_STATUS[s]?.label ?? s] as [string, string]),
    ["-", "No status"],
    ...(applied.status && applied.status !== "-" && !zStatuses.includes(applied.status) && !BASE_STATUSES.some(([k]) => k === applied.status) ? [[applied.status, applied.status] as [string, string]] : [])];
  const zSources = zohoOptions.data?.sources ?? [];
  const zCounts = zohoOptions.data?.sourceCounts ?? {};
  const withCount = (label: string, n?: number) => (n ? `${label} (${n.toLocaleString()})` : label);
  const zsourceOptions: Array<[string, string]> = [...zSources.map((s) => [s, withCount(s, zCounts[s])] as [string, string]), ["-", withCount("No source", zCounts["-"])],
    ...(applied.zsource && applied.zsource !== "-" && !zSources.includes(applied.zsource) ? [[applied.zsource, applied.zsource] as [string, string]] : [])];
  const showOwner = me.role !== "salesperson" && ((owners.data?.length ?? 0) > 0 || !!applied.owner);
  const datePresets = (["today", "yesterday", "7d", "30d", "month", "lastmonth"] as Range[]).map((r) => ({ key: r, label: RANGE_LABEL[r], ...(rangeDates(r) as { from: string; to: string }) }));
  const sortEl = (
  <>
            {(() => {
            // Needs action has its own two orders (by wait time); other tabs use the normal sorts.
            // With a Zoho status or source filter most leads were never researched, so the research-based sorts are not offered.
            const opts = tab === "action" || tab === "cold" ? ACTION_SORTS : applied.status || applied.zsource ? SORTS.filter(([k]) => k === "newest" || k === "oldest") : SORTS;
            const cur = opts.some(([k]) => k === applied.sort) ? applied.sort! : "newest";
            return (
            <Select value={cur} onValueChange={(v) => set({ ...applied, sort: v === "newest" ? undefined : (v as SortKey) })}>
              <SelectTrigger aria-label="Sort leads" title="Sort" className="h-8 w-auto gap-1.5 rounded-full px-3 text-sm [&>svg:last-child]:hidden">
                <ArrowDownUp className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="max-sm:max-w-[8.5rem] max-sm:truncate">{opts.find(([k]) => k === cur)?.[1]}</span>
              </SelectTrigger>
              <SelectContent align="end">{opts.map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent>
            </Select>
            );
            })()}
  </>
  );
  
  const raw = leads.data?.items ?? [];
  const tierRank = (l: LeadRow) => ({ P1: 1, P2: 2, P3: 3 } as Record<string, number>)[l.research?.priority ?? ""] ?? undefined;
  const { sorted: items, sort: colSort, setSort: setColSort, toggle: colToggle } = useSort(raw, {
    name: (l) => leadName(l), company: (l) => l.company, service: (l) => (l.form?.services ?? []).map((x) => SERVICE_LABEL[x] ?? x).join(", "),
    source: (l) => (l.form && l.form.source !== "unknown" ? SOURCE_LABEL[l.form.source] ?? l.form.source : undefined),
    status: tierRank, why: (l) => l.research?.tierReason ?? undefined, contact: (l) => l.email ?? l.phone, owner: (l) => l.ownerName, added: (l) => l.createdAt,
  });
  // "Added" sorts the whole list (server); other columns sort the leads on this page.
  const onSort = (k: string) => {
    if (k === "added") { setColSort(null); set({ ...applied, sort: applied.sort === "oldest" ? undefined : "oldest" }); return; }
    colToggle(k);
  };
  const addedSort: SortState = tab === "action" || tab === "cold" ? null : !applied.sort || applied.sort === "newest" ? (colSort ? null : { key: "added", dir: "desc" }) : applied.sort === "oldest" ? { key: "added", dir: "asc" } : null;
  const shownSort = colSort ?? addedSort;
  useEffect(() => { setColSort(null); }, [applied.sort, setColSort]);
  const next = leads.data?.nextCursor ?? null;
  // An empty tab points to the tab that does have leads.
  const otherTab = (() => {
    if (leads.loading || items.length > 0 || !counts.data) return undefined;
    const order = ["action", "pass", "none"].map((k) => TABS.find((t) => t.key === k)!);
    for (const t of [...order, ...TABS.filter((x) => !order.includes(x))]) {
      if (t.key === tab || t.key === "") continue;
      const n = counts.data.counts[(t.key || "all") as keyof typeof counts.data.counts];
      if (typeof n === "number" && n > 0 && t.key !== "stale") return { key: t.key, label: t.label, n };
    }
    return undefined;
  })();
  const goTab = (key: "" | GateFilter) => {
    if (key === "stale" || key === "action" || key === "cold") { setRange("all"); set({ ...without("from", "to"), gate: key }); }
    else set({ ...applied, gate: key || undefined });
  };
  // Phone: the tab strip scrolls sideways. Fade the edges that hide more tabs and keep the open tab in view.
  const stripRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ l: false, r: false });
  const measureStrip = () => {
    const el = stripRef.current; if (!el) return;
    const l = el.scrollLeft > 4, r = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setEdges((e) => (e.l === l && e.r === r ? e : { l, r }));
  };
  useEffect(() => {
    const el = stripRef.current; if (!el) return;
    const a = el.querySelector<HTMLElement>("[data-active]");
    if (a && el.scrollWidth > el.clientWidth) el.scrollTo({ left: (a.getBoundingClientRect().left - el.getBoundingClientRect().left + el.scrollLeft) - (el.clientWidth - a.offsetWidth) / 2, behavior: "smooth" });
    measureStrip();
  }, [tab, counts.data]);
  useEffect(() => { measureStrip(); window.addEventListener("resize", measureStrip); return () => window.removeEventListener("resize", measureStrip); }, []);
  const stripMask = edges.l || edges.r ? (() => { const m = `linear-gradient(to right, ${edges.l ? "transparent 0, #000 28px" : "#000 0"}, ${edges.r ? "#000 calc(100% - 28px), transparent 100%" : "#000 100%"})`; return { maskImage: m, WebkitMaskImage: m }; })() : undefined;
  const [selectMode, setSelectMode] = useState(false);
  const allPicked = items.length > 0 && items.every((l) => picked.has(l.id));
  const visibleIds = items.map((l) => l.id).join(",");
  useEffect(() => { setPicked((p) => { const here = new Set(visibleIds.split(",")); const n = new Set([...p].filter((id) => here.has(id))); return n.size === p.size ? p : n; }); }, [visibleIds]);
  const togglePick = (id: string) => setPicked((p) => { const n = new Set(p); if (!n.delete(id)) n.add(id); return n; });
  const runBulk = async (action: "research" | "enrich") => {
    const ids = [...picked];
    if (action === "enrich" && !window.confirm(`Enrich ${ids.length} lead${ids.length === 1 ? "" : "s"}? This spends Apollo/Clay credits, even on held leads.`)) return;
    setBulkBusy(action);
    try {
      const r = await api.bulkLeads(ids, action);
      toastOk(action === "research" ? "Research" : "Enrichment", bulkSummary(r));
      setPicked(new Set()); reloadAll();
    } catch (e) { toastError(e, action === "research" ? "Research failed" : "Enrichment failed"); }
    finally { setBulkBusy(null); }
  };
  return (
    <section aria-labelledby="leads-h" className={picked.size > 0 ? "pb-20" : undefined}>
      <PageHeader id="leads-h" title="Leads">
        <span className="hidden text-sm text-muted-foreground sm:inline">Researched by AI, fact-checked, then enriched with Apollo.</span>
        <UpdatedHint at={updatedAt} newCount={newCount} auto={autoOn} />
        <Button size="sm" variant="outline" onClick={reloadAll} disabled={leads.loading}>
          <RefreshCw className={leads.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>

      <div className="mb-3 sm:flex sm:items-end sm:justify-between sm:gap-4 sm:border-b">
<div ref={stripRef} onScroll={measureStrip} role="tablist" aria-label="Lead views" style={stripMask} className="-mx-4 mb-3 flex shrink-0 gap-6 overflow-x-auto border-b px-4 sm:mx-0 sm:mb-0 sm:border-b-0 sm:px-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {TAB_GROUPS.map((g) => {
          const active = g.keys.includes(tab), c = g.keys.length === 1 ? count(g.keys[0]!) : undefined;
          return (
            <button key={g.label} type="button" role="tab" aria-selected={active} data-active={active || undefined} title={g.hint} onClick={() => { if (!active) goTab(g.keys[0]!); }}
              className={`-mb-px whitespace-nowrap border-b-2 pb-2.5 pt-1 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${active ? "border-foreground text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
              {g.label}{c !== undefined ? <span className="ml-1.5 rounded-full bg-secondary px-1.5 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">{c.toLocaleString()}{counts.data?.capped ? "+" : ""}</span> : null}
            </button>
          );
        })}
      </div>
      <form className="mb-3 flex flex-wrap items-center gap-2 sm:mb-0 sm:justify-end sm:pb-2" role="search"
        onSubmit={(e: FormEvent) => { e.preventDefault(); set({ ...applied, search: search.trim() || undefined }); }}>
        <div className="relative min-w-0 flex-1 sm:w-48 sm:flex-none xl:w-64">
          <Label className="sr-only" htmlFor="l-search">Search</Label>
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <Input id="l-search" type="search" className="h-8 rounded-full pl-8 text-sm" placeholder="Search leads" title="Name, company or email, then Enter"
            value={search} onChange={(e) => setSearch(e.target.value)} maxLength={100} />
        </div>
        <button type="button" onClick={openSheet} aria-haspopup="dialog" className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-sm font-medium sm:hidden" style={filterChips.length ? { borderColor: "hsl(var(--primary) / 0.4)", color: "hsl(var(--primary))" } : undefined}>
          <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />Filters{filterChips.length ? ` (${filterChips.length})` : ""}
        </button>
        <div className="contents max-sm:hidden">
        <DateFilter from={applied.from} to={applied.to} onChange={(from, to) => set({ ...applied, from, to })}
          presets={(["today", "yesterday", "7d", "30d", "month", "lastmonth"] as Range[]).map((r) => ({ key: r, label: RANGE_LABEL[r], ...(rangeDates(r) as { from: string; to: string }) }))} />
        </div>
        <div className="contents max-sm:hidden">
        {(() => {
          // Linear / Notion style: "+ Filter" opens a menu (filter, then value); each active filter is a chip you can change or remove.
          type Spec = { key: "status" | "tier" | "service" | "source" | "zsource" | "owner"; label: string; options: Array<[string, string]> };
          const specs: Spec[] = [
            { key: "status", label: "Status", options: statusOptions },
            { key: "tier", label: "Tier", options: [["A", "Tier A"], ["B", "Tier B"], ["C", "Tier C"]] },
            { key: "service", label: "Service", options: Object.entries(SERVICE_LABEL) },
            { key: "source", label: "Source", options: Object.entries(SOURCE_LABEL) },
            { key: "zsource", label: "Zoho source", options: zsourceOptions },
            ...(showOwner ? [{ key: "owner" as const, label: "Owner", options: ownerOptions }] : []),
          ];
          const pick = (k: Spec["key"], v?: string) => set({ ...applied, [k]: v } as Filters);
          const chipCls = "inline-flex h-8 shrink-0 items-center rounded-full border border-primary/40 bg-primary/10 text-sm font-medium text-primary";
          const toggles = [
            { key: "enriched" as const, on: applied.enriched === "yes", label: "Has phone or email", set: (on: boolean) => set({ ...applied, enriched: on ? "yes" : undefined }) },
            { key: "followup" as const, on: applied.followup === "due", label: "Follow-up due", set: (on: boolean) => set({ ...applied, followup: on ? "due" : undefined }) },
            { key: "called" as const, on: applied.called === "1", label: "Called, Zoho status not updated", set: (on: boolean) => set({ ...applied, called: on ? "1" : undefined }) },
          ];
          return (
            <>
              {specs.filter((f) => applied[f.key]).map((f) => (
                <span key={f.key} className={chipCls}>
                  <DropdownMenu>
                    <DropdownMenuTrigger className="rounded-l-full py-1 pl-3 pr-1.5 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      <span className="opacity-70">{f.label}:</span> <span className="max-w-[16rem] truncate">{f.key === "zsource" ? (applied.zsource === "-" ? "No source" : applied.zsource) : f.options.find(([k]) => k === applied[f.key])?.[1] ?? applied[f.key]}</span>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="max-h-[60vh] overflow-y-auto">
                      <DropdownMenuRadioGroup value={applied[f.key] as string} onValueChange={(v) => pick(f.key, v)}>
                        {f.options.map(([k, l]) => <DropdownMenuRadioItem key={k} value={k}>{l}</DropdownMenuRadioItem>)}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <button type="button" aria-label={`Remove ${f.label} filter`} onClick={() => pick(f.key, undefined)} className="rounded-r-full py-1.5 pl-0.5 pr-2 hover:opacity-70"><X className="h-3.5 w-3.5" /></button>
                </span>
              ))}
              {applied.open && <span className={chipCls}><span className="pl-3 pr-1">Open leads only</span><button type="button" aria-label="Remove filter" onClick={() => set(without("open"))} className="py-1.5 pl-0.5 pr-2"><X className="h-3.5 w-3.5" /></button></span>}
              {toggles.filter((t) => t.on).map((t) => (
                <span key={t.key} className={chipCls}><span className="pl-3 pr-1">{t.label}</span><button type="button" aria-label={`Remove ${t.label} filter`} onClick={() => t.set(false)} className="py-1.5 pl-0.5 pr-2 hover:opacity-70"><X className="h-3.5 w-3.5" /></button></span>
              ))}
              <DropdownMenu>
                <DropdownMenuTrigger className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-dashed px-3 text-sm font-medium text-muted-foreground hover:border-solid hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <Plus className="h-4 w-4" aria-hidden="true" />Filter
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-52">
                  {specs.map((f) => (
                    <DropdownMenuSub key={f.key}>
                      <DropdownMenuSubTrigger>{f.label}{applied[f.key] ? <span className="ml-1 h-1.5 w-1.5 rounded-full bg-primary" aria-label="in use" /> : null}</DropdownMenuSubTrigger>
                      <DropdownMenuSubContent>
                        <DropdownMenuRadioGroup value={(applied[f.key] as string) ?? ""} onValueChange={(v) => pick(f.key, v)}>
                          {f.options.map(([k, l]) => <DropdownMenuRadioItem key={k} value={k}>{l}</DropdownMenuRadioItem>)}
                        </DropdownMenuRadioGroup>
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  ))}
                  <DropdownMenuSeparator />
                  {toggles.map((t) => <DropdownMenuCheckboxItem key={t.key} checked={t.on} onCheckedChange={(v) => t.set(!!v)}>{t.label}</DropdownMenuCheckboxItem>)}
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          );
        })()}
        {active.length > 0 && (
          <button type="button" className="px-2 text-xs text-muted-foreground hover:text-foreground hover:underline"
            onClick={() => { setSearch(""); set({ ...(applied.gate ? { gate: applied.gate } : {}), ...(applied.sort ? { sort: applied.sort } : {}) }); }}>Clear all</button>
        )}
        </div>
        <div className="flex w-full min-w-0 items-center gap-2 sm:hidden">
          <div className="flex min-w-0 flex-1 flex-wrap gap-2">
            {filterChips.map((c) => (
              <button key={c.key} type="button" onClick={c.clear} aria-label={`Remove filter: ${c.label}`}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-primary/40 bg-primary/10 pl-3 pr-2 text-sm font-medium text-primary">
                <span className="max-w-[15rem] truncate" title={c.label}>{c.short ?? c.label}</span><X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ))}
          </div>
        </div>
      </form>
      </div>
      {(() => {
        const g = TAB_GROUPS.find((x) => x.keys.includes(tab));
        const shown = g ? g.keys.filter((k) => !(HIDE_WHEN_EMPTY.has(k) && tab !== k && !count(k))) : [];
        return (
          <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
            {shown.length > 1 && (
              <div role="tablist" aria-label={`${g!.label} views`} className="inline-flex max-w-full overflow-x-auto rounded-lg bg-secondary p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {shown.map((k) => {
                  const t = TABS.find((x) => x.key === k)!, active = tab === k, c = count(k);
                  return (
                    <button key={t.label} type="button" role="tab" aria-selected={active} title={VIEW_HINT[k]} onClick={() => goTab(k)}
                      className={`whitespace-nowrap rounded-md px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${active ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}>
                      {t.label}{c !== undefined ? <span className={`ml-1.5 tabular-nums ${counts.loading ? "opacity-30" : "opacity-60"}`}>{c.toLocaleString()}{counts.data?.capped ? "+" : ""}</span>
                        : counts.loading ? <span className="ml-1.5 inline-block h-2.5 w-5 animate-pulse rounded bg-muted-foreground/20 align-middle" aria-hidden="true" /> : null}
                    </button>
                  );
                })}
              </div>
            )}
            <p className="text-xs text-muted-foreground">{VIEW_HINT[tab]}</p>
          </div>
        );
      })()}

      <Dialog open={sheetOpen} onOpenChange={setSheetOpen}>
        <BottomSheetContent className="sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-[10vh] sm:w-[30rem] sm:-translate-x-1/2 sm:rounded-2xl sm:border">
          <div className="flex items-center justify-between border-b px-4 py-3">
            <DialogTitle>Filters</DialogTitle>
            <DialogDescription className="sr-only">Choose filters for the lead list, then tap Apply.</DialogDescription>
            <button type="button" aria-label="Close filters" onClick={() => setSheetOpen(false)} className="tap-auto -mr-2 rounded-full p-2 text-muted-foreground hover:text-foreground"><X className="h-5 w-5" /></button>
          </div>
          <div className="grid gap-5 overflow-y-auto px-4 py-4 sm:px-5">
            {(() => {
              const preset = (["today", "yesterday", "7d", "30d", "month", "lastmonth"] as Range[]).find((r) => { const d = rangeDates(r); return d.from === draft.from && d.to === draft.to; });
              const cur = !draft.from && !draft.to ? "all" : preset ?? "custom";
              const showCal = customOpen || cur === "custom";
              return (
                <FilterSection title="Date added">
                  <ChipChoice anyLabel="Any date" value={showCal ? "custom" : cur === "all" ? undefined : cur}
                    options={[...(["today", "7d", "30d", "month", "lastmonth"] as Range[]).map((r) => [r, RANGE_LABEL[r]] as [string, string]), ["custom", "Custom"]]}
                    onChange={(v) => { if (v === "custom") { setCustomOpen(true); return; } setCustomOpen(false); const d = v ? rangeDates(v as Range) : {}; setDraft((x) => ({ ...x, from: d.from, to: d.to })); }} />
                  {showCal && <div className="rounded-xl border p-2"><DateFilter inline from={draft.from} to={draft.to} presets={[]} onChange={(from, to) => setDraft((d) => ({ ...d, from, to }))} /></div>}
                </FilterSection>
              );
            })()}
            <FilterSection title="Zoho status"><PillSelect block label="Any status" value={draft.status} options={statusOptions} onChange={(v) => setDraft((d) => ({ ...d, status: v }))} /></FilterSection>
            <FilterSection title="Tier"><ChipChoice value={draft.tier} options={[["A", "Tier A"], ["B", "Tier B"], ["C", "Tier C"]]} onChange={(v) => setDraft((d) => ({ ...d, tier: v as "A" | "B" | "C" | undefined }))} /></FilterSection>
            <FilterSection title="Service"><ChipChoice value={draft.service} options={Object.entries(SERVICE_LABEL)} onChange={(v) => setDraft((d) => ({ ...d, service: v }))} /></FilterSection>
            <FilterSection title="Source"><ChipChoice value={draft.source} options={Object.entries(SOURCE_LABEL)} onChange={(v) => setDraft((d) => ({ ...d, source: v }))} /></FilterSection>
            <FilterSection title="Zoho source"><PillSelect block label="Any Zoho source" value={draft.zsource} options={zsourceOptions} onChange={(v) => setDraft((d) => ({ ...d, zsource: v }))} /></FilterSection>
            {showOwner && <FilterSection title="Owner"><PillSelect block label="Any owner" value={draft.owner} options={ownerOptions} onChange={(v) => setDraft((d) => ({ ...d, owner: v }))} /></FilterSection>}
            <FilterSection title="Only show">
              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-sm"><span>Leads with a phone or email</span>
                <input type="checkbox" className="h-4 w-4 accent-[hsl(var(--primary))]" checked={draft.enriched === "yes"} onChange={(e) => setDraft((d) => ({ ...d, enriched: e.target.checked ? "yes" : undefined }))} /></label>
              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-sm"><span>Follow-up due today or earlier</span>
                <input type="checkbox" className="h-4 w-4 accent-[hsl(var(--primary))]" checked={draft.followup === "due"} onChange={(e) => setDraft((d) => ({ ...d, followup: e.target.checked ? "due" : undefined }))} /></label>
              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-sm"><span>Called, but Zoho still says Untouched</span>
                <input type="checkbox" className="h-4 w-4 accent-[hsl(var(--primary))]" checked={draft.called === "1"} onChange={(e) => setDraft((d) => ({ ...d, called: e.target.checked ? "1" : undefined }))} /></label>
            </FilterSection>
          </div>
          <div className="grid grid-cols-2 gap-2 border-t px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            <Button type="button" variant="outline" onClick={clearSheet}>Clear</Button>
            <Button type="button" onClick={applySheet}>Apply</Button>
          </div>
        </BottomSheetContent>
      </Dialog>

      <ErrorBox error={leads.error ?? usage.error} onRetry={reloadAll} />
      {autoPick || (leads.loading && (!leads.data || items.length === 0)) ? <Loading rows={8} /> : items.length === 0 ? (leads.error ? null : (
        <Empty>
          No leads here{applied.search ? ` matching "${applied.search}"` : ""}{applied.owner || applied.status || applied.open || applied.tier || applied.service || applied.source || applied.zsource || applied.called || applied.enriched || applied.followup ? " for these filters" : applied.from || applied.to ? " for these dates" : ""}.
          {otherTab && (
            <div className="mt-3">
              <Button type="button" variant="outline" className="h-11" onClick={() => goTab(otherTab.key)}>
                Go to {otherTab.label} ({otherTab.n.toLocaleString()})
              </Button>
            </div>
          )}
        </Empty>)
      ) : (
        <>
        {canManage && (
          <div className="mb-2 flex items-center justify-between sm:hidden">
            <span className="text-sm text-muted-foreground">{selectMode ? `${picked.size} selected` : "Tap a lead to open it"}</span>
            <Button size="sm" variant={selectMode ? "default" : "outline"} className="h-11" aria-pressed={selectMode}
              onClick={() => { if (selectMode) setPicked(new Set()); setSelectMode(!selectMode); }}>{selectMode ? "Done" : "Select"}</Button>
          </div>
        )}
        <div className={`space-y-3 sm:hidden transition-opacity ${picked.size > 0 ? "pb-20" : ""} ${leads.loading ? "opacity-60" : ""}`} aria-busy={leads.loading} aria-label="Leads">
          {items.map((l) => <LeadCard key={l.id} l={l} open={open === l.id} onOpen={() => setOpen(l.id)} selectMode={canManage && selectMode} picked={picked.has(l.id)} onPick={() => togglePick(l.id)} />)}
        </div>
        <div className={`hidden overflow-x-auto transition-opacity sm:block ${leads.loading ? "opacity-60" : ""}`} aria-busy={leads.loading}>
          <Table>
            <TableHeader>
              <TableRow>
                {canManage && (
                  <TableHead className="w-10 pr-0">
                    <Checkbox aria-label="Select all leads on this page" checked={allPicked}
                      onCheckedChange={(v) => setPicked(v === true ? new Set(items.map((l) => l.id)) : new Set())} />
                  </TableHead>
                )}
                <SortHead k="added" label="Lead" sort={shownSort} onSort={onSort} title="Newest / oldest across all leads" />
                <SortHead k="service" label="Service" className="hidden xl:table-cell" sort={shownSort} onSort={onSort} />
                <SortHead k="source" label="Source" className="hidden xl:table-cell" sort={shownSort} onSort={onSort} />
                <SortHead k="status" label="Status" className="sm:w-36" sort={shownSort} onSort={onSort} title="Sort this page by tier" />
                <SortHead k="why" label="Why" className="hidden min-w-[8rem] md:table-cell" sort={shownSort} onSort={onSort} />
                <SortHead k="contact" label="Contact" className="sm:w-32 sm:min-w-[8.5rem]" sort={shownSort} onSort={onSort} />
                {canManage && <SortHead k="owner" label="Owner" className="hidden w-44 lg:table-cell" sort={shownSort} onSort={onSort} title="Owner in Zoho. 'With' shows the rep it is assigned to in Sales OS." />}
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((l) => (
                <TableRow key={l.id} className={`cursor-pointer hover:bg-secondary/60 ${open === l.id ? "bg-accent/70" : ""}`} onClick={() => setOpen(l.id)}>
                  {canManage && (
                    <TableCell className="w-10 pr-0" onClick={(e) => e.stopPropagation()}>
                      <Checkbox aria-label={`Select ${leadName(l)}`} checked={picked.has(l.id)} onCheckedChange={() => togglePick(l.id)} />
                    </TableCell>
                  )}
                  <TableCell>
                    <div className="min-w-0 max-sm:min-w-[6.5rem]">
                      <button type="button" className="rounded-sm text-left font-semibold hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={(e) => { e.stopPropagation(); setOpen(l.id); }}>{leadName(l)}</button>
                      {(l.title || l.company) && <div className="max-w-[18rem] break-words text-xs text-muted-foreground" title={l.company || undefined}>{[l.title, l.company].filter(Boolean).join(" · ")}</div>}
                      {l.createdAt && <div className="text-xs tabular-nums text-muted-foreground" title={`Added to Zoho ${new Date(l.createdAt).toLocaleString(undefined, { timeZone: "Asia/Kolkata" })} IST`}>Added {fmtDay(l.createdAt)}</div>}
                      <SameNumber n={l.sameNumber} />
                    </div>
                  </TableCell>
                  <TableCell className="hidden xl:table-cell">
                    <div className="flex flex-wrap gap-1.5">{(l.form?.services ?? []).map((s) => <Badge key={s} tone="neutral">{SERVICE_LABEL[s] ?? s}</Badge>)}</div>
                  </TableCell>
                  <TableCell className="hidden xl:table-cell">
                    {l.offService && l.leadSource ? <Badge tone="neutral" className="max-w-[8rem] whitespace-normal">{l.leadSource}</Badge> : l.form && l.form.source !== "unknown" ? <Badge tone={l.form.source === "referral" ? "ok" : "neutral"}>{SOURCE_LABEL[l.form.source] ?? l.form.source}{l.form.referrer ? ` · ${l.form.referrer}` : ""}</Badge> : <span className="text-muted-foreground">—</span>}
                  </TableCell>
                  <TableCell className="max-w-[7rem] sm:max-w-none"><LeadStatus l={l} /></TableCell>
                  <TableCell className="hidden min-w-[8rem] max-w-[16rem] text-sm md:table-cell"><Why research={l.research} role={l.titleRole} offService={!!l.offService} /></TableCell>
                  <TableCell><ContactCell lead={l} /></TableCell>
                  {canManage && <TableCell className="hidden text-sm lg:table-cell">
                    {l.ownerName ? (
                      <span className="inline-flex items-center gap-2">
                        <span aria-hidden="true" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[11px] font-semibold text-primary">{l.ownerName.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("")}</span>
                        <span className="whitespace-nowrap">{l.ownerName}</span>
                      </span>
                    ) : <span className="text-muted-foreground">—</span>}
                    {l.assignment?.rep && l.assignment.rep !== l.ownerName && <div className="mt-1 text-xs text-muted-foreground">With {l.assignment.rep}</div>}</TableCell>}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        </>
      )}
      {(cursors.length > 0 || next) && <nav className="mt-4 flex items-center gap-2" aria-label="Pagination">
        <Button size="sm" variant="outline" disabled={cursors.length === 0} onClick={() => setCursors((c) => c.slice(0, -1))}><ChevronLeft /> Previous</Button>
        <Button size="sm" variant="outline" disabled={!next} onClick={() => { if (next) setCursors((c) => [...c, next]); }}>Next <ChevronRight /></Button>
      </nav>}
      {picked.size > 0 && (
        <div role="region" aria-label="Selected leads" className="fixed inset-x-4 bottom-4 z-40 mx-auto flex max-w-xl items-center gap-2 rounded-lg border bg-card p-3 shadow-lg">
          <Button size="icon" variant="ghost" className="h-8 w-8 shrink-0" aria-label="Clear selection" disabled={bulkBusy !== null} onClick={() => setPicked(new Set())}><X /></Button>
          <span className="mr-auto whitespace-nowrap text-sm font-medium tabular-nums">{picked.size} selected</span>
          <Button size="sm" variant="outline" disabled={bulkBusy !== null} onClick={() => runBulk("research")}>
            {bulkBusy === "research" ? <Loader2 className="animate-spin" /> : <Telescope />}Research
          </Button>
          <Button size="sm" variant="outline" disabled={bulkBusy !== null} onClick={() => runBulk("enrich")}>
            {bulkBusy === "enrich" ? <Loader2 className="animate-spin" /> : <Sparkles />}Enrich
          </Button>
        </div>
      )}
      <Dialog modal={false} open={!!open} onOpenChange={(v) => { if (!v) setOpen(null); }}>
        <SidePanelContent className="w-[46rem] max-w-[100vw] gap-0 overflow-hidden p-0 max-lg:w-[min(46rem,100vw)]"
          onInteractOutside={(e) => e.preventDefault()}>
          {open && <>
            <LeadNav ids={items.map((x) => x.id)} current={open} onGo={setOpen} />
            <LeadPanel key={open} id={open} row={items.find((x) => x.id === open)} usage={usage.data} onChanged={reloadAll} canManage={canManage} />
          </>}
        </SidePanelContent>
      </Dialog>
    </section>
  );
}
