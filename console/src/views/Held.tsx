import { useState } from "react";
import { Check, RefreshCw, X } from "lucide-react";
import { api } from "../api";
import { href } from "../router";
import type { LeadRow } from "../types";
import { Badge, Empty, ErrorBox, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { leadName, reasonTitle, tierOf, uniqReasons } from "./Leads";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/** Held leads nobody has decided on yet. Approve = ready to call (no paid lookup until Enrich); Reject = stays held, leaves this list. */
export function HeldPage() {
  const [cursor, setCursor] = useState<string | undefined>();
  const page = useAsync(() => api.listLeads({ gate: "todo", ...(cursor ? { cursor } : {}) }), [cursor]);
  const [done, setDone] = useState<Record<string, "approve" | "reject">>({});
  const [reason, setReason] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const items = (page.data?.items ?? []).filter((l) => !done[l.id]);
  const counts = new Map<string, number>();
  for (const l of items) for (const r of uniqReasons(l.research?.reasons)) counts.set(r, (counts.get(r) ?? 0) + 1);
  const shown = reason ? items.filter((l) => l.research?.reasons.includes(reason)) : items;

  const decide = async (l: LeadRow, d: "approve" | "reject") => {
    setBusy(l.id);
    try {
      await api.reviewHeld(l.id, d);
      setDone((x) => ({ ...x, [l.id]: d }));
      toastOk(d === "approve" ? "Approved: ready to call" : "Rejected", leadName(l));
    } catch (e) { toastError(e); } finally { setBusy(null); }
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
        <div className="mb-3 flex flex-wrap gap-2">
          <Button size="sm" variant={reason === null ? "default" : "outline"} onClick={() => setReason(null)}>All ({items.length})</Button>
          {[...counts.entries()].sort((a, b) => b[1] - a[1]).map(([r, n]) => (
            <Button key={r} size="sm" variant={reason === r ? "default" : "outline"} onClick={() => setReason(r)}>{reasonTitle(r)} ({n})</Button>
          ))}
        </div>
      )}
      {page.error ? <ErrorBox error={page.error} /> : page.loading && !page.data ? <Loading /> : !shown.length ? (
        <Empty>No held leads waiting for a decision{reason ? " with this reason" : ""}.</Empty>
      ) : (
        <div className="space-y-2">
          {shown.map((l) => (
            <Card key={l.id} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <a className="font-medium hover:underline" href={href(`/leads/${l.id}`)}>{leadName(l)}</a>
                <span className="text-muted-foreground"> · {l.company || "no company"}{l.title ? ` · ${l.title}` : ""}</span>
                {tierOf(l.research?.priority) && <Badge className="ml-2">Tier {tierOf(l.research?.priority)}</Badge>}
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {uniqReasons(l.research?.reasons).map((r) => <Badge key={r} tone="warn" className="whitespace-normal">{reasonTitle(r)}</Badge>)}
                </div>
              </div>
              <div className="flex shrink-0 gap-2">
                <Button size="sm" onClick={() => decide(l, "approve")} disabled={busy === l.id}><Check /> Approve</Button>
                <Button size="sm" variant="outline" onClick={() => decide(l, "reject")} disabled={busy === l.id}><X /> Reject</Button>
              </div>
            </Card>
          ))}
        </div>
      )}
      {page.data?.nextCursor && (
        <div className="mt-3"><Button size="sm" variant="outline" onClick={() => setCursor(page.data!.nextCursor!)}>Next page</Button></div>
      )}
    </section>
  );
}
