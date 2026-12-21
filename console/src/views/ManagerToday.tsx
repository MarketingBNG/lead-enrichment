"use client";
import { DepartmentPicker, useDepartment } from "../department";
/** Manager home: three tiles (each opens its list) and one "Act now" list with Reassign. Reads only; Zoho is never written. */
import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Clock, Hourglass, RefreshCw, UserPlus } from "lucide-react";
import { api } from "../api";
import { alloc, timeLeft, type Assignment, type Board } from "../allocation";
import { InternalLink, leadsHref } from "../leadLinks";
import { href, navigate } from "../router";
import { Badge, Empty, ErrorBox, Loading, PageHeader, useAsync } from "../ui";
import { AllocationOff, Reassign } from "./Allocation";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

const TIER_TONE = { A: "danger", B: "warn", C: "neutral" } as const;
const SHOW = 15;
const nf = (n: number) => n.toLocaleString("en-IN");

const istDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);


interface TileData { icon: typeof Clock; label: string; n: number | undefined; to: string; hint: string; plus?: boolean; error?: boolean }

function Tile({ t, className }: { t: TileData; className?: string }) {
  const warn = !!t.n && t.n > 0;
  const Icon = t.icon;
  return (
    <InternalLink to={t.to} title={t.hint} className={cn("group block min-w-0 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring", className)}>
      <Card className={cn("flex h-full items-start gap-3 p-4 transition-colors hover:border-primary/50 hover:bg-accent/40", warn && "border-l-4 border-l-warning")}>
        <div className={cn("flex h-9 w-9 shrink-0 items-center max-sm:hidden justify-center rounded-lg", warn ? "bg-warning/15 text-warning" : "bg-muted text-muted-foreground")}><Icon className="h-4 w-4" aria-hidden="true" /></div>
        <div className="min-w-0 flex-1">
          <div className="text-2xl font-bold tabular-nums leading-tight">{t.n === undefined ? (t.error ? "–" : "…") : `${nf(t.n)}${t.plus ? "+" : ""}`}</div>
          <div className="text-sm text-muted-foreground">{t.label}</div>
        </div>
        <ChevronRight className="mt-1 h-4 w-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" aria-hidden="true" />
      </Card>
    </InternalLink>
  );
}

interface Item { a: Assignment; why: string; late: boolean; since: number }

function actItems(b: Board, now: number): Item[] {
  const seen = new Set<string>();
  const out: Item[] = [];
  for (const a of b.managerQueue) {
    if (seen.has(a.leadId)) continue;
    seen.add(a.leadId);
    out.push({ a, why: "Needs an owner", late: true, since: Date.parse(a.createdAt ?? a.assignedAt) });
  }
  for (const a of b.atRisk) {
    if (seen.has(a.leadId)) continue;
    seen.add(a.leadId);
    const t = timeLeft(a.reassignAt, now, a.noTimer);
    out.push({ a, why: t.late ? "Call time passed" : "Close to missing its call time", late: t.late, since: Date.parse(a.createdAt ?? a.assignedAt) });
  }
  return out.sort((x, y) => (y.since || 0) - (x.since || 0));
}

