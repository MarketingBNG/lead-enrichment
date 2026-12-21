"use client";
/**
 * Lead tracker (department head): what each salesperson did with each lead, and the full flow of one lead.
 * Read-only. Every value comes from Zoho (calls logged by the dialer, Deal), connected mailboxes (email metadata), Sales OS (allocation, marked-sent messages,
 * activity log) or Fireflies; anything Sales OS could not find is shown as "Unknown" / "None recorded", never guessed.
 */
import { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, CircleDashed, CircleHelp, MinusCircle } from "lucide-react";
import { leadTrackerApi, type FlowStep, type LeadTrack, type TrackerRep, type TrackerRow } from "../lead-tracker";
import { href } from "../router";
import { Badge, Empty, ErrorBox, Loading, useAsync, type Tone } from "../ui";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogDescription, DialogTitle, SidePanelContent } from "@/components/ui/dialog";
import { LeadCallsCard } from "./LeadCalls";
import { ActivityCard } from "./LeadDetail";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const UNKNOWN = <span className="text-muted-foreground italic">Unknown</span>;
const NONE = <span className="text-muted-foreground">None recorded</span>;
const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : null);
const mins = (m: number | null) => (m === null ? null : m < 60 ? `${m} min` : m < 1440 ? `${(m / 60).toFixed(1)} h` : `${(m / 1440).toFixed(1)} days`);
const money = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
const TIER_TONE: Record<string, Tone> = { A: "ok", B: "info", C: "neutral" };
const GROUP_TONE: Record<string, Tone> = { untouched: "warn", unreachable: "warn", followup: "info", progressing: "ok", dead: "danger", lost: "danger", junk: "neutral", other: "neutral" };
const DAYS = [7, 30, 90] as const;

export function LeadTrackerTab() {
  const [days, setDays] = useState<number>(30);
  const [rep, setRep] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const r = useAsync(() => leadTrackerApi.overview(days), [days]);
  const rows = useMemo(() => (r.data?.leads ?? []).filter((l) => !rep || l.ownerKey === rep), [r.data, rep]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-muted-foreground">Leads created in the last</span>
        {DAYS.map((d) => <Button key={d} size="sm" variant={d === days ? "default" : "outline"} onClick={() => setDays(d)}>{d} days</Button>)}
        <Button size="sm" variant="ghost" onClick={r.reload}>Refresh</Button>
      </div>
      {r.loading && <Loading variant="cards" />}
      {r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : null}
      {r.data && !r.data.available && <Empty>The lead copy is not ready yet, so the tracker cannot count leads. Try again after the next lead sync.</Empty>}
      {r.data?.available && (
        <>
          <RepCards reps={r.data.reps} selected={rep} onSelect={(k) => setRep(k === rep ? null : k)} />
          <Card>
            <CardHeader>
              <CardTitle>Leads {rep ? `· ${r.data.reps.find((x) => x.key === rep)?.name ?? rep}` : ""}</CardTitle>
              <CardDescription>{rows.length} lead(s){r.data.capped ? " (first 1,000 only)" : ""}. Click a lead to see its full flow.</CardDescription>
            </CardHeader>
            <CardContent className="overflow-x-auto">
              {rows.length ? <LeadsTable rows={rows} onOpen={setOpen} /> : <Empty>No leads in this period.</Empty>}
            </CardContent>
          </Card>
          <p className="text-sm text-muted-foreground">Average time to first call, calls in time and conversions per salesperson are in the <b>Sales</b> and <b>Speed to lead</b> tabs; follow-ups due per owner are in <b>Pipeline</b>.</p>
          <p className="text-sm text-muted-foreground">
            {r.data.mailbox
              ? <>{!r.data.mailbox.complete && <span className="mb-1 block font-medium text-amber-700 dark:text-amber-400">Email coverage is partial: {r.data.mailbox.coverage.filter((c) => c.state !== "complete").map((c) => `${c.mailbox} ${c.state.replace("_", " ")}${c.scanned ? ` (${c.scanned} examined)` : ""}`).join(", ") || "mailbox status unavailable"}. Email counts are a lower bound.</span>}
                {r.data.mailbox.complete && !r.data.mailbox.coversView && r.data.mailbox.coveredFrom && <span className="mb-1 block font-medium text-amber-700 dark:text-amber-400">Email is read only from {when(r.data.mailbox.coveredFrom)}; this view starts {when(r.data.from)}. Earlier email is unknown.</span>}
                {r.data.mailbox.complete && !r.data.mailbox.verified && <span className="mb-1 block font-medium text-amber-700 dark:text-amber-400">Email coverage is unverified: mail was deleted or moved while a mailbox was being read, so older email may have been missed. Missing email shows as unknown.</span>}
                {r.data.mailbox.coverage.length > 0 && <span className="mb-1 block text-xs">Covered per mailbox: {r.data.mailbox.coverage.map((c) => `${c.mailbox} ${c.coveredFrom && c.coveredTo ? `${when(c.coveredFrom)} → ${when(c.coveredTo)}${c.verified === false ? " (unverified)" : ""}` : c.state.replace("_", " ")}`).join("; ")}</span>}Mailbox email ({r.data.mailbox.provider}) last read {when(r.data.mailbox.lastSyncAt) ?? "not yet"}; {r.data.mailbox.ambiguous} email(s) matched more than one lead and {r.data.mailbox.unmatched} matched no lead, so they are not counted.</>
              : <>No mailbox is connected: email counts are only what salespeople marked as sent.</>}
          </p>
          <Gaps gaps={r.data.gaps} />
        </>
      )}
      <Dialog open={!!open} onOpenChange={(o) => !o && setOpen(null)}>
        <SidePanelContent className="w-[46rem] max-w-[100vw] overflow-y-auto p-6">
          {open && <LeadFlow id={open} />}
        </SidePanelContent>
      </Dialog>
    </div>
  );
}

