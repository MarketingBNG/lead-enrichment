"use client";
/** Allocation (managers): live board, reassign with a reason, the rules (rows, reps, limits, timers) and the speed reports. */
import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { alloc, SKIP_LABEL, STATUS_LABEL, timeLeft, type AllocConfig, type Assignment, type RepStatus, type Tier } from "../allocation";
import { href } from "../router";
import { Badge, Empty, ErrorBox, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SortHead, useSort } from "@/components/ui/sort-head";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

const TIERS: Tier[] = ["A", "B", "C"];
const TIER_TONE = { A: "danger", B: "warn", C: "neutral" } as const;

function useNow() {
  const [n, setN] = useState(() => Date.now());
  useEffect(() => { const h = setInterval(() => setN(Date.now()), 1000); return () => clearInterval(h); }, []);
  return n;
}

/** Reassign with a mandatory reason. */
export function Reassign({ a, reps, onDone }: { a: Assignment; reps: Array<{ key: string; name: string }>; onDone: () => void }) {
  const [rep, setRep] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try { await alloc.assign(a.leadId, rep, reason.trim()); toastOk("Reassigned"); setRep(""); setReason(""); onDone(); }
    catch (e) { toastError(e, "Could not reassign"); } finally { setBusy(false); }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select value={rep} onValueChange={setRep}>
        <SelectTrigger className="h-8 w-36" aria-label={`Reassign ${a.leadName ?? a.leadId} to`}><SelectValue placeholder="Move to…" /></SelectTrigger>
        <SelectContent>{reps.filter((r) => r.key !== a.rep).map((r) => <SelectItem key={r.key} value={r.key}>{r.name}</SelectItem>)}</SelectContent>
      </Select>
      <Input className="h-8 w-44" placeholder="Reason (required)" aria-label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      <Button size="sm" variant="outline" disabled={busy || !rep || reason.trim().length < 3} onClick={() => void go()}>Move</Button>
    </div>
  );
}

function LeadRowCells({ a, name, now }: { a: Assignment; name: (k?: string | null) => string; now: number }) {
  const t = timeLeft(a.reassignAt, now);
  const last = [...a.log].reverse().find((e) => e.skipped?.length);
  return (
    <>
      <TableCell><a className="font-medium hover:underline" href={href(`/leads/${a.leadId}`)}>{a.leadName ?? a.leadId}</a>
        {a.company && <div className="text-xs text-muted-foreground">{a.company}</div>}</TableCell>
      <TableCell><Badge tone={TIER_TONE[a.tier]}>Tier {a.tier}</Badge></TableCell>
      <TableCell className="text-sm">{a.rep ? name(a.rep) : <Badge tone="warn">Manager queue</Badge>}
        {last && <div className="text-xs text-muted-foreground">Skipped: {last.skipped!.map((s) => `${name(s.rep)} (${SKIP_LABEL[s.why] ?? s.why})`).join(", ")}</div>}</TableCell>
      <TableCell className={cn("whitespace-nowrap text-sm tabular-nums", t.late ? "font-semibold text-destructive" : t.urgent ? "text-warning" : "text-muted-foreground")}>{a.rep ? t.text : "—"}</TableCell>
    </>
  );
}

function BoardList({ rows, empty, name, now, reps, onDone }: { rows: Assignment[]; empty: string; name: (k?: string | null) => string; now: number; reps: Parameters<typeof Reassign>[0]["reps"]; onDone: () => void }) {
  const s = useSort(rows, { lead: (a) => a.leadName ?? a.leadId, tier: (a) => a.tier, with: (a) => (a.rep ? name(a.rep) : undefined), moves: (a) => (a.rep ? a.reassignAt : undefined) });
  if (rows.length === 0) return <Empty>{empty}</Empty>;
  const h = (k: string, label: string) => <SortHead k={k} label={label} sort={s.sort} onSort={s.toggle} />;
  return (
    <div className="overflow-x-auto"><Table>
      <TableHeader><TableRow>{h("lead", "Lead")}{h("tier", "Tier")}{h("with", "With")}{h("moves", "Moves in")}<TableHead>Reassign</TableHead></TableRow></TableHeader>
      <TableBody>{s.sorted.map((a) => <TableRow key={a.leadId}><LeadRowCells a={a} name={name} now={now} /><TableCell><Reassign a={a} reps={reps} onDone={onDone} /></TableCell></TableRow>)}</TableBody>
    </Table></div>
  );
}

