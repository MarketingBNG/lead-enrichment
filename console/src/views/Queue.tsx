import { RefreshCw } from "lucide-react";
import { api } from "../api";
import { href } from "../router";
import type { QueueItem } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, PageHeader, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

const cap = (v: string) => (v ? v.charAt(0).toUpperCase() + v.slice(1).replace(/_/g, " ") : v);

function targetHref(i: QueueItem): string {
  if (i.linked.type === "lead" || i.linked.type === "opportunity") return href(`/brief/${i.linked.type}/${i.linked.id}`);
  return href("/reviews");
}

export function QueuePage() {
  const q = useAsync(() => api.queue(), []);
  const items = [...(q.data?.items ?? [])].sort((a, b) => Number(b.overdue) - Number(a.overdue) || a.dueAt.localeCompare(b.dueAt));
  const overdue = items.filter((i) => i.overdue).length;

  return (
    <section aria-labelledby="queue-h">
      <PageHeader id="queue-h" title="My Queue">
        {overdue > 0 && <Badge tone="danger">{overdue} overdue</Badge>}
        <Button size="sm" variant="outline" onClick={q.reload} disabled={q.loading}>
          <RefreshCw className={q.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>
      <ErrorBox error={q.error} onRetry={q.reload} />
      {q.error ? null : q.loading && !q.data ? <Loading rows={5} /> : items.length === 0 ? (
        <Empty>No open next actions. Nice work.</Empty>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((i) => (
            <li key={i.id}>
              <Card className={cn("flex flex-col gap-2 border-l-4 p-3 sm:flex-row sm:items-center sm:justify-between", i.overdue ? "border-l-destructive" : "border-l-transparent")}>
                <div className="min-w-0">
                  <a href={targetHref(i)} className="rounded-sm font-semibold hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{i.subject}</a>
                  <div className="mt-0.5 break-words text-sm text-muted-foreground">{i.recordTitle}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <Badge tone="neutral">{cap(i.type)}</Badge>
                    <Badge tone="neutral">{i.linked.type === "opportunity" ? "Deal" : cap(i.linked.type)}</Badge>
                  </div>
                  {i.rationale && <div className="mt-1 break-words text-xs text-muted-foreground">Why: {i.rationale}</div>}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 sm:justify-end">
                  {i.overdue && <Badge tone="danger">Overdue</Badge>}
                  {i.source === "system" && <Badge tone="info">Auto-created</Badge>}
                  <time dateTime={i.dueAt} className="text-xs">Due {fmtDate(i.dueAt)}</time>
                </div>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
