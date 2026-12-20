import { BeforeYouCall } from "./BeforeYouCall";
import { SeenBefore } from "./SeenBefore";
import { LeadCallsCard } from "./LeadCalls";
import { DialerBar } from "./TodayDialer";
import { useState } from "react";
import { ArrowRight, ChevronRight, ExternalLink, Loader2, Lock, RotateCw, Sparkles, Telescope, ThumbsDown, ThumbsUp } from "lucide-react";
import { api, ApiError } from "../api";
import { activityText, actorLabel, DetailsLine, failReason, FailedBadge, fmtIst } from "./Activity";
import { href, useRoute } from "../router";
import type { Confidence, DecisionMakerContact, FactCheckClaim, LeadDetail, LeadRow, FeedbackPart, GateResult, Me, Presence, ResearchData, ResearchRecord, RevealedContact, VerifiedFact } from "../types";
import { Badge, Bar, ConfidenceBadge, Empty, ErrorBox, fmtDate, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import {
  DM_LABEL, EnrichmentBadge, TRIGGER_LABEL, usePollWhile, enqueueMessage, evaluateMessage, GateBadge, leadName, onDemandCapped, PROVIDER_LABEL,
  LeadStatusPicker, plainTierReason, reasonLabel, reasonTitle, SIGNAL_LABEL, tierOf, toastEnqueue, uniqReasons, toastEvaluate, usageTooltip, WhyCard, WithTip,
} from "./Leads";
import { NO_CONTACT_LABEL } from "../researchState";
import { agoText } from "../lastContact";
import { bestContact, MobileContactBar } from "../contact";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SortHead, useSort } from "@/components/ui/sort-head";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

/** Plain words for what the decision-maker verdict rests on (gate.dmBasis). */
const DM_BASIS: Record<NonNullable<GateResult["dmBasis"]>, string> = {
  title: "Job title in Zoho is a decision-maker title",
  research: "Web research found they own or lead the company",
  both: "Job title and web research agree",
  apollo_title: "Apollo's title for this person is a decision-maker title",
  pdl_title: "People Data Labs' title for this person is a decision-maker title",
  clay_title: "Clay's title for this person is a decision-maker title",
  own_domain_email: "Writes from a personal mailbox on the company's own domain, at a small company (size known)",
  owner_on_site: "Named as founder / owner of the business on the website they gave us",
  contact_on_site: "Their own phone or email is the business's contact on the website they gave us",
  individual: "The person is the buyer (no company)",
  referral_partner: "Referral partner: no decision-maker check needed",
  other_decision_maker: "Not a decision maker themselves, but a decision maker at the company is confirmed (Apollo or the company's own website): ask for them",
  influencer: "Role is clear: an influencer, not the final buyer",
  not_decision_maker: "Role is clear: not a decision maker",
  unverified: "Not confirmed as a decision maker (title missing or unclear, and research could not confirm it)",
};

const ZOHO_FIELDS: [string, string][] = [
  ["company", "Company"], ["title", "Title"], ["email", "Email"], ["phone", "Phone"], ["linkedinUrl", "LinkedIn"],
  ["domain", "Domain"], ["industry", "Industry"], ["employeeCount", "Employees"], ["country", "Country"],
  ["rawStatus", "Lead Status"], ["ownerName", "Owner"],
  ["servicesRequired", "Service asked for"], ["description", "Form answers"], ["leadSource", "Lead source"], ["clientCategory", "Client category"],
];

/** "$1M-$5M (estimated)" from research details; the USD number when no range was given. */
function revenueText(d: { revenueRange?: string | null; annualRevenueUsd?: number | null; revenueBasis?: string | null }): string | null {
  const usd = d.annualRevenueUsd;
  const text = d.revenueRange || (typeof usd === "number" ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 }).format(usd) : null);
  if (!text) return null;
  return d.revenueBasis === "estimated" ? `${text} (estimated)` : text;
}

