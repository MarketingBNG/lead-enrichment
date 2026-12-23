"use client";
/** Allocation (managers): live board, reassign with a reason, the rules (rows, reps, limits, timers) and the speed reports. */
import { useEffect, useId, useRef, useState } from "react";
import { DepartmentPicker, useDepartment, useDepartmentList } from "../department";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { salesReportApi } from "../sales-report";
import { alloc, OLD_RULE_LABEL, SKIP_LABEL, STATUS_LABEL, timeLeft, type AllocConfig, type Assignment, type Board, type RepStatus, type Tier } from "../allocation";
import { href, useRoute } from "../router";
import { InternalLink, leadsHref, type LeadsLink } from "../leadLinks";
import { Badge, Empty, ErrorBox, Loading, PageHeader, toastError, toastOk, useAsync, type Async } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SortHead, useSort } from "@/components/ui/sort-head";
import { toast } from "@/components/ui/use-toast";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

const TIERS: Tier[] = ["A", "B", "C"];
const TIER_TONE = { A: "danger", B: "warn", C: "neutral" } as const;

function useNow() {
  const [n, setN] = useState(() => Date.now());
  useEffect(() => { const h = setInterval(() => setN(Date.now()), 1000); return () => clearInterval(h); }, []);
  return n;
}

/** On phones a table row becomes a card (cells stack, each with its label); tables stay tables from md up. */
const mdTable = "max-md:block max-md:[&_tbody]:block max-md:[&_thead]:hidden";
const mdRow = "max-md:mb-3 max-md:grid max-md:gap-x-3 max-md:gap-y-2 max-md:rounded-lg max-md:!border max-md:p-3";
const mdCell = "max-md:block max-md:min-w-0 max-md:p-0 max-md:before:mb-0.5 max-md:before:block max-md:before:text-xs max-md:before:text-muted-foreground max-md:before:content-[attr(data-label)]";
/** Same idea for the live board, which needs the wider lg breakpoint (the Reassign controls are wide). */
const lgTable = "max-lg:block max-lg:[&_tbody]:block max-lg:[&_thead]:hidden lg:table-fixed";
const lgRow = "max-lg:mb-3 max-lg:grid max-lg:grid-cols-2 max-lg:gap-x-3 max-lg:gap-y-2 max-lg:rounded-lg max-lg:!border max-lg:p-3";
const lgCell = "max-lg:block max-lg:min-w-0 max-lg:p-0 max-lg:before:mb-0.5 max-lg:before:block max-lg:before:text-xs max-lg:before:text-muted-foreground max-lg:before:content-[attr(data-label)]";

/** Reassign with a mandatory reason. `section` keeps the accessible name unique when a lead is listed in two tables. */
export function Reassign({ a, reps, onDone, section = "" }: { a: Assignment; reps: Array<{ key: string; name: string }>; onDone: () => void; section?: string }) {
  const [rep, setRep] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const id = useId();
  const who = `${a.leadName ?? a.leadId}${section ? ` (${section})` : ""}`;
  const go = async () => {
    setBusy(true);
    try { await alloc.assign(a.leadId, rep, reason.trim()); toastOk("Reassigned"); setRep(""); setReason(""); setOpen(false); onDone(); }
    catch (e) { toastError(e, "Could not reassign"); } finally { setBusy(false); }
  };
  // Closed by default: one small button per lead; the form opens only when needed.
  if (!open) return <Button size="sm" variant="outline" className="h-8" aria-label={`Move ${who}`} onClick={() => setOpen(true)}>Move…</Button>;
  return (
    <div className="flex flex-col gap-2 lg:flex-row lg:flex-wrap lg:items-center">
      <Select value={rep} onValueChange={setRep}>
        <SelectTrigger className="h-8 w-full lg:w-36" aria-label={`Reassign ${who} to`}><SelectValue placeholder="Move to…" /></SelectTrigger>
        <SelectContent>{reps.filter((r) => r.key !== a.rep).map((r) => <SelectItem key={r.key} value={r.key}>{r.name}</SelectItem>)}</SelectContent>
      </Select>
      <Label htmlFor={id} className="sr-only">Reason for moving {who}</Label>
      <Input id={id} className="h-8 w-full lg:w-44" placeholder="Reason (required)" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      <Button size="sm" variant="outline" className="w-full lg:w-auto" disabled={busy || !rep || reason.trim().length < 3} onClick={() => void go()}>Move</Button>
      <Button size="sm" variant="ghost" className="w-full lg:w-auto" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
    </div>
  );
}

function BoardList({ rows, empty, name, now, reps, onDone, section }: { rows: Assignment[]; empty: string; name: (k?: string | null) => string; now: number; reps: Parameters<typeof Reassign>[0]["reps"]; onDone: () => void; section: string }) {
  const s = useSort(rows, { lead: (a) => a.leadName ?? a.leadId, tier: (a) => a.tier, with: (a) => (a.rep ? name(a.rep) : undefined), moves: (a) => (a.rep ? a.reassignAt : undefined) });
  if (rows.length === 0) return <Empty>{empty}</Empty>;
  const h = (k: string, label: string, className?: string) => <SortHead k={k} label={label} sort={s.sort} onSort={s.toggle} className={className} />;
  return (
    <Table className={lgTable}>
      <TableHeader><TableRow>{h("lead", "Lead", "lg:w-[28%]")}{h("tier", "Tier", "lg:w-24")}{h("with", "Assigned to", "lg:w-[22%]")}{h("moves", "Moves to next rep", "lg:w-28")}<TableHead>Reassign</TableHead></TableRow></TableHeader>
      <TableBody>{s.sorted.map((a) => {
        const t = timeLeft(a.reassignAt, now, a.noTimer);
        const last = [...a.log].reverse().find((e) => e.skipped?.length);
        return (
          <TableRow key={a.leadId} className={lgRow}>
            <TableCell className={cn(lgCell, "break-words max-lg:col-span-2")}><a className="font-semibold hover:underline" href={href(`/leads/${a.leadId}`)}>{a.leadName ?? a.leadId}</a>
              {a.company && <div className="text-xs text-muted-foreground">{a.company}</div>}</TableCell>
            <TableCell className={cn(lgCell, "max-lg:col-span-2")}><Badge tone={TIER_TONE[a.tier]}>Tier {a.tier}</Badge></TableCell>
            <TableCell data-label="Assigned to" className={cn(lgCell, "text-sm")}>{a.rep ? name(a.rep) : <Badge tone="warn">Waiting for a manager</Badge>}
              {last && <div className="text-xs text-muted-foreground">Skipped: {last.skipped!.map((x) => `${name(x.rep)} (${SKIP_LABEL[x.why] ?? x.why})`).join(", ")}</div>}</TableCell>
            <TableCell data-label="Moves to next rep" className={cn(lgCell, "whitespace-nowrap text-sm tabular-nums", t.late ? "font-semibold text-destructive" : t.urgent ? "text-warning" : "text-muted-foreground")}>{a.rep && t.text !== "Timer paused" ? t.text : "—"}</TableCell>
            <TableCell className={cn(lgCell, "max-lg:col-span-2")}><Reassign a={a} reps={reps} onDone={onDone} section={section} /></TableCell>
          </TableRow>
        );
      })}</TableBody>
    </Table>
  );
}

/** Shown where allocation-driven sections are empty because the switch in Rules is off. */
export function AllocationOff({ onRules }: { onRules?: () => void }) {
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm" role="status">
      <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
      <span>Allocation is off. Turn it on in <span className="whitespace-nowrap">Allocation → Rules.</span></span>
      {onRules && <Button size="sm" variant="outline" className="h-7" onClick={onRules}>Open Rules</Button>}
    </p>
  );
}