const ago = (since: number, now: number) => {
  const m = Math.max(0, Math.floor((now - since) / 60_000));
  if (Number.isNaN(m)) return "";
  return m < 60 ? `${m} min` : m < 2880 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} days`;
};

export function ManagerTodayPage() {
  const dept = useDepartment();
  const board = useAsync(() => alloc.board(), [dept]);
  const cfg = useAsync(() => alloc.config().catch(() => null), []);
  const week = useMemo(() => istDay(new Date(Date.now() - 7 * 86_400_000)), []);
  const old = useAsync(() => api.leadCounts({ open: "1", status: "Untouched Lead", to: week }).then((r) => r.counts.all), [week]);
  const [now, setNow] = useState(() => Date.now());
  const [all, setAll] = useState(false);
  useEffect(() => { const h = setInterval(() => { setNow(Date.now()); board.refresh(); }, 30_000); return () => clearInterval(h); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const b = board.data;
  const items = useMemo(() => (b ? actItems(b, now) : []), [b, now]);
  const shown = all ? items : items.slice(0, SHOW);
  const name = (k?: string | null) => b?.reps.find((r) => r.key === k)?.name ?? k ?? "—";
  const reload = () => { board.reload(); old.reload(); };
  const busy = board.loading || old.loading;

  const tiles: TileData[] = [
    { icon: Clock, label: "Call time running out", n: b?.atRisk.length, error: !!board.error, to: href("/allocation"), hint: "Open the live board" },
    { icon: Hourglass, label: "Untouched 7+ days", n: old.data, error: !!old.error, to: leadsHref({ status: "untouched", olderThan7d: true }), hint: "Show these leads" },
    { icon: UserPlus, label: "Needs an owner", n: b?.managerQueue.length, error: !!board.error, to: href("/allocation"), hint: "Open the live board" },
  ];

  return (
    <section aria-labelledby="today-h">
      <PageHeader id="today-h" title="Today">
        <DepartmentPicker />
        <Button size="sm" variant="outline" onClick={reload} disabled={busy}><RefreshCw className={busy ? "animate-spin" : undefined} /> Refresh</Button>
      </PageHeader>
      {cfg.data?.enabled === false && <div className="mb-4"><AllocationOff onRules={() => navigate("/allocation", { tab: "rules" })} /></div>}
      <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-3">
        {tiles.map((t, i) => <Tile key={t.label} t={t} className={i === tiles.length - 1 ? "max-sm:col-span-2" : undefined} />)}
      </div>

      <div className="mb-2 flex flex-wrap items-baseline gap-x-2">
        <h2 className="text-lg font-semibold">Act now</h2>
        <Badge tone={items.length ? "danger" : "neutral"}>{b ? items.length : 0}</Badge>
        <span className="text-sm text-muted-foreground">Leads without an owner or past their call time</span>
      </div>
      <ErrorBox error={board.error} onRetry={board.reload} />
      {board.error ? null : board.loading && !b ? <Loading variant="cards" /> : items.length === 0 ? (
        <Empty>{cfg.data?.enabled === false ? "Nothing here, because allocation is off. Leads are not being assigned to people." : "Nothing needs you right now."}</Empty>
      ) : (
        <>
          <ul className="flex flex-col gap-2">
            {shown.map(({ a, why, late, since }) => (
              <li key={a.leadId}>
                <Card className={cn("grid gap-3 border-l-4 p-3 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center lg:gap-6", late ? "border-l-destructive" : "border-l-amber-500")}>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <Badge tone={TIER_TONE[a.tier]}>Tier {a.tier}</Badge>
                      <InternalLink to={href(`/leads/${a.leadId}`)} className="min-w-0 break-words font-medium hover:underline">{a.leadName ?? a.leadId}</InternalLink>
                    </div>
                    {a.company && <div className="break-words text-xs text-muted-foreground">{a.company}</div>}
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                      <span className={cn("font-medium", late ? "text-destructive" : "text-warning")}>{why}</span>
                      <span className="text-muted-foreground">{a.rep ? `Assigned to ${name(a.rep)}` : "Not assigned to anyone"}</span>
                      {ago(since, now) && <span className="text-muted-foreground">Added {ago(since, now)} ago</span>}
                    </div>
                  </div>
                  <div className="min-w-0 lg:max-w-[34rem] lg:justify-self-end"><Reassign a={a} reps={b?.reps ?? []} onDone={reload} section="act now" /></div>
                </Card>
              </li>
            ))}
          </ul>
          {items.length > SHOW && <Button size="sm" variant="outline" className="mt-3" onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `Show all ${items.length}`}</Button>}
        </>
      )}
    </section>
  );
}
