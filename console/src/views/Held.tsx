import { useState } from "react";
import { Check, Loader2, RefreshCw, X } from "lucide-react";
import { api } from "../api";
import { href } from "../router";
import type { LeadRow } from "../types";
import { Badge, Empty, ErrorBox, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { leadName, reasonTitle, tierOf, uniqReasons } from "./Leads";
import { researchSkip, SKIP_SHORT } from "../researchState";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/** Held leads nobody has decided on yet. Approve = ready to call (no paid lookup until Enrich); Reject = stays held, leaves this list. */
export function HeldPage() {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors[cursors.length - 1];
  const page = useAsync(() => api.listLeads({ gate: "todo", ...(cursor ? { cursor } : {}) }), [cursor]);
  const [done, setDone] = useState<Record<string, "approve" | "reject">>({});
  const [reason, setReason] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const busy = { has: (id: string) => busyIds.has(id) };
  const [busyKind, setBusyKind] = useState<"approve" | "reject">("approve");
  const items = (page.data?.items ?? []).filter((l) => !done[l.id]);
  const counts = new Map<string, number>();
  for (const l of items) for (const r of uniqReasons(l.research?.reasons)) counts.set(r, (counts.get(r) ?? 0) + 1);
  const shown = reason ? items.filter((l) => l.research?.reasons.includes(reason)) : items;

  const decide = async (l: LeadRow, d: "approve" | "reject") => {
    if (busyIds.has(l.id)) return;
    setBusyIds((x) => new Set(x).add(l.id)); setBusyKind(d);
    try {
      await api.reviewHeld(l.id, d);
      setDone((x) => ({ ...x, [l.id]: d }));
      toastOk(d === "approve" ? "Approved: ready to call" : "Rejected: stays held", leadName(l));
    } catch (e) { toastError(e); } finally { setBusyIds((x) => { const n = new Set(x); n.delete(l.id); return n; }); }
  };

  return (
    <section aria-labelledby="held-h">
      <PageHeader id="held-h" title="Held leads">
        <Button size="sm" variant="outline" onClick={page.reload} disabled={page.loading}>
          <RefreshCw className={page.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>
      <p className="mb-3 text-sm text-muted-foreground">
        Approve to move a lead to ready to call (no Apollo or Clay credit is spent). Reject to keep it held and remove it from this list.
        {Object.keys(done).length > 0 && ` Done this session: ${Object.values(done).filter((d) => d === "approve").length} approved, ${Object.values(done).filter((d) => d === "reject").length} rejected.`}
      </p>
      {counts.size > 0 && (
        <div role="group" aria-label="Filter by reason" className="mb-4 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs text-muted-foreground">On this page:</span>
          {([[null, "All", items.length], ...[...counts.entries()].sort((a, b) => b[1] - a[1]).map(([r, n]) => [r, reasonTitle(r), n] as const)] as const).map(([r, label, n]) => (
            <button key={r ?? "all"} type="button" aria-pressed={reason === r} onClick={() => setReason(r)}
              className={cn("inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                reason === r ? "border-primary bg-primary text-primary-foreground" : "bg-background hover:bg-accent")}>
              {label}
              <span className={cn("rounded-full px-1.5 text-xs tabular-nums", reason === r ? "bg-primary-foreground/20" : "bg-muted text-muted-foreground")}>{n}</span>
            </button>
          ))}
        </div>
      )}
      {page.error ? <ErrorBox error={page.error} onRetry={page.reload} /> : page.loading && !page.data ? <Loading /> : !shown.length ? (
        <Empty>No held leads waiting for a decision{reason ? " with this reason" : ""}.</Empty>
      ) : (
        <div className="space-y-2.5">
          {shown.map((l) => (
            <Card key={l.id} className="flex flex-col gap-3 border-l-4 border-l-amber-500 p-3 transition-colors hover:bg-accent/30 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <a className="font-semibold hover:underline" href={href(`/leads/${l.id}`)}>{leadName(l)}</a>
                  {tierOf(l.research?.priority) && <Badge>Tier {tierOf(l.research?.priority)}</Badge>}
                  {researchSkip(l.research) && <span title={`No AI research was run: ${researchSkip(l.research)!.reason}.`}><Badge tone="warn" className="whitespace-normal">{SKIP_SHORT}</Badge></span>}
                </div>
                <div className="break-words text-sm text-muted-foreground">{[l.company || "No company", l.title].filter(Boolean).join(" · ")}</div>
                <div className="flex flex-wrap gap-1.5">
                  {uniqReasons(l.research?.reasons).map((r) => <Badge key={r} tone="warn" className="whitespace-normal">{reasonTitle(r)}</Badge>)}
                </div>
              </div>
              <div className="flex shrink-0 gap-2">
                <Button size="sm" className="disabled:opacity-70" onClick={() => decide(l, "approve")} disabled={busy.has(l.id)}>
                  {busy.has(l.id) && busyKind === "approve" ? <Loader2 className="animate-spin" /> : <Check />} {busy.has(l.id) && busyKind === "approve" ? "Approving…" : "Approve"}
                </Button>
                <Button size="sm" variant="outline" className="disabled:opacity-70" onClick={() => decide(l, "reject")} disabled={busy.has(l.id)}>
                  {busy.has(l.id) && busyKind === "reject" ? <Loader2 className="animate-spin" /> : <X />} {busy.has(l.id) && busyKind === "reject" ? "Rejecting…" : "Reject"}
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}
      {(cursors.length > 0 || page.data?.nextCursor) && (
        <div className="mt-3 flex gap-2">
          <Button size="sm" variant="outline" disabled={cursors.length === 0} onClick={() => setCursors((c) => c.slice(0, -1))}>Previous page</Button>
          <Button size="sm" variant="outline" disabled={!page.data?.nextCursor} onClick={() => setCursors((c) => [...c, page.data!.nextCursor!])}>Next page</Button>
        </div>
      )}
    </section>
  );
}