/** Open leads per owner, from the copy of Zoho leads. Works with allocation on or off. */
function WorkloadSection() {
  const dept = useDepartment();
  const w = useAsync(() => salesReportApi.workload(), [dept]);
  const cfg = useAsync(() => alloc.config().catch(() => null), []);
  const d = w.data;
  // The row key is a rep key (or a Zoho user id); the Leads page filters by Zoho user id. No owner = no filter to link to.
  const zohoId = (owner: string) => (owner === "unassigned" ? undefined : d?.rows.find((r) => r.owner === owner)?.zohoId ?? cfg.data?.reps.find((r) => r.key === owner)?.zohoUserId ?? owner);
  /** A count that opens the matching leads. Zero (or no owner) stays plain text. */
  const N = ({ n, link, owner, tone }: { n: number; link: Omit<LeadsLink, "owner">; owner?: string; tone?: string }) => {
    const id = owner === undefined ? undefined : zohoId(owner);
    const linkable = n > 0 && (owner === undefined || !!id);
    return <span className={cn("inline-block leading-6", n > 0 && tone)}>{linkable ? <InternalLink to={leadsHref({ ...link, ...(id ? { owner: id } : {}) })} className="underline decoration-dotted underline-offset-4 hover:decoration-solid" title="Show these leads">{n}</InternalLink> : n}</span>;
  };
  const s = useSort(d?.rows, { owner: (r) => r.name, open: (r) => r.open, untouched: (r) => r.untouched, old: (r) => r.untouchedOver7d, called: (r) => r.calledUntouched ?? 0, due: (r) => r.followUpsDue });
  const R = "text-right tabular-nums";
  return (
    <section aria-labelledby="b-work">
      <h2 id="b-work" className="mb-2 text-lg font-semibold">Owner workload</h2>
      <ErrorBox error={w.error} onRetry={w.reload} />
      {w.error ? null : w.loading && !d ? <Loading variant="cards" /> : !d?.available ? <Empty>Not available yet. The copy of Zoho leads is still loading.</Empty> : d.rows.length === 0 ? <Empty>No open leads.</Empty> : (
        <>
          <Table className={mdTable}>
            <TableHeader><TableRow>
              <SortHead k="owner" label="Owner" sort={s.sort} onSort={s.toggle} />
              <SortHead k="open" label="Open leads" sort={s.sort} onSort={s.toggle} align="right" className="text-right" />
              <SortHead k="untouched" label="Untouched" sort={s.sort} onSort={s.toggle} align="right" className="text-right" />
              <SortHead k="old" label="Untouched 7+ days" sort={s.sort} onSort={s.toggle} align="right" className="text-right" />
              <SortHead k="called" label="Called, Zoho status not updated" sort={s.sort} onSort={s.toggle} align="right" className="text-right" title="Zoho still says Untouched Lead although the lead was called: the status needs updating" />
              <SortHead k="due" label="Follow-ups due" sort={s.sort} onSort={s.toggle} align="right" className="text-right" />
            </TableRow></TableHeader>
            <TableBody>
              {s.sorted.map((r) => (
                <TableRow key={r.owner} className={cn(mdRow, "max-md:grid-cols-2")}>
                  <TableCell className="font-medium max-md:col-span-2 max-md:p-0">{zohoId(r.owner) ? <InternalLink to={leadsHref({ owner: zohoId(r.owner) })} className="underline decoration-dotted underline-offset-4 hover:decoration-solid" title="Show this person's open leads">{r.name}</InternalLink> : r.name}</TableCell>
                  <TableCell data-label="Open leads" className={cn(R, mdCell, "max-md:text-left")}><N n={r.open} link={{}} owner={r.owner} /></TableCell>
                  <TableCell data-label="Untouched" className={cn(R, mdCell, "max-md:text-left")}><N n={r.untouched} link={{ status: "untouched" }} owner={r.owner} tone="font-semibold text-warning" /></TableCell>
                  <TableCell data-label="Untouched 7+ days" className={cn(R, mdCell, "max-md:text-left")}><N n={r.untouchedOver7d} link={{ status: "untouched", olderThan7d: true }} owner={r.owner} tone="font-semibold text-destructive" /></TableCell>
                  <TableCell data-label="Called, Zoho status not updated" className={cn(R, mdCell, "max-md:text-left")}><N n={r.calledUntouched ?? 0} link={{ status: "untouched", called: true }} owner={r.owner} tone="font-semibold text-warning" /></TableCell>
                  <TableCell data-label="Follow-ups due" className={cn(R, mdCell, "max-md:text-left")}><N n={r.followUpsDue} link={{ status: "followup", followupDue: true }} owner={r.owner} tone="font-semibold text-warning" /></TableCell>
                </TableRow>
              ))}
              <TableRow className={cn(mdRow, "max-md:grid-cols-2 font-medium")}>
                <TableCell className="max-md:col-span-2 max-md:p-0">Total</TableCell>
                <TableCell data-label="Open leads" className={cn(R, mdCell, "max-md:text-left")}><N n={d.totals.open} link={{}} /></TableCell>
                <TableCell data-label="Untouched" className={cn(R, mdCell, "max-md:text-left")}><N n={d.totals.untouched} link={{ status: "untouched" }} tone="font-semibold text-warning" /></TableCell>
                <TableCell data-label="Untouched 7+ days" className={cn(R, mdCell, "max-md:text-left")}><N n={d.totals.untouchedOver7d} link={{ status: "untouched", olderThan7d: true }} tone="font-semibold text-destructive" /></TableCell>
                <TableCell data-label="Called, Zoho status not updated" className={cn(R, mdCell, "max-md:text-left")}><N n={d.totals.calledUntouched ?? 0} link={{ status: "untouched", called: true }} tone="font-semibold text-warning" /></TableCell>
                <TableCell data-label="Follow-ups due" className={cn(R, mdCell, "max-md:text-left")}><N n={d.totals.followUpsDue} link={{ status: "followup", followupDue: true }} tone="font-semibold text-warning" /></TableCell>
              </TableRow>
            </TableBody>
          </Table>
          <p className="mt-1 text-xs text-muted-foreground">Open = not converted and not Dead or Lost. Called, Zoho status not updated = a call is logged (Zoho or Sales OS) but the lead is still "Untouched Lead" in Zoho: the rep should set its status. Follow-ups due = leads in Follow-up status whose next open Zoho task is due today or earlier; with no open task, those not contacted for 7 days.{d.capped ? " Too many leads: these numbers cover only the first ones." : ""}</p>
        </>
      )}
    </section>
  );
}

