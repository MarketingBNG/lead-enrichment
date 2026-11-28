"use client";
/** Manager home: five tiles (each opens its list) and one "Act now" list with Reassign. Reads only; Zoho is never written. */
import { useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { api } from "../api";
import { alloc, timeLeft, type Assignment, type Board, type Tier } from "../allocation";
import { InternalLink, leadsHref } from "../leadLinks";
import { href, navigate } from "../router";
import { Badge, Empty, ErrorBox, Loading, PageHeader, useAsync } from "../ui";
import { AllocationOff, Reassign } from "./Allocation";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

const TIER_TONE = { A: "danger", B: "warn", C: "neutral" } as const;
const TIER_ORDER: Record<Tier, number> = { A: 0, B: 1, C: 2 };
const SHOW = 15;
const PAGES = 5;
const nf = (n: number) => n.toLocaleString("en-IN");

const istDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/** Held leads whose research failed. The service has no count for it, so the first pages of held leads are checked. */
async function failedResearch(): Promise<{ n: number; more: boolean }> {
  let n = 0, cursor: string | undefined, more = false;
  for (let i = 0; i < PAGES; i++) {
    const r = await api.listLeads({ gate: "hold", ...(cursor ? { cursor } : {}) });
    n += r.items.filter((l) => l.research?.status === "failed").length;
    if (!r.nextCursor) return { n, more: false };
    cursor = r.nextCursor; more = true;
  }
  return { n, more };
}

interface TileData { label: string; n: number | undefined; to: string; hint: string; plus?: boolean; error?: boolean }

function Tile({ t, className }: { t: TileData; className?: string }) {
  const warn = !!t.n && t.n > 0;
  return (
    <InternalLink to={t.to} title={t.hint} className={cn("block min-w-0 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring", className)}>
      <Card className={cn("h-full p-4 transition-colors hover:border-primary/50 hover:bg-accent/40", warn && "border-warning/50 bg-warning/10")}>
        <div className={cn("text-2xl font-bold tabular-nums", warn && "text-warning")}>{t.n === undefined ? (t.error ? "–" : "…") : `${nf(t.n)}${t.plus ? "+" : ""}`}</div>
        <div className="text-sm text-muted-foreground">{t.label}</div>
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
    const t = timeLeft(a.reassignAt, now);
    out.push({ a, why: t.late ? "Call time passed" : "Close to missing its call time", late: t.late, since: Date.parse(a.createdAt ?? a.assignedAt) });
  }
  return out.sort((x, y) => TIER_ORDER[x.a.tier] - TIER_ORDER[y.a.tier] || x.since - y.since);
}

const ago = (since: number, now: number) => {
  const m = Math.max(0, Math.floor((now - since) / 60_000));
  if (Number.isNaN(m)) return "";
  return m < 60 ? `${m} min` : m < 2880 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} days`;
};

export function ManagerTodayPage() {
  const board = useAsync(() => alloc.board(), []);
  const cfg = useAsync(() => alloc.config().catch(() => null), []);
  const week = useMemo(() => istDay(new Date(Date.now() - 7 * 86_400_000)), []);
  const old = useAsync(() => api.leadCounts({ open: "1", status: "Untouched Lead", to: week }).then((r) => r.counts.all), [week]);
  const held = useAsync(() => api.leadCounts({}).then((r) => r.counts.hold), []);
  const failed = useAsync(() => failedResearch(), []);
  const [now, setNow] = useState(() => Date.now());
  const [all, setAll] = useState(false);
  useEffect(() => { const h = setInterval(() => { setNow(Date.now()); board.refresh(); }, 30_000); return () => clearInterval(h); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const b = board.data;
  const items = useMemo(() => (b ? actItems(b, now) : []), [b, now]);
  const shown = all ? items : items.slice(0, SHOW);
  const name = (k?: string | null) => b?.reps.find((r) => r.key === k)?.name ?? k ?? "—";
  const reload = () => { board.reload(); old.reload(); held.reload(); failed.reload(); };
  const busy = board.loading || old.loading || held.loading || failed.loading;

  const heldTo = href("/leads", { gate: "hold", range: "all" });
  const tiles: TileData[] = [
    { label: "At risk", n: b?.atRisk.length, error: !!board.error, to: href("/allocation"), hint: "Open the live board" },
    { label: "Untouched 7+ days", n: old.data, error: !!old.error, to: leadsHref({ status: "untouched", olderThan7d: true }), hint: "Show these leads" },
    { label: "Needs an owner", n: b?.managerQueue.length, error: !!board.error, to: href("/allocation"), hint: "Open the live board" },
    { label: "Held", n: held.data, error: !!held.error, to: heldTo, hint: "Show held leads" },
    { label: "Research failed", n: failed.data?.n, plus: !!failed.data?.more && failed.data.n > 0, error: !!failed.error, to: heldTo, hint: "Held leads show a Research failed badge" },
  ];

  return (
    <section aria-labelledby="today-h">
      <PageHeader id="today-h" title="Today">
        <Button size="sm" variant="outline" onClick={reload} disabled={busy}><RefreshCw className={busy ? "animate-spin" : undefined} /> Refresh</Button>
      </PageHeader>
      {cfg.data?.enabled === false && <div className="mb-4"><AllocationOff onRules={() => navigate("/allocation", { tab: "rules" })} /></div>}
      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-5">
        {tiles.map((t, i) => <Tile key={t.label} t={t} className={i === tiles.length - 1 ? "max-lg:col-span-2" : undefined} />)}
      </div>

      <h2 className="mb-2 text-sm font-semibold">Act now <span className="font-normal text-muted-foreground">({b ? items.length : 0})</span></h2>
      <ErrorBox error={board.error} onRetry={board.reload} />
      {board.error ? null : board.loading && !b ? <Loading variant="cards" /> : items.length === 0 ? (
        <Empty>{cfg.data?.enabled === false ? "Nothing here, because allocation is off. Leads are not being assigned to people." : "Nothing needs you right now."}</Empty>
      ) : (
        <>
          <ul className="flex flex-col gap-3">
            {shown.map(({ a, why, late, since }) => (
              <li key={a.leadId}>
                <Card className="grid gap-3 p-3 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center lg:gap-6">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <Badge tone={TIER_TONE[a.tier]}>Tier {a.tier}</Badge>
                      <InternalLink to={href(`/leads/${a.leadId}`)} className="min-w-0 break-words font-medium hover:underline">{a.leadName ?? a.leadId}</InternalLink>
                    </div>
                    {a.company && <div className="break-words text-xs text-muted-foreground">{a.company}</div>}
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                      <span className={cn("font-medium", late ? "text-destructive" : "text-warning")}>{why}</span>
                      <span className="text-muted-foreground">With {a.rep ? name(a.rep) : "nobody"}</span>
                      {ago(since, now) && <span className="text-muted-foreground">Added {ago(since, now)} ago</span>}
                    </div>
                  </div>
                  <div className="min-w-0 lg:w-[34rem]"><Reassign a={a} reps={b?.reps ?? []} onDone={reload} section="act now" /></div>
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
