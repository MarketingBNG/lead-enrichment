import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronLeft, ChevronRight, Loader2, RefreshCw, Search, Sparkles, Telescope } from "lucide-react";
import { api } from "../api";
import { href, navigate, useRoute } from "../router";
import type { DmClass, EnqueueResult, EnrichmentUsage, EvaluateResult, LeadRow, Me, ResearchSummary } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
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

export function leadName(l: Pick<LeadRow, "firstName" | "lastName">): string {
  return [l.firstName, l.lastName].filter(Boolean).join(" ") || "(no name)";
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
  if (u.providers.length === 0) return "No enrichment provider is configured (set APOLLO_API_KEY or CLAY_TABLE_WEBHOOK_URL).";
  return u.providers
    .map((p) => `${PROVIDER_LABEL[p] ?? p}: on-demand ${usedFor(u, p, "on_demand")}/${u.caps.on_demand}, new ${usedFor(u, p, "new")}/${u.caps.new}, backfill ${usedFor(u, p, "backfill")}/${u.caps.backfill}`)
    .join("\n") + `\nCaps reset at 00:00 UTC (today is ${u.day}).`
    + (u.research?.enabled
      ? `\nResearch (${u.research.model}): ${u.research.usedThisMonth}/${u.research.caps.monthly} this month; today on-demand ${usedFor(u, "research", "on_demand")}/${u.research.caps.on_demand}, new ${usedFor(u, "research", "new")}/${u.research.caps.new}, backfill ${usedFor(u, "research", "backfill")}/${u.research.caps.backfill}.`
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

export function UsageWidget({ usage }: { usage?: EnrichmentUsage }) {
  if (!usage) return null;
  if (usage.providers.length === 0) return <Badge tone="warn">Enrichment off: no provider configured</Badge>;
  const total = usage.caps.new + usage.caps.backfill + usage.caps.on_demand;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="flex flex-wrap items-center gap-1.5 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" tabIndex={0} aria-label={usageTooltip(usage)}>
          <span className="text-xs text-muted-foreground">Credits used today</span>
          {usage.providers.map((p) => {
            const used = usedFor(usage, p);
            return (
              <Badge key={p} tone={used >= total ? "danger" : used >= total * 0.8 ? "warn" : "neutral"}>
                {PROVIDER_LABEL[p] ?? p} {used}/{total}
              </Badge>
            );
          })}
          {usage.research?.enabled && (
            <Badge tone={!usage.research.available ? "warn" : usage.research.usedThisMonth >= usage.research.caps.monthly ? "danger" : "neutral"}>
              {usage.research.available ? `Research ${usage.research.usedThisMonth}/${usage.research.caps.monthly} this month` : "Research off (no AI key)"}
            </Badge>
          )}
          {(() => {
            const au = usage?.research?.audit;
            const auditBadge = au && au.pct !== null ? (
              <span title={`Weekly AI fact check (${new Date(au.at).toLocaleDateString()}): ${au.sampled} leads, ${au.confirmed} claims confirmed, ${au.contradicted} wrong, ${au.unverified} could not be checked.${au.wrong.length ? "\nWrong:\n" + au.wrong.slice(0, 5).map((w) => `• ${w.claim} (${w.note})`).join("\n") : ""}`}>
                <Badge tone={au.pct >= 90 ? "ok" : au.pct >= 75 ? "warn" : "danger"}>Fact-checked {au.pct}%</Badge>
              </span>
            ) : null;
            const a = accuracyOf(usage);
            return (<>
              {auditBadge}
              {a ? <Badge tone={a.pct >= 85 ? "ok" : a.pct >= 70 ? "warn" : "danger"}>AI accuracy {a.pct}% ({a.n} checks)</Badge> : null}
            </>);
          })()}
        </div>
      </TooltipTrigger>
      <TooltipContent>{usageTooltip(usage)}</TooltipContent>
    </Tooltip>
  );
}

export function EnrichmentBadge({ status, lastEnrichedAt }: { status?: string; lastEnrichedAt?: string | null }) {
  if (status === "requested") return <Badge tone="info">Pending</Badge>;
  if (lastEnrichedAt) return <Badge tone="ok">Enriched {fmtDate(lastEnrichedAt)}</Badge>;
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
    case "too_soon": return "This lead was enriched too recently to force again.";
    case "skipped_recent": return "Enriched recently; skipped to save credits.";
    case "already_requested": return "Already requested today.";
    case "excluded": return "This lead's status is excluded from enrichment.";
    case "no_providers": return "No enrichment provider is configured.";
    case "not_found": return "Lead not found in Zoho.";
    case "research_required": return "Research this lead first. Credits are only spent on leads that pass.";
    case "gate_hold": return `Held: ${(r.gate?.reasons ?? []).map(reasonLabel).join(", ") || "did not pass the gate"}. Use "Enrich anyway" to override.`;
    default: return String(r.status);
  }
}