const DAYS_CHOICES: Array<[number, string]> = [[1, "Today and yesterday"], [7, "Last 7 days"], [30, "Last 30 days"]];
/** Zoho lead status changes the sync saw: per owner (to which status), and the latest changes. Read-only tracking. */
function StatusChangesSection() {
  const [days, setDays] = useState(7);
  const dept = useDepartment();
  const q = useAsync(() => salesReportApi.statusChanges(days), [days, dept]);
  const d = q.data;
  const statuses = (d?.byStatus ?? []).slice(0, 5).map((s) => s.status);
  const fmt = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return (
    <section aria-labelledby="b-status">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 id="b-status" className="text-lg font-semibold">Status changes</h2>
        <Select value={String(days)} onValueChange={(v) => setDays(Number(v))}>
          <SelectTrigger className="h-8 w-44" aria-label="Period"><SelectValue /></SelectTrigger>
          <SelectContent>{DAYS_CHOICES.map(([n, l]) => <SelectItem key={n} value={String(n)}>{l}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      <ErrorBox error={q.error} onRetry={q.reload} />
      {q.loading && !d ? <Loading variant="cards" /> : !d ? null : !d.available ? <Empty>Status changes are not being recorded yet.</Empty> : d.total === 0 ? (
        <Empty>No status changes {days === 1 ? "since yesterday" : `in the last ${days} days`}{d.trackedSince ? "" : ". Tracking starts with the next sync"}.</Empty>
      ) : (
        <>
          <Table className={mdTable}>
            <TableHeader><TableRow>
              <TableHead>Owner</TableHead><TableHead className="text-right">Changes</TableHead>
              {statuses.map((st) => <TableHead key={st} className="text-right">To {st}</TableHead>)}
            </TableRow></TableHeader>
            <TableBody>
              {d.byOwner.map((o) => (
                <TableRow key={o.owner} className={cn(mdRow, "max-md:grid-cols-2")}>
                  <TableCell className="font-medium max-md:col-span-2 max-md:p-0">{o.name}</TableCell>
                  <TableCell data-label="Changes" className={cn("text-right tabular-nums", mdCell, "max-md:text-left")}>{o.changes}</TableCell>
                  {statuses.map((st) => <TableCell key={st} data-label={`To ${st}`} className={cn("text-right tabular-nums", mdCell, "max-md:text-left")}>{o.toStatus[st] ?? 0}</TableCell>)}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <details className="mt-2">
            <summary className="cursor-pointer text-sm text-muted-foreground hover:text-foreground">Latest changes ({Math.min(d.recent.length, d.total)})</summary>
            <ul className="mt-2 divide-y rounded-md border text-sm">
              {d.recent.map((c, i) => (
                <li key={`${c.leadId}-${c.at}-${i}`} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 px-3 py-2">
                  <span className="min-w-0 break-words"><InternalLink to={`/leads/${encodeURIComponent(c.leadId)}`} className="font-medium underline decoration-dotted underline-offset-4 hover:decoration-solid">{c.leadName ?? "Lead"}</InternalLink>: {c.from ?? "no status"} → <span className="font-medium">{c.to ?? "no status"}</span></span>
                  <span className="text-xs text-muted-foreground">{c.ownerName} · {fmt(c.at)}</span>
                </li>
              ))}
            </ul>
          </details>
          <p className="mt-1 text-xs text-muted-foreground">From Zoho Lead Status, checked in Zoho every 20 seconds{d.trackedSince ? `; tracked since ${fmt(d.trackedSince)}` : ""}. The owner is the Zoho owner at the time of the change.</p>
        </>
      )}
    </section>
  );
}

const OFF_EMPTY = "Nothing here, because allocation is off. Leads are not being assigned to people.";

/** Give each queued lead to the person who owns it in the CRM: preview first, then one click. Sales OS only. */
function ToOwnersPanel({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const p = useAsync(() => (open ? alloc.toOwnersPreview() : Promise.resolve(null)), [open]);
  const d = p.data;
  const left = d ? d.notARep.reduce((n, x) => n + x.count, 0) + d.notInCopy : 0;
  const go = async () => {
    setBusy(true);
    try {
      const r = await alloc.toOwners();
      toastOk(`Gave ${r.moved} lead${r.moved === 1 ? "" : "s"} to their Zoho owners`, left ? `${left} stay in the queue (owner not in the People list).` : undefined);
      onDone(); setOpen(false);
    } catch (e) { toastError(e, "Could not give the queue to the owners"); } finally { setBusy(false); }
  };
  if (!open) return <Button size="sm" variant="outline" className="mb-2" onClick={() => setOpen(true)}>Give to Zoho owners…</Button>;
  return (
    <Card className="mb-3 flex basis-full flex-col gap-3 p-3" role="region" aria-label="Give the queue to Zoho owners">
      <p className="text-sm">Each waiting lead goes to the person who owns it in Zoho, if they are in the People list. Leads owned by anyone else stay in the queue. Changes Sales OS only: <strong>Zoho is not changed</strong>. These leads do not count toward anyone's open-lead limit.</p>
      <ErrorBox error={p.error} onRetry={p.reload} />
      {p.loading && !d ? <Loading label="Checking owners" rows={2} /> : d && (
        <>
          <p className="text-sm tabular-nums" role="status"><span className="font-medium">{d.moved} to give out</span>{left ? ` · ${left} stay in the queue` : ""}</p>
          {d.moves.length > 0 && (
            <ul className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3" aria-label="Who gets how many">
              {d.moves.map((m) => <li key={m.to} className="flex items-baseline justify-between gap-2 rounded-md border px-2.5 py-1.5 text-sm"><span className="font-medium">{m.to}</span><span className="tabular-nums text-muted-foreground">{m.count}</span></li>)}
            </ul>
          )}
          {d.notARep.length > 0 && <p className="text-xs text-muted-foreground">Staying in the queue: {d.notARep.map((x) => `${x.owner} ${x.count}`).join(", ")}.</p>}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy || p.loading || !d || d.moved === 0} onClick={() => void go()}>{busy ? "Giving out…" : d ? `Give ${d.moved} to owners` : "Give to owners"}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>Close</Button>
      </div>
    </Card>
  );
}

/** Hand out the manager queue: see what would happen first (nothing changes), then one click. Sales OS only; Zoho owners are not touched. */
function HandOutPanel({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const p = useAsync(() => (open ? alloc.handOutPreview() : Promise.resolve(null)), [open]);
  const d = p.data;
  // Closing the panel removes the focused button: put focus back on the one that opened it.
  const openBtn = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => { if (wasOpen.current && !open) openBtn.current?.focus(); wasOpen.current = open; }, [open]);
  const go = async () => {
    setBusy(true);
    try {
      const r = await alloc.handOut();
      toastOk(`Gave out ${r.handedOut} lead${r.handedOut === 1 ? "" : "s"}`, r.stillWaiting > 0 ? `${r.stillWaiting} still waiting${r.capped ? `: the most at one time is ${r.max}, so do it again for the rest` : ""}.` : "The queue is empty.");
      onDone(); p.reload();
    } catch (e) { toastError(e, "Could not give out the queue"); } finally { setBusy(false); }
  };
  if (!open) return <Button ref={openBtn} size="sm" variant="outline" className="mb-2" onClick={() => setOpen(true)}>Give out the queue…</Button>;
  return (
    <Card className="mb-3 flex basis-full flex-col gap-3 p-3" role="region" aria-label="Give out the manager queue">
      <p className="text-sm">This gives the waiting leads to people by the usual rules (their row, fewest leads this month, open limits, daily caps, leave). Earlier misses are ignored. Tier A goes first, newest first. Each lead is due by the end of the working day. It changes who calls the lead in Sales OS only: <strong>Zoho owners are not changed</strong>.</p>
      <ErrorBox error={p.error} onRetry={p.reload} />
      {p.loading && !d ? <Loading label="Checking the queue" rows={2} /> : d && (
        <>
          <p className="text-sm tabular-nums" role="status">
            {d.waiting} waiting · <span className={d.alreadyCalled ? "font-medium" : ""}>{d.alreadyCalled} already called in Zoho (they leave the queue)</span> · <span className="font-medium">{d.handedOut} to give out now</span> · {d.stillWaiting} stay waiting
            {d.capped && <> (the most at one time is {d.max}: do it again for the rest)</>}
          </p>
          {d.byRep.length > 0 && (
            <ul className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3" aria-label="Who gets how many">
              {d.byRep.map((r) => (
                <li key={r.rep} className="flex items-baseline justify-between gap-2 rounded-md border px-2.5 py-1.5 text-sm">
                  <span className="min-w-0 break-words font-medium">{r.name}</span>
                  <span className="shrink-0 tabular-nums text-muted-foreground">{r.total} <span className="text-xs">({(["A", "B", "C"] as const).filter((t) => r[t]).map((t) => `${t} ${r[t]}`).join(", ")})</span></span>
                </li>
              ))}
            </ul>
          )}
          {!d.callsChecked && <p className="text-sm font-medium text-destructive" role="alert">Calls logged in Zoho could not be read just now, so nothing can be given out (a lead someone already called would be handed out again). Check again in a minute.</p>}
          {d.callsChecked && d.handedOut === 0 && d.waiting > 0 && <p className="text-sm text-muted-foreground">Nobody can take a lead right now (limits, daily caps or leave), so nothing would be given out.</p>}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy || p.loading || !d || !d.callsChecked || d.handedOut === 0} onClick={() => void go()}>{busy ? "Giving out…" : d ? `Give out ${d.handedOut} lead${d.handedOut === 1 ? "" : "s"}` : "Give out"}</Button>
        <Button size="sm" variant="outline" disabled={busy || p.loading} onClick={p.reload}><RefreshCw className="mr-1 h-3.5 w-3.5" aria-hidden="true" />Check again</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>Close</Button>
      </div>
    </Card>
  );
}

/** An on/off switch with its label and a short state line. */
function Toggle({ on, label, detail, busy, onFlip }: { on: boolean; label: string; detail: string; busy: boolean; onFlip: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
      <div className="min-w-0">
        <div className="text-sm font-medium">{label}</div>
        <div className="text-xs text-muted-foreground">{detail}</div>
      </div>
      <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={busy} onClick={onFlip}
        className={cn("relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50", on ? "bg-primary" : "bg-muted-foreground/30")}>
        <span className={cn("inline-block h-5 w-5 rounded-full bg-background shadow transition-transform", on ? "translate-x-5" : "translate-x-0.5")} />
      </button>
    </div>
  );
}

/** What came back from Zoho after "Connect Zoho People". */
const PEOPLE_RESULT: Record<string, string> = {
  denied: "Zoho People was not connected: the request was declined.", bad_state: "That link has expired. Click Connect again.", scope: "Zoho gave a different permission than asked. Nothing was saved.",
  no_refresh_token: "Zoho did not give a lasting connection. Click Connect again.", unreadable: "That Zoho account cannot see the team's attendance. Sign in to Zoho as a Zoho People admin, then connect again.",
  wrong_region: "That Zoho account is in another Zoho region.", forbidden: "Only an admin can connect Zoho People.", not_enabled: "Zoho People is not set up on the server yet.", failed: "Zoho People could not be connected. Try again.",
};
/** Check-ins from Zoho People: off, a trial that changes nothing, or on. Company-wide, so department managers do not see it. */
function Attendance() {
  const depts = useDepartmentList();
  const admin = !!depts && !depts.mine;
  const people = useRoute().query.get("people");
  const v = useAsync(() => (admin ? alloc.attendance() : Promise.resolve(null)), [admin]);
  const [busy, setBusy] = useState(false);
  const { refresh } = v;
  useEffect(() => { if (!admin) return; const t = setInterval(refresh, 60_000); return () => clearInterval(t); }, [admin, refresh]);
  if (!admin) return null;
  if (!v.data) return v.error ? <ErrorBox error={v.error} title="Could not load check-ins" onRetry={v.reload} /> : null;
  const d = v.data;
  const fmt = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const nm = (k: string | null) => (k ? d.people.find((p) => p.key === k)?.name ?? k : "nobody");
  const set = async (mode: typeof d.mode) => {
    if (mode === d.mode) return;
    if (mode === "on" && !window.confirm("Use check-ins for allocation?\n\nNew leads then go only to people who are checked in. Leads that come in at night wait until the office opens. LinkedIn, CFO 2 and other leads that belong to one person still go to that person.")) return;
    setBusy(true);
    try { await alloc.setAttendance(mode); toastOk(mode === "off" ? "Attendance off" : mode === "trial" ? "Trial started: nothing changes yet" : "Attendance on"); refresh(); }
    catch (e) { toastError(e, "Could not change attendance"); } finally { setBusy(false); }
  };
  const give = async () => {
    setBusy(true);
    try { const r = await alloc.giveWaitingNow(); toastOk(`${r.given} lead${r.given === 1 ? "" : "s"} given out`); refresh(); }
    catch (e) { toastError(e, "Could not give out the waiting leads"); } finally { setBusy(false); }
  };
  const connect = async () => {
    setBusy(true);
    try { window.location.assign((await alloc.connectPeople()).url); }
    catch (e) { toastError(e, "Could not start connecting Zoho People"); setBusy(false); }
  };
  const disconnect = async () => {
    if (!window.confirm("Disconnect Zoho People?\n\nCheck-ins are switched off and allocation works without them.")) return;
    setBusy(true);
    try { await alloc.disconnectPeople(); toastOk("Zoho People disconnected"); refresh(); }
    catch (e) { toastError(e, "Could not disconnect Zoho People"); } finally { setBusy(false); }
  };
  const differ = d.trial.filter((t) => t.actual !== t.would);
  return (
    <section aria-label="Attendance" className="rounded-xl border bg-card p-4 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Check-ins from Zoho People</h2>
          <p className="text-xs text-muted-foreground">{!d.connected ? (d.canConnect ? "Not connected yet. A Zoho People admin connects it once; Sales OS can then only read attendance." : "Not connected yet: allocation does not look at check-ins.") : d.mode === "off" ? "Off: allocation does not look at check-ins." : d.mode === "trial" ? "Trial: allocation works as before; below is what check-ins would have changed." : `On since ${d.from ? fmt(d.from) : ""}: new leads go only to people who are checked in.`}</p>
        </div>
        {!d.connected && d.canConnect && <Button size="sm" disabled={busy} onClick={() => void connect()}>Connect Zoho People</Button>}
        {d.connected && <div className="flex gap-1.5" role="group" aria-label="Use check-ins">
          {(["off", "trial", "on"] as const).map((m) => <Button key={m} size="sm" variant={d.mode === m ? "default" : "outline"} aria-pressed={d.mode === m} disabled={busy || (!d.connected && m !== "off")} onClick={() => void set(m)}>{m === "off" ? "Off" : m === "trial" ? "Trial" : "On"}</Button>)}
        </div>}
      </div>
      {people && <p role={people === "connected" ? "status" : "alert"} className={cn("mt-2 text-sm", people !== "connected" && "text-destructive")}>{people === "connected" ? "Zoho People is connected. Start the trial when you are ready." : PEOPLE_RESULT[people] ?? PEOPLE_RESULT.failed}</p>}
      {d.connected && d.connection && <p className="mt-2 text-xs text-muted-foreground">Connected by {d.connection.by} on {fmt(d.connection.at)}. {d.canConnect && <button type="button" className="underline underline-offset-2 hover:text-foreground" disabled={busy} onClick={() => void disconnect()}>Disconnect</button>}</p>}
      {d.mode !== "off" && (
        <ul className="mt-3 flex flex-wrap gap-1.5">
          {d.people.map((p) => <li key={p.key} className="rounded-full border px-2.5 py-0.5 text-xs"><span className="font-medium">{p.name}</span> <span className="text-muted-foreground">{p.state === "in" ? "in" : p.state === "out" ? "not in" : "unknown"}</span></li>)}
        </ul>
      )}
      {d.waiting.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm">
          <p>{d.waiting.length} lead{d.waiting.length === 1 ? " is" : "s are"} waiting for someone at work, the oldest since {fmt(d.waiting[0]!.since)}.</p>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void give()}>Give out now</Button>
        </div>
      )}
      {d.mode === "trial" && (
        <div className="mt-3 text-xs">
          <p className="text-muted-foreground">{d.trial.length === 0 ? "No lead has been given out since the trial started." : `Of the last ${d.trial.length} hand-outs, check-ins would have changed ${differ.length}.`}</p>
          <ul className="mt-1 space-y-1">{differ.slice(0, 10).map((t) => <li key={`${t.leadId}${t.at}`} className="break-words">{fmt(t.at)}: {t.leadName || "A lead"} went to {nm(t.actual)}; with check-ins {t.would ? `${nm(t.would)} gets it` : `it waits (${t.why})`}.</li>)}</ul>
        </div>
      )}
    </section>
  );
}

/** Two separate switches: allocation on/off, and call timers running/paused. Neither changes the other. */
function Switches({ cfg, paused, timersFrom, deptTimers, ownerSync, ownerSyncSkips, onDone }: { cfg: Async<AllocConfig>; paused: { at: string; by: string } | null | undefined; timersFrom?: string | null; deptTimers?: Record<string, { from: string; by: string }>; ownerSync?: { from: string; by: string } | null; ownerSyncSkips?: string[]; onDone: () => void }) {
  const [busy, setBusy] = useState<"alloc" | "timers" | null>(null);
  const on = cfg.data?.enabled !== false;
  const flipAlloc = async () => {
    if (!cfg.data) return;
    if (on && !window.confirm("Turn allocation off? New leads will not be given to anyone until it is turned on again.")) return;
    setBusy("alloc");
    try { await alloc.saveConfig({ ...(await alloc.config()), enabled: !on }); toastOk(on ? "Allocation off" : "Allocation on"); cfg.reload(); onDone(); }
    catch (e) { toastError(e, "Could not change allocation"); } finally { setBusy(null); }
  };
  const flipTimers = async () => {
    // Resuming is for new leads only: the leads people already hold keep no timer (they would all be moved at the end of the day).
    if (paused && !window.confirm("Start call timers for new leads only?\n\nLeads people already hold keep no timer: no reminders and they are never moved, until a manager moves them or they are handed out again. Only leads given out from now on get timers." + (deptTimers && Object.keys(deptTimers).length ? "\n\nThe department switches end (every department runs now). Leads a department's timer is already running for keep their timer." : ""))) return;
    setBusy("timers");
    try {
      const r = await alloc.setTimersPaused(!paused, true);
      toastOk(r.paused ? "Call timers paused" : "Call timers running for new leads", r.paused ? undefined : `${r.withoutTimer} lead${r.withoutTimer === 1 ? "" : "s"} already held keep no timer.`);
      onDone();
    } catch (e) { toastError(e, "Could not change the call timers"); } finally { setBusy(null); }
  };
  const fmt = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const when = paused ? fmt(paused.at) : "";
  // Department call timers are switched on each department card on the Departments board (one place only).
  const depts = useDepartmentList();
  const companyWide = !depts?.mine; // a department manager cannot flip the company-wide switch (the server refuses it)
  const onCount = Object.keys(deptTimers ?? {}).length;
  const flipSync = async () => {
    const turnOn = !ownerSync;
    if (turnOn && !window.confirm("Turn on Zoho owner sync?\n\nFrom now on, when Sales OS gives out a lead that has a running call timer, that lead's Owner in Zoho is set to the rep holding it (and updated if it moves). Only the Owner is written; no Zoho workflows run on it.\n\nLeads given out before now are never changed in Zoho.")) return;
    setBusy("timers");
    try { await alloc.setZohoOwnerSync(turnOn); toastOk(turnOn ? "Zoho owner sync on (new leads with a timer)" : "Zoho owner sync off"); onDone(); }
    catch (e) { toastError(e, "Could not change Zoho owner sync"); } finally { setBusy(null); }
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        <Toggle on={on} label="Lead allocation" detail={on ? "On: new leads are given out" : "Off: no new leads are given out"} busy={busy !== null || !cfg.data} onFlip={() => void flipAlloc()} />
        <Toggle on={!paused} label={companyWide ? "Call timers (every department)" : "Call timers (every department, admins only)"} detail={paused ? `Paused since ${when} by ${paused.by}` : timersFrom ? "Running for new leads only: leads held before keep no timer" : "Running: reminders and moves are on"} busy={busy !== null || !companyWide} onFlip={() => void flipTimers()} />
        <Toggle on={!!ownerSync} label={companyWide ? "Zoho owner sync" : "Zoho owner sync (admins only)"}
          detail={ownerSync ? `On since ${fmt(ownerSync.from)} by ${ownerSync.by}: leads given out since then get their Zoho owner set${ownerSyncSkips?.length ? `, except for people in ${ownerSyncSkips.join(", ")}` : ""}` : "Off: Zoho owners are not changed"}
          busy={busy !== null || !companyWide} onFlip={() => void flipSync()} />
      </div>
      {paused && <p className="text-xs text-muted-foreground">Department call timers: {onCount ? `on for ${onCount} department${onCount === 1 ? "" : "s"}` : "all paused"}. Switch them on each department card in Departments.</p>}
    </div>
  );
}

function BoardTab({ b, cfg, off }: { b: Async<Board>; cfg: Async<AllocConfig>; off: boolean }) {
  const now = useNow();
  useEffect(() => { const h = setInterval(() => b.reload(), 30_000); return () => clearInterval(h); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const reps = b.data?.reps ?? [];
  const name = (k?: string | null) => reps.find((r) => r.key === k)?.name ?? k ?? "—";
  const list = (rows: Assignment[], empty: string, section: string) => <BoardList rows={rows} empty={empty} name={name} now={now} reps={reps} onDone={b.reload} section={section} />;
  return (
    <div className="flex flex-col gap-6">
      <Switches cfg={cfg} paused={b.data?.timersPaused} timersFrom={b.data?.timersFrom} deptTimers={b.data?.deptTimers} ownerSync={b.data?.zohoOwnerSync} ownerSyncSkips={b.data?.zohoOwnerSyncSkips} onDone={b.reload} />
      <Attendance />
      <WorkloadSection />
      <StatusChangesSection />
      <ErrorBox error={b.error} onRetry={b.reload} />
      {b.error ? null : b.loading && !b.data ? <Loading variant="cards" /> : (
        <>
          <section aria-labelledby="b-reps">
            <h2 id="b-reps" className="mb-2 text-lg font-semibold">People</h2>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {reps.map((r) => (
                <Card key={r.key} className="flex h-full items-start justify-between gap-3 p-3">
                  <div aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">{r.name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("")}</div>
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold">{r.name}</div>
                    <div className="text-xs text-muted-foreground tabular-nums" title={TIERS.map((t) => `Tier ${t}: ${r.open[t]}${r.limits[t] ? ` of ${r.limits[t]}` : ""}`).join(" · ") + ` · this month ${r.month ?? 0}`}>
                      {TIERS.reduce((n, t) => n + r.open[t], 0)} open{r.today !== undefined ? ` · ${r.today}${r.todayCap !== undefined ? ` of ${r.todayCap}` : ""} today` : ""}
                    </div>
                    {r.todayCap ? <div className="mt-2 h-1.5 w-full max-w-[10rem] overflow-hidden rounded-full bg-muted" title={`${r.today ?? 0} of ${r.todayCap} leads today`}><div className="h-full rounded-full bg-primary/70" style={{ width: `${Math.min(100, ((r.today ?? 0) / r.todayCap) * 100)}%` }} /></div> : null}
                    {r.rows && r.rows.length === 0 && <div className="text-xs text-muted-foreground">In no row: gets no new leads</div>}
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <Badge tone={r.status === "active" ? "ok" : r.status === "meeting" ? "info" : "neutral"}>{STATUS_LABEL[r.status]}</Badge>
                    {r.atLimit.length > 0 && <Badge tone="warn">Open-lead limit reached: Tier {r.atLimit.join(", ")}</Badge>}
                    {r.todayCap !== undefined && (r.today ?? 0) >= r.todayCap && <Badge tone="warn">Done for today</Badge>}
                  </div>
                </Card>
              ))}
            </div>
          </section>
          <section><h2 className="mb-2 text-lg font-semibold">Needs a person to assign <span className="font-normal text-muted-foreground">({b.data?.managerQueue.length ?? 0})</span></h2>{!off && (b.data?.managerQueue.length ?? 0) > 0 && <div className="flex flex-wrap items-start gap-2 [&>*]:min-w-0"><ToOwnersPanel onDone={b.reload} /><HandOutPanel onDone={b.reload} /></div>}{list(b.data?.managerQueue ?? [], off ? OFF_EMPTY : "Nothing waiting. Leads come here when everyone in their row is busy.", "needs a person")}</section>
          <section><h2 className="mb-2 text-lg font-semibold">Call time running out <span className="font-normal text-muted-foreground">({b.data?.atRisk.length ?? 0})</span></h2>{list(b.data?.atRisk ?? [], off ? OFF_EMPTY : "No lead is close to missing its call time.", "at risk")}</section>
          <section><h2 className="mb-2 text-lg font-semibold">All open leads <span className="font-normal text-muted-foreground">({b.data?.open.length ?? 0})</span></h2>{list(b.data?.open ?? [], off ? OFF_EMPTY : "No open leads.", "all open")}</section>
        </>
      )}
    </div>
  );
}

/** Old-lead moves: on/off and start date (saved with the rules), what would move now, and the latest moves. */
function OldLeadsSection({ draft, upd }: { draft: AllocConfig; upd: (f: (d: AllocConfig) => void) => void }) {
  const p = useAsync(() => alloc.oldLeads(), []);
  const o = { enabled: false, since: "2026-11-01", ...(draft.oldLeads ?? {}) };
  const name = (k: string) => draft.reps.find((r) => r.key === k)?.name ?? k;
  const d = p.data;
  const fmt = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const unlinked = (d?.targets ?? []).filter((t) => !t.zohoUserId);
  return (
    <section aria-labelledby="old-h" className="rounded-xl border bg-card p-4 shadow-sm">
      <h2 id="old-h" className="mb-1 text-lg font-semibold">Old leads</h2>
      <ul className="mb-2 list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
        <li>Untouched and never called 24 hours after it was added (or last moved): to the next person in its row. A lead that was called is never moved, even if Zoho still says Untouched.</li>
        <li>Dead lead or Lead lost, 24 hours after it was marked: to {name("hardik")}.</li>
        <li>Follow-up with no contact for 90+ days: to {name("kansingh")} (5 a day); still no contact 7 days later: to {name("hardik")} (5 a day). A follow-up with a task planned for today or later is not moved.</li>
        <li>Only leads added (Untouched) or marked Dead / Lost from the start date on. The owner changes in Sales OS only; Zoho is not changed.</li>
      </ul>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <div className="flex items-center gap-2">
          <Checkbox id="old-on" checked={!!o.enabled} onCheckedChange={(v) => upd((x) => { x.oldLeads = { ...(x.oldLeads ?? {}), enabled: v === true }; })} />
          <Label htmlFor="old-on" className="text-sm font-normal">Move old leads automatically</Label>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor="old-since" className="text-sm font-normal">From</Label>
          <Input id="old-since" type="date" className="h-8 w-40" value={o.since} onChange={(e) => upd((x) => { x.oldLeads = { ...(x.oldLeads ?? {}), since: e.target.value || "2026-11-01" }; })} />
        </div>
      </div>
      <ErrorBox error={p.error} onRetry={p.reload} />
      {d && (
        <div className="mt-2 space-y-1 text-sm">
          {!d.readOnly && <p className="text-destructive" role="alert">Old leads are not moved because this server is allowed to change Zoho (moves must change Sales OS only).</p>}
          {unlinked.length > 0 && <p className="text-warning" role="status">{unlinked.map((t) => t.name).join(" and ")} {unlinked.length === 1 ? "is" : "are"} not linked to a Zoho user, so nothing moves to them. Add their email (the one in Zoho) under People.</p>}
          <p className="text-muted-foreground">
            {d.enabled ? "On." : "Off: nothing moves."} Ready to move: {(["untouched", "dead", "lost"] as const).map((r) => `${OLD_RULE_LABEL[r]} ${d.counts[r].due}`).join(" · ")} · {OLD_RULE_LABEL.followup} {d.counts.followup.due} ({d.followUpPerDay ?? 5} a day).
            {(["untouched", "dead", "lost", "followup"] as const).some((r) => d.counts[r].blocked) ? ` Cannot move (nobody left in the row, or the person has no Zoho user): ${(["untouched", "dead", "lost", "followup"] as const).reduce((n, r) => n + d.counts[r].blocked, 0)}.` : ""}
            {d.counts.dead.checking + d.counts.lost.checking > 0 ? ` Still checking when ${d.counts.dead.checking + d.counts.lost.checking} Dead / Lost leads were marked (Zoho history, a few each run).` : ""}
            {d.movedToday ? ` Moved today: ${d.movedToday}.` : ""}{d.lastRunAt ? ` Last checked ${fmt(d.lastRunAt)}.` : ""}
          </p>
          {d.lastError && <p className="text-destructive">The last automatic check failed: {d.lastError}</p>}
          {d.recent.length > 0 && (
            <details>
              <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Latest moves ({d.recent.length < (d.movedTotal ?? 0) ? `latest ${d.recent.length} of ${d.movedTotal}` : d.recent.length})</summary>
              <ul className="mt-2 divide-y rounded-md border">
                {d.recent.map((m, i) => (
                  <li key={`${m.leadId}-${m.at}-${i}`} className="flex flex-wrap items-baseline justify-between gap-x-3 px-3 py-2">
                    <span className="min-w-0 break-words"><InternalLink to={`/leads/${encodeURIComponent(m.leadId)}`} className="font-medium underline decoration-dotted underline-offset-4 hover:decoration-solid">{m.leadName ?? "Lead"}</InternalLink> → {name(m.toRep)}</span>
                    <span className="text-xs text-muted-foreground">{OLD_RULE_LABEL[m.rule]}{m.round > 1 ? ` (move ${m.round})` : ""} · {fmt(m.at)}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </section>
  );
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const WHOLE = /^\d+$/;
const Err = ({ children }: { children: React.ReactNode }) => <p className="mt-1 text-xs text-destructive" role="alert">{children}</p>;

function RulesTab({ onDirty, onSaved }: { onDirty: (dirty: boolean) => void; onSaved?: () => void }) {
  const c = useAsync(() => alloc.config(), []);
  const [draft, setDraft] = useState<AllocConfig | null>(null);
  // What the person typed, kept as text so a typo or a blank is shown instead of silently turned into something else.
  const [names, setNames] = useState<Record<string, string>>({});
  const [nums, setNums] = useState<Record<string, string>>({});
  const reset = () => { setDraft(c.data ? structuredClone(c.data) : null); setNames({}); setNums({}); };
  useEffect(() => { if (c.data) reset(); }, [c.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const [busy, setBusy] = useState(false);
  const dirty = !!draft && !!c.data && JSON.stringify(draft) !== JSON.stringify(c.data);
  useEffect(() => {
    onDirty(dirty);
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  if (c.loading && !draft) return <Loading variant="cards" />;
  if (!draft) return <ErrorBox error={c.error} onRetry={c.reload} />;
  const upd = (f: (d: AllocConfig) => void) => setDraft((d) => { const n = structuredClone(d!); f(n); return n; });
  const save = async () => {
    setBusy(true);
    try { await alloc.saveConfig(draft); toastOk("Rules saved"); c.reload(); onSaved?.(); } catch (e) { toastError(e, "Could not save"); } finally { setBusy(false); }
  };
  const lookup = (n: string) => draft.reps.find((x) => x.name.toLowerCase() === n.toLowerCase() || x.key === n.toLowerCase().replace(/\s+/g, ""));
  const nameText = (r: AllocConfig["rows"][number]) => names[r.id] ?? r.reps.map((k) => draft.reps.find((x) => x.key === k)?.name ?? k).join(", ");
  const nameError = (r: AllocConfig["rows"][number]): string | null => {
    const parts = nameText(r).split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = parts.filter((p) => !lookup(p));
    if (unknown.length) return `Not in the People list: ${unknown.join(", ")}`;
    // A name listed twice is allowed: it is a double share (the plan lists Sadhana twice in Tier C LinkedIn).
    return null;
  };
  const orderError = (r: AllocConfig["rows"][number]): string | null =>
    WHOLE.test(numText(`${r.id}.first`, r.firstCallMin).trim()) && WHOLE.test(numText(`${r.id}.move`, r.reassignMin).trim()) && r.reassignMin < r.firstCallMin
      ? "Must be at least the \"First call within\" minutes" : null;
  const numText = (key: string, v: number) => nums[key] ?? String(v);
  const numError = (key: string, v: number) => (WHOLE.test(numText(key, v).trim()) ? null : "Enter a whole number, 0 or more");
  const setNum = (key: string, v: string, apply: (d: AllocConfig, n: number) => void) => {
    setNums((x) => ({ ...x, [key]: v }));
    if (WHOLE.test(v.trim())) upd((d) => apply(d, parseInt(v, 10)));
  };
  const emailError = (e?: string) => (e && !EMAIL_RE.test(e) ? "Not a valid email" : null);
  const invalid = draft.rows.some((r) => nameError(r) || numError(`${r.id}.first`, r.firstCallMin) || numError(`${r.id}.move`, r.reassignMin) || orderError(r))
    || draft.reps.some((r) => emailError(r.email) || TIERS.some((t) => numError(`${r.key}.${t}`, r.limits[t])));
  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-2 rounded-xl border bg-card p-4 shadow-sm">
        <Checkbox id="alloc-auto" checked={draft.enabled} onCheckedChange={(v) => upd((d) => { d.enabled = v === true; })} />
        <Label htmlFor="alloc-auto" className="text-sm font-normal">Assign new leads that are ready to call automatically</Label>
      </div>
      <section className="rounded-xl border bg-card p-4 shadow-sm">
        <h2 className="mb-1 text-lg font-semibold">Rows</h2>
        <p className="mb-2 text-xs text-muted-foreground">In each row the next lead goes to the person with the fewest leads from that row this month; if tied, the first name listed. A name listed twice gets a double share. People on leave, in a meeting or done for today are skipped (their leads go to the names shown under the row). Names comma-separated.</p>
        <Table className={mdTable}>
          <TableHeader><TableRow><TableHead className="min-w-[9rem]">Row</TableHead><TableHead>People</TableHead><TableHead>First call within (min)</TableHead><TableHead>Move to next person after (min)</TableHead></TableRow></TableHeader>
          <TableBody>{draft.rows.map((r, i) => {
            const ne = nameError(r), fe = numError(`${r.id}.first`, r.firstCallMin), me = numError(`${r.id}.move`, r.reassignMin), oe = orderError(r);
            return (
              <TableRow key={r.id} className={cn(mdRow, "max-md:grid-cols-2")}>
                <TableCell className="min-w-[9rem] text-sm max-md:col-span-2 max-md:p-0 md:pt-3.5"><span className="font-semibold">{r.label}</span><div className="text-xs text-muted-foreground">Tier {r.tiers.join("/")}{r.roundRobin && !r.fewestThisMonth ? " · everyone takes turns" : ""}{r.fewestThisMonth ? " · fewest leads this month goes first" : ""}{r.overflow?.length ? ` · when someone is done for today: ${r.overflow.map((k) => draft.reps.find((x) => x.key === k)?.name ?? k).join(" or ")}` : ""}</div></TableCell>
                <TableCell data-label="People" className={cn(mdCell, "max-md:col-span-2")}>
                  <textarea rows={1} className="flex min-h-8 w-full resize-none rounded-md border border-input bg-background px-3 py-1.5 text-sm shadow-sm [field-sizing:content] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-[invalid=true]:border-destructive md:min-w-[18rem]"
                    aria-label={`${r.label} people`} aria-invalid={!!ne} placeholder="Names, comma-separated" value={nameText(r)}
                    onChange={(e) => { const v = e.target.value.replace(/\n/g, " "); setNames((x) => ({ ...x, [r.id]: v })); upd((d) => { d.rows[i]!.reps = v.split(",").map((s) => s.trim()).filter(Boolean).map((n) => lookup(n)?.key ?? n.toLowerCase().replace(/\s+/g, "")); }); }} />
                  {ne && <Err>{ne}</Err>}
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <Checkbox id={`keep-owner-${r.id}`} checked={!!r.keepCrmOwner} onCheckedChange={(v) => upd((d) => { if (v === true) d.rows[i]!.keepCrmOwner = true; else delete d.rows[i]!.keepCrmOwner; })} />
                    <Label htmlFor={`keep-owner-${r.id}`} className="text-xs font-normal text-muted-foreground">Keep Zoho owner<span className="sr-only"> for {r.label}</span></Label>
                  </div>
                </TableCell>
                <TableCell data-label="First call (min)" className={cn(mdCell, "self-end")}>
                  <Input className="h-8 w-full md:w-20" inputMode="numeric" aria-label={`${r.label} first call minutes`} aria-invalid={!!fe} value={numText(`${r.id}.first`, r.firstCallMin)} onChange={(e) => setNum(`${r.id}.first`, e.target.value, (d, n) => { d.rows[i]!.firstCallMin = n; })} />
                  {fe && <Err>{fe}</Err>}
                </TableCell>
                <TableCell data-label="Move after (min)" className={cn(mdCell, "self-end")}>
                  <Input className="h-8 w-full md:w-20" inputMode="numeric" disabled={!!r.noReassign} aria-label={`${r.label} reassign minutes`} aria-invalid={!!(me || oe)} value={numText(`${r.id}.move`, r.reassignMin)} onChange={(e) => setNum(`${r.id}.move`, e.target.value, (d, n) => { d.rows[i]!.reassignMin = n; })} />
                  {me ? <Err>{me}</Err> : oe ? <Err>{oe}</Err> : null}
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <Checkbox id={`never-move-${r.id}`} checked={!!r.noReassign} onCheckedChange={(v) => upd((d) => { if (v === true) d.rows[i]!.noReassign = true; else delete d.rows[i]!.noReassign; })} />
                    <Label htmlFor={`never-move-${r.id}`} className="whitespace-nowrap text-xs font-normal text-muted-foreground">Never move<span className="sr-only"> leads of {r.label}</span></Label>
                  </div>
                </TableCell>
              </TableRow>
            );
          })}</TableBody>
        </Table>
        <p className="mt-1 text-xs text-muted-foreground">Minutes count only inside working hours (Mon–Sat, 10 am–7 pm India time), so a lead that comes in at night starts its clock at 10 am. 0 and 0 = by the end of the working day. Never move = the lead stays with the person it was given to, with no call timer or reminders. Keep Zoho owner = a new lead stays with the person who already owns it in Zoho; if that person is on leave or not in any row, it is given out as usual.</p>
        {Object.entries(draft.standIns ?? {}).map(([k, s]) => {
          const nm = (x: string) => draft.reps.find((p) => p.key === x)?.name ?? x;
          return <p key={k} className="mt-1 text-xs text-muted-foreground"><span className="font-medium text-foreground">{nm(k)}'s share of new leads</span> goes to {s.to.map(nm).join(" and ")}{s.to.length > 1 ? " equally" : ""} from {new Date(`${s.from}T00:00:00+05:30`).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" })}.</p>;
        })}
      </section>
      <OldLeadsSection draft={draft} upd={upd} />
      <section className="rounded-xl border bg-card p-4 shadow-sm">
        <h2 className="mb-1 text-lg font-semibold">People</h2>
        <p className="mb-2 text-xs text-muted-foreground">Email links the person to their sign-in (for their Today page). Limits = most open, not-yet-called leads per tier (0 = no limit). Same as Zoho = the person gets exactly the new leads Zoho gives them, even while on leave, and none from the rows above.</p>
        <Table className={mdTable}>
          <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Email</TableHead><TableHead>Status</TableHead><TableHead>Open-lead limits (Tier A / B / C)</TableHead></TableRow></TableHeader>
          <TableBody>{draft.reps.map((r, i) => {
            const ee = emailError(r.email);
            return (
              <TableRow key={r.key} className={cn(mdRow, "max-md:grid-cols-3")}>
                <TableCell className="text-sm font-semibold max-md:col-span-3 max-md:p-0 md:pt-3.5"><span className="inline-flex items-center gap-2"><span aria-hidden="true" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[11px] font-semibold text-primary">{r.name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("")}</span>{r.name}</span>{r.dailyCap ? <div className="text-xs font-normal text-muted-foreground">{Number.isInteger(r.dailyCap) ? `At most ${r.dailyCap} new leads a day` : `${Math.floor(r.dailyCap)}–${Math.ceil(r.dailyCap)} new leads a day (${r.dailyCap} on average)`}</div> : null}{(() => { const inRows = draft.rows.filter((x) => x.reps.includes(r.key)); return inRows.length === 0 ? <div className="text-xs font-normal text-muted-foreground">In no row: gets no new leads</div> : inRows.length === 1 ? <div className="text-xs font-normal text-muted-foreground">Only in row: {inRows[0]!.label}</div> : null; })()}</TableCell>
                <TableCell data-label="Email" className={cn(mdCell, "max-md:col-span-3")}>
                  <Input className="h-8 md:min-w-[17rem] lg:min-w-[20rem]" type="email" placeholder="name@company.com" aria-label={`${r.name} email`} aria-invalid={!!ee} value={r.email ?? ""} onChange={(e) => upd((d) => { d.reps[i]!.email = e.target.value.trim() || undefined; })} />
                  {ee && <Err>{ee}</Err>}
                </TableCell>
                <TableCell data-label="Status" className={cn(mdCell, "max-md:col-span-3")}><Select value={r.status} onValueChange={(v) => upd((d) => { d.reps[i]!.status = v as RepStatus; })}>
                  <SelectTrigger className="h-8 w-full md:w-32" aria-label={`${r.name} status`}><SelectValue /></SelectTrigger>
                  <SelectContent>{(Object.keys(STATUS_LABEL) as RepStatus[]).map((s) => <SelectItem key={s} value={s}>{STATUS_LABEL[s]}</SelectItem>)}</SelectContent>
                </Select>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <Checkbox id={`crm-only-${r.key}`} checked={!!r.crmLeadsOnly} onCheckedChange={(v) => upd((d) => { if (v === true) d.reps[i]!.crmLeadsOnly = true; else delete d.reps[i]!.crmLeadsOnly; })} />
                    <Label htmlFor={`crm-only-${r.key}`} className="text-xs font-normal text-muted-foreground">Same as Zoho<span className="sr-only"> for {r.name}</span></Label>
                  </div></TableCell>
                <TableCell data-label="Open-lead limits (Tier A / B / C)" className={cn(mdCell, "max-md:col-span-3")}>
                  <div className="flex gap-1.5">
                    {TIERS.map((t) => (
                      <Input key={t} className="h-8 w-16" inputMode="numeric" aria-label={`${r.name} limit tier ${t}`} aria-invalid={!!numError(`${r.key}.${t}`, r.limits[t])} value={numText(`${r.key}.${t}`, r.limits[t])} onChange={(e) => setNum(`${r.key}.${t}`, e.target.value, (d, n) => { d.reps[i]!.limits[t] = n; })} />
                    ))}
                  </div>
                  {TIERS.some((t) => numError(`${r.key}.${t}`, r.limits[t])) && <Err>Enter whole numbers, 0 or more</Err>}
                </TableCell>
              </TableRow>
            );
          })}</TableBody>
        </Table>
        <AddRep onAdd={(name) => {
          const key = name.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
          if (!key) { toast({ title: "Use a name with at least one English letter or number", description: name }); return false; }
          if (draft.reps.some((x) => x.key === key || x.name.toLowerCase() === name.toLowerCase())) { toast({ title: "Already in the list", description: name }); return false; }
          upd((d) => { d.reps.push({ key, name, status: "active", limits: { A: 15, B: 25, C: 40 } }); });
          return true;
        }} />
      </section>
      <div className={cn("flex flex-wrap items-center gap-2", dirty && "sticky bottom-0 z-10 -mx-1 rounded-xl border bg-background/95 p-3 shadow-lg backdrop-blur max-md:bottom-20")}>
        <Button disabled={busy || !dirty || invalid} onClick={() => void save()}>Save rules</Button>
        <Button variant="outline" disabled={busy || !dirty} onClick={reset}>Undo changes</Button>
        {dirty && <span className={cn("text-sm", invalid ? "text-destructive" : "text-warning")} role="status">{invalid ? "Fix the highlighted fields to save" : "Unsaved changes"}</span>}
      </div>
    </div>
  );
}

function AddRep({ onAdd }: { onAdd: (name: string) => boolean }) {
  const [n, setN] = useState("");
  return (
    <form className="mt-2 flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (n.trim() && onAdd(n.trim())) setN(""); }}>
      <div><Label htmlFor="add-rep" className="text-xs text-muted-foreground">Add a person</Label><Input id="add-rep" className="h-8 w-48" value={n} onChange={(e) => setN(e.target.value)} /></div>
      <Button size="sm" variant="outline" type="submit" disabled={!n.trim()}>Add</Button>
    </form>
  );
}

const capital = (k: string) => (k ? k[0]!.toUpperCase() + k.slice(1) : k);
const fmtWeek = (w: string) => { const d = new Date(`${w}T12:00:00`); return Number.isNaN(d.getTime()) ? w : d.toLocaleDateString(undefined, { day: "numeric", month: "short" }); };

export function ReportsTab({ off, onRules }: { off: boolean; onRules: () => void }) {
  const [days, setDays] = useState(30);
  const dept = useDepartment();
  const r = useAsync(() => alloc.report(days), [days, dept]);
  const cfg = useAsync(() => alloc.config(), []);
  const name = (k: string) => cfg.data?.reps.find((x) => x.key === k)?.name ?? capital(k);
  const d = r.data;
  const sp = useSort(d?.byRepTier, { rep: (x) => name(x.rep), tier: (x) => x.tier, leads: (x) => x.leads, called: (x) => x.called, avg: (x) => x.avgMinToFirstCall, sla: (x) => x.pctWithinSla, misses: (x) => x.misses, overrides: (x) => x.overrides }, { key: "rep", dir: "asc" });
  const oc = useSort(d?.outcomes, { rep: (o) => name(o.rep), tier: (o) => o.tier, connected: (o) => o.connected ?? 0, no_answer: (o) => o.no_answer ?? 0, callback: (o) => o.callback ?? 0, not_fit: (o) => o.not_fit ?? 0, wrong_number: (o) => o.wrong_number ?? 0 });
  const H = (st: typeof sp, k: string, label: string, right = false) => <SortHead k={k} label={label} sort={st.sort} onSort={st.toggle} className={right ? "text-right" : undefined} align={right ? "right" : undefined} />;
  const R = "text-right tabular-nums";
  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-2">
        <Label htmlFor="r-days" className="text-sm">Last</Label>
        <Select value={String(days)} onValueChange={(v) => setDays(Number(v))}>
          <SelectTrigger id="r-days" className="h-8 w-28"><SelectValue /></SelectTrigger>
          <SelectContent>{[7, 30, 90].map((n) => <SelectItem key={n} value={String(n)}>{n} days</SelectItem>)}</SelectContent>
        </Select>
      </div>
      {off && <AllocationOff onRules={onRules} />}
      <ErrorBox error={r.error} onRetry={r.reload} />
      {r.error ? null : r.loading && !d ? <Loading variant="cards" /> : !d || d.byRepTier.length === 0 ? <Empty>{off ? "No assigned leads, because allocation is off." : "No assigned leads in this period yet."}</Empty> : (
        <>
          <section>
            <h2 className="mb-2 text-lg font-semibold">Speed to lead</h2>
            <Table className={mdTable}>
              <TableHeader><TableRow>{H(sp, "rep", "Person")}{H(sp, "tier", "Tier")}{H(sp, "leads", "Leads", true)}{H(sp, "called", "Called", true)}{H(sp, "avg", "Avg minutes to first call", true)}{H(sp, "sla", "On time", true)}{H(sp, "misses", "Missed call time", true)}{H(sp, "overrides", "Moved by manager", true)}</TableRow></TableHeader>
              <TableBody>{sp.sorted.map((x) => (
                <TableRow key={`${x.rep}${x.tier}`} className={cn(mdRow, "max-md:grid-cols-3")}>
                  <TableCell className="max-md:col-span-3 max-md:p-0 max-md:font-medium">{name(x.rep)}</TableCell>
                  <TableCell data-label="Tier" className={mdCell}>Tier {x.tier}</TableCell>
                  <TableCell data-label="Leads" className={cn(R, mdCell, "max-md:text-left")}>{x.leads}</TableCell>
                  <TableCell data-label="Called" className={cn(R, mdCell, "max-md:text-left")}>{x.called}</TableCell>
                  <TableCell data-label="Avg minutes to first call" className={cn(R, mdCell, "max-md:text-left")}>{x.avgMinToFirstCall ?? "—"}</TableCell>
                  <TableCell data-label="On time" className={cn(R, mdCell, "max-md:text-left", (x.pctWithinSla ?? 100) < 80 && "text-destructive")}>{x.pctWithinSla === null ? "—" : `${x.pctWithinSla}%`}</TableCell>
                  <TableCell data-label="Missed call time" className={cn(R, mdCell, "max-md:text-left")}>{x.misses}</TableCell>
                  <TableCell data-label="Moved by manager" className={cn(R, mdCell, "max-md:text-left")}>{x.overrides}</TableCell>
                </TableRow>
              ))}</TableBody>
            </Table>
          </section>
          <section>
            <h2 className="mb-2 text-lg font-semibold">Missed and moved, by week</h2>
            {d.missesByWeek.length === 0 ? <Empty>No missed call times.</Empty> : (
              <ul className="flex flex-col gap-1 text-sm">{d.missesByWeek.map((w) => (
                <li key={w.week}><span className="tabular-nums text-muted-foreground">Week of {fmtWeek(w.week)}:</span> {Object.entries(w.byRep).map(([k, n]) => `${name(k)}: ${n} missed`).join(", ")}</li>
              ))}</ul>
            )}
          </section>
          <section>
            <h2 className="mb-2 text-lg font-semibold">Call outcomes by tier</h2>
            <Table className={mdTable}>
              <TableHeader><TableRow><SortHead k="rep" label="Person" sort={oc.sort} onSort={oc.toggle} /><SortHead k="tier" label="Tier" sort={oc.sort} onSort={oc.toggle} />{([["connected", "Connected"], ["no_answer", "No answer"], ["callback", "Call back"], ["not_fit", "Not a fit"], ["wrong_number", "Wrong number"]] as const).map(([k, l]) => <SortHead key={k} k={k} label={l} sort={oc.sort} onSort={oc.toggle} className="text-right" align="right" />)}</TableRow></TableHeader>
              <TableBody>{oc.sorted.map((o) => (
                <TableRow key={`${o.rep}${o.tier}`} className={cn(mdRow, "max-md:grid-cols-3")}>
                  <TableCell className="max-md:col-span-3 max-md:p-0 max-md:font-medium">{name(o.rep)}</TableCell>
                  <TableCell data-label="Tier" className={mdCell}>Tier {o.tier}</TableCell>
                  {([["connected", "Connected"], ["no_answer", "No answer"], ["callback", "Call back"], ["not_fit", "Not a fit"], ["wrong_number", "Wrong number"]] as const).map(([k, l]) => <TableCell key={k} data-label={l} className={cn(R, mdCell, "max-md:text-left")}>{o[k] ?? 0}</TableCell>)}</TableRow>
              ))}</TableBody>
            </Table>
            <p className="mt-1 text-xs text-muted-foreground">If Tier A connects or converts no better than Tier B, the tier rules need a review.</p>
          </section>
        </>
      )}
    </div>
  );
}

export function AllocationPage() {
  const route = useRoute();
  const [tab, setTab] = useState(route.query.get("tab") === "rules" ? "rules" : "board");
  const [dirty, setDirty] = useState(false);
  const dept = useDepartment();
  const b = useAsync(() => alloc.board(), [dept]);
  const cfg = useAsync(() => alloc.config(), []);
  const off = cfg.data?.enabled === false;
  return (
    <section aria-labelledby="alloc-h">
      <PageHeader id="alloc-h" title="Allocation"><DepartmentPicker /></PageHeader>
      <Tabs value={tab} onValueChange={setTab}>
        <div className="mb-4 flex items-center justify-between gap-2">
          <TabsList>
            <TabsTrigger value="board">Live board</TabsTrigger>
            <TabsTrigger value="rules">Rules{dirty && <span className="h-1.5 w-1.5 rounded-full bg-warning" aria-label="Unsaved changes" />}</TabsTrigger>
          </TabsList>
          {tab === "board" && <Button size="sm" variant="outline" onClick={b.reload} disabled={b.loading}><RefreshCw className={b.loading ? "animate-spin" : undefined} /> Refresh</Button>}
        </div>
        <TabsContent value="board" className="mt-0"><BoardTab b={b} cfg={cfg} off={off} /></TabsContent>
        {/* Kept mounted so edits survive a switch to another tab. */}
        <TabsContent value="rules" forceMount className="mt-0 data-[state=inactive]:hidden"><RulesTab onDirty={setDirty} onSaved={cfg.reload} /></TabsContent>
      </Tabs>
    </section>
  );
}
