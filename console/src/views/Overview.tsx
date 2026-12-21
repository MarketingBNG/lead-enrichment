import { useState } from "react";
import type React from "react";
import { ArrowRight, Mail, Pause, Play, RefreshCw } from "lucide-react";
import { api } from "../api";
import { href, navigate } from "../router";
import type { FeedbackPart, Me, Overview, SpendFeature } from "../types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge, Bar, Empty, ErrorBox, fmtDate, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { useInDepartment } from "../department";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SortHead, useSort } from "@/components/ui/sort-head";
import { reasonLabel, reasonTitle, TRIGGER_LABEL } from "./Leads";

const n = (v: number) => v.toLocaleString();
const money = (v: number) => `$${v.toFixed(v < 10 ? 2 : 0)}`;
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" });

/** Opens a lead straight on its Research tab. */
export const openResearch = (leadId: string) => navigate(`/leads/${leadId}`, { tab: "research" });

function BigNumber({ value, label, hint, tone }: { value: React.ReactNode; label: string; hint?: string; tone?: "ok" | "warn" }) {
  return (
    <Card className="p-4">
      <div className={`text-3xl font-bold tabular-nums ${tone === "ok" ? "text-emerald-600 dark:text-emerald-400" : tone === "warn" ? "text-amber-600 dark:text-amber-400" : ""}`}>{value}</div>
      <div className="text-sm font-medium">{label}</div>
      {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
    </Card>
  );
}

function FunnelRow({ label, value, max, note }: { label: string; value: number; max: number; note?: string }) {
  return (
    <TableRow>
      <TableHead scope="row" className="text-sm font-medium normal-case tracking-normal text-foreground sm:w-40">{label}</TableHead>
      <TableCell className="w-20 text-right tabular-nums">{n(value)}</TableCell>
      <TableCell className="hidden align-middle sm:table-cell"><Bar value={value} max={max} label={`${label}: ${value}`} /></TableCell>
      <TableCell className="hidden w-48 text-xs text-muted-foreground md:table-cell">{note}</TableCell>
    </TableRow>
  );
}

/** Re-research passed leads that predate the latest checks. Uses the daily backfill cap; never re-spends Apollo credits. */
function RefreshPassed({ count, onDone }: { count: number; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const r = await api.refreshPassed(100);
      toastOk(`Refreshing ${r.queued} lead${r.queued === 1 ? "" : "s"}`, r.paused ? "Research is paused. Resume it in Spend this month first." : r.capped ? "Today's research limit was reached. Click again tomorrow for the rest." : "Results appear within a few minutes. No Apollo credits are used.");
      onDone();
    } catch (e) { toastError(e, "Could not re-research the ready leads"); } finally { setBusy(false); }
  };
  return (
    <Button size="sm" onClick={() => void run()} disabled={busy} title="About $0.05 per lead. Apollo credits are not used again.">
      <RefreshCw className={busy ? "animate-spin" : undefined} /> Re-research {count} ready lead{count === 1 ? "" : "s"} with the latest checks
    </Button>
  );
}

/** Where the month is heading, and a warning once 70% or 90% of the budget or the research limit is used. */
const FEATURE_LABEL: Record<SpendFeature, string> = {
  research: "Research", batch: "Batch research (half price)", factcheck: "Fact checks", brief: "Pre-call briefs",
  draft: "Email drafts", callNotes: "Call notes", other: "Other",
};