function RepCards({ reps, selected, onSelect }: { reps: TrackerRep[]; selected: string | null; onSelect: (k: string) => void }) {
  if (!reps.length) return <Empty>No salesperson has leads in this period.</Empty>;
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {reps.map((p) => (
        <button key={p.key} type="button" onClick={() => onSelect(p.key)} aria-pressed={selected === p.key}
          className={`rounded-lg border p-4 text-left transition hover:bg-muted/50 ${selected === p.key ? "ring-2 ring-primary" : ""}`}>
          <div className="flex items-baseline justify-between"><span className="font-semibold">{p.name}</span><span className="text-sm text-muted-foreground">{p.leads} leads</span></div>
          <dl className="mt-3 grid grid-cols-3 gap-2 text-sm">
            <Stat label="Called" value={`${p.called}/${p.leads}`} warn={p.notCalled > 0} />
            <Stat label="Email after call" value={`${p.emailCoveragePartial ? "≥ " : ""}${p.leadsWithEmailAfterCall}${p.leadsEmailTimingUnknown ? ` (+${p.leadsEmailTimingUnknown} timing unknown)` : ""}`} />
            <Stat label="Emails sent (mailbox)" value={`${p.emailCoveragePartial ? "≥ " : ""}${p.mailboxEmailsSent}`} />
            <Stat label="WhatsApp marked" value={`${p.whatsappsMarked}`} />
            <Stat label="Quoted" value={p.quoted ? `${p.quoted} · ${money(p.quotedValue)}` : "0"} />
          </dl>
          <div className="mt-3 flex flex-wrap gap-1">
            {Object.entries(p.byGroup).map(([g, n]) => <Badge key={g} tone={GROUP_TONE[g] ?? "neutral"}>{g} {n}</Badge>)}
          </div>
        </button>
      ))}
    </div>
  );
}
function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return <div><dt className="text-xs text-muted-foreground">{label}</dt><dd className={warn ? "font-medium text-amber-700 dark:text-amber-400" : "font-medium"}>{value}</dd></div>;
}

