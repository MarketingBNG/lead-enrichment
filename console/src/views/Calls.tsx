"use client";
/** My calls: the rep's assigned leads in timer order, one-click call, the outcome they must pick, callbacks, and their status. */
import { useEffect, useRef, useState } from "react";
import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import { Phone, RefreshCw } from "lucide-react";
import { ApiError } from "../api";
import { alloc, OUTCOME_LABEL, STATUS_LABEL, timeLeft, type Assignment, type CallOutcome, type RepStatus } from "../allocation";
import { href } from "../router";
import { Badge, Empty, ErrorBox, fmtDate, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { SKIP_SHORT, SKIP_TITLE } from "../researchState";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

const TIER_TONE = { A: "danger", B: "warn", C: "neutral" } as const;

function useNow(ms = 1000) {
  const [n, setN] = useState(() => Date.now());
  useEffect(() => { const h = setInterval(() => setN(Date.now()), ms); return () => clearInterval(h); }, [ms]);
  return n;
}

/** Desktop notification when a new lead lands in the queue (asks permission once, on the first click). */
function useNewLeadAlerts(open: Assignment[] | undefined) {
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!open) return;
    const ids = new Set(open.map((a) => a.leadId));
    if (seen.current && typeof Notification !== "undefined" && Notification.permission === "granted") {
      for (const a of open) if (!seen.current.has(a.leadId)) {
        try { new Notification(`New Tier ${a.tier} lead: ${a.leadName ?? a.leadId}${a.formOnly ? " (research skipped)" : ""}`, { body: `${a.company ?? ""}${a.formOnly ? ` · ${SKIP_TITLE}` : ""}${a.tierReason ? ` · ${a.tierReason}` : ""}`, tag: a.leadId }); } catch { /* not supported */ }
      }
    }
    seen.current = ids;
  }, [open]);
}

export function OutcomePicker({ leadId, onDone }: { leadId: string; onDone: () => void }) {
  const [cb, setCb] = useState("");
  const [busy, setBusy] = useState(false);
  const pick = async (o: CallOutcome) => {
    if (o === "callback" && !cb) return toastError(new Error("Pick the call-back date and time first."), "Call back");
    setBusy(true);
    try { await alloc.outcome(leadId, o, o === "callback" ? new Date(cb).toISOString() : undefined); toastOk("Saved"); onDone(); }
    catch (e) { toastError(e, "Could not save the outcome"); }
    finally { setBusy(false); }
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {(Object.keys(OUTCOME_LABEL) as CallOutcome[]).filter((o) => o !== "callback").map((o) => (
          <Button key={o} size="sm" variant="outline" disabled={busy} onClick={() => void pick(o)}>{OUTCOME_LABEL[o]}</Button>
        ))}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <Label htmlFor={`cb-${leadId}`} className="text-xs text-muted-foreground">Call back at</Label>
          <Input id={`cb-${leadId}`} type="datetime-local" className="h-8 w-auto" value={cb} onChange={(e) => setCb(e.target.value)} />
        </div>
        <Button size="sm" disabled={busy || !cb} onClick={() => void pick("callback")}>Save call back</Button>
      </div>
    </div>
  );
}

export function CallButton({ leadId, onCalled, size = "sm" }: { leadId: string; onCalled?: () => void; size?: "sm" | "default" }) {
  const [busy, setBusy] = useState(false);
  const call = async () => {
    setBusy(true);
    try {
      const r = await alloc.call(leadId);
      if (!r.dialUrl) { toastError(new Error("This lead has no phone number."), "Cannot call"); return; }
      window.location.href = r.dialUrl;
      onCalled?.();
    } catch (e) {
      const pending = e instanceof ApiError && e.status === 409 ? (e.body as { pendingLeadId?: string } | null)?.pendingLeadId : undefined;
      if (pending) { toastError(new Error("Pick the outcome of your last call first. Opening that lead."), "Call not started"); window.location.href = href(`/leads/${pending}`); return; }
      toastError(e instanceof ApiError && e.status === 409 ? new Error("Pick the outcome of your last call first.") : e, "Call not started");
    } finally { setBusy(false); }
  };
  return <Button size={size} disabled={busy} onClick={() => void call()}><Phone /> Call</Button>;
}