function BoardTab() {
  const b = useAsync(() => alloc.board(), []);
  const now = useNow();
  useEffect(() => { const h = setInterval(() => b.reload(), 30_000); return () => clearInterval(h); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const reps = b.data?.reps ?? [];
  const name = (k?: string | null) => reps.find((r) => r.key === k)?.name ?? k ?? "—";
  const list = (rows: Assignment[], empty: string) => <BoardList rows={rows} empty={empty} name={name} now={now} reps={reps} onDone={b.reload} />;
  return (
    <div className="flex flex-col gap-6">
      <div className="flex justify-end"><Button size="sm" variant="outline" onClick={b.reload} disabled={b.loading}><RefreshCw className={b.loading ? "animate-spin" : undefined} /> Refresh</Button></div>
      <ErrorBox error={b.error} />
      {b.loading && !b.data ? <Loading rows={5} /> : (
        <>
          <section aria-labelledby="b-reps">
            <h2 id="b-reps" className="mb-2 text-sm font-semibold">People</h2>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {reps.map((r) => (
                <Card key={r.key} className="flex items-center justify-between gap-2 p-3">
                  <div className="min-w-0">
                    <div className="font-medium">{r.name}</div>
                    <div className="text-xs text-muted-foreground tabular-nums">Open: {TIERS.map((t) => `${t} ${r.open[t]}${r.limits[t] ? `/${r.limits[t]}` : ""}`).join(" · ")}</div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <Badge tone={r.status === "active" ? "ok" : r.status === "meeting" ? "info" : "neutral"}>{STATUS_LABEL[r.status]}</Badge>
                    {r.atLimit.length > 0 && <Badge tone="warn">At limit: {r.atLimit.join(", ")}</Badge>}
                  </div>
                </Card>
              ))}
            </div>
          </section>
          <section><h2 className="mb-2 text-sm font-semibold">Needs a person to assign <span className="font-normal text-muted-foreground">({b.data?.managerQueue.length ?? 0})</span></h2>{list(b.data?.managerQueue ?? [], "Nothing waiting. Leads come here when everyone in their row is busy.")}</section>
          <section><h2 className="mb-2 text-sm font-semibold">At risk <span className="font-normal text-muted-foreground">({b.data?.atRisk.length ?? 0})</span></h2>{list(b.data?.atRisk ?? [], "No lead is close to missing its call time.")}</section>
          <section><h2 className="mb-2 text-sm font-semibold">All open <span className="font-normal text-muted-foreground">({b.data?.open.length ?? 0})</span></h2>{list(b.data?.open ?? [], "No open leads.")}</section>
        </>
      )}
    </div>
  );
}

function RulesTab() {
  const c = useAsync(() => alloc.config(), []);
  const [draft, setDraft] = useState<AllocConfig | null>(null);
  useEffect(() => { if (c.data) setDraft(structuredClone(c.data)); }, [c.data]);
  const [busy, setBusy] = useState(false);
  if (c.loading && !draft) return <Loading rows={6} />;
  if (!draft) return <ErrorBox error={c.error} />;
  const upd = (f: (d: AllocConfig) => void) => setDraft((d) => { const n = structuredClone(d!); f(n); return n; });
  const save = async () => {
    setBusy(true);
    try { await alloc.saveConfig(draft); toastOk("Rules saved"); c.reload(); } catch (e) { toastError(e, "Could not save"); } finally { setBusy(false); }
  };
  const num = (v: string) => Math.max(0, parseInt(v, 10) || 0);
  return (
    <div className="flex flex-col gap-6">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" className="h-4 w-4" checked={draft.enabled} onChange={(e) => upd((d) => { d.enabled = e.target.checked; })} />
        Assign new Ready leads automatically
      </label>
      <section>
        <h2 className="mb-1 text-sm font-semibold">Rows</h2>
        <p className="mb-2 text-xs text-muted-foreground">Each lead goes to the first available person in its row (Tier C: equal turns). Names in order, comma-separated.</p>
        <div className="overflow-x-auto"><Table>
          <TableHeader><TableRow><TableHead>Row</TableHead><TableHead>People, in order</TableHead><TableHead>First call (min)</TableHead><TableHead>Move after (min)</TableHead></TableRow></TableHeader>
          <TableBody>{draft.rows.map((r, i) => (
            <TableRow key={r.id}>
              <TableCell className="text-sm">{r.label}<div className="text-xs text-muted-foreground">Tier {r.tiers.join("/")}{r.roundRobin ? " · equal turns" : ""}</div></TableCell>
              <TableCell><Input className="h-8 min-w-[14rem]" aria-label={`${r.label} people`} value={r.reps.map((k) => draft.reps.find((x) => x.key === k)?.name ?? k).join(", ")}
                onChange={(e) => upd((d) => { d.rows[i]!.reps = e.target.value.split(",").map((s) => s.trim()).filter(Boolean).map((n) => d.reps.find((x) => x.name.toLowerCase() === n.toLowerCase())?.key ?? n.toLowerCase().replace(/\s+/g, "")); })} /></TableCell>
              <TableCell><Input className="h-8 w-20" type="number" min={0} aria-label={`${r.label} first call minutes`} value={r.firstCallMin} onChange={(e) => upd((d) => { d.rows[i]!.firstCallMin = num(e.target.value); })} /></TableCell>
              <TableCell><Input className="h-8 w-20" type="number" min={0} aria-label={`${r.label} reassign minutes`} value={r.reassignMin} onChange={(e) => upd((d) => { d.rows[i]!.reassignMin = num(e.target.value); })} /></TableCell>
            </TableRow>
          ))}</TableBody>
        </Table></div>
        <p className="mt-1 text-xs text-muted-foreground">0 and 0 = same day (by 7 pm IST).</p>
      </section>
      <section>
        <h2 className="mb-1 text-sm font-semibold">People</h2>
        <p className="mb-2 text-xs text-muted-foreground">Email links the person to their sign-in (for My calls). Limits = most open, not-yet-called leads per tier (0 = no limit).</p>
        <div className="overflow-x-auto"><Table>
          <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Email</TableHead><TableHead>Status</TableHead>{TIERS.map((t) => <TableHead key={t}>Limit {t}</TableHead>)}</TableRow></TableHeader>
          <TableBody>{draft.reps.map((r, i) => (
            <TableRow key={r.key}>
              <TableCell className="text-sm font-medium">{r.name}</TableCell>
              <TableCell><Input className="h-8 min-w-[12rem]" type="email" aria-label={`${r.name} email`} value={r.email ?? ""} onChange={(e) => upd((d) => { d.reps[i]!.email = e.target.value.trim() || undefined; })} /></TableCell>
              <TableCell><Select value={r.status} onValueChange={(v) => upd((d) => { d.reps[i]!.status = v as RepStatus; })}>
                <SelectTrigger className="h-8 w-36" aria-label={`${r.name} status`}><SelectValue /></SelectTrigger>
                <SelectContent>{(Object.keys(STATUS_LABEL) as RepStatus[]).map((s) => <SelectItem key={s} value={s}>{STATUS_LABEL[s]}</SelectItem>)}</SelectContent>
              </Select></TableCell>
              {TIERS.map((t) => <TableCell key={t}><Input className="h-8 w-16" type="number" min={0} aria-label={`${r.name} limit tier ${t}`} value={r.limits[t]} onChange={(e) => upd((d) => { d.reps[i]!.limits[t] = num(e.target.value); })} /></TableCell>)}
            </TableRow>
          ))}</TableBody>
        </Table></div>
        <AddRep onAdd={(name) => upd((d) => { const key = name.toLowerCase().replace(/[^a-z0-9]+/g, ""); if (key && !d.reps.some((x) => x.key === key)) d.reps.push({ key, name, status: "active", limits: { A: 15, B: 25, C: 40 } }); })} />
      </section>
      <div className="flex gap-2"><Button disabled={busy} onClick={() => void save()}>Save rules</Button><Button variant="outline" disabled={busy} onClick={() => setDraft(structuredClone(c.data!))}>Undo changes</Button></div>
    </div>
  );
}

function AddRep({ onAdd }: { onAdd: (name: string) => void }) {
  const [n, setN] = useState("");
  return (
    <form className="mt-2 flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (n.trim()) { onAdd(n.trim()); setN(""); } }}>
      <div><Label htmlFor="add-rep" className="text-xs text-muted-foreground">Add a person</Label><Input id="add-rep" className="h-8 w-48" value={n} onChange={(e) => setN(e.target.value)} /></div>
      <Button size="sm" variant="outline" type="submit" disabled={!n.trim()}>Add</Button>
    </form>
  );
}

function ReportsTab() {
  const [days, setDays] = useState(30);
  const r = useAsync(() => alloc.report(days), [days]);
  const cfg = useAsync(() => alloc.config(), []);
  const name = (k: string) => cfg.data?.reps.find((x) => x.key === k)?.name ?? k;
  const d = r.data;
  const sp = useSort(d?.byRepTier, { rep: (x) => name(x.rep), tier: (x) => x.tier, leads: (x) => x.leads, called: (x) => x.called, avg: (x) => x.avgMinToFirstCall, sla: (x) => x.pctWithinSla, misses: (x) => x.misses, overrides: (x) => x.overrides }, { key: "rep", dir: "asc" });
  const oc = useSort(d?.outcomes, { rep: (o) => name(o.rep), tier: (o) => o.tier, connected: (o) => o.connected ?? 0, no_answer: (o) => o.no_answer ?? 0, callback: (o) => o.callback ?? 0, not_fit: (o) => o.not_fit ?? 0, wrong_number: (o) => o.wrong_number ?? 0 });
  const H = (st: typeof sp, k: string, label: string, right = false) => <SortHead k={k} label={label} sort={st.sort} onSort={st.toggle} className={right ? "text-right" : undefined} align={right ? "right" : undefined} />;
  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-2">
        <Label htmlFor="r-days" className="text-sm">Last</Label>
        <Select value={String(days)} onValueChange={(v) => setDays(Number(v))}>
          <SelectTrigger id="r-days" className="h-8 w-28"><SelectValue /></SelectTrigger>
          <SelectContent>{[7, 30, 90].map((n) => <SelectItem key={n} value={String(n)}>{n} days</SelectItem>)}</SelectContent>
        </Select>
      </div>
      <ErrorBox error={r.error} />
      {r.loading && !d ? <Loading rows={4} /> : !d || d.byRepTier.length === 0 ? <Empty>No assigned leads in this period yet.</Empty> : (
        <>
          <section>
            <h2 className="mb-2 text-sm font-semibold">Speed to lead</h2>
            <div className="overflow-x-auto"><Table>
              <TableHeader><TableRow>{H(sp, "rep", "Person")}{H(sp, "tier", "Tier")}{H(sp, "leads", "Leads", true)}{H(sp, "called", "Called", true)}{H(sp, "avg", "Avg min to call", true)}{H(sp, "sla", "On time", true)}{H(sp, "misses", "Missed", true)}{H(sp, "overrides", "Overrides", true)}</TableRow></TableHeader>
              <TableBody>{sp.sorted.map((x) => (
                <TableRow key={`${x.rep}${x.tier}`}>
                  <TableCell>{name(x.rep)}</TableCell><TableCell>{x.tier}</TableCell>
                  <TableCell className="text-right tabular-nums">{x.leads}</TableCell><TableCell className="text-right tabular-nums">{x.called}</TableCell>
                  <TableCell className="text-right tabular-nums">{x.avgMinToFirstCall ?? "—"}</TableCell>
                  <TableCell className={cn("text-right tabular-nums", (x.pctWithinSla ?? 100) < 80 && "text-destructive")}>{x.pctWithinSla === null ? "—" : `${x.pctWithinSla}%`}</TableCell>
                  <TableCell className="text-right tabular-nums">{x.misses}</TableCell><TableCell className="text-right tabular-nums">{x.overrides}</TableCell>
                </TableRow>
              ))}</TableBody>
            </Table></div>
          </section>
          <section>
            <h2 className="mb-2 text-sm font-semibold">Missed and moved, by week</h2>
            {d.missesByWeek.length === 0 ? <Empty>No misses.</Empty> : (
              <ul className="flex flex-col gap-1 text-sm">{d.missesByWeek.map((w) => (
                <li key={w.week}><span className="tabular-nums text-muted-foreground">Week of {w.week}:</span> {Object.entries(w.byRep).map(([k, n]) => `${name(k)} ${n}`).join(", ")}</li>
              ))}</ul>
            )}
          </section>
          <section>
            <h2 className="mb-2 text-sm font-semibold">Call outcomes by tier</h2>
            <div className="overflow-x-auto"><Table>
              <TableHeader><TableRow><SortHead k="rep" label="Person" sort={oc.sort} onSort={oc.toggle} /><SortHead k="tier" label="Tier" sort={oc.sort} onSort={oc.toggle} />{([["connected", "Connected"], ["no_answer", "No answer"], ["callback", "Call back"], ["not_fit", "Not a fit"], ["wrong_number", "Wrong number"]] as const).map(([k, l]) => <SortHead key={k} k={k} label={l} sort={oc.sort} onSort={oc.toggle} className="text-right" align="right" />)}</TableRow></TableHeader>
              <TableBody>{oc.sorted.map((o) => (
                <TableRow key={`${o.rep}${o.tier}`}><TableCell>{name(o.rep)}</TableCell><TableCell>{o.tier}</TableCell>
                  {(["connected", "no_answer", "callback", "not_fit", "wrong_number"] as const).map((k) => <TableCell key={k} className="text-right tabular-nums">{o[k] ?? 0}</TableCell>)}</TableRow>
              ))}</TableBody>
            </Table></div>
            <p className="mt-1 text-xs text-muted-foreground">If Tier A connects or converts no better than Tier B, the tier rules need a review.</p>
          </section>
        </>
      )}
    </div>
  );
}

export function AllocationPage() {
  return (
    <section aria-labelledby="alloc-h">
      <PageHeader id="alloc-h" title="Allocation" />
      <Tabs defaultValue="board">
        <TabsList className="mb-4"><TabsTrigger value="board">Live board</TabsTrigger><TabsTrigger value="rules">Rules</TabsTrigger><TabsTrigger value="reports">Reports</TabsTrigger></TabsList>
        <TabsContent value="board"><BoardTab /></TabsContent>
        <TabsContent value="rules"><RulesTab /></TabsContent>
        <TabsContent value="reports"><ReportsTab /></TabsContent>
      </Tabs>
    </section>
  );
}