export const REASON_LABEL: Record<string, string> = {
  not_decision_maker: "not a decision maker",
  dm_unknown: "role unknown",
  influencer: "influencer, not the buyer",
  insufficient_data: "no company or domain",
  job_seeker: "job seeker or student",
  pre_score_below_min: "low fit score",
  company_not_found: "company not found",
  research_failed: "research failed",
  too_large: "company too large",
  public_company: "publicly listed company",
  no_us_presence: "no US presence found",
  no_real_company: "no real company (e.g. self-employed)",
  company_inactive: "company closed per registry (struck off / dissolved)",
  fact_check_failed: "fact check found the company facts wrong",
  needs_review: "needs human check (facts not verified by 2 sources)",
  "gate:not_job_seeker": "job seeker or student",
};
export const reasonLabel = (r: string) => REASON_LABEL[r] ?? r.replace(/_/g, " ");
/** Same, starting with a capital letter (table cells and lists). */
export const reasonTitle = (r: string) => { const s = reasonLabel(r); return s.charAt(0).toUpperCase() + s.slice(1); };
export const DM_LABEL: Record<DmClass, string> = {
  decision_maker: "Decision maker", influencer: "Influencer", not_decision_maker: "Not a decision maker", unknown: "Role unknown",
};
/** P1/P2/P3 from the pre-score shown to sales as tier A/B/C. */
export const tierOf = (p?: string | null) => (p === "P1" ? "A" : p === "P2" ? "B" : p === "P3" ? "C" : undefined);

export const TRIGGER_LABEL: Record<string, string> = {
  funding: "Raised funding", finance_hiring: "Hiring in finance", us_expansion: "US expansion", india_expansion: "India expansion",
  leadership_change: "Finance leadership change", compliance_issue: "Compliance issue", acquisition: "Acquisition", other: "Other trigger",
};

/** Buying-trigger, no-finance-head and decision-maker count chips next to the gate badge. */
export function SignalChips({ research }: { research?: ResearchSummary }) {
  if (!research) return null;
  const t = research.triggers ?? [];
  return (
    <span className="ml-1 inline-flex flex-wrap gap-1 align-middle">
      {t.length > 0 && <WithTip tip={t.map((x) => `• ${TRIGGER_LABEL[x] ?? x}`).join("\n")}><Badge tone="info">{t.length} trigger{t.length > 1 ? "s" : ""}</Badge></WithTip>}
      {research.noFinanceHead && <Badge tone="info">No CFO</Badge>}
      {(research.decisionMakers ?? 0) > 0 && <Badge tone="neutral">{research.decisionMakers} DM{research.decisionMakers! > 1 ? "s" : ""} found</Badge>}
    </span>
  );
}