export function CallsPage() {
  const m = useAsync(() => alloc.mine(), []);
  const now = useNow();
  useEffect(() => { const h = setInterval(() => m.refresh(), 30_000); return () => clearInterval(h); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useNewLeadAlerts(m.data?.open);
  const askAlerts = () => { if (typeof Notification !== "undefined" && Notification.permission === "default") void Notification.requestPermission(); };
  const [savingStatus, setSavingStatus] = useState(false);
  const setStatus = async (s: RepStatus) => {
    if (!m.data?.rep || s === m.data.status) return;
    setSavingStatus(true);
    try { await alloc.setStatus(m.data.rep, s); toastOk(`Status: ${STATUS_LABEL[s]}`); m.reload(); } catch (e) { toastError(e, "Could not change status"); }
    finally { setSavingStatus(false); }
  };
  const d = m.data;
  return (
    <section aria-labelledby="calls-h" onClick={askAlerts}>
      <PageHeader id="calls-h" title="My calls">
        {d?.rep && (
          <RadioGroupPrimitive.Root aria-label="My status" value={d.status ?? ""} disabled={savingStatus} onValueChange={(v) => void setStatus(v as RepStatus)} className="flex gap-1 rounded-full bg-secondary p-1">
            {(Object.keys(STATUS_LABEL) as RepStatus[]).map((s) => (
              <RadioGroupPrimitive.Item key={s} value={s}
                className={cn("rounded-full px-3 py-1 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60", d.status === s ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                {STATUS_LABEL[s]}
              </RadioGroupPrimitive.Item>
            ))}
          </RadioGroupPrimitive.Root>
        )}
        <Button size="sm" variant="outline" onClick={m.reload} disabled={m.loading}><RefreshCw className={m.loading ? "animate-spin" : undefined} /> Refresh</Button>
      </PageHeader>
      <ErrorBox error={m.error} onRetry={m.reload} />
      {m.error ? null : m.loading && !d ? <Loading variant="cards" /> : !d?.rep ? (
        <Empty>You are not set up as a caller yet. Ask an admin to add your email under Allocation → Rules → People.</Empty>
      ) : (
        <div className="flex flex-col gap-6">
          {d.outcomePending.length > 0 && (
            <div>
              <h2 className="mb-2 text-sm font-semibold">How did the call go? <span className="font-normal text-muted-foreground">Pick one before your next call.</span></h2>
              <ul className="flex flex-col gap-2">
                {d.outcomePending.map((a) => (
                  <li key={a.leadId}><Card className="flex flex-col gap-3 border-l-4 border-l-primary p-3">
                    <a className="font-semibold hover:underline" href={href(`/leads/${a.leadId}`)}>{a.leadName ?? a.leadId}</a>
                    <OutcomePicker leadId={a.leadId} onDone={m.reload} />
                  </Card></li>
                ))}
              </ul>
            </div>
          )}
          <div>
            <h2 className="mb-2 text-sm font-semibold">To call <span className="font-normal text-muted-foreground">({d.open.length})</span></h2>
            {d.open.length === 0 ? <Empty>No leads waiting. New ones show here with a timer.</Empty> : (
              <ul className="flex flex-col gap-2">
                {d.open.map((a) => {
                  const t = timeLeft(a.reassignAt, now), first = timeLeft(a.slaDueAt, now);
                  return (
                    <li key={a.leadId}>
                      <Card className={cn("flex flex-col gap-2 border-l-4 p-3 sm:flex-row sm:items-center sm:justify-between", t.late || first.late ? "border-l-destructive" : t.urgent ? "border-l-warning" : "border-l-transparent")}>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge tone={TIER_TONE[a.tier]}>Tier {a.tier}</Badge>
                            {a.formOnly && <span title="No AI research was run. The tier comes from the form answers only."><Badge tone="warn" className="whitespace-normal">{SKIP_SHORT}</Badge></span>}
                            <a className="font-semibold hover:underline" href={href(`/leads/${a.leadId}`)}>{a.leadName ?? a.leadId}</a>
                            {a.company && <span className="text-sm text-muted-foreground">{a.company}</span>}
                          </div>
                          {a.tierReason && <div className="mt-1 text-xs text-muted-foreground">{a.tierReason}</div>}
                        </div>
                        <div className="flex items-center gap-3">
                          <span className={cn("text-sm tabular-nums", first.late ? "font-semibold text-destructive" : "text-muted-foreground")} title="Time to first call; the lead moves to the next person when the second timer runs out">
                            {first.late ? (t.late ? `Overdue ${t.text.replace(" over", "")}` : `Moves in ${t.text.replace(" left", "")}`) : first.text}
                          </span>
                          <CallButton leadId={a.leadId} onCalled={m.reload} />
                        </div>
                      </Card>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {d.callbacks.length > 0 && (
            <div>
              <h2 className="mb-2 text-sm font-semibold">Call backs</h2>
              <ul className="flex flex-col gap-2">
                {d.callbacks.map((a) => (
                  <li key={a.leadId}><Card className={cn("flex items-center justify-between gap-2 border-l-4 p-3", Date.parse(a.callbackAt!) <= now ? "border-l-warning" : "border-l-transparent")}>
                    <div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><a className="font-semibold hover:underline" href={href(`/leads/${a.leadId}`)}>{a.leadName ?? a.leadId}</a>
                      {Date.parse(a.callbackAt!) <= now && <Badge tone="warn">{now - Date.parse(a.callbackAt!) >= 120_000 ? `Overdue ${Math.floor((now - Date.parse(a.callbackAt!)) / 60_000)} min` : "Due now"}</Badge>}</div>
                      <div className="text-xs text-muted-foreground">Call back {fmtDate(a.callbackAt)}</div></div>
                    <CallButton leadId={a.leadId} onCalled={m.reload} />
                  </Card></li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

const EVENT_LABEL: Record<string, string> = {
  assigned: "Assigned", reassigned: "Moved", manager_queue: "To manager queue", override: "Reassigned by manager", call: "Call",
  outcome: "Outcome", warn_rep: "Reminder sent", warn_manager: "Manager alerted", miss: "Missed", tier_change: "Tier changed", zoho_sync: "Owner set in Zoho",
};

/** Lead card: who has the lead, which rule, since when, the timer, the call button and the full log. */
export function AssignmentCard({ leadId, canManage = false }: { leadId: string; canManage?: boolean }) {
  const a = useAsync(() => alloc.lead(leadId), [leadId]);
  const reps = useAsync(() => (canManage ? alloc.config().then((c) => c.reps) : Promise.resolve([])), [canManage]);
  const now = useNow();
  const x = a.data;
  if (!x) return a.error ? <ErrorBox error={a.error} /> : null;
  const name = (k?: string | null) => reps.data?.find((r) => r.key === k)?.name ?? (k === x.rep ? x.repName : null) ?? k ?? "manager queue";
  const t = timeLeft(x.reassignAt, now);
  const sync = async () => { try { await alloc.zohoOwner(leadId); toastOk("Owner set in Zoho"); a.reload(); } catch (e) { toastError(e, "Could not set the Zoho owner"); } };
  return (
    <Card className="mt-3 flex flex-col gap-2 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="font-semibold">{x.rep ? `With ${x.repName ?? x.rep}` : "Waiting for a manager"}</span>
          <span className="text-muted-foreground"> · {x.row ?? "no rule"} · since {fmtDate(x.assignedAt)}</span>
          <div className="text-xs text-muted-foreground">
            {x.firstCallAt ? `First call ${fmtDate(x.firstCallAt)}` : x.rep ? <span className={cn(t.late && "font-semibold text-destructive")}>Must be called · {t.text}</span> : null}
            {x.outcome && ` · Last outcome: ${OUTCOME_LABEL[x.outcome]}`}{x.callbackAt && ` (call back ${fmtDate(x.callbackAt)})`}
          </div>
        </div>
        <CallButton leadId={leadId} onCalled={a.reload} />
      </div>
      {x.outcomePending && <OutcomePicker leadId={leadId} onDone={a.reload} />}
      {canManage && (
        <div className="flex flex-wrap items-center gap-2 border-t pt-2">
          <ReassignInline leadId={leadId} reps={reps.data ?? []} current={x.rep} onDone={a.reload} />
          {x.rep && <Button size="sm" variant="ghost" onClick={() => void sync()} title="Writes this person as Lead Owner in Zoho">{x.zohoOwnerSynced ? "Zoho owner set ✓" : "Set as Zoho owner"}</Button>}
        </div>
      )}
      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground">History ({x.log.length})</summary>
        <ol className="mt-2 flex flex-col gap-1">
          {[...x.log].reverse().map((e, i) => (
            <li key={i}><span className="tabular-nums text-muted-foreground">{fmtDate(e.at)}</span> · {EVENT_LABEL[e.kind] ?? e.kind}
              {e.rep && ` · ${name(e.rep)}`}{e.detail && ` · ${e.detail}`}{e.by && ` · by ${e.by}`}{e.reason && ` · "${e.reason}"`}
              {e.skipped?.length ? ` · skipped ${e.skipped.map((s) => `${name(s.rep)} (${s.why.replace("_", " ")})`).join(", ")}` : ""}</li>
          ))}
        </ol>
      </details>
    </Card>
  );
}

function ReassignInline({ leadId, reps, current, onDone }: { leadId: string; reps: Array<{ key: string; name: string }>; current: string | null; onDone: () => void }) {
  const [rep, setRep] = useState("");
  const [reason, setReason] = useState("");
  const go = async () => { try { await alloc.assign(leadId, rep, reason.trim()); toastOk("Reassigned"); setRep(""); setReason(""); onDone(); } catch (e) { toastError(e, "Could not reassign"); } };
  return (
    <>
      <select className="h-8 rounded-md border bg-background px-2 text-sm" aria-label="Reassign to" value={rep} onChange={(e) => setRep(e.target.value)}>
        <option value="">Move to…</option>
        {reps.filter((r) => r.key !== current).map((r) => <option key={r.key} value={r.key}>{r.name}</option>)}
      </select>
      <Input className="h-8 w-40" placeholder="Reason (required)" aria-label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      <Button size="sm" variant="outline" disabled={!rep || reason.trim().length < 3} onClick={() => void go()}>Move</Button>
    </>
  );
}
