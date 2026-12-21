"use client";
/** Call pieces shared by Today and the lead card: the one Call button (records the call), the outcome picker, the assignment card. */
import { useEffect, useRef, useState } from "react";
import { Phone } from "lucide-react";
import { ApiError } from "../api";
import { alloc, OUTCOME_LABEL, SKIP_LABEL, timeLeft, type Assignment, type CallOutcome } from "../allocation";
import { href, navigate } from "../router";
import { ErrorBox, fmtDate, toastError, toastOk, useAsync } from "../ui";
import { SKIP_TITLE } from "../researchState";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

export function useNow(ms = 1000) {
  const [n, setN] = useState(() => Date.now());
  useEffect(() => { const h = setInterval(() => setN(Date.now()), ms); return () => clearInterval(h); }, [ms]);
  return n;
}

/** Desktop notification when a new lead lands in the queue (asks permission once, on the first click). */
export function useNewLeadAlerts(open: Assignment[] | undefined) {
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!open) return;
    const ids = new Set(open.map((a) => a.leadId));
    if (seen.current && typeof Notification !== "undefined" && Notification.permission === "granted") {
      const fresh = open.filter((a) => !seen.current!.has(a.leadId));
      // Many at once (a hand-out or reset): one alert, not one per lead.
      if (fresh.length > 3) { try { new Notification(`${fresh.length} new leads in your queue`, { body: "Open Today to call them.", tag: "new-leads" }); } catch { /* not supported */ } }
      else for (const a of fresh) {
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

export function CallButton({ leadId, onCalled, size = "sm", className }: { leadId: string; onCalled?: () => void; size?: "sm" | "default"; className?: string }) {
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
  return <Button size={size} className={className} disabled={busy} onClick={() => void call()}><Phone /> Call</Button>;
}

/** Old /calls address: My calls now lives in Today. */
export function CallsPage() {
  useEffect(() => { navigate("/today"); }, []);
  return null;
}

const EVENT_LABEL: Record<string, string> = {
  assigned: "Assigned", reassigned: "Moved to the next rep", manager_queue: "Sent to a manager to assign", override: "Reassigned by manager", call: "Call made",
  outcome: "Call outcome saved", warn_rep: "Reminder sent to the rep", warn_manager: "Manager alerted", miss: "Call time missed", tier_change: "Tier changed", zoho_sync: "Owner set in Zoho",
};

/** Lead card: who has the lead, which rule, since when, the timer, the call button and the full log. */
export function AssignmentCard({ leadId, canManage = false }: { leadId: string; canManage?: boolean }) {
  const a = useAsync(() => alloc.lead(leadId), [leadId]);
  const reps = useAsync(() => (canManage ? alloc.config().then((c) => c.reps) : Promise.resolve([])), [canManage]);
  const now = useNow();
  const x = a.data;
  if (!x) return a.error ? <ErrorBox error={a.error} /> : null;
  const name = (k?: string | null) => reps.data?.find((r) => r.key === k)?.name ?? (k === x.rep ? x.repName : null) ?? k ?? "manager queue";
  const t = timeLeft(x.reassignAt, now, x.noTimer);
  const sync = async () => { try { await alloc.zohoOwner(leadId); toastOk("Owner set in Zoho"); a.reload(); } catch (e) { toastError(e, "Could not set the Zoho owner"); } };
  return (
    <Card className="mt-3 flex flex-col gap-2 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="font-semibold">{x.rep ? `With ${x.repName ?? x.rep}` : x.firstCallAt ? "Already called, nobody holds it" : "Waiting for a manager"}</span>
          <span className="text-muted-foreground"> · {x.row ?? "no rule"} · since {fmtDate(x.assignedAt)}</span>
          <div className="text-xs text-muted-foreground">
            {x.firstCallAt ? `First call ${fmtDate(x.firstCallAt)}` : x.closed ? "Out of the call queue" : x.rep ? <span className={cn(t.late && "font-semibold text-destructive")}>Moves to next rep · {t.text}</span> : null}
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
              {e.skipped?.length ? ` · skipped ${e.skipped.map((s) => `${name(s.rep)} (${SKIP_LABEL[s.why] ?? s.why.replace(/_/g, " ")})`).join(", ")}` : ""}</li>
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