function LeadsTable({ rows, onOpen }: { rows: TrackerRow[]; onOpen: (id: string) => void }) {
  return (
    <Table>
      <TableHeader><TableRow>
        <TableHead>Lead</TableHead><TableHead>Salesperson</TableHead><TableHead>Class</TableHead><TableHead>Called</TableHead>
        <TableHead>Email after call</TableHead><TableHead>WhatsApp</TableHead><TableHead>Follow-up due</TableHead><TableHead>Quote</TableHead><TableHead>Status</TableHead>
      </TableRow></TableHeader>
      <TableBody>
        {rows.map((l) => (
          <TableRow key={l.id} className="cursor-pointer" onClick={() => onOpen(l.id)} tabIndex={0} onKeyDown={(e) => e.key === "Enter" && onOpen(l.id)}>
            <TableCell><div className="font-medium">{l.name}</div><div className="text-xs text-muted-foreground">{l.company}</div></TableCell>
            <TableCell>{l.ownerName}</TableCell>
            <TableCell>{l.tier ? <Badge tone={TIER_TONE[l.tier]}>Tier {l.tier}</Badge> : UNKNOWN}</TableCell>
            <TableCell>{l.called ? <span>{l.calls} call(s){l.minutesToFirstCall !== null ? <span className="block text-xs text-muted-foreground">1st after {mins(l.minutesToFirstCall)}</span> : null}</span> : <Badge tone="warn">No call recorded</Badge>}</TableCell>
            <TableCell>{l.emailTiming === "unknown" ? <span title="An email went out but its time vs the call is uncertain">{UNKNOWN}</span>
              : l.minutesCallToEmail !== null ? <>{mins(l.minutesCallToEmail)}{l.emailTiming === "approximate" ? <span className="block text-xs text-muted-foreground">approx. (marked sent)</span> : null}</>
              : l.called ? (l.emailCovered === false ? <span title="Outside the period the mailboxes have been read for">{UNKNOWN}</span> : NONE) : "—"}{l.emails ? <span className="block text-xs text-muted-foreground">{l.emails} sent{l.emailsFromLead ? ` · ${l.emailsFromLead} from lead` : ""}</span> : null}</TableCell>
            <TableCell>{l.whatsapps || NONE}</TableCell>
            <TableCell>{l.followUpDue ?? "—"}</TableCell>
            <TableCell>{l.quote !== null ? money(l.quote) : UNKNOWN}</TableCell>
            <TableCell>{l.status ? <Badge tone={GROUP_TONE[l.group ?? "other"]}>{l.status}</Badge> : UNKNOWN}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function Gaps({ gaps }: { gaps: string[] }) {
  return (
    <Card className="border-amber-300 dark:border-amber-800">
      <CardHeader><CardTitle className="flex items-center gap-2 text-base"><AlertTriangle className="size-4 text-amber-600" />What this page cannot see</CardTitle></CardHeader>
      <CardContent><ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">{gaps.map((g) => <li key={g}>{g}</li>)}</ul></CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------- one lead
const STEP_ICON: Record<FlowStep["state"], JSX.Element> = {
  done: <CheckCircle2 className="size-5 text-emerald-600" aria-label="Done" />,
  not_recorded: <MinusCircle className="size-5 text-amber-600" aria-label="None recorded" />,
  unknown: <CircleHelp className="size-5 text-muted-foreground" aria-label="Unknown" />,
  not_applicable: <CircleDashed className="size-5 text-muted-foreground/60" aria-label="Not yet" />,
};
const STEP_WORD: Record<FlowStep["state"], string> = { done: "", not_recorded: "None recorded", unknown: "Unknown", not_applicable: "Not yet" };

function LeadFlow({ id }: { id: string }) {
  const r = useAsync(() => leadTrackerApi.lead(id), [id]);
  if (r.loading) return <><DialogTitle>Loading lead</DialogTitle><Loading /></>;
  if (r.error || !r.data) return <><DialogTitle>Lead</DialogTitle><ErrorBox error={r.error} onRetry={r.reload} /></>;
  const t: LeadTrack = r.data;
  const a = t.abilityToPay;
  return (
    <div className="space-y-5">
      <div>
        <DialogTitle className="text-xl">{t.name}</DialogTitle>
        <DialogDescription>{[t.company, t.owner.name && `Salesperson: ${t.owner.name}`].filter(Boolean).join(" · ")} · <a className="text-primary underline" href={href(`/leads/${t.id}`)}>Open lead page</a></DialogDescription>
      </div>

      <ol className="space-y-2" aria-label="Lead flow">
        {t.flow.map((s) => (
          <li key={s.key} className="flex items-start gap-3">
            {STEP_ICON[s.state]}
            <div className="min-w-0 text-sm">
              <span className="font-medium">{s.label}</span>{" "}
              <span className="text-muted-foreground">{[STEP_WORD[s.state], s.detail, when(s.at)].filter(Boolean).join(" · ")}</span>
              <div className="text-xs text-muted-foreground/80">Source: {s.source}</div>
            </div>
          </li>
        ))}
      </ol>

      <Section title="Class and ability to pay">
        <Row k="Class / tier">{t.classification.tier ? <>Tier {t.classification.tier} <span className="text-muted-foreground">({t.classification.source}{t.classification.reason ? `: ${t.classification.reason}` : ""})</span></> : UNKNOWN}</Row>
        <Row k="Revenue (research)">{a.revenueUsd !== null ? <>USD {money(a.revenueUsd)} <span className="text-muted-foreground">({a.revenueBasis ?? "basis unknown"})</span></> : a.revenueRange ?? UNKNOWN}</Row>
        <Row k="Business stage">{a.businessStage ?? UNKNOWN}</Row>
        <Row k="Budget (Fireflies)">{a.budgetSignal ?? UNKNOWN}</Row>
        <Row k="Client category (Zoho)">{a.clientCategory ?? a.segment ?? UNKNOWN}</Row>
      </Section>

      {/* Zoho call log (with notes and recordings) is the lead page's existing card; only calls Zoho has not logged are added below. */}
      <LeadCallsCard id={t.id} />
      {!!t.calls?.some((c) => c.source !== "zoho") && (
        <Section title="Calls reported by the dialer, not yet in Zoho">
          <ul className="space-y-1 text-sm">{t.calls.filter((c) => c.source !== "zoho").map((c, i) => <li key={i}>{when(c.at)} · {c.by ?? "Unknown caller"}{c.result ? ` · ${c.result}` : ""} <span className="text-xs text-muted-foreground">({c.source})</span></li>)}</ul>
        </Section>
      )}

      <Section title="Email, WhatsApp and follow-ups">
        <Row k="Email after call">{t.emailAfterCall
          ? `${mins(t.emailAfterCall.minutesAfterCall)} after the first call (${when(t.emailAfterCall.at)})${t.emailAfterCall.timing === "approximate" ? " · approx.: time it was marked sent" : " · mailbox time"}`
          : t.flow.find((s) => s.key === "email")?.state === "unknown" ? UNKNOWN : t.firstCall ? NONE : "No call yet"}</Row>
        <Row k="Mailbox">{t.mailbox ? `${t.mailbox.provider}, ${t.mailbox.coveredFrom ? `email read from ${when(t.mailbox.coveredFrom)} to ${when(t.mailbox.coveredTo)}` : t.mailbox.complete ? `last read ${when(t.mailbox.lastSyncAt) ?? "not yet"}` : "still being read"}${t.mailbox.coversLead ? "" : " (does not cover this lead's whole period)"}` : <span className="text-muted-foreground">Not connected</span>}</Row>
        <Row k="WhatsApp">{t.whatsapp ? (t.whatsapp.count ? `${t.whatsapp.count} sent, last ${when(t.whatsapp.last)}` : NONE) : UNKNOWN}</Row>
        <Row k="Follow-ups">{t.followUps ? `${t.followUps.count} after the first call${t.followUps.openTaskDue ? ` · open task due ${t.followUps.openTaskDue}` : ""}` : UNKNOWN}</Row>
        {!!t.messages?.length && <ul className="mt-2 space-y-1 text-sm">{t.messages.map((m, i) => <li key={i}><Badge>{m.channel}</Badge> {m.direction === "in" ? <Badge tone="info">from lead</Badge> : null} {when(m.at)}{m.by ? ` · ${m.by}` : ""}{m.subject ? ` · ${m.subject}` : ""}
          <span className="text-xs text-muted-foreground"> ({m.source === "mailbox" ? `mailbox${m.alsoMarkedSent ? ", also marked sent" : ""}${m.timeSource === "header" ? ", time from sender's clock" : ""}` : "marked sent"})</span></li>)}</ul>}
      </Section>

      <Section title="Meetings (Fireflies)">
        {t.meetings === null ? UNKNOWN : !t.meetings.length ? NONE : t.meetings.map((m, i) => (
          <div key={i} className="mb-3 text-sm">
            <div className="font-medium">{when(m.at)}{m.transcriptUrl && /^https?:\/\//.test(m.transcriptUrl) ? <> · <a className="text-primary underline" href={m.transcriptUrl} target="_blank" rel="noopener noreferrer">Transcript</a></> : null}</div>
            <p className="whitespace-pre-wrap text-muted-foreground">{m.summary}</p>
            {!!m.actionItems.length && <ul className="list-disc pl-5">{m.actionItems.map((x, j) => <li key={j}>{x}</li>)}</ul>}
          </div>))}
      </Section>

      {!!t.notes.length && <Section title="Notes">{t.notes.map((n, i) => <div key={i} className="mb-2 text-sm"><b>{n.title}</b> <span className="text-xs text-muted-foreground">{when(n.at)}</span><p className="whitespace-pre-wrap text-muted-foreground">{n.body}</p></div>)}</Section>}

      <Section title="Quote and status">
        <Row k="Quoted amount">{t.quote ? `${money(t.quote.amount)}${t.quote.stage ? ` · Deal stage ${t.quote.stage}` : ""}` : UNKNOWN}</Row>
        <Row k="Lead status">{t.status.raw ?? UNKNOWN}{t.status.converted ? " · converted" : ""}</Row>
        {t.status.outcome && <Row k="Call outcome picked">{t.status.outcome}</Row>}
      </Section>

      <ActivityCard id={t.id} />

      {!!t.unknowns.length && (
        <Section title="Missing or unknown">
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">{t.unknowns.map((u) => <li key={u}>{u}</li>)}</ul>
        </Section>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section><h3 className="mb-2 border-b pb-1 text-sm font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>{children}</section>;
}
function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return <div className="grid grid-cols-[11rem_1fr] gap-2 py-0.5 text-sm"><span className="text-muted-foreground">{k}</span><span>{children}</span></div>;
}