function SpendOutlook({ spend }: { spend: Overview["spend"] }) {
  const level = spend.level ?? 0;
  const pct = Math.max(spend.pctBudget ?? 0, spend.pctCalls ?? 0);
  const p = spend.projectedUsd;
  const over = p != null && spend.budgetUsd > 0 ? p - spend.budgetUsd : 0;
  return (
    <div className="space-y-1.5">
      {level > 0 && <p><Badge tone={level >= 90 ? "danger" : "warn"} className="h-auto whitespace-normal text-left">{pct}% of this month's limit is used</Badge></p>}
      <p className="text-muted-foreground">
        {p == null ? "Too early in the month to say where it will end."
          : <>At this pace the month would end near <span className="font-medium text-foreground">{money(p)}</span> (a rough estimate){spend.budgetUsd > 0 ? (over > 0 ? `, ${money(over)} over the budget.` : ", inside the budget.") : "."}</>}
      </p>
      {!!spend.byFeature?.length && (
        <ul className="space-y-0.5 text-xs" aria-label="Where the AI spend went">
          {spend.byFeature.map((f) => (
            <li key={f.feature} className="flex justify-between gap-3"><span className="text-muted-foreground">{FEATURE_LABEL[f.feature]}</span><span className="tabular-nums">{money(f.usd)}</span></li>
          ))}
        </ul>
      )}
      {spend.logSince && <p className="text-xs text-muted-foreground">Briefs, drafts, call notes and batch research are counted from {fmtDate(spend.logSince)}.</p>}
    </div>
  );
}

/** Pause or resume paid AI research without a deploy. Logged with the person's name. */
function PauseResearch({ pause, onDone }: { pause?: Overview["spend"]["pause"]; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false);
  const paused = !!pause?.paused;
  const set = async (next: boolean) => {
    setBusy(true);
    try {
      await api.setResearchPause(next);
      toastOk(next ? "Research paused" : "Research resumed", next ? "No new research starts until you resume it." : "New leads are researched again within a minute; older ones over the next hours.");
      onDone();
    } catch (e) { toastError(e, next ? "Could not pause research" : "Could not resume research"); } finally { setBusy(false); }
  };
  return (
    <div className="border-t pt-3">
      {paused ? (
        <Button size="sm" className="h-11 w-full sm:h-8 sm:w-auto" disabled={busy} onClick={() => void set(false)}><Play />Resume research</Button>
      ) : (
        <Button size="sm" variant="outline" className="h-11 w-full sm:h-8 sm:w-auto" disabled={busy} onClick={() => setAsk(true)}><Pause />Pause research</Button>
      )}
      <p className="mt-1.5 text-xs text-muted-foreground">{paused ? "New leads are waiting. Nothing is lost: they are researched once you resume." : "Stops new AI research at once. Use it when spend runs ahead. You can resume at any time."}</p>
      <ConfirmDialog open={ask} onOpenChange={setAsk} title="Pause AI research?" confirmLabel="Pause research" onConfirm={() => void set(true)}
        description="No new research will start. New leads wait unresearched, and research buttons say it is paused. Research the AI is already working on finishes. Apollo, Clay, pre-call briefs, outreach drafts and call notes are not affected. You can resume at any time, and it is logged with your name." />
    </div>
  );
}

function EnrichReady({ count, onDone }: { count: number; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const r = await api.enrichReady();
      toastOk(`Getting emails for ${r.queued} lead${r.queued === 1 ? "" : "s"}`,
        r.capped ? "Today's Apollo limit was reached. Click again tomorrow for the rest." : "Personal and work emails appear on each lead within a few minutes.");
      onDone();
    } catch (e) { toastError(e, "Could not start getting contacts"); } finally { setBusy(false); }
  };
  return (
    <Button size="sm" onClick={() => void run()} disabled={busy} title="1 Apollo credit per person found; free if not found.">
      <Mail className={busy ? "animate-pulse" : undefined} /> Get emails for {count} ready lead{count === 1 ? "" : "s"}
    </Button>
  );
}

function RefreshRoleUnknown({ count, onDone }: { count: number; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const r = await api.refreshRoleUnknown();
      toastOk(`Re-researching ${r.queued} held lead${r.queued === 1 ? "" : "s"}`,
        r.paused ? "Research is paused. Resume it in Spend this month first." : r.capped ? "Today's research limit was reached. Click again tomorrow for the rest." : "Leads that now pass move to Ready to call within a few minutes.");
      onDone();
    } catch (e) { toastError(e, "Could not start the role re-check"); } finally { setBusy(false); }
  };
  return (
    <Button size="sm" variant="outline" onClick={() => void run()} disabled={busy} title="About $0.05 per lead (AI research). Reads the company website and Apollo's job title.">
      <RefreshCw className={busy ? "animate-spin" : undefined} /> Re-check {count} "role unknown" lead{count === 1 ? "" : "s"}
    </Button>
  );
}