const HOW: Record<string, string> = {
  crm_ui: "in Zoho", mass_update: "mass update", mass_update_via_scheduler: "scheduled mass update", workflow: "Zoho workflow", blueprint: "Blueprint",
  sales_os: "in Sales OS", crm_api: "integration", bulkapi: "import", custom_function: "Zoho function", convert: "conversion", wizard: "wizard", macro: "macro", assignment_rules: "assignment rule",
};
/** Who changed the lead's Zoho status and when (Zoho timeline), with the changes Sales OS saw itself. Read-only. */
function StatusHistoryCard({ id, version }: { id: string; version?: string }) {
  const h = useAsync(() => api.statusHistory(id), [id, version]);
  const fmt = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  // A pick that Zoho has by now (written to Zoho later, or set there as well) is in Zoho's timeline: it is listed once, from Zoho.
  const picked = (h.data?.salesOs ?? []).filter((p) => !(h.data?.zoho ?? []).some((z) => z.to === p.to && z.from === p.from && z.at >= p.at))
    .map((p) => ({ ...p, by: p.by.includes("@") ? p.by.split("@")[0]! : p.by }));
  // Zoho's timeline, with the statuses picked in Sales OS (Zoho does not have those while it is read-only), newest first.
  const fromZoho = h.data?.zoho ?? (h.data?.local ?? []).filter((c) => !picked.some((p) => p.from === c.from && p.to === c.to && Math.abs(Date.parse(p.at) - Date.parse(c.at)) < 60_000))
    .map((c) => ({ at: c.at, from: c.from, to: c.to, by: undefined as string | undefined, source: undefined as string | undefined }));
  const rows = [...fromZoho, ...picked].sort((a, b) => b.at.localeCompare(a.at));
  return (
    <Card>
      <CardHeader>
        <CardTitle>Status history</CardTitle>
        <CardDescription>Every change of the Zoho Lead Status, newest first.</CardDescription>
      </CardHeader>
      <CardContent>
        {h.loading && !h.data ? <Loading label="Loading history" /> : h.error ? <ErrorBox error={h.error} onRetry={h.reload} /> : rows.length === 0 ? (
          <Empty>{h.data?.zohoError ? "Zoho's history could not be read just now, and no change was seen yet." : "No status change yet."}</Empty>
        ) : (
          <ol className="space-y-2 text-sm">
            {rows.map((r, i) => (
              <li key={`${r.at}-${i}`} className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="min-w-0 break-words">{r.from ?? "No status"} → <span className="font-medium">{r.to ?? "No status"}</span></span>
                <span className="text-xs text-muted-foreground">{[r.by, r.source ? HOW[r.source] ?? r.source.replace(/_/g, " ") : null].filter(Boolean).join(", ")}{r.by || r.source ? " · " : ""}{fmt(r.at)}</span>
              </li>
            ))}
          </ol>
        )}
        {h.data?.zohoError && rows.length > 0 && <p className="mt-2 text-xs text-muted-foreground">Zoho's history could not be read just now; these are the changes Sales OS saw.</p>}
      </CardContent>
    </Card>
  );
}

/** Everything done on this lead (people, API keys, Sales OS, webhooks) plus Zoho status changes. Managers and ops admins only; hidden on 403. */
function ActivityCard({ id }: { id: string }) {
  const a = useAsync(() => api.activity.forLead(id, 100), [id]);
  const [all, setAll] = useState(false);
  if (a.error instanceof ApiError && a.error.status === 403) return null;
  const items = a.data?.items ?? [];
  const shown = all ? items : items.slice(0, 30);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Activity</CardTitle>
        <CardDescription>Everything done on this lead, newest first.</CardDescription>
      </CardHeader>
      <CardContent>
        {a.loading && !a.data ? <Loading label="Loading activity" /> : a.error ? <ErrorBox error={a.error} onRetry={a.reload} /> : items.length === 0 ? (
          <Empty>No activity recorded yet.</Empty>
        ) : (
          <>
            <ol className="space-y-2 text-sm">
              {shown.map((r) => (
                <li key={r.id}>
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <span className="min-w-0 break-words [overflow-wrap:anywhere]"><span className="font-medium">{actorLabel(r)}:</span> {activityText(r)}{!r.ok && <> <FailedBadge i={r} />{failReason(r) && <span className="text-destructive"> · {failReason(r)}</span>}</>}</span>
                    <span className="text-xs text-muted-foreground">{fmtIst(r.at)}</span>
                  </div>
                  <DetailsLine details={r.details} />
                </li>
              ))}
            </ol>
            {items.length > 30 && <Button variant="ghost" size="sm" className="mt-2" onClick={() => setAll((v) => !v)}>{all ? "Show latest 30" : items.length >= 100 ? "Show latest 100" : `Show all (${items.length})`}</Button>}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Zoho facts the copy of Zoho adds to the record card (only the ones the lead has): next follow-up, the Deal, why lost, campaign. */
function zohoExtraRows(lead: LeadRow): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const raw = String(lead.rawStatus ?? lead.legacyStatus ?? "");
  const closed = !!lead.converted || ["Dead Lead", "Lead Lost", "Lost Lead", "Junk Lead", "Looking For Job"].includes(raw);
  if (lead.followUpAt !== undefined && !closed) {
    const f = lead.followUpAt;
    out.push(["Next follow-up", f === null ? "No open task in Zoho" : f === "0000-00-00" ? "Open task with no date (due now)"
      : `${new Date(`${f}T12:00:00+05:30`).toLocaleDateString(undefined, { dateStyle: "medium" })}${f < today ? " (overdue)" : f === today ? " (today)" : ""}`]);
  }
  if (lead.deal) {
    const amt = typeof lead.deal.amount === "number" && lead.deal.amount > 1 ? ` · ${lead.deal.amount.toLocaleString()}` : "";
    out.push(["Deal", `${lead.deal.name ?? "Deal"} · ${lead.deal.stage ?? "no stage"}${amt}`]);
    if (lead.deal.lossReason) out.push(["Deal lost because", lead.deal.lossReason]);
  } else if (lead.converted) out.push(["Deal", "Converted without a Deal in Zoho"]);
  if (lead.lostReason) out.push([raw === "Lead Lost" || raw === "Lost Lead" || raw === "Dead Lead" ? "Lead lost because" : "Lost reason (from earlier)", lead.lostReason]);
  const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  if (lead.zohoCalls && lead.zohoCalls.count > 0) out.push(["Calls in Zoho", `${lead.zohoCalls.count} · last ${lead.zohoCalls.last ? when(lead.zohoCalls.last) : "—"}`]);
  // Calls from the lead that nobody answered: worth a call back, and not counted as calls made.
  const missed = lead.zohoCalls?.missed;
  if (missed && missed.count > 0) out.push(["Missed calls from the lead", `${missed.count} · last ${when(missed.last)}${!lead.zohoCalls?.last ? " (no call made to them yet)" : missed.last > lead.zohoCalls.last ? " (after the last call made)" : ""}`]);
  if (lead.conversionFailureReason) out.push(["Did not convert because", lead.conversionFailureReason]);
  if (lead.qualificationTags) out.push(["Qualification tags", lead.qualificationTags]);
  if (lead.leadSegment) out.push(["Segment", lead.leadSegment]);
  const campaign = [lead.adCampaign, lead.adSet, lead.utmCampaign, lead.campaignName, lead.formName].filter((v, i, a) => !!v && a.indexOf(v) === i).join(" · ");
  if (campaign) out.push(["Campaign / form", campaign]);
  const utm = [lead.utmSource, lead.utmMedium].filter(Boolean).join(" / ");
  if (utm) out.push(["Ad source / medium (UTM)", utm]);
  return out;
}

function show(v: unknown): string {
  if (v === undefined || v === null || v === "") return "—";
  if (Array.isArray(v)) return v.map(show).join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Only http(s) URLs become links (research sources come from the web and are untrusted). */
function safeUrl(u: string): string | undefined {
  try { const x = new URL(u); return x.protocol === "http:" || x.protocol === "https:" ? x.toString() : undefined; } catch { return undefined; }
}

const rowHead = "w-[38%] text-left align-top text-sm font-medium normal-case tracking-normal text-muted-foreground";
const presenceTone = (p: Presence) => (p === "yes" ? "ok" : p === "likely" ? "info" : p === "no" ? "danger" : "neutral");
const DM_VERDICT: Record<ResearchData["poc"]["decisionMaker"], string> = { yes: "Decision maker", likely: "Likely decision maker", unlikely: "Unlikely to decide", unknown: "Could not verify" };

function GateCard({ gate, minPreScore }: { gate?: GateResult; minPreScore?: number }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          Fit and decision maker
          {gate && <Badge tone={gate.outcome === "pass" ? "ok" : "warn"}>{gate.outcome === "pass" ? (gate.review?.decision === "approve" ? "Approved by a person" : "Passed") : gate.review?.decision === "reject" ? "Held · rejected" : "Held"}</Badge>}
        </CardTitle>
        <CardDescription>Decided before any Apollo or Clay credit is spent. Only US-India cross-border companies pass.</CardDescription>
      </CardHeader>
      <CardContent>
        {!gate ? <Empty>Not researched yet. Click "Research now" to check the company and the contact.</Empty> : (
          <Table><TableBody>
            <TableRow>
              <TableHead scope="row" className={rowHead}>Contact</TableHead>
              <TableCell>{gate.matchedSignals.includes("individual_track") ? "The person is the buyer (no company)" : gate.dm === "unknown" || !gate.dmSource ? "Not confirmed" : <>{DM_LABEL[gate.dm]} <span className="text-xs text-muted-foreground">(from {gate.dmSource === "both" ? "title and research" : gate.dmSource})</span></>}</TableCell>
            </TableRow>
            {gate.dmBasis && (
              <TableRow>
                <TableHead scope="row" className={rowHead}>{gate.outcome === "pass" ? "Why it passed" : "Role check"}</TableHead>
                <TableCell className="text-sm">{DM_BASIS[gate.dmBasis]}</TableCell>
              </TableRow>
            )}
            <TableRow>
              <TableHead scope="row" className={rowHead}>Fit score</TableHead>
              <TableCell>
                <div className="flex items-center gap-2">
                  <span className="w-8 tabular-nums">{gate.preScore ?? "—"}</span>
                  <div className="flex-1"><Bar value={gate.preScore ?? 0} max={100} label={`Fit score ${gate.preScore ?? 0} of 100`} /></div>
                  {tierOf(gate.priority) && <Badge tone="info">Tier {tierOf(gate.priority)}</Badge>}
                </div>
                {gate.tierReason && <div className="mt-1 text-xs text-muted-foreground">{plainTierReason(gate.tierReason)}</div>}
                {minPreScore !== undefined && !gate.matchedSignals.includes("individual_track") && !gate.matchedSignals.includes("incorporation_track") && <div className="mt-1 text-xs text-muted-foreground">A lead needs {minPreScore} or more.</div>}
              </TableCell>
            </TableRow>
            {gate.matchedSignals.length > 0 && (
              <TableRow>
                <TableHead scope="row" className={rowHead}>What the score is based on</TableHead>
                <TableCell><div className="flex flex-wrap gap-1.5">{gate.matchedSignals.map((m) => <Badge key={m}>{SIGNAL_LABEL[m] ?? m.replace(/_/g, " ")}</Badge>)}</div></TableCell>
              </TableRow>
            )}
            {gate.reasons.length > 0 && (
              <TableRow>
                <TableHead scope="row" className={rowHead}>{gate.outcome === "pass" ? "Note" : "Why held"}</TableHead>
                <TableCell><ul className="list-disc pl-4 text-sm">{uniqReasons(gate.reasons).map((r) => <li key={r}>{reasonTitle(r)}</li>)}</ul></TableCell>
              </TableRow>
            )}
            {gate.review && (
              <TableRow>
                <TableHead scope="row" className={rowHead}>{gate.review.decision === "approve" ? "Approved" : "Rejected"}</TableHead>
                <TableCell className="text-sm">By {gate.review.by} on {fmtDate(gate.review.at)}{gate.review.note ? ` · "${gate.review.note}"` : ""}
                  {gate.review.heldFor?.length ? <div className="text-xs text-muted-foreground">Was held for: {uniqReasons(gate.review.heldFor).map(reasonTitle).join(", ")}</div> : null}</TableCell>
              </TableRow>
            )}
            <TableRow>
              <TableHead scope="row" className={rowHead}>Checked on</TableHead>
              <TableCell className="text-xs text-muted-foreground">{fmtDate(gate.evaluatedAt)} · {gate.basis === "research" ? "with AI research" : gate.matchedSignals.includes("individual_track") ? "from the form answers (no company to research)" : "from the Zoho record and form only"}</TableCell>
            </TableRow>
          </TableBody></Table>
        )}
      </CardContent>
    </Card>
  );
}

/** Buying triggers + finance-team check (why they may need a fractional CFO now). */
const LEGAL_FORM: Record<string, string> = { private_limited: "Private limited", public_limited: "Public limited", llp: "LLP", partnership: "Partnership",
  proprietorship: "Sole proprietorship", trust_or_society: "Trust / NGO / society", us_corp: "US corporation", us_llc: "US LLC", other: "Other" };
const GEO: Record<string, string> = { india_only: "India only", us: "US", india_and_us: "India and US", other_international: "Outside India (not US)" };

/** Other public business facts the research found. Only rows with a value are shown; the rest are listed as not found. */
function DetailsCard({ data }: { data: ResearchData }) {
  const d = data.details ?? {};
  const link = (u?: string | null) => { const x = u ? safeUrl(u) : undefined; return x ? <a className="text-primary hover:underline [overflow-wrap:anywhere]" href={x} target="_blank" rel="noopener noreferrer">{u}</a> : u; };
  const rows: Array<[string, React.ReactNode]> = [
    ["Company LinkedIn", link(d.companyLinkedinUrl)], ["Founded", d.foundedYear], ["Registration no.", d.registryId],
    ["Head office", d.hqAddress], ["US office", d.usOffice], ["India office", d.indiaOffice],
    ["Company phone", d.publicPhone], ["Company email", d.publicEmail], ["Revenue", revenueText(d)], ["Funding", d.funding],
    ["Hiring in finance", d.openFinanceRoles?.length ? d.openFinanceRoles.join(", ") : null],
    ["Contact's background", d.pocBackground],
    ["Legal form", d.legalForm && d.legalForm !== "unknown" ? LEGAL_FORM[d.legalForm] : null],
    ["Customers in", d.revenueGeography && d.revenueGeography !== "unknown" ? GEO[d.revenueGeography] : null],
  ];
  const have = rows.filter(([, v]) => v), missing = rows.filter(([, v]) => !v).map(([k]) => k);
  const news = d.recentNews ?? [];
  return (
    <Card>
      <CardHeader><CardTitle>Company details</CardTitle><CardDescription>Other public facts found on the web.</CardDescription></CardHeader>
      <CardContent className="space-y-3 text-sm">
        {have.length > 0 && (
          <Table><TableBody>
            {have.map(([k, v]) => <TableRow key={k}><TableHead scope="row" className={rowHead}>{FIELD_NAME[k] ?? k}</TableHead><TableCell className="[overflow-wrap:anywhere]">{v}</TableCell></TableRow>)}
          </TableBody></Table>
        )}
        {news.length > 0 && (
          <div><div className="font-medium">Recent news</div>
            <ul className="list-disc pl-4">{news.map((n) => { const u = n.url ? safeUrl(n.url) : undefined; return <li key={n.headline}>{u ? <a className="text-primary hover:underline" href={u} target="_blank" rel="noopener noreferrer">{n.headline}</a> : n.headline}{n.date && <span className="text-muted-foreground"> · {n.date}</span>}</li>; })}</ul>
          </div>
        )}
        {missing.length > 0 && <p className="text-xs text-muted-foreground">Not found publicly: {missing.join(", ")}.</p>}
      </CardContent>
    </Card>
  );
}

function TriggersCard({ data, fb }: { data: ResearchData; fb: (p: FeedbackPart) => React.ReactNode }) {
  const t = data.triggers ?? [];
  const f = data.financeTeam;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">Buying triggers {fb("triggers")}</CardTitle>
        <CardDescription>Why they may need a fractional CFO now. Each one raises the fit score.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {f && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">Finance head:</span>
            {f.hasFinanceHead === "no" ? <Badge tone="ok">None found: they may need a CFO</Badge>
              : f.hasFinanceHead === "yes" ? <Badge tone="neutral">{f.financeHeadName ?? "Yes"}</Badge>
              : <Badge tone="neutral">Unknown</Badge>}
            {f.note && <span className="text-muted-foreground">{f.note}</span>}
            {fb("financeHead")}
          </div>
        )}
        {t.length === 0 ? <Empty>No buying triggers found.</Empty> : (
          <ul className="space-y-2">
            {t.map((x, i) => {
              const u = safeUrl(x.sourceUrl ?? "");
              return (
                <li key={i}>
                  <Badge tone="info">{TRIGGER_LABEL[x.type] ?? x.type}</Badge>{x.date && <span className="ml-1 text-xs text-muted-foreground">{x.date}</span>}
                  <div>{x.detail}{u && <> <a className="inline-flex items-center text-primary" href={u} target="_blank" rel="noopener noreferrer" aria-label="source"><ExternalLink className="h-3 w-3" /></a></>}</div>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** Talking points and questions for the rep (no scripted opening line). */
function OutreachCard({ data, fb }: { data: ResearchData; fb: (p: FeedbackPart) => React.ReactNode }) {
  const o = data.outreach;
  const tps = o?.talkingPoints ?? [];
  const qs = o?.discoveryQuestions ?? [];
  if (!tps.length && !qs.length) return null;
  const text = [...tps.map((p) => `- ${p}`), ...(qs.length ? ["Ask on the call:", ...qs.map((q) => `- ${q}`)] : [])].join("\n");
  const copy = async () => { try { await navigator.clipboard.writeText(text); toastOk("Copied"); } catch (e) { toastError(e); } };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">Outreach <Button size="sm" variant="outline" onClick={copy}>Copy</Button>{fb("outreach")}</CardTitle>
        <CardDescription>AI draft from the research above. Check the facts before sending.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {tps.length > 0 && <ul className="list-disc pl-4">{tps.map((p) => <li key={p}>{p}</li>)}</ul>}
        {qs.length > 0 && <div><p className="font-medium">Ask on the call</p><ul className="list-disc pl-4 break-words">{qs.map((q) => <li key={q}>{q}</li>)}</ul></div>}
      </CardContent>
    </Card>
  );
}

/** Thumbs up / down on one part of the research (accuracy tracking). Wrong asks for an optional note, and then shows to everyone
 *  who opens the lead ("Marked wrong by Ravi: the funding is from 2023"), and to managers on the Overview. */
function Thumbs({ leadId, rec, part }: { leadId: string; rec: ResearchRecord; part: FeedbackPart }) {
  const [entry, setEntry] = useState(rec.feedback?.[part] ?? null);
  const cur = entry?.verdict ?? null;
  const [busy, setBusy] = useState(false);
  const send = async (v: "correct" | "wrong") => {
    const next = cur === v ? null : v;
    const asked = next === "wrong" ? window.prompt("What was wrong? (optional)") : undefined;
    if (asked === null) return; // Cancel: no "wrong" verdict is saved
    const note = asked || undefined;
    setBusy(true);
    try {
      const r = await api.researchFeedback(leadId, rec.id, part, next, note);
      setEntry(r.feedback?.[part] ?? null);
    } catch (e) { toastError(e); } finally { setBusy(false); }
  };
  const wrongText = entry?.verdict === "wrong" ? `Marked wrong by ${entry.byName || "a team member"}${entry.note ? `: ${entry.note}` : ""}` : null;
  const btn = (v: "correct" | "wrong", Icon: typeof ThumbsUp, label: string) => (
    <Button type="button" size="sm" variant="ghost" disabled={busy} aria-pressed={cur === v} aria-label={label} title={label}
      className={cur === v ? (v === "correct" ? "text-emerald-600" : "text-red-600") : "text-muted-foreground"} onClick={() => send(v)}>
      <Icon className="h-3.5 w-3.5" fill={cur === v ? "currentColor" : "none"} />
    </Button>
  );
  return (
    <span className="ml-auto inline-flex min-w-0 flex-wrap items-center justify-end gap-1">
      {wrongText && (
        <span title={wrongText} className="min-w-0 max-w-[18rem]">
          <Badge tone="danger" className="whitespace-normal break-words text-left font-normal leading-snug">{wrongText.length > 120 ? `${wrongText.slice(0, 117)}…` : wrongText}</Badge>
        </span>
      )}
      <span className="inline-flex">{btn("correct", ThumbsUp, "Correct")}{btn("wrong", ThumbsDown, "Wrong")}</span>
    </span>
  );
}

const SOURCE_LABEL: Record<DecisionMakerContact["source"], string> = { web: "Web", apollo: "Apollo", both: "Web + Apollo" };
const dmTone = (v: string) => (v === "yes" || v === "likely" ? "ok" : v === "unlikely" ? "danger" : "neutral") as "ok" | "danger" | "neutral";
const sameFirst = (a: string, b: string) => a.trim().split(/\s+/)[0]?.toLowerCase() === b.trim().split(/\s+/)[0]?.toLowerCase();

/** Other decision makers at the company (web + free Apollo search). "Reveal" costs 1 Apollo credit. */
function DecisionMakers({ leadId, list, revealed, reload, fb, canSpend }: { leadId: string; list: DecisionMakerContact[]; revealed: RevealedContact[]; reload: () => void; fb: (p: FeedbackPart) => React.ReactNode; canSpend: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const dm = useSort(list, { name: (c) => c.name, title: (c) => c.title, dm: (c) => DM_VERDICT[c.decisionMaker], via: (c) => SOURCE_LABEL[c.source] });
  const reveal = async (c: DecisionMakerContact) => {
    const key = c.apolloId ?? c.linkedinUrl ?? c.name;
    setBusy(key);
    try {
      const r = await api.revealContact(leadId, c.apolloId ? { apolloId: c.apolloId } : c.linkedinUrl ? { linkedinUrl: c.linkedinUrl } : { name: c.name });
      if (r.status === "done") toastOk(`Revealed ${r.contact?.name}`, "1 Apollo credit used.");
      else if (r.status === "already_revealed") toastOk("Already revealed", "No credit used.");
      else if (r.status === "not_found") toastError(new Error("Apollo has no contact details for this person. No credit used."), "Not found");
      else if (r.status === "capped") toastError(new Error("Today's Apollo on-demand limit is reached."), "Limit reached");
      else if (r.status === "invalid") toastError(new Error("Need a LinkedIn URL or full name plus a company domain."), "Can't look up");
      else toastError(new Error("Apollo is not configured."), "Unavailable");
      reload();
    } catch (e) { toastError(e); } finally { setBusy(null); }
  };
  const findRevealed = (c: DecisionMakerContact) => revealed.find((r) => (c.apolloId && r.apolloId === c.apolloId) || (c.linkedinUrl && r.linkedinUrl === c.linkedinUrl) || (!c.apolloId && !c.linkedinUrl && sameFirst(r.name, c.name)));
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">Decision makers at this company {fb("decisionMakers")}</CardTitle>
        <CardDescription>{canSpend ? <>Found on the web and in Apollo search (free). <b>Reveal</b> gets email via Apollo and uses 1 credit.</> : "People to ask for at this company."}</CardDescription>
      </CardHeader>
      <CardContent>
        {list.length === 0 ? <Empty>No other decision makers found. Research again to search for them.</Empty> : (<>
          <ul className="space-y-3 md:hidden">
            {dm.sorted.map((c) => {
              const r = findRevealed(c);
              const li = safeUrl(r?.linkedinUrl ?? c.linkedinUrl ?? "");
              const src = safeUrl(c.sourceUrl ?? "");
              const key = c.apolloId ?? c.linkedinUrl ?? c.name;
              const canReveal = canSpend && !!(c.apolloId || c.linkedinUrl);
              return (
                <li key={key} className="min-w-0 space-y-2 rounded-lg border p-3 text-sm">
                  <div className="font-medium [overflow-wrap:anywhere]">
                    {r?.name ?? c.name}
                    {li && <a className="ml-1 inline-flex text-primary" href={li} target="_blank" rel="noopener noreferrer" aria-label="LinkedIn"><ExternalLink className="h-3 w-3" /></a>}
                  </div>
                  <div className="[overflow-wrap:anywhere]">{r?.title ?? c.title ?? "—"}</div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={dmTone(c.decisionMaker)}>{DM_VERDICT[c.decisionMaker]}</Badge>
                    <span className="text-xs text-muted-foreground">Found via {SOURCE_LABEL[c.source]}</span>
                    {c.hasEmail ? <Badge tone="info">Email in Apollo</Badge> : null}
                  </div>
                  {c.evidence && <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{c.evidence}{src && <> · <a className="text-primary hover:underline" href={src} target="_blank" rel="noopener noreferrer">source</a></>}</div>}
                  <div className="[overflow-wrap:anywhere]">
                    {r ? (
                      <div>{r.email ? <a className="text-primary hover:underline" href={`mailto:${r.email}`}>{r.email}</a> : "No email"}{r.phone && <div>{r.phone}</div>}</div>
                    ) : canReveal ? (
                      <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => reveal(c)}>
                        {busy === key ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Lock className="h-3.5 w-3.5" />} Reveal contact
                      </Button>
                    ) : <span className="text-xs text-muted-foreground">{canSpend ? "No Apollo or LinkedIn match" : "No contact details"}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
          <div className="hidden md:block"><Table>
            <TableHeader><TableRow><SortHead k="name" label="Name" sort={dm.sort} onSort={dm.toggle} className="whitespace-nowrap" /><SortHead k="title" label="Title" sort={dm.sort} onSort={dm.toggle} className="whitespace-nowrap" /><SortHead k="dm" label="Decision maker" sort={dm.sort} onSort={dm.toggle} className="whitespace-nowrap" /><SortHead k="via" label="Found via" sort={dm.sort} onSort={dm.toggle} className="min-w-[8rem] whitespace-nowrap" /><TableHead>Contact</TableHead></TableRow></TableHeader>
            <TableBody>
              {dm.sorted.map((c) => {
                const r = findRevealed(c);
                const li = safeUrl(r?.linkedinUrl ?? c.linkedinUrl ?? "");
                const src = safeUrl(c.sourceUrl ?? "");
                const key = c.apolloId ?? c.linkedinUrl ?? c.name;
                const canReveal = canSpend && !!(c.apolloId || c.linkedinUrl);
                return (
                  <TableRow key={key}>
                    <TableCell className="font-medium">
                      {r?.name ?? c.name}
                      {li && <a className="ml-1 inline-flex text-primary" href={li} target="_blank" rel="noopener noreferrer" aria-label="LinkedIn"><ExternalLink className="h-3 w-3" /></a>}
                      {c.evidence && <div className="text-xs text-muted-foreground">{c.evidence}{src && <> · <a className="text-primary hover:underline" href={src} target="_blank" rel="noopener noreferrer">source</a></>}</div>}
                    </TableCell>
                    <TableCell>{r?.title ?? c.title ?? "—"}</TableCell>
                    <TableCell><Badge tone={dmTone(c.decisionMaker)}>{DM_VERDICT[c.decisionMaker]}</Badge></TableCell>
                    <TableCell className="whitespace-nowrap">{SOURCE_LABEL[c.source]}{c.hasEmail ? <div className="mt-1"><Badge tone="info">Email in Apollo</Badge></div> : null}</TableCell>
                    <TableCell className="break-words">
                      {r ? (
                        <div className="text-sm">{r.email ? <a className="text-primary hover:underline" href={`mailto:${r.email}`}>{r.email}</a> : "No email"}{r.phone && <div>{r.phone}</div>}</div>
                      ) : canReveal ? (
                        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => reveal(c)}>
                          {busy === key ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Lock className="h-3.5 w-3.5" />} Reveal contact
                        </Button>
                      ) : <span className="text-xs text-muted-foreground">{canSpend ? "No Apollo or LinkedIn match" : "No contact details"}</span>}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table></div>
        </>)}
      </CardContent>
    </Card>
  );
}

/** Why a research or enrichment run was started (history tables). */
const REQUEST_REASON: Record<string, string> = { on_demand: "Started by a person", new: "New lead", backfill: "Older lead" };
const FACT_LABEL: Record<VerifiedFact, string> = { company: "Company", usPresence: "US presence", indiaPresence: "India presence", pocRole: "Contact's role" };
/**
 * Confidence in the COMPANY facts only. The overall research confidence also needs the contact's role confirmed twice,
 * so an unverified contact used to pull every company card down to "medium"/"low".
 */
function companyConfidence(d: ResearchData): Confidence {
  if (!d.company.found) return "low";
  const reg = d.verification?.registry;
  const regOk = reg?.found === "yes" && !/struck|strike|dissolv|inactive|liquidat|closed|defunct/i.test(reg.status ?? "");
  const twoSources = d.check?.verified.includes("company") ?? new Set(d.verification?.companySources ?? []).size >= 2;
  if (twoSources && (regOk || d.check?.verified.some((f) => f === "usPresence" || f === "indiaPresence"))) return "high";
  if (twoSources || regOk) return "medium";
  return d.confidence === "high" ? "medium" : d.confidence;
}
const httpUrl = (u: string | null | undefined) => (u && /^https?:\/\//i.test(u) ? u : null);

/** Registry record + which facts have 2+ independent sources (older research has neither). */
function Verification({ data }: { data: ResearchData }) {
  const v = data.verification, ck = data.check;
  if (!v || !ck) return null;
  const reg = v.registry;
  const regUrl = httpUrl(reg.url);
  return (
    <div className="space-y-1.5 rounded-md border p-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium">Registry:</span>
        {reg.found === "yes"
          ? <Badge className="whitespace-normal break-words" tone={reg.status && /struck|dissolv|inactive|strike/i.test(reg.status) ? "danger" : "ok"}>
              {reg.legalName ?? "Found"}{reg.jurisdiction ? ` · ${reg.jurisdiction}` : ""}{reg.status ? ` · ${reg.status}` : ""}
            </Badge>
          : <Badge tone={reg.found === "no" ? "warn" : "neutral"}>{reg.found === "no" ? "Not found" : "Not checked"}</Badge>}
        {regUrl && <a href={regUrl} target="_blank" rel="noreferrer noopener" className="shrink-0 whitespace-nowrap text-xs underline">record</a>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium">Confirmed by 2 sources:</span>
        {ck.verified.map((f) => <Badge key={f} tone="ok">✓ {FACT_LABEL[f]}</Badge>)}
        {ck.downgraded.map((f) => <Badge key={f} tone="warn">Only 1 source: {FACT_LABEL[f]}</Badge>)}
        {!ck.verified.length && !ck.downgraded.length && <span className="text-muted-foreground">nothing verified</span>}
      </div>
      {ck.aiConfidence !== data.confidence && (
        <p className="text-xs text-muted-foreground">AI said {ck.aiConfidence} confidence; lowered to {data.confidence} because facts lacked a second source.</p>
      )}
    </div>
  );
}

/** Checks since 6 Dec 2026 judge the company twice: "identity" (real, still operating, its own website) and "company" (the summary's details). */
const claimLabel = (c: FactCheckClaim, split: boolean): string =>
  c.id === "linkedin" ? "Contact's LinkedIn" : c.id === "identity" ? "Company is real and the website is its own"
    : c.kind === "company" ? (split ? "Company details" : "Company") : c.kind === "registry" ? "Company registration"
    : c.kind === "pocRole" ? "Contact's role" : c.kind === "financeHead" ? "Finance head" : "Buying trigger";
/** What a "wrong" verdict did to the research (mirrors applyFactCheck in the service). A wrong detail is only noted; a disproved company holds the lead. */
const wrongLabel = (c: FactCheckClaim, held: boolean, split: boolean): string =>
  c.kind === "trigger" ? "Wrong · removed" : c.id === "linkedin" ? "Wrong · link removed" : c.kind === "financeHead" ? "Wrong · set to unknown"
    : c.kind === "pocRole" ? "Wrong · not counted" : split && c.id === "company" ? "Partly wrong · noted" : held ? "Wrong · lead held" : "Wrong";
const sentence = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
/** A trigger claim starts with its type code ("funding (2026-09): ..."): show the plain label instead. */
const claimText = (c: FactCheckClaim): string => {
  if (c.kind !== "trigger") return c.text;
  const m = /^([a-z_]+)(\s*\(|:)/.exec(c.text);
  return m && TRIGGER_LABEL[m[1]!] ? TRIGGER_LABEL[m[1]!] + c.text.slice(m[1]!.length) : c.text;
};

/** A held lead: which checks ran before it was held, so a reviewer sees what was tried and what is left (6 Dec 2026). */
function ChecksTried({ data, searches }: { data: ResearchData; searches?: number }) {
  const site: Record<string, string> = { live: "loads", dead: "does not load", parked: "for sale", coming_soon: "coming soon", unknown: "did not answer" };
  const reg = data.verification?.registry;
  const apollo = !data.apolloFactsOk ? "not checked"
    : data.apolloPoc?.title ? `their title: ${data.apolloPoc.title}` : data.apolloCompany?.name ? `knows the company, not their title` : "nothing found";
  const items: Array<[string, string]> = [
    ["Web searches", searches === undefined ? "not recorded" : String(searches)],
    ["Website", data.siteCheck ? site[data.siteCheck.status] ?? data.siteCheck.status : "not checked"],
    ["Registry", !reg || reg.found === "unknown" ? "not checked" : reg.found === "yes" ? `${reg.legalName ?? "found"}${reg.status ? ` (${reg.status})` : ""}` : "not found"],
    ["Apollo", apollo],
    ["People Data Labs", data.pdlCheckedAt === undefined ? "not checked" : data.pdlPoc ? `their title: ${data.pdlPoc.title}${data.pdlPoc.via === "history" ? " (job history)" : data.pdlPoc.via === "job_check" ? " (confirmed by web check)" : ""}`
      : data.pdlOther ? `works at ${data.pdlOther.company ?? "another company"}${data.pdlOther.title ? ` as ${data.pdlOther.title}` : ""} now${data.pdlOther.leftLeadCompanyAt ? `; left this company ${data.pdlOther.leftLeadCompanyAt}` : ""}` : "nothing found"],
    ...(data.jobCheck ? [["Web check: still at this company?", `${data.jobCheck.atLeadCompany}${data.jobCheck.atLeadCompany === "no" && data.jobCheck.employer ? ` (now at ${data.jobCheck.employer})` : ""}${data.jobCheck.title ? `, ${data.jobCheck.title}` : ""}`] as [string, string]] : []),
    ["Clay", data.clayCompany === undefined && !data.clayPoc && !data.clayCheckedAt ? "not checked" : data.clayPoc ? `their title: ${data.clayPoc.title}` : data.clayCompany ? "knows the company" : "nothing found"],
    ["Their phone or email on the site", data.contactOnSite ? (data.contactOnSite.phone || data.contactOnSite.email ? "yes" : "no") : "not checked"],
    ["Fact check", data.factCheck ? (data.factCheck.failed ? "company disproved" : "passed") : "not run"],
  ];
  return (
    <div className="mt-2 rounded-lg border px-4 py-3 text-sm">
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">What we checked before holding</p>
      <ul className="mt-1.5 grid gap-x-6 gap-y-1 sm:grid-cols-2">
        {items.map(([k, v]) => <li key={k} className="min-w-0 [overflow-wrap:anywhere]"><span className="text-muted-foreground">{k}: </span>{v}</li>)}
      </ul>
    </div>
  );
}

/**
 * "How we checked this": the second AI pass that re-checked the facts behind the tier (company, registration, the contact's role,
 * finance head, each buying trigger). Folded by default. Nothing is shown when no check ran on this research.
 */
export function FactCheckCard({ data }: { data: ResearchData }) {
  const fc = data.factCheck;
  if (!fc || !fc.claims?.length) return null;
  const n = (v: FactCheckClaim["verdict"]) => fc.claims.filter((c) => c.verdict === v).length;
  const ok = n("confirmed"), wrong = n("contradicted"), open = n("unverified");
  const split = fc.claims.some((c) => c.id === "identity");
  return (
    <Card>
      <CardHeader>
        <CardTitle>How we checked this</CardTitle>
        <CardDescription>A second AI pass re-checked these facts with fresh web searches{fc.checkedAt ? ` on ${fmtDate(fc.checkedAt)}` : ""}.</CardDescription>
      </CardHeader>
      <CardContent>
        <details className="group text-sm">
          <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-1.5 rounded-md sm:min-h-8 [&::-webkit-details-marker]:hidden">
            <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
            {ok > 0 && <Badge tone="ok">{ok} confirmed</Badge>}
            {wrong > 0 && <Badge tone="danger">{wrong} wrong</Badge>}
            {open > 0 && <Badge tone="warn">{open} could not be checked</Badge>}
            <span className="text-muted-foreground group-open:hidden">Show each fact</span>
          </summary>
          <ul className="mt-3 space-y-3">
            {fc.claims.map((c) => {
              const u = safeUrl(c.sourceUrl ?? "");
              return (
                <li key={c.id} className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">{claimLabel(c, split)}</span>
                    <Badge tone={c.verdict === "confirmed" ? "ok" : c.verdict === "contradicted" && !(split && c.id === "company") ? "danger" : "warn"}>
                      {c.verdict === "confirmed" ? "Confirmed" : c.verdict === "contradicted" ? wrongLabel(c, !!fc.failed, split) : "Could not be checked"}
                    </Badge>
                  </div>
                  <p className="[overflow-wrap:anywhere]">{claimText(c)}</p>
                  {(c.note || u) && (
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {c.note}{c.note && u ? " · " : ""}
                      {u && <a className="text-primary hover:underline" href={u} target="_blank" rel="noopener noreferrer">source<ExternalLink className="ml-1 inline-block h-3 w-3 align-[-1px]" aria-hidden="true" /><span className="sr-only"> (new tab)</span></a>}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
          {fc.corrections?.length > 0 && (
            <div className="mt-3">
              <div className="font-medium">What changed after the check</div>
              <ul className="list-disc pl-4">{fc.corrections.map((x) => <li key={x}>{sentence(x)}</li>)}</ul>
            </div>
          )}
        </details>
      </CardContent>
    </Card>
  );
}

const FIELD_NAME: Record<string, string> = { personalEmail: "Personal email", email: "Work email", phone: "Phone", linkedinUrl: "LinkedIn", title: "Title" };
const FIELD_RANK: Record<string, number> = { personalEmail: 0, email: 1, phone: 2 };

export const linksOf = (d?: LeadDetail) => ({
  manual: d?.manualLinkedin?.url ?? null,
  apollo: typeof d?.profile.fields.linkedinUrl?.value === "string" ? d.profile.fields.linkedinUrl.value : null,
  zoho: d?.lead.linkedinUrl ?? null,
});

export interface LinkedinLinks { manual?: string | null; research?: string | null; apollo?: string | null; zoho?: string | null }

/** The contact's LinkedIn: a rep's pasted link wins, then research, Apollo, Zoho. Reps can paste or change it. */
function LinkedinRow({ leadId, links, reload }: { leadId: string; links: LinkedinLinks; reload: () => void }) {
  // The first usable link wins ("linkedin.com/in/x" with no https:// is completed, not thrown away).
  const fix = (u: string | null | undefined) => (u && !/^[a-z]+:/i.test(u.trim()) ? `https://${u.trim().replace(/^\/+/, "")}` : u ?? undefined);
  const found = ([[links.manual, "added by your team"], [links.research, "found by research"], [links.apollo, "found by Apollo"], [links.zoho, "from Zoho"]] as const)
    .map(([u, src]) => ({ url: fix(u) ?? "", src })).find((c) => c.url && safeUrl(c.url)) ?? null;
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async (url: string) => {
    setBusy(true);
    try { await api.saveLinkedin(leadId, url); toastOk(url ? "LinkedIn saved" : "LinkedIn removed"); setEditing(false); setVal(""); reload(); }
    catch (e) { toastError(e, "Could not save LinkedIn"); } finally { setBusy(false); }
  };
  const safe = found ? safeUrl(found.url) : undefined;
  return (
    <div className="space-y-2 text-xs">
      {found && safe ? (
        <div className="flex flex-wrap items-center gap-2">
          <a className="inline-flex items-center gap-1 font-medium text-primary hover:underline" href={safe} target="_blank" rel="noopener noreferrer">LinkedIn profile <ExternalLink className="h-3 w-3" /></a>
          <span className="text-muted-foreground">· {found.src}</span>
          {!editing && <button type="button" className="text-muted-foreground underline hover:text-foreground" onClick={() => setEditing(true)}>change</button>}
          {links.manual && !editing && <button type="button" className="text-muted-foreground underline hover:text-foreground" disabled={busy} onClick={() => void save("")}>remove</button>}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          No LinkedIn profile found.
          {!editing && <button type="button" className="font-medium text-primary underline" onClick={() => setEditing(true)}>Add it</button>}
        </div>
      )}
      {editing && (
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void save(val); }}>
          <Input aria-label="LinkedIn profile link" className="h-8 text-xs" placeholder="https://www.linkedin.com/in/name" value={val} onChange={(e) => setVal(e.target.value)} autoFocus />
          <Button type="submit" size="sm" disabled={busy || !val.trim()}>Save</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
        </form>
      )}
    </div>
  );
}

/** Why there is no research: passed or held from the form alone (no company to research, or a clear hold). */
export function noResearchText(latest?: ResearchRecord | null): string {
  if (latest?.status === "skipped" && latest.gate?.outcome === "pass") return latest.gate.matchedSignals?.includes("individual_track")
    ? "Research skipped: not enough info (no company or website to research). This lead is ready from the form answers only; nothing was researched."
    : "Research skipped: not enough info. This lead is ready from the form answers only; nothing was researched.";
  if (latest?.status === "skipped" && latest.gate?.outcome === "hold") return "No AI research: held on the form answers (see the reason above), so no credit was spent.";
  if (latest?.status === "requested") return "AI research is running…";
  return "No AI research yet for this lead.";
}

export function ResearchPanel({ rec, latest, leadId, revealed, reload, narrow = false, links: linkProps = {}, canSpend = true }: { rec: ResearchRecord | null | undefined; latest?: ResearchRecord | null; leadId: string; revealed: RevealedContact[]; reload: () => void; narrow?: boolean; links?: Omit<LinkedinLinks, "research">; /** false for salespeople: no Apollo reveal, no model/search cost line */ canSpend?: boolean }) {
  if (!rec?.data) return (
    <Card><CardContent className="space-y-4 pt-6">
      <Empty>{noResearchText(latest)}</Empty>
      <LinkedinRow leadId={leadId} links={linkProps} reload={reload} />
    </CardContent></Card>
  );
  const { company: c, poc, sources } = rec.data;
  const links: LinkedinLinks = { ...linkProps, research: poc.linkedinUrl ?? null };
  const fb = (part: FeedbackPart) => <Thumbs key={rec.id + part} leadId={leadId} rec={rec} part={part} />;
  return (
    <div className="flex flex-col gap-4 [&>*]:min-w-0">
    <div className={narrow ? "flex flex-col gap-4 [&>*]:min-w-0" : "flex flex-col gap-4 lg:block lg:columns-2 lg:gap-x-4 [&>*]:min-w-0 lg:[&>*]:mb-4 lg:[&>*]:break-inside-avoid"}>
      <Card>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2">Company <ConfidenceBadge value={companyConfidence(rec.data)} label="Company identified" />{fb("company")}</CardTitle>
          <CardDescription>AI research from public web sources. Verify before you rely on it.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {!c.found && <Alert variant="warning"><AlertDescription>The company could not be identified with confidence.</AlertDescription></Alert>}
          <p>{c.summary || "—"}</p>
          <div className="flex flex-wrap gap-1.5">
            <Badge tone={presenceTone(c.usPresence)}>US presence: {c.usPresence}</Badge>
            <Badge tone={presenceTone(c.indiaPresence)}>India presence: {c.indiaPresence}</Badge>
            {c.publiclyListed && <Badge tone="warn">Publicly listed</Badge>}
          </div>
          <Verification data={rec.data} />
          <Table><TableBody>
            <TableRow><TableHead scope="row" className={rowHead}>Industry</TableHead><TableCell>{show(c.industry)}</TableCell></TableRow>
            <TableRow><TableHead scope="row" className={rowHead}>Employees</TableHead><TableCell>{c.employeeRange}</TableCell></TableRow>
            <TableRow><TableHead scope="row" className={rowHead}>HQ</TableHead><TableCell>{show(c.hqCountry)}</TableCell></TableRow>
            <TableRow><TableHead scope="row" className={rowHead}>Website</TableHead><TableCell className="[overflow-wrap:anywhere]">{show(c.website)}</TableCell></TableRow>
          </TableBody></Table>
          {c.crossBorderEvidence.length > 0 && (<div><div className="font-medium">US-India evidence</div><ul className="list-disc pl-4">{c.crossBorderEvidence.map((x) => <li key={x}>{x}</li>)}</ul></div>)}
          {c.signals.length > 0 && (<div><div className="font-medium">Other signals about the company</div><ul className="list-disc pl-4">{c.signals.map((x) => <li key={x}>{x}</li>)}</ul></div>)}
        </CardContent>
      </Card>
      <>
        <Card>
          <CardHeader><CardTitle className="flex flex-wrap items-center gap-2">Point of contact <Badge tone={poc.decisionMaker === "yes" || poc.decisionMaker === "likely" ? "ok" : poc.decisionMaker === "unlikely" ? "danger" : "neutral"}>{DM_VERDICT[poc.decisionMaker]}</Badge>{fb("poc")}</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            {poc.confirmedTitle && <div><span className="text-muted-foreground">Title found: </span>{poc.confirmedTitle}</div>}
            <p>{poc.reasoning}</p>
            <LinkedinRow leadId={leadId} links={links} reload={reload} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Sources</CardTitle></CardHeader>
          <CardContent>
            {sources.length === 0 ? <Empty>No sources returned.</Empty> : (
              <ul className="space-y-1.5 text-sm">
                {sources.map((s) => {
                  const u = safeUrl(s.url);
                  return (
                    <li key={s.url} className="[overflow-wrap:anywhere]">
                      {u ? <a className="text-primary hover:underline" href={u} target="_blank" rel="noopener noreferrer">{s.url}<ExternalLink className="ml-1 inline-block h-3 w-3 shrink-0 align-[-1px]" aria-hidden="true" /></a> : s.url}
                      {s.note && <span className="text-muted-foreground"> — {s.note}</span>}
                    </li>
                  );
                })}
              </ul>
            )}
            <div className={`mt-3 text-xs text-muted-foreground${canSpend ? "" : " hidden"}`}>
              {[rec.model, rec.promptVersion && `prompt ${rec.promptVersion}`, rec.usage && `${rec.usage.webSearches} searches`, rec.completedAt && fmtDate(rec.completedAt)].filter(Boolean).join(" · ")}
            </div>
          </CardContent>
        </Card>
      </>
      <FactCheckCard data={rec.data} />
      <DetailsCard data={rec.data} />
      <TriggersCard data={rec.data} fb={fb} />
      <OutreachCard data={rec.data} fb={fb} />
    </div>
      <DecisionMakers leadId={leadId} list={rec.data.decisionMakers ?? []} revealed={revealed} reload={reload} fb={fb} canSpend={canSpend} />
    </div>
  );
}

/** Lead drawer: the research in short (company, point of contact) and the contacts. Full cards stay on the lead page. */
export function ResearchBrief({ rec, leadId, revealed, reload, canSpend }: { rec: ResearchRecord | null | undefined; leadId: string; revealed: RevealedContact[]; reload: () => void; canSpend: boolean }) {
  if (!rec?.data) return null;
  const { company: c, poc } = rec.data;
  const fb = (part: FeedbackPart) => <Thumbs key={rec.id + part} leadId={leadId} rec={rec} part={part} />;
  const known = (v?: string | null) => !!v && !/^unknown$/i.test(v.trim());
  const facts: Array<[string, string]> = [];
  if (known(c.industry)) facts.push(["Industry", c.industry!]);
  if (known(c.employeeRange)) facts.push(["Staff", c.employeeRange]);
  if (known(c.hqCountry)) facts.push(["HQ", c.hqCountry!]);
  if (known(c.usPresence)) facts.push(["US presence", c.usPresence]);
  if (known(c.indiaPresence)) facts.push(["India presence", c.indiaPresence]);
  const dmTone = poc.decisionMaker === "yes" || poc.decisionMaker === "likely" ? "ok" : poc.decisionMaker === "unlikely" ? "danger" : "neutral";
  return (
    <div className="flex flex-col gap-4 [&>*]:min-w-0">
      <Card>
        <CardHeader className="pb-3"><CardTitle className="flex flex-wrap items-center gap-2 text-base">Research summary <ConfidenceBadge value={companyConfidence(rec.data)} label="Company identified" /></CardTitle></CardHeader>
        <CardContent className="space-y-4 text-sm">
          <section>
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Company</h4>
            <p className="leading-relaxed">{c.summary || "Nothing found."}</p>
            {facts.length > 0 && (
              <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
                {facts.map(([k, v]) => <div key={k} className="rounded-md bg-muted/50 px-3 py-2"><dt className="text-xs text-muted-foreground">{k}</dt><dd className="font-medium">{v.charAt(0).toUpperCase() + v.slice(1)}</dd></div>)}
              </dl>
            )}
          </section>
          {poc.reasoning && (
            <section className="border-t pt-4">
              <h4 className="mb-1 flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Point of contact <Badge tone={dmTone} className="normal-case tracking-normal">{DM_VERDICT[poc.decisionMaker]}</Badge></h4>
              {poc.confirmedTitle && <p className="font-medium">{poc.confirmedTitle}</p>}
              <p className="leading-relaxed text-muted-foreground">{poc.reasoning}</p>
            </section>
          )}
        </CardContent>
      </Card>
      <DecisionMakers leadId={leadId} list={rec.data.decisionMakers ?? []} revealed={revealed} reload={reload} fb={fb} canSpend={canSpend} />
    </div>
  );
}

function GateChip({ g }: { g: { outcome: string; reasons: string[] } }) {
  return <Badge tone={g.outcome === "pass" ? "ok" : "warn"} className="max-w-full whitespace-normal text-left">{g.outcome === "pass" ? "Ready to call" : `Held: ${uniqReasons(g.reasons).map(reasonLabel).join(", ")}`}</Badge>;
}

export function LeadDetailPage({ id, me }: { id: string; me: Me }) {
  const tab = useRoute().query.get("tab");
  const tabs = me.role === "salesperson" ? ["overview", "research", "enriched"] : ["overview", "research", "enriched", "history"];
  const d = useAsync(() => api.getLead(id), [id]);
  const usage = useAsync(() => api.enrichmentUsage(), []);
  const running = d.data?.research?.latest?.status === "requested" || d.data?.history[0]?.status === "requested";
  usePollWhile(!!running, () => { d.refresh(); usage.refresh(); });
  const [busy, setBusy] = useState<"research" | "enrich" | "override" | "force" | null>(null);
  const [msg, setMsg] = useState<string>();
  const [err, setErr] = useState<unknown>();
  const canForce = me.role === "manager" || me.role === "ops_admin";
  const isRep = me.role === "salesperson";

  const act = async (kind: "research" | "enrich" | "override" | "force") => {
    setBusy(kind); setMsg(undefined); setErr(undefined);
    try {
      if (kind === "research" || (kind === "force" && gateOn)) { const r = await api.researchLead(id, kind === "force"); setMsg(evaluateMessage(r)); toastEvaluate(r); }
      else { const r = await api.enrichLead(id, { force: kind === "force", override: kind === "override" }); setMsg(enqueueMessage(r)); toastEnqueue(r); }
      d.reload(); usage.reload();
    } catch (e) { setErr(e); toastError(e, kind === "research" ? "Research failed" : "Enrichment failed"); }
    finally { setBusy(null); }
  };

  const gateOn = usage.data?.gate?.enabled ?? false;
  const rh = useSort(d.data?.research?.history, { req: (h) => h.requestedAt, reason: (h) => h.reason, status: (h) => h.status, gate: (h) => h.gate?.outcome, searches: (h) => h.usage?.webSearches, by: (h) => h.requestedBy ?? "system" });
  const eh = useSort(d.data?.history, { req: (h) => h.requestedAt, provider: (h) => PROVIDER_LABEL[h.provider] ?? h.provider, reason: (h) => h.reason, status: (h) => h.status, done: (h) => h.completedAt, by: (h) => h.requestedBy ?? "system" });
  if (d.loading && !d.data) return <Loading rows={8} />;
  if (!d.data) return <ErrorBox error={d.error} />;
  const { lead, profile, history, research } = d.data;
  // Personal email first (outreach priority), then work email, then the rest.
  const fields = Object.entries(profile.fields).sort(([a], [b]) => (FIELD_RANK[a] ?? 9) - (FIELD_RANK[b] ?? 9));
  const capped = onDemandCapped(usage.data);
  const latest = research?.latest ?? null;
  const gate = latest?.gate;
  const researching = latest?.status === "requested";
  const enriching = history[0]?.status === "requested";
  const summary = lead.research;
  const icon = (k: string, I: typeof Sparkles) => (busy === k ? <Loader2 className="animate-spin" /> : <I />);

  return (
    <section aria-labelledby="lead-h" className={isRep ? "max-md:pb-24" : undefined}>
      <DialerBar leadId={id} />
      <PageHeader id="lead-h" title={<>{leadName(lead)}{lead.company?.trim() ? <span className="font-normal text-muted-foreground"> · {lead.company}</span> : null}</>}>
        {gateOn && <GateBadge research={summary ?? (latest ? { status: latest.status, gate: gate?.outcome ?? null, preScore: gate?.preScore ?? null, priority: gate?.priority ?? null, dm: gate?.dm ?? null, reasons: gate?.reasons ?? [], researchedAt: latest.completedAt ?? null, formOnly: latest.status === "skipped", individual: !!gate?.matchedSignals?.includes("individual_track"), noCompany: !lead.company?.trim() } : undefined)} />}
        <EnrichmentBadge status={history[0]?.status === "requested" ? "requested" : history.some((h) => h.status === "done") ? "done" : history[0]?.status} lastEnrichedAt={profile.lastEnrichedAt} />
        {gateOn && (
          <Button size="sm" variant={gate ? "outline" : "default"} disabled={busy !== null || researching} onClick={() => act("research")}>
            {icon("research", Telescope)}{researching ? "Researching…" : gate ? "Research again" : "Research now"}
          </Button>
        )}
        {(!gateOn || gate?.outcome === "pass") && (
          <WithTip tip={capped ? `Daily on-demand cap reached.\n${usageTooltip(usage.data)}` : usageTooltip(usage.data)}>
            <Button size="sm" disabled={busy !== null || capped || enriching} onClick={() => act("enrich")}>
              {icon("enrich", Sparkles)}{busy === "enrich" ? "Queuing…" : "Enrich now"}
            </Button>
          </WithTip>
        )}
        {canForce && gateOn && gate?.outcome === "hold" && (
          <WithTip tip="Spends Apollo/Clay credits even though research held this lead. Recorded with your name.">
            <Button size="sm" variant="secondary" disabled={busy !== null || capped || enriching} onClick={() => act("override")}>
              {icon("override", Sparkles)}Enrich anyway
            </Button>
          </WithTip>
        )}
        {canForce && (
          <WithTip tip={`Run again now\n${gateOn ? "Researches this lead again now, then enriches it if it is ready to call. Still once per lead per day, and counts toward the daily limits." : "Enriches now even if it was enriched recently or its status is normally skipped. Still at most once every 3 days per lead, and counts toward the daily limit."}`}>
            <Button size="sm" variant="outline" className="h-11 w-11 p-0 sm:h-8 sm:w-8" aria-label={busy === "force" ? "Run again now: starting" : "Run again now"} disabled={busy !== null} onClick={() => act("force")}>
              {icon("force", RotateCw)}
            </Button>
          </WithTip>
        )}
        <Button size="sm" variant="outline" className="h-11 sm:h-8" asChild><a href={href(`/brief/lead/${lead.id}`)}>Open pre-call brief <ArrowRight /></a></Button>
      </PageHeader>
      <div className="mb-3"><LeadStatusPicker key={lead.id} lead={lead} onChanged={d.refresh} /></div>
      {lead.freeFacts && (lead.freeFacts.title || lead.freeFacts.org || lead.freeFacts.clay) && (
        <p className="mb-3 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Found by free search: </span>
          {[lead.freeFacts.title ? `${lead.freeFacts.title}${lead.freeFacts.org ? ` at ${lead.freeFacts.org}` : ""} (Apollo)` : lead.freeFacts.org ? `${lead.freeFacts.org} (Apollo)` : "",
            lead.freeFacts.seniorPeople ? `${lead.freeFacts.seniorPeople} senior people at the company in Apollo` : "",
            lead.freeFacts.clay ? `${lead.freeFacts.clay.name}${lead.freeFacts.clay.size ? `, ${lead.freeFacts.clay.size} staff` : ""}${lead.freeFacts.clay.country ? `, ${lead.freeFacts.clay.country}` : ""} (Clay)` : ""].filter(Boolean).join(" · ")}
        </p>
      )}
      <SeenBefore className="mb-4" related={d.data.related} canOpen />
      <div className="mb-4"><BeforeYouCall lead={lead} research={summary} data={research?.lastDone?.data} fields={profile.fields} role={lead.titleRole} lastContactAt={lead.lastActivityAt} phoneBar={isRep} showTier={!gateOn} /></div>
      {msg && <Alert variant="info" role="status" className="mb-4"><AlertDescription>{msg}</AlertDescription></Alert>}
      <ErrorBox error={err} />
      <Tabs defaultValue={tab && tabs.includes(tab) ? tab : "overview"} className="mb-4">
        <TabsList className="mb-3 h-auto max-w-full justify-start overflow-x-auto [&>button]:px-2.5 sm:[&>button]:px-3">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="research">Research</TabsTrigger>
          <TabsTrigger value="enriched">Enriched<span className="hidden sm:inline"> profile</span>{fields.length ? ` (${fields.length})` : ""}</TabsTrigger>
          {!isRep && <TabsTrigger value="history">History</TabsTrigger>}
        </TabsList>
        <TabsContent value="overview">
          {gateOn && <div className="mb-4"><WhyCard research={summary} role={lead.titleRole} offService={!!lead.offService} />
            {summary?.gate === "hold" && research?.lastDone?.data && <ChecksTried data={research.lastDone.data} searches={research.lastDone.usage?.webSearches} />}</div>}
          <div className="grid items-start gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="flex flex-wrap items-center gap-2">Zoho record <Badge tone="info"><Lock className="mr-1 h-3 w-3" aria-hidden="true" />From Zoho — read-only</Badge></CardTitle>
              </CardHeader>
              <CardContent>
                <Table><TableBody>
                  {ZOHO_FIELDS.map(([k, label]) => (
                    <TableRow key={k}>
                      <TableHead scope="row" className={rowHead}>{label}</TableHead>
                      <TableCell className="whitespace-pre-line break-words">{show(k === "rawStatus" ? (lead.rawStatus ?? lead.legacyStatus ?? lead.status) : lead[k])}{k === "rawStatus" && lead.statusWaiting ? ` (set in Sales OS; Zoho still shows ${lead.statusWaiting.zohoStatus ?? "no status"})` : ""}</TableCell>
                    </TableRow>
                  ))}
                  <TableRow><TableHead scope="row" className={rowHead}>Last contact</TableHead><TableCell>{lead.lastActivityAt ? `${agoText(lead.lastActivityAt)} (${fmtDate(lead.lastActivityAt)})` : "No contact recorded"}</TableCell></TableRow>
                  <TableRow><TableHead scope="row" className={rowHead}>Created</TableHead><TableCell>{lead.createdAt ? fmtDate(lead.createdAt) : "—"}</TableCell></TableRow>
                  {zohoExtraRows(lead).map(([label, value]) => (
                    <TableRow key={label}><TableHead scope="row" className={rowHead}>{label}</TableHead><TableCell className="break-words">{value}</TableCell></TableRow>
                  ))}
                </TableBody></Table>
              </CardContent>
            </Card>
            <StatusHistoryCard id={id} version={`${lead.rawStatus ?? ""}|${lead.statusWaiting?.at ?? ""}`} />
            <LeadCallsCard id={id} />
            {!isRep && <ActivityCard id={id} />}
            {gateOn ? <GateCard gate={gate} minPreScore={usage.data?.gate?.minPreScore} /> : (
              <Card><CardHeader><CardTitle>Research first</CardTitle><CardDescription>Off: leads are enriched without being researched first.</CardDescription></CardHeader></Card>
            )}
          </div>
          {latest?.status === "failed" && latest.error && (
            <Alert variant="destructive" className="mt-4"><AlertDescription>Research failed: {latest.error}</AlertDescription></Alert>
          )}
        </TabsContent>
        <TabsContent value="research">
          <ResearchPanel rec={research?.lastDone} latest={research?.latest} leadId={id} revealed={d.data?.revealedContacts ?? []} reload={d.reload} links={linksOf(d.data)} canSpend={!isRep} />
        </TabsContent>
        <TabsContent value="enriched">
          <Card>
            <CardHeader>
              <CardTitle>Enriched profile</CardTitle>
              <CardDescription>From Apollo and Clay. Stored in Sales OS, never written to Zoho.</CardDescription>
            </CardHeader>
            <CardContent>
              {fields.length === 0 ? <Empty>{history.some((h) => h.status === "done") ? NO_CONTACT_LABEL + ": the providers returned no email, phone or other details." : "Not enriched yet."}</Empty> : (<>
                {!profile.lastEnrichedAt && <p className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-sm">{NO_CONTACT_LABEL}: the providers gave some details below but no email or phone.</p>}
                <Table><TableBody>
                  {fields.map(([k, f]) => (
                    <TableRow key={k}>
                      <TableHead scope="row" className={rowHead}>{FIELD_NAME[k] ?? k}</TableHead>
                      <TableCell className="break-words">
                        {show(f.value)}
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <Badge tone="neutral">{PROVIDER_LABEL[f.source] ?? f.source}</Badge> {fmtDate(f.at)}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody></Table>
              </>)}
            </CardContent>
          </Card>
        </TabsContent>
        {!isRep && <TabsContent value="history" className="space-y-4">
          <Card>
            <CardHeader><CardTitle>Research history</CardTitle></CardHeader>
            <CardContent>
              {!research?.history.length ? <Empty>No research yet.</Empty> : (
                <Table>
                  <TableHeader>
                    <TableRow>{([["req", "Requested"], ["reason", "Reason"], ["status", "Status"], ["gate", "Result"], ["searches", "Searches"], ["by", "By"]] as const).map(([k, l]) => <SortHead key={k} k={k} label={l} sort={rh.sort} onSort={rh.toggle} className={k === "reason" || k === "gate" || k === "searches" || k === "by" ? "max-sm:hidden" : undefined} />)}</TableRow>
                  </TableHeader>
                  <TableBody>
                    {rh.sorted.map((h) => (
                      <TableRow key={h.id}>
                        <TableCell className="sm:whitespace-nowrap">{fmtDate(h.requestedAt)}<div className="text-xs text-muted-foreground sm:hidden">{REQUEST_REASON[h.reason] ?? h.reason.replace(/_/g, " ")}</div></TableCell>
                        <TableCell className="max-sm:hidden">{REQUEST_REASON[h.reason] ?? h.reason.replace(/_/g, " ")}</TableCell>
                        <TableCell>
                          <Badge tone={h.status === "done" ? "ok" : h.status === "failed" ? "danger" : h.status === "requested" ? "info" : "neutral"}>
                            {h.status === "skipped" ? "Research skipped" : h.status === "requested" ? "Running" : h.status === "done" ? "Finished" : h.status === "failed" ? "Failed" : h.status}
                          </Badge>
                          {h.error && <div className="text-xs text-muted-foreground">{h.error}</div>}
                          {h.gate && <div className="mt-1 sm:hidden"><GateChip g={h.gate} /></div>}
                        </TableCell>
                        <TableCell className="max-sm:hidden">
                          {h.gate ? <GateChip g={h.gate} /> : "—"}
                        </TableCell>
                        <TableCell className="max-sm:hidden">{h.usage?.webSearches ?? "—"}</TableCell>
                        <TableCell className="text-xs max-sm:hidden">{h.requestedBy ?? "system"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Enrichment history</CardTitle></CardHeader>
            <CardContent>
              {history.length === 0 ? <Empty>No enrichment requests yet.</Empty> : (
                <Table>
                  <TableHeader>
                    <TableRow>{([["req", "Requested"], ["provider", "Provider"], ["reason", "Reason"], ["status", "Status"], ["done", "Completed"], ["by", "By"]] as const).map(([k, l]) => <SortHead key={k} k={k} label={l} sort={eh.sort} onSort={eh.toggle} className={k === "reason" || k === "done" || k === "by" ? "max-sm:hidden" : undefined} />)}</TableRow>
                  </TableHeader>
                  <TableBody>
                    {eh.sorted.map((h) => (
                      <TableRow key={h.id}>
                        <TableCell className="sm:whitespace-nowrap">{fmtDate(h.requestedAt)}<div className="text-xs text-muted-foreground sm:hidden">{REQUEST_REASON[h.reason] ?? h.reason.replace(/_/g, " ")}</div></TableCell>
                        <TableCell>{PROVIDER_LABEL[h.provider] ?? h.provider}</TableCell>
                        <TableCell className="max-sm:hidden">{REQUEST_REASON[h.reason] ?? h.reason.replace(/_/g, " ")}</TableCell>
                        <TableCell>
                          <Badge className="max-w-full whitespace-normal text-left" tone={h.status === "done" ? (h.hasContact === false ? "warn" : "ok") : h.status === "failed" ? "danger" : h.status === "requested" ? "info" : "neutral"}>
                            {h.status === "done" && h.hasContact === false ? NO_CONTACT_LABEL : h.status.replace("_", " ")}
                          </Badge>
                          {h.error && <div className="text-xs text-muted-foreground">{h.error}</div>}
                        </TableCell>
                        <TableCell className="whitespace-nowrap max-sm:hidden">{h.completedAt ? fmtDate(h.completedAt) : "—"}</TableCell>
                        <TableCell className="text-xs max-sm:hidden">{h.requestedBy ?? "system"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>}
      </Tabs>
      {isRep && <MobileContactBar {...bestContact(lead, profile.fields)} zohoId={lead.id} />}
    </section>
  );
}