export function GateBadge({ research }: { research?: ResearchSummary }) {
  if (!research || research.status === "none") return <span className="text-xs text-muted-foreground">Not researched</span>;
  if (research.status === "requested") return <Badge tone="info">Researching…</Badge>;
  if (research.gate === "pass") {
    const tier = tierOf(research.priority);
    return <Badge tone="ok">{tier ? `Tier ${tier} · ` : ""}Fit {research.preScore ?? "?"}{research.dm === "decision_maker" ? " · DM" : ""}</Badge>;
  }
  if (research.gate === "hold") {
    const first = research.reasons[0];
    return (
      <WithTip tip={`Held before spending credits:\n${research.reasons.map((r) => `• ${reasonLabel(r)}`).join("\n")}`}>
        <Badge tone={research.status === "failed" ? "danger" : "warn"}>Held: {first ? reasonLabel(first) : "gate"}</Badge>
      </WithTip>
    );
  }
  if (research.status === "failed") return <Badge tone="danger">Research failed</Badge>;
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
      <p className="mt-2 text-xs text-muted-foreground">Held leads can still be enriched with "Enrich anyway". The override is logged.</p>
    </details>
  );
}

export function evaluateMessage(r: EvaluateResult): string {
  switch (r.status) {
    case "queued": return "Researching the company and contact. Credits are spent only if the lead passes.";
    case "held": return `Held: ${(r.gate?.reasons ?? []).map(reasonLabel).join(", ")}. No credits spent.`;
    case "passed": return r.enrichment ? `Passed the gate. ${enqueueMessage(r.enrichment)}` : "Passed the gate.";
    case "research_capped": return "Research limit reached for now (daily or monthly). Try again later.";
    case "skipped_recent": return "Researched recently; skipped to save cost.";
    case "already_requested": return "Already researched today.";
    case "excluded": return "This lead's status is excluded.";
    case "not_found": return "Lead not found in Zoho.";
    default: return String(r.status);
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
export function LeadActions({ lead, usage, onDone, compact = true }: { lead: LeadRow; usage?: EnrichmentUsage; onDone: () => void; compact?: boolean }) {
  const [busy, setBusy] = useState<"research" | "enrich" | null>(null);
  const [msg, setMsg] = useState<string>();
  const gateOn = usage?.gate?.enabled ?? false;
  const r = lead.research;
  const capped = onDemandCapped(usage);
  const off = usage !== undefined && usage.providers.length === 0;
  const enriching = lead.enrichment?.status === "requested";
  const run = async (kind: "research" | "enrich", override = false) => {
    setBusy(kind); setMsg(undefined);
    try {
      if (kind === "research") { const x = await api.researchLead(lead.id); setMsg(evaluateMessage(x)); toastEvaluate(x); }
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
    <WithTip tip={capped ? `Daily on-demand cap reached.\n${usageTooltip(usage)}` : override ? "Spends Apollo/Clay credits even though the gate held this lead. Logged." : usageTooltip(usage)}>
      <Button size="sm" variant={override ? "secondary" : "outline"} aria-label={`${label} ${leadName(lead)}`}
        disabled={busy !== null || capped || off || enriching} onClick={() => run("enrich", override)}>
        {spin("enrich") ? <Loader2 className="animate-spin" /> : <Sparkles />}{enriching ? "Enriching…" : label}
      </Button>
    </WithTip>
  );
  let buttons: React.ReactNode;
  if (!gateOn) buttons = enrichBtn("Enrich", false);
  else if (!r || r.status === "none" || r.status === "requested") buttons = researchBtn;
  else if (r.gate === "pass") buttons = enrichBtn("Enrich", false);
  else buttons = <>{enrichBtn("Enrich anyway", true)}{!compact && researchBtn}</>;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {buttons}
      {msg && <span className="text-xs text-muted-foreground" role="status">{msg}</span>}
    </div>
  );
}

/** One plain word for where the lead stands. */
export function Verdict({ research }: { research?: ResearchSummary }) {
  if (!research || research.status === "none") return <span className="text-sm text-muted-foreground">Not researched</span>;
  if (research.status === "requested") return <Badge tone="info">Researching…</Badge>;
  if (research.gate === "pass") { const t = tierOf(research.priority); return <Badge tone="ok">Ready{t ? ` · Tier ${t}` : ""}</Badge>; }
  if (research.gate === "hold") return <Badge tone={research.status === "failed" ? "danger" : "warn"}>Held</Badge>;
  if (research.status === "failed") return <Badge tone="danger">Research failed</Badge>;
  return <span className="text-sm text-muted-foreground">—</span>;
}

/** Why it passed (best buying signal) or why it was held (first reason; the rest on hover). */
export function Why({ research }: { research?: ResearchSummary }) {
  if (!research || research.status === "none" || research.status === "requested") return <span className="text-muted-foreground">—</span>;
  if (research.gate === "pass") {
    const t = research.triggers ?? [];
    if (t.length) return <span>{TRIGGER_LABEL[t[0]!] ?? t[0]}{t.length > 1 && <span className="text-muted-foreground"> +{t.length - 1} more</span>}</span>;
    if (research.noFinanceHead) return <span>No CFO or finance head</span>;
    return <span>{research.dm === "decision_maker" ? "Decision maker confirmed" : "Good fit"}</span>;
  }
  const [first, ...rest] = research.reasons ?? [];
  if (!first) return <span className="text-muted-foreground">—</span>;
  return (
    <WithTip tip={rest.length ? research.reasons.map((r) => `• ${reasonLabel(r)}`).join("\n") : undefined}>
      <span>{reasonTitle(first)}{rest.length > 0 && <span className="text-muted-foreground"> +{rest.length} more</span>}</span>
    </WithTip>
  );
}

function ContactCell({ lead }: { lead: LeadRow }) {
  if (lead.enrichment?.status === "requested") return <span className="text-muted-foreground">Looking…</span>;
  if (lead.enrichment?.lastEnrichedAt) return <Badge tone="ok">Found</Badge>;
  return <span className="text-muted-foreground">—</span>;
}

type GateFilter = "pass" | "hold" | "pending" | "none";
type Filters = { search?: string; status?: string; enriched?: "yes" | "no"; gate?: GateFilter };

export function LeadsPage(_props: { me: Me }) {
  const q = useRoute().query.get("gate");
  const initialGate = (["pass", "hold", "pending", "none"] as const).find((g) => g === q) ?? "";
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [enriched, setEnriched] = useState<"" | "yes" | "no">("");
  const [gate, setGate] = useState<"" | GateFilter>(initialGate);
  const [applied, setApplied] = useState<Filters>(initialGate ? { gate: initialGate } : {});
  const [cursors, setCursors] = useState<string[]>([]); // cursors of pages after the first
  const cursor = cursors[cursors.length - 1];
  const leads = useAsync(() => api.listLeads({ ...applied, cursor }), [JSON.stringify(applied), cursor]);
  const usage = useAsync(() => api.enrichmentUsage(), []);
  const reloadAll = () => { leads.reload(); usage.reload(); };
  const running = (leads.data?.items ?? []).some((l) => l.research?.status === "requested" || l.enrichment?.status === "requested");
  usePollWhile(running, reloadAll);

  const apply = (e: FormEvent) => {
    e.preventDefault();
    setCursors([]);
    const f: Filters = {};
    if (search.trim()) f.search = search.trim();
    if (status.trim()) f.status = status.trim();
    if (enriched) f.enriched = enriched;
    if (gate) f.gate = gate;
    setApplied(f);
  };

  const items = leads.data?.items ?? [];
  const next = leads.data?.nextCursor ?? null;
  return (
    <section aria-labelledby="leads-h">
      <PageHeader id="leads-h" title="Leads">
        <Button size="sm" variant="outline" onClick={reloadAll} disabled={leads.loading}>
          <RefreshCw className={leads.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>
      <p className="mb-4 text-sm text-muted-foreground">Click a name to see everything the research found.</p>
      <form className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto]" onSubmit={apply} role="search">
        <div className="relative">
          <Label className="sr-only" htmlFor="l-search">Search</Label>
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <Input id="l-search" type="search" className="pl-8" placeholder="Name, company or email" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={100} />
        </div>
        <div>
          <Label className="sr-only" htmlFor="l-status">Zoho Lead Status</Label>
          <Input id="l-status" placeholder="Zoho Lead Status" value={status} onChange={(e) => setStatus(e.target.value)} />
        </div>
        <div>
          <Label className="sr-only" htmlFor="l-enriched">Enrichment</Label>
          <Select value={enriched || "any"} onValueChange={(v) => setEnriched(v === "any" ? "" : (v as "yes" | "no"))}>
            <SelectTrigger id="l-enriched" aria-label="Enrichment"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="any">Any contact</SelectItem>
              <SelectItem value="yes">Contact found</SelectItem>
              <SelectItem value="no">No contact yet</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div>
          <Label className="sr-only" htmlFor="l-gate">Research gate</Label>
          <Select value={gate || "any"} onValueChange={(v) => setGate(v === "any" ? "" : (v as GateFilter))}>
            <SelectTrigger id="l-gate" aria-label="Research gate"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="any">Any verdict</SelectItem>
              <SelectItem value="pass">Ready</SelectItem>
              <SelectItem value="hold">Held</SelectItem>
              <SelectItem value="pending">Researching</SelectItem>
              <SelectItem value="none">Not researched</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <Button type="submit">Apply</Button>
      </form>
      {(applied.enriched || applied.gate) && <p className="mb-2 text-xs text-muted-foreground">Filters apply to each page of 50, so a page may show fewer rows.</p>}
      <ErrorBox error={leads.error ?? usage.error} />
      {leads.loading && !leads.data ? <Loading rows={6} /> : items.length === 0 ? (
        <Empty>No leads match.</Empty>
      ) : (
        <Card className="overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Lead</TableHead><TableHead>Company</TableHead><TableHead>Verdict</TableHead>
                <TableHead className="hidden md:table-cell">Why</TableHead><TableHead>Contact</TableHead>
                <TableHead><span className="sr-only">Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((l) => (
                <TableRow key={l.id}>
                  <TableCell>
                    <a className="font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                      href={href(`/leads/${l.id}`, l.research && l.research.status !== "none" ? { tab: "research" } : undefined)}
                      onClick={(e) => { e.preventDefault(); navigate(`/leads/${l.id}`, l.research && l.research.status !== "none" ? { tab: "research" } : undefined); }}>{leadName(l)}</a>
                    {l.title && <div className="text-xs text-muted-foreground">{l.title}</div>}
                  </TableCell>
                  <TableCell className="max-w-[22rem] [overflow-wrap:anywhere]">
                    {l.company}
                    {(l.rawStatus ?? l.legacyStatus ?? l.status) && <div className="text-xs text-muted-foreground">Zoho: {l.rawStatus ?? l.legacyStatus ?? l.status}</div>}
                  </TableCell>
                  <TableCell><Verdict research={l.research} /></TableCell>
                  <TableCell className="hidden max-w-[16rem] text-sm md:table-cell"><Why research={l.research} /></TableCell>
                  <TableCell><ContactCell lead={l} /></TableCell>
                  <TableCell><LeadActions lead={l} usage={usage.data} onDone={reloadAll} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      <nav className="mt-4 flex items-center gap-2" aria-label="Pagination">
        <Button size="sm" variant="outline" disabled={cursors.length === 0} onClick={() => setCursors((c) => c.slice(0, -1))}><ChevronLeft /> Previous</Button>
        <Button size="sm" variant="outline" disabled={!next} onClick={() => { if (next) setCursors((c) => [...c, next]); }}>Next <ChevronRight /></Button>
      </nav>
    </section>
  );
}