function RerunHeld({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false);
  // The real number the job will run (older-prompt held leads, past year, capped at 500), not this month's Held tile.
  const [plan, setPlan] = useState<{ eligible: number; willRun: number } | null | "err">(null);
  const open = () => { setPlan(null); setAsk(true); api.rerunHeldPreview().then(setPlan, () => setPlan("err")); };
  const run = async () => {
    setBusy(true);
    try {
      const r = await api.rerunHeld();
      toastOk(`Re-researching ${r.queued} held lead${r.queued === 1 ? "" : "s"}`,
        r.paused ? "Research is paused. Resume it in Spend this month first." : r.capped ? "This month's research limit was reached." : "Results appear on the dashboard over the next 30-60 minutes.");
      onDone();
    } catch (e) { toastError(e, "Could not start re-research of held leads"); } finally { setBusy(false); }
  };
  const cost = plan && plan !== "err"
    ? `${plan.willRun.toLocaleString()} held lead${plan.willRun === 1 ? "" : "s"} (${plan.eligible.toLocaleString()} eligible, up to 500 per click), about $${(plan.willRun * 0.05).toFixed(2)} in total.`
    : plan === "err" ? "Could not count the leads first; up to 500 are researched, about $0.05 each." : "Counting the leads...";
  return (
    <>
      <Button size="sm" variant="outline" onClick={open} disabled={busy}>
        <RefreshCw className={busy ? "animate-spin" : undefined} /> Re-research all held leads
      </Button>
      <ConfirmDialog open={ask} onOpenChange={setAsk} title="Re-research all held leads?" confirmLabel="Re-research" onConfirm={() => void run()}
        description={`Held leads from the past year that were researched with older checks are researched again (website and Apollo title): ${cost} Leads that now pass are then looked up on Apollo (paid, within the daily limit).`} />
    </>
  );
}

