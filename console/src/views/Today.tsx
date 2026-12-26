"use client";
/** Today: the one home. Outcome to pick, New leads (newest first), Overdue, Due today, Waiting. One Call button. Snooze to tomorrow is kept in Sales OS only (never Zoho). */
import { useEffect, useMemo, useState } from "react";
import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import { BellOff, MessageCircle, Phone, PlayCircle, RefreshCw, Undo2 } from "lucide-react";
import { api } from "../api";
import { alloc, OLD_RULE_LABEL, STATUS_LABEL, timeLeft, type Assignment, type RepStatus } from "../allocation";
import { bestContact, LocalTimeChip, telNumber, whatsappNumber } from "../contact";
import { InternalLink } from "../leadLinks";
import { href } from "../router";
import type { LeadRow } from "../types";
import { Badge, Empty, ErrorBox, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { CallButton, OutcomePicker, useNewLeadAlerts, useNow } from "./Calls";
import { startCalling } from "./TodayDialer";
import { leadName, plainTierReason } from "./Leads";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

type Bucket = "overdue" | "today" | "waiting";
interface Item { lead: LeadRow; bucket: Bucket; why: string; sortKey: number; cb?: boolean }
const TIER_TONE = { A: "danger", B: "warn", C: "neutral" } as const;

const DAY = 86_400_000;
const IST = 330 * 60_000;
const istDay = (t: number) => Math.floor((t + IST) / DAY);
const PAGES = 6;

/** Every page of a lead list (own leads only for reps), stopping at PAGES. */
async function all(q: Parameters<typeof api.listLeads>[0]): Promise<LeadRow[]> {
  const out: LeadRow[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < PAGES; i++) {
    const r = await api.listLeads({ ...q, ...(cursor ? { cursor } : {}) });
    out.push(...r.items);
    if (!r.nextCursor) break;
    cursor = r.nextCursor;
  }
  return out;
}

const dayWord = (d: number | null) => (d === null ? "a while" : d === 0 ? "today" : `${d} day${d === 1 ? "" : "s"}`);

const istTime = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
const istWhen = (iso: string) => `${new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" })}, ${istTime(iso)}`;
/** Which group a lead belongs to, and the plain reason shown on the row. Null = nothing to do today. */
export function classify(l: LeadRow, now = Date.now()): Item | null {
  if (l.converted || l.closedInZoho || l.assignment?.closed || l.offService) return null;
  const a = l.action;
  const cb = l.assignment?.outcome === "callback" ? l.assignment.callbackAt ?? null : null;
  const cbT = cb ? Date.parse(cb) : NaN;
  if (cb && !Number.isNaN(cbT)) {
    if (istDay(cbT) < istDay(now)) return { lead: l, bucket: "overdue", why: "Callback was due earlier", sortKey: cbT, cb: true };
    if (istDay(cbT) === istDay(now)) return { lead: l, bucket: "today", why: "Callback due today", sortKey: cbT, cb: true };
    // Booked for a later day: the rep already scheduled the call, so it waits (never Overdue), unless a call booked in Zoho comes first.
    if (!(a?.kind === "booked_call" && !a.cold)) return { lead: l, bucket: "waiting", why: "Callback booked", sortKey: cbT, cb: true };
  }
  // Nothing on the lead for 90 days: it is in the Cold backlog (Leads > Held), not in today's work.
  if (a?.cold) return null;
  if (a) {
    const since = a.sinceAt ? Date.parse(a.sinceAt) : now;
    const taskDue = a.kind === "followup" && !!l.followUpAt && l.followUpAt !== "0000-00-00";
    const why = a.kind === "booked_call" && a.booked ? (a.booked.state === "missed" ? `Booked call missed: ${istWhen(a.booked.at)}` : istDay(Date.parse(a.booked.at)) === istDay(now) ? `Call booked for ${istTime(a.booked.at)} today` : `Call booked for ${istWhen(a.booked.at)}`)
      : a.kind === "untouched" ? (a.days ? `Untouched for ${dayWord(a.days)}` : "New today, not called yet")
      : a.kind === "update_status" ? `Called ${a.days ? `${dayWord(a.days)} ago` : "today"}: update its status in Zoho`
      : a.kind === "cnr" ? `Not reachable, no call for ${dayWord(a.days)}`
      : taskDue ? (a.days ? `Follow-up task was due ${dayWord(a.days)} ago` : "Follow-up task due today") : `Follow-up, no contact for ${dayWord(a.days)}`;
    return { lead: l, bucket: a.urgent ? "overdue" : "today", why, sortKey: since, ...(a.kind === "booked_call" && a.booked?.state === "due" ? { cb: true } : {}) };
  }
  // A call booked in Zoho for a coming day: the lead waits for it.
  if (l.bookedCall?.state === "later") return { lead: l, bucket: "waiting", why: `Call booked for ${istWhen(l.bookedCall.at)}`, sortKey: Date.parse(l.bookedCall.at), cb: true };
  if (l.followUp?.due) return { lead: l, bucket: "today", why: "Follow-up due: called once, not since", sortKey: l.followUp.lastCallAt ? Date.parse(l.followUp.lastCallAt) : now };
  if (cb) return { lead: l, bucket: "waiting", why: "Callback booked", sortKey: Number.isNaN(cbT) ? now : cbT, cb: true };
  const raw = l.rawStatus ?? l.legacyStatus ?? "";
  if (raw === "Follow-up" || raw === "Not Reachable") {
    const last = l.lastActivityAt ? Date.parse(l.lastActivityAt) : NaN;
    return { lead: l, bucket: "waiting", why: raw === "Follow-up" ? "Follow-up, not due yet" : "Not reachable, call again later", sortKey: Number.isNaN(last) ? now : last };
  }
  return null;
}

function Row({ it, onSnooze, onBack, snoozed }: { it: Item; onSnooze?: () => void; onBack?: () => void; snoozed?: boolean }) {
  const l = it.lead;
  const { phone } = bestContact(l);
  const tel = telNumber(phone ?? "");
  const wa = whatsappNumber(phone ?? "");
  const btn = "h-11 flex-1 sm:h-9 sm:flex-none";
  return (
    <Card className={cn("flex flex-col gap-3 border-l-4 p-3 sm:flex-row sm:items-center sm:justify-between", it.bucket === "overdue" ? "border-l-destructive" : it.bucket === "today" ? "border-l-amber-500" : "border-l-transparent")}>
      <div className="min-w-0">
        <InternalLink to={href(`/leads/${encodeURIComponent(l.id)}`)} className="break-words rounded-sm font-semibold hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{leadName(l)}</InternalLink>
        <div className="break-words text-sm text-muted-foreground">{[l.title, l.company].filter(Boolean).join(" · ") || "No company"}</div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <Badge tone={it.bucket === "overdue" ? "danger" : it.bucket === "today" ? "warn" : "neutral"} className="whitespace-normal text-left">{it.why}</Badge>
          <LocalTimeChip className="inline-flex max-w-full" phone={phone} country={l.country} />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:justify-end">
        {tel
          ? <CallButton leadId={l.id} className={btn} />
          : <Button size="sm" className={btn} disabled title="No phone number yet"><Phone />Call</Button>}
        {wa
          ? <Button size="sm" variant="outline" className={btn} asChild><a href={`https://wa.me/${wa}`} target="_blank" rel="noopener noreferrer"><MessageCircle />WhatsApp</a></Button>
          : <Button size="sm" variant="outline" className={btn} disabled title="No phone number yet"><MessageCircle />WhatsApp</Button>}
        {snoozed
          ? <Button size="sm" variant="ghost" className={btn} onClick={onBack}><Undo2 />Bring back</Button>
          : onSnooze && <Button size="sm" variant="ghost" className={btn} onClick={onSnooze} title="Hide until tomorrow"><BellOff />Snooze</Button>}
      </div>
    </Card>
  );
}

/** Which new leads to show, by when the lead came in (India time): this month by default. */
type FreshRange = "month" | "3m" | "all";
const FRESH_RANGES: Array<{ k: FreshRange; label: string }> = [{ k: "month", label: "This month" }, { k: "3m", label: "Last 3 months" }, { k: "all", label: "All" }];
const IST_MS = 5.5 * 3_600_000;
/** Start (ms) of the India month `back` months before the one `now` is in. */
function istMonthStart(now: number, back: number): number {
  const d = new Date(now + IST_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1) - IST_MS;
}
export function inFreshRange(a: Pick<Assignment, "createdAt" | "assignedAt">, range: FreshRange, now: number): boolean {
  if (range === "all") return true;
  return Date.parse(a.createdAt ?? a.assignedAt) >= istMonthStart(now, range === "month" ? 0 : 2);
}

/** A lead just given to this rep: tier, time left to first call, one Call button. */
function NewRow({ a, now, onCalled }: { a: Assignment; now: number; onCalled: () => void }) {
  const first = timeLeft(a.slaDueAt, now, a.noTimer);
  return (
    <Card className={cn("flex flex-col gap-3 border-l-4 p-3 sm:flex-row sm:items-center sm:justify-between", first.late ? "border-l-destructive" : "border-l-primary")}>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={TIER_TONE[a.tier]}>Tier {a.tier}</Badge>
          <InternalLink to={href(`/leads/${encodeURIComponent(a.leadId)}`)} className="break-words rounded-sm font-semibold hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{a.leadName ?? a.leadId}</InternalLink>
        </div>
        <div className="break-words text-sm text-muted-foreground">{[a.company, plainTierReason(a.tierReason)].filter(Boolean).join(" · ") || "No company"}</div>
      </div>
      <div className="flex items-center gap-3 sm:justify-end">
        <span className={cn("text-sm tabular-nums", first.late ? "font-semibold text-destructive" : "text-muted-foreground")} title="Time left to make the first call">{first.text}</span>
        <CallButton leadId={a.leadId} onCalled={onCalled} className="h-11 flex-1 sm:h-9 sm:flex-none" />
      </div>
    </Card>
  );
}

function Group({ title, hint, tone, items, onSnooze, limit }: { title: string; hint: string; tone: "danger" | "warn" | "neutral"; items: Item[]; onSnooze: (id: string) => void; limit?: number }) {
  const [more, setMore] = useState(false);
  if (!items.length) return null;
  const shown = limit && !more ? items.slice(0, limit) : items;
  return (
    <section aria-label={title} className="mb-6">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-2">
        <h2 className="text-lg font-semibold">{title}</h2>
        <Badge tone={tone}>{items.length}</Badge>
        <span className="text-sm text-muted-foreground">{hint}</span>
      </div>
      <ul className="flex flex-col gap-2">{shown.map((it) => <li key={it.lead.id}><Row it={it} onSnooze={() => onSnooze(it.lead.id)} /></li>)}</ul>
      {limit && items.length > limit && <Button size="sm" variant="outline" className="mt-2" onClick={() => setMore((m) => !m)}>{more ? "Show fewer" : `Show all ${items.length}`}</Button>}
    </section>
  );
}

/** Old leads moved to me in the last 14 days (Dead / Lost / Untouched / Follow-up rules). Dead and Lost leads show nowhere else. */
function MovedToMe() {
  const m = useAsync(() => alloc.oldLeadsMine().catch(() => []), []);
  const list = m.data ?? [];
  if (!list.length) return null;
  return (
    <section aria-label="Old leads moved to you" className="mb-6">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-2"><h2 className="text-lg font-semibold">Old leads moved to you</h2><Badge tone="info">{list.length}</Badge><span className="text-sm text-muted-foreground">Last 14 days</span></div>
      <ul className="divide-y rounded-lg border">
        {list.slice(0, 30).map((x, i) => (
          <li key={`${x.leadId}-${i}`} className="flex flex-col gap-0.5 px-3 py-2 text-sm sm:flex-row sm:items-baseline sm:justify-between sm:gap-x-3">
            <InternalLink to={href(`/leads/${encodeURIComponent(x.leadId)}`)} className="font-medium hover:underline">{x.leadName ?? "Lead"}</InternalLink>
            <span className="text-xs text-muted-foreground">{OLD_RULE_LABEL[x.rule]} · {new Date(x.at).toLocaleDateString(undefined, { dateStyle: "medium" })}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Semi-qualified leads to connect with today: the ones contacted longest ago first (15), with a link to all of them. */
function SemiQualified() {
  const s = useAsync(() => all({ status: "Semi-Qualified Lead", open: "1" }).catch(() => [] as LeadRow[]), []);
  // One with a call booked waits for that day, or is already in the lists above when it is due or missed.
  const list = (s.data ?? []).filter((l) => l.bookedCall?.state !== "later" && !(l.action?.kind === "booked_call" && !l.action.cold)).sort((a, b) => (a.lastActivityAt ?? "").localeCompare(b.lastActivityAt ?? "")).slice(0, 15);
  if (!list.length) return null;
  return (
    <section aria-label="Semi-qualified leads" className="mb-6">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-2">
        <h2 className="text-lg font-semibold">Semi-qualified: connect today</h2>
        <span className="text-sm text-muted-foreground">Not contacted for the longest first</span>
        <InternalLink to={href("/leads", { gate: "all", range: "all", status: "Semi-Qualified Lead" })} className="text-sm underline decoration-dotted underline-offset-4 hover:decoration-solid">See all</InternalLink>
      </div>
      <ul className="divide-y rounded-lg border">
        {list.map((l) => (
          <li key={l.id} className="flex flex-col gap-0.5 px-3 py-2 text-sm sm:flex-row sm:items-baseline sm:justify-between sm:gap-x-3">
            <InternalLink to={href(`/leads/${encodeURIComponent(l.id)}`)} className="min-w-0 break-words font-medium hover:underline">{leadName(l)}{l.company ? <span className="font-normal text-muted-foreground"> · {l.company}</span> : null}</InternalLink>
            <span className="text-xs text-muted-foreground">{l.lastActivityAt ? `Last contact ${new Date(l.lastActivityAt).toLocaleDateString(undefined, { dateStyle: "medium" })}` : "No contact recorded"}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function TodayPage() {
  // A rep whose sign-in email matches no active Zoho user has no leads under their key: say so instead of "Nice work".
  const [unlinked, setUnlinked] = useState<string | null>(null);
  useEffect(() => { api.me().then((m) => { if (m.role === "salesperson" && m.zohoUserId == null) setUnlinked(m.email); }, () => undefined); }, []);
  const q = useAsync(async () => {
    const [act, due, fu, cnr, snz, mine] = await Promise.all([
      all({ gate: "action", sort: "timer" }),
      all({ followup: "due" }),
      all({ status: "Follow-up", open: "1" }),
      all({ status: "Not Reachable", open: "1" }),
      api.todaySnoozes().catch(() => ({ snoozed: {} as Record<string, string> })),
      alloc.mine().catch(() => null),
    ]);
    const byId = new Map<string, LeadRow>();
    for (const l of [...fu, ...cnr, ...due, ...act]) byId.set(l.id, l);
    // The rep's booked callbacks, whatever the lead's status: add the ones the lists missed, and make sure every one carries its callback time.
    const cbs = (mine?.callbacks ?? []).filter((a) => a.callbackAt && !a.closed);
    const missing = cbs.filter((a) => !byId.has(a.leadId)).slice(0, 30);
    const fetched = await Promise.all(missing.map((a) => api.getLead(a.leadId).then((d) => d.lead).catch(() => null)));
    for (const l of fetched) if (l) byId.set(l.id, l);
    for (const a of cbs) {
      const l = byId.get(a.leadId);
      if (l) byId.set(l.id, { ...l, assignment: { rep: l.assignment?.rep ?? a.rep, called: l.assignment?.called ?? true, closed: false, outcome: "callback", callbackAt: a.callbackAt } });
    }
    return { leads: [...byId.values()], snoozed: snz.snoozed, mine };
  }, []);
  const [snoozed, setSnoozed] = useState<Record<string, string>>({});
  useEffect(() => { if (q.data) setSnoozed(q.data.snoozed); }, [q.data]);

  const now = useNow(30_000);
  useEffect(() => { const h = setInterval(() => q.refresh(), 30_000); return () => clearInterval(h); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const mine = q.data?.mine ?? null;
  useNewLeadAlerts(mine?.open);
  const askAlerts = () => { if (typeof Notification !== "undefined" && Notification.permission === "default") void Notification.requestPermission(); };
  const [savingStatus, setSavingStatus] = useState(false);
  const setStatus = async (s: RepStatus) => {
    if (!mine?.rep || s === mine.status) return;
    setSavingStatus(true);
    try { await alloc.setStatus(mine.rep, s); toastOk(`Status: ${STATUS_LABEL[s]}`); q.reload(); } catch (e) { toastError(e, "Could not change status"); }
    finally { setSavingStatus(false); }
  };

  // New leads: assigned to me, not called yet. Newest on top. They are taken out of the other groups.
  const fresh = useMemo(() => [...(mine?.open ?? [])].sort((x, y) => Date.parse(y.createdAt ?? y.assignedAt) - Date.parse(x.createdAt ?? x.assignedAt)), [mine]);
  const freshIds = useMemo(() => new Set(fresh.map((a) => a.leadId)), [fresh]);
  // Older leads (e.g. a backlog handed out) stay out of sight until the rep picks a wider range.
  const [range, setRange] = useState<FreshRange>("month");
  const shown = useMemo(() => fresh.filter((a) => inFreshRange(a, range, Date.now())), [fresh, range]);
  const olderHidden = fresh.length - shown.length;
  const pending = mine?.outcomePending ?? [];
  const items = useMemo(() => (q.data?.leads ?? []).filter((l) => !freshIds.has(l.id)).map((l) => classify(l)).filter((x): x is Item => !!x), [q.data, freshIds]);
  const live = (it: Item) => !snoozed[it.lead.id];
  // Booked callbacks go by their time (earliest first); everything else newest first.
  const order = (x: Item, y: Item) => (x.cb && y.cb ? x.sortKey - y.sortKey : x.cb ? -1 : y.cb ? 1 : y.sortKey - x.sortKey);
  const group = (b: Bucket) => items.filter((i) => i.bucket === b && live(i)).sort(order);
  const overdue = group("overdue"), today = group("today"), waiting = group("waiting");
  const [moreFresh, setMoreFresh] = useState(false);
  const queue = [...new Set([...pending.map((a) => a.leadId), ...shown.map((a) => a.leadId), ...overdue.map((i) => i.lead.id), ...today.map((i) => i.lead.id)])];
  const hidden = items.filter((i) => !live(i));

  const snooze = async (id: string) => {
    const was = snoozed;
    setSnoozed({ ...snoozed, [id]: new Date(Date.now() + DAY).toISOString() });
    try { const r = await api.snoozeLead(id); setSnoozed((s) => ({ ...s, [id]: r.until })); toastOk("Hidden until tomorrow"); }
    catch (e) { setSnoozed(was); toastError(e, "Could not snooze"); }
  };
  const unsnooze = async (id: string) => {
    const was = snoozed;
    const { [id]: _drop, ...rest } = snoozed;
    setSnoozed(rest);
    try { await api.unsnoozeLead(id); } catch (e) { setSnoozed(was); toastError(e, "Could not bring it back"); }
  };

  const total = shown.length + overdue.length + today.length;
  return (
    <section aria-labelledby="today-h" onClick={askAlerts}>
      <PageHeader id="today-h" title="Today">
        {mine?.rep && (
          <RadioGroupPrimitive.Root aria-label="My status" value={mine.status ?? ""} disabled={savingStatus} onValueChange={(v) => void setStatus(v as RepStatus)} className="flex gap-1 rounded-full bg-secondary p-1">
            {(Object.keys(STATUS_LABEL) as RepStatus[]).map((st) => (
              <RadioGroupPrimitive.Item key={st} value={st}
                className={cn("rounded-full px-3 py-1 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60", mine.status === st ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                {STATUS_LABEL[st]}
              </RadioGroupPrimitive.Item>
            ))}
          </RadioGroupPrimitive.Root>
        )}
        {total > 0 && <Badge tone={overdue.length ? "danger" : "warn"}>{total} to do</Badge>}
        {queue.length > 0 && <Button size="sm" onClick={() => startCalling(queue)}><PlayCircle /> Start calling</Button>}
        <Button size="sm" variant="outline" onClick={q.reload} disabled={q.loading}>
          <RefreshCw className={q.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>
      {unlinked && (
        <p role="alert" className="mb-4 rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
          Your account ({unlinked}) is not linked to a Zoho user, so you will not see any leads here. Ask an admin to check your Zoho email.
        </p>
      )}
      <ErrorBox error={q.error} onRetry={q.reload} />
      {q.error ? null : q.loading && !q.data ? <Loading rows={6} /> : (
        <>
          {total === 0 && pending.length === 0 && waiting.length === 0 && hidden.length === 0 && !unlinked && <Empty>Nothing to do today. Nice work.</Empty>}
          {total === 0 && (waiting.length > 0 || hidden.length > 0) && <Empty className="mb-6">Nothing overdue or due today.</Empty>}
          {pending.length > 0 && (
            <section aria-label="Pick an outcome" className="mb-6">
              <h2 className="mb-2 text-lg font-semibold">How did the call go? <span className="font-normal text-muted-foreground">Pick one before your next call.</span></h2>
              <ul className="flex flex-col gap-2">
                {pending.map((a) => (
                  <li key={a.leadId}><Card className="flex flex-col gap-3 border-l-4 border-l-primary p-3">
                    <InternalLink to={href(`/leads/${encodeURIComponent(a.leadId)}`)} className="font-semibold hover:underline">{a.leadName ?? a.leadId}</InternalLink>
                    <OutcomePicker leadId={a.leadId} onDone={q.reload} />
                  </Card></li>
                ))}
              </ul>
            </section>
          )}
          {fresh.length > 0 && (
            <section aria-label="New leads" className="mb-6">
              <div className="mb-2 flex flex-wrap items-baseline gap-x-2">
                <h2 className="text-lg font-semibold">New leads</h2>
                <Badge tone="info">{shown.length}</Badge>
                <span className="text-sm text-muted-foreground">{mine?.timersPaused ? "Newest first. Call timers are paused" : "Newest first. Leads with a timer: call before it runs out"}</span>
              </div>
              <div role="group" aria-label="Show new leads that came in" className="mb-2 flex flex-wrap items-center gap-2">
                {FRESH_RANGES.map((r) => (
                  <Button key={r.k} size="sm" variant={range === r.k ? "default" : "outline"} aria-pressed={range === r.k} onClick={() => { setRange(r.k); setMoreFresh(false); }}>{r.label}</Button>
                ))}
                {olderHidden > 0 && <span className="text-sm text-muted-foreground">{olderHidden} older lead{olderHidden === 1 ? "" : "s"} hidden</span>}
              </div>
              {shown.length === 0
                ? <p className="text-sm text-muted-foreground">No new leads came in {range === "month" ? "this month" : "in the last 3 months"}. Pick a wider range to see the older ones.</p>
                : <ul className="flex flex-col gap-2">{(moreFresh ? shown : shown.slice(0, 10)).map((a) => <li key={a.leadId}><NewRow a={a} now={now} onCalled={q.reload} /></li>)}</ul>}
              {shown.length > 10 && <Button size="sm" variant="outline" className="mt-2" onClick={() => setMoreFresh((m) => !m)}>{moreFresh ? "Show fewer" : `Show all ${shown.length}`}</Button>}
            </section>
          )}
          <Group title="Overdue" hint="Call these first" tone="danger" items={overdue} onSnooze={snooze} />
          <Group title="Due today" hint="Calls and follow-ups for today" tone="warn" items={today} onSnooze={snooze} />
          <Group title="Waiting" hint="Callbacks and follow-ups that are not due yet" tone="neutral" items={waiting} onSnooze={snooze} limit={10} />
          <MovedToMe />
          <SemiQualified />
          {hidden.length > 0 && (
            <details className="mb-6 rounded-lg border p-3">
              <summary className="cursor-pointer text-sm font-medium">Snoozed until tomorrow ({hidden.length})</summary>
              <ul className="mt-3 flex flex-col gap-2">{hidden.map((it) => <li key={it.lead.id}><Row it={it} snoozed onBack={() => void unsnooze(it.lead.id)} /></li>)}</ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}