export function OverviewPage({ me }: { me: Me }) {
  const o = useAsync(() => api.overview(), []);
  const d = o.data;
  // Company-wide actions (pause, re-research, enrich, marked-wrong list): admins and managers in no department.
  const inDept = useInDepartment(me.role === "manager");
  const canAct = me.role !== "salesperson" && !inDept;
  const rs = useSort(d?.ready, {
    tier: (r) => r.tier, company: (r) => r.company, contact: (r) => r.name, dm: (r) => r.decisionMaker?.name,
    why: (r) => (r.trigger ? TRIGGER_LABEL[r.trigger.type] ?? r.trigger.type : undefined),
  });
  // Leads judged from the form alone had no AI research: they are counted apart so "Researched" and "Ready for sales" only mean researched leads.
  const skippedReady = d?.passedFormOnly ?? 0, skippedHeld = d?.heldFormOnly ?? 0;
  const researchedOnly = Math.max(0, (d?.researched ?? 0) - skippedReady - skippedHeld);
  const passedResearched = Math.max(0, (d?.passed ?? 0) - skippedReady);
  const funnelMax = Math.max(1, d?.researched ?? 0);
  // Codes with the same label (job_seeker, gate:not_job_seeker) are the same leads: show once.
  const reasons = (() => { const m = new Map<string, { reason: string; count: number }>();
    for (const r of d?.reasons ?? []) { const k = reasonLabel(r.reason); const c = m.get(k); if (!c || r.count > c.count) m.set(k, r); }
    return [...m.values()].sort((a, b) => b.count - a.count); })();
  const reasonMax = Math.max(1, ...reasons.map((r) => r.count));
  const spendPct = d && d.spend.budgetUsd ? d.spend.aiUsd / d.spend.budgetUsd : 0;
  return (
    <section aria-labelledby="ov-h">
      <PageHeader id="ov-h" title={d ? monthName(d.month) : "This month"}>
        {canAct &&<RerunHeld onDone={o.reload} />}
        {canAct &&(d?.roleUnknownOutdated ?? 0) > 0 && <RefreshRoleUnknown count={d!.roleUnknownOutdated!} onDone={o.reload} />}
        {canAct &&(d?.readyWithoutEmail ?? 0) > 0 && <EnrichReady count={d!.readyWithoutEmail!} onDone={o.reload} />}
        <Button size="sm" variant="outline" onClick={o.reload} disabled={o.loading}>
          <RefreshCw className={o.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>
      <ErrorBox error={o.error} onRetry={o.reload} />
      {o.loading && !d ? <Loading variant="stats" /> : d && (
        <div className="space-y-4">
          {d.spend.pause?.paused && (
            <Alert variant="warning" role="status">
              <Pause className="h-4 w-4" aria-hidden="true" />
              <AlertTitle className="leading-snug">AI research is paused</AlertTitle>
              <AlertDescription className="text-foreground">
                {d.spend.pause.byName || d.spend.pause.by ? `Paused by ${d.spend.pause.byName ?? d.spend.pause.by}` : "Paused"}
                {d.spend.pause.at ? ` on ${new Date(d.spend.pause.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}` : ""}.
                {d.spend.pause.reason ? ` ${d.spend.pause.reason}` : ""} New leads wait unresearched until it is resumed (in "Spend this month" below).
              </AlertDescription>
            </Alert>
          )}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <BigNumber value={n(researchedOnly)} label="Researched" hint={d.researching ? `${d.researching} in progress` : "this month"} />
            <BigNumber value={n(passedResearched)} label="Ready for sales" hint={skippedReady ? `researched and fact-checked · ${n(skippedReady)} more ready with research skipped` : "researched and fact-checked"} tone="ok" />
            <BigNumber value={n(d.held)} label="Held" hint={skippedHeld ? `no Apollo credits spent · ${n(skippedHeld)} held without research` : "no Apollo credits spent"} tone="warn" />
            <BigNumber value={n(d.enrichedLeads)} label="Contacts found" hint="email or phone from Apollo" />
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center justify-between gap-2">
                Ready to call
                <Button size="sm" variant="ghost" onClick={() => navigate("/leads", { gate: "pass" })}>View all <ArrowRight /></Button>
              </CardTitle>
              <CardDescription>Best researched leads this month that passed research and the fact check. Leads with research skipped are not listed here. Click one to see everything we found.</CardDescription>
            </CardHeader>
            <CardContent>
              {d.ready.length === 0 ? <Empty>No leads have passed yet this month.</Empty> : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <SortHead k="tier" label="Tier" sort={rs.sort} onSort={rs.toggle} /><SortHead k="company" label="Company" sort={rs.sort} onSort={rs.toggle} /><SortHead k="contact" label="Contact" sort={rs.sort} onSort={rs.toggle} />
                      <SortHead k="dm" label="Decision maker" className="hidden md:table-cell" sort={rs.sort} onSort={rs.toggle} /><SortHead k="why" label="Why now" className="hidden lg:table-cell" sort={rs.sort} onSort={rs.toggle} />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rs.sorted.map((r) => (
                      <TableRow key={r.leadId} className="cursor-pointer hover:bg-muted/50" onClick={() => openResearch(r.leadId)}>
                        <TableCell>{r.tier ? <Badge tone={r.tier === "A" ? "ok" : r.tier === "B" ? "info" : "neutral"}>Tier {r.tier}</Badge> : "—"}</TableCell>
                        <TableCell className="font-medium">
                          <a className="text-primary hover:underline" href={href(`/leads/${r.leadId}`, { tab: "research" })}
                            onClick={(e) => { e.preventDefault(); e.stopPropagation(); openResearch(r.leadId); }}>{r.company ?? "Company name missing"}</a>
                        </TableCell>
                        <TableCell>{r.name ?? "—"}{r.title && <div className="text-xs text-muted-foreground">{r.title}</div>}</TableCell>
                        <TableCell className="hidden md:table-cell">{r.decisionMaker ? <>{r.decisionMaker.name}{r.decisionMaker.title && <div className="text-xs text-muted-foreground">{r.decisionMaker.title}</div>}</> : "—"}</TableCell>
                        <TableCell className="hidden max-w-xs text-sm lg:table-cell">
                          {r.trigger ? <><span className="font-medium">{TRIGGER_LABEL[r.trigger.type] ?? r.trigger.type}:</span> {r.trigger.detail}</> : r.noFinanceHead ? "No CFO or finance head found" : <span className="text-muted-foreground">—</span>}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>How leads moved this month</CardTitle>
                <CardDescription>Each lead is researched first. Apollo credits are only spent on leads that pass.</CardDescription>
              </CardHeader>
              <CardContent>
                <Table><TableBody>
                  <FunnelRow label="Researched" value={researchedOnly} max={funnelMax} note="company and contact checked" />
                  <FunnelRow label="Ready for sales" value={passedResearched} max={funnelMax} note="researched, passed and fact-checked" />
                  {skippedReady > 0 && <FunnelRow label="Ready, research skipped" value={skippedReady} max={funnelMax} note="not enough info to research; judged from the form only" />}
                  <FunnelRow label="Contacts found" value={d.enrichedLeads} max={funnelMax} note="Apollo returned details" />
                  <FunnelRow label="Held" value={d.held} max={funnelMax} note={skippedHeld ? `see reasons · ${n(skippedHeld)} held without research` : "see reasons"} />
                </TableBody></Table>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Why leads were held</CardTitle>
                <CardDescription>Held leads cost no Apollo credits. A manager can open any held lead and click "Enrich anyway" to get its contacts.</CardDescription>
              </CardHeader>
              <CardContent>
                {reasons.length === 0 ? <Empty>Nothing held this month.</Empty> : (
                  <Table><TableBody>
                    {reasons.slice(0, 8).map((r) => (
                      <TableRow key={r.reason}>
                        <TableHead scope="row" className="text-sm font-medium normal-case tracking-normal text-foreground">{reasonTitle(r.reason)}</TableHead>
                        <TableCell className="w-16 text-right align-middle tabular-nums">{n(r.count)}</TableCell>
                        <TableCell className="hidden w-[40%] align-middle sm:table-cell"><Bar value={r.count} max={reasonMax} label={`${reasonTitle(r.reason)}: ${r.count}`} /></TableCell>
                      </TableRow>
                    ))}
                  </TableBody></Table>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Spend this month</CardTitle>
                <CardDescription>AI cost is estimated from usage at list prices.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4 text-sm">
                <div>
                  <div className="mb-1 flex justify-between"><span className="font-medium">AI spend</span><span className="tabular-nums">{money(d.spend.aiUsd)} of {money(d.spend.budgetUsd)}</span></div>
                  <Bar value={d.spend.aiUsd} max={Math.max(d.spend.budgetUsd, d.spend.aiUsd, 0.01)} label={`AI spend ${Math.round(spendPct * 100)}% of budget`} />
                </div>
                <div>
                  <div className="mb-1 flex justify-between"><span className="font-medium">Leads researched</span><span className="tabular-nums">{n(d.spend.researchCalls)} of {n(d.spend.researchCap)} monthly limit</span></div>
                  <Bar value={d.spend.researchCalls} max={Math.max(1, d.spend.researchCap)} label="research calls vs monthly limit" />
                </div>
                <SpendOutlook spend={d.spend} />
                <div className="flex justify-between border-t pt-3"><span className="font-medium">Apollo credits used</span><span className="tabular-nums">{n(d.spend.apolloCredits)}</span></div>
                {d.spend.clayCredits > 0 && <div className="flex justify-between"><span className="font-medium">Clay credits used</span><span className="tabular-nums">{n(d.spend.clayCredits)}</span></div>}
                {canAct &&<PauseResearch pause={d.spend.pause} onDone={o.reload} />}
              </CardContent>
            </Card>

            {d.gaps && d.gaps.checked > 0 && (
              <Card className="lg:col-span-2">
                <CardHeader>
                  <CardTitle className="flex flex-wrap items-center justify-between gap-2">What the research couldn't find
                    {canAct &&(d.outdatedPassed ?? 0) > 0 && <RefreshPassed count={d.outdatedPassed!} onDone={o.reload} />}
                  </CardTitle>
                  <CardDescription>Across {n(d.gaps.checked)} {d.gaps.checked === 1 ? "lead" : "leads"} researched this month ({n(d.gaps.passed)} ready for sales). A gap here is a gap on many leads, not just one. Click a lead to fix it by hand.</CardDescription>
                </CardHeader>
                <CardContent>
                  {d.gaps.gaps.length === 0 ? <Empty>Nothing missing. Every fact was found for every lead.</Empty> : (
                    <Table><TableBody>
                      {d.gaps.gaps.map((g) => (
                        <TableRow key={g.key}>
                          <TableHead scope="row" className="text-sm font-medium normal-case tracking-normal text-foreground">{g.label}</TableHead>
                          <TableCell className="w-24 whitespace-nowrap text-right align-middle tabular-nums">{n(g.missing)} <span className="text-muted-foreground">({Math.round((100 * g.missing) / d.gaps!.checked)}%)</span></TableCell>
                          <TableCell className="hidden w-[30%] align-middle sm:table-cell"><Bar value={g.missing} max={d.gaps!.checked} label={`${g.label}: ${g.missing} of ${d.gaps!.checked}`} /></TableCell>
                          <TableCell className="hidden text-xs md:table-cell">
                            {g.examples.slice(0, 3).map((id, i) => (
                              <a key={id} className="mr-2 text-primary hover:underline" href={href("/leads", { gate: "all", lead: id })}
                                onClick={(e) => { e.preventDefault(); navigate("/leads", { gate: "all", lead: id }); }}>lead {i + 1}</a>
                            ))}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody></Table>
                  )}
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader>
                <CardTitle>How accurate is the research?</CardTitle>
                <CardDescription>Every week the AI re-checks 20 random researched leads against the web.</CardDescription>
              </CardHeader>
              <CardContent className="text-sm">
                {d.accuracy ? (
                  <div className="space-y-1">
                    <div className={`text-3xl font-bold tabular-nums ${d.accuracy.pct >= 90 ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}`}>{d.accuracy.pct}%</div>
                    <p>of checked facts were correct ({d.accuracy.checked} facts on {d.accuracy.sampled} leads, {d.accuracy.wrong} wrong).</p>
                    <p className="text-xs text-muted-foreground">Last check: {new Date(d.accuracy.at).toLocaleDateString()}. Model: {d.model}.</p>
                  </div>
                ) : <Empty>The first weekly check hasn't run yet.</Empty>}
              </CardContent>
            </Card>
            {canAct &&<MarkedWrongCard />}
          </div>
        </div>
      )}
    </section>
  );
}

const PART_LABEL: Record<FeedbackPart, string> = {
  company: "Company", poc: "Point of contact", decisionMakers: "Decision makers", financeHead: "Finance head", triggers: "Buying triggers", outreach: "Outreach",
};

/** What reps marked wrong (thumbs down) in the last 30 days, with their notes: read it to see what the research gets wrong. */
function MarkedWrongCard() {
  const w = useAsync(() => api.wrongFeedback(30), []);
  const items = w.data?.items ?? [];
  return (
    <Card className="lg:col-span-2">
      <CardHeader>
        <CardTitle>Research marked wrong by the team</CardTitle>
        <CardDescription>Thumbs down on a lead's research in the last 30 days, newest first. Nothing changes on the lead by itself: read the note, then fix or re-research the lead.</CardDescription>
      </CardHeader>
      <CardContent className="text-sm">
        <ErrorBox error={w.error} onRetry={w.reload} />
        {w.loading && !w.data ? <Loading rows={2} /> : !items.length ? <Empty>Nothing marked wrong in the last 30 days.</Empty> : (
          <ul className="divide-y" aria-label="Research marked wrong">
            {items.map((x) => (
              <li key={`${x.researchId}-${x.part}`} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-start sm:gap-3">
                <div className="min-w-0 sm:w-1/3">
                  <a className="break-words font-medium text-primary hover:underline" href={href(`/leads/${x.leadId}`, { tab: "research" })}
                    onClick={(e) => { e.preventDefault(); openResearch(x.leadId); }}>{x.company || x.name || `Lead ${x.leadId}`}</a>
                  {x.company && x.name && <div className="truncate text-xs text-muted-foreground">{x.name}</div>}
                </div>
                <div className="min-w-0 flex-1">
                  <Badge tone="danger">{PART_LABEL[x.part] ?? x.part}</Badge>{" "}
                  <span className="break-words">{x.note || <span className="text-muted-foreground">No note given</span>}</span>
                </div>
                <div className="shrink-0 text-xs text-muted-foreground sm:text-right">{x.by}<br className="hidden sm:block" /><span className="sm:hidden"> · </span>{fmtDate(x.at)}</div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
