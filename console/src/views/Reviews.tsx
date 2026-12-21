import { useEffect, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { api } from "../api";
import { href, navigate, type Route } from "../router";
import { KIND_LABELS, REVIEW_KINDS, type Me, type ReviewItem, type ReviewKind } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { useInDepartment } from "../department";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ReviewDetailView } from "../reviews/ReviewDetail";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

const PAGE = 50;

export function ReviewsPage({ me, route }: { me: Me; route: Route }) {
  const isRep = me.role === "salesperson";
  // Managers and ops see only items assigned to them by default; one click shows everyone's.
  const [everyone, setEveryone] = useState(false);
  const mineOnly = isRep || !everyone;
  const kindParam = route.query.get("kind");
  const kind: ReviewKind | "all" = (REVIEW_KINDS as readonly string[]).includes(kindParam ?? "") ? (kindParam as ReviewKind) : "all";
  // The server filters by the active type and returns newest first, one page at a time, so a big old backlog never hides new items.
  const list = useAsync(() => api.listReviews({ status: "pending", mine: mineOnly, ...(kind === "all" ? {} : { kind }), limit: PAGE }), [mineOnly, kind]);
  const [more, setMore] = useState<ReviewItem[]>([]);
  const [lastFull, setLastFull] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => { setMore([]); setLastFull((list.data?.length ?? 0) >= PAGE); }, [list.data]);
  const items = (() => {
    const seen = new Set<string>();
    return [...(list.data ?? []), ...more].filter((i) => (seen.has(i.id) ? false : (seen.add(i.id), true)));
  })();
  const loadMore = async () => {
    setLoadingMore(true);
    try {
      const page = await api.listReviews({ status: "pending", mine: mineOnly, ...(kind === "all" ? {} : { kind }), limit: PAGE, offset: items.length });
      setMore((m) => [...m, ...page]);
      setLastFull(page.length >= PAGE);
    } catch (e) { toastError(e); } finally { setLoadingMore(false); }
  };
  // Exact counts for the type menu (the list is paged).
  const exact = useAsync(() => api.reviewCounts({ mine: mineOnly }), [mineOnly]);
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  // Dismissing unlinked calls clears them for every department: not for a manager placed in one.
  const inDept = useInDepartment(me.role === "manager");
  const canDismiss = me.role !== "salesperson" && !inDept;
  const dismissUnlinked = async () => {
    setDismissing(true);
    try {
      const r = await api.dismissUnlinkedCalls();
      toastOk(`Dismissed ${r.dismissed} unlinked call${r.dismissed === 1 ? "" : "s"}`);
      list.reload(); exact.reload();
    } catch (e) { toastError(e); } finally { setDismissing(false); }
  };
  // Names for the lead each item is about (shown instead of the internal id); only the visible tab's leads.
  const [names, setNames] = useState<Record<string, string>>({});
  const leadIds = [...new Set(items.filter((i) => i.record.type === "lead").map((i) => i.record.id))].filter((id) => !(id in names)).slice(0, 50);
  useEffect(() => {
    if (!leadIds.length) return;
    let live = true;
    void Promise.all(leadIds.map(async (id) => {
      try {
        const { lead } = await api.getLead(id);
        return [id, [[lead.firstName, lead.lastName].filter(Boolean).join(" "), lead.company].filter(Boolean).join(" · ")] as const;
      } catch { return [id, ""] as const; }
    })).then((r) => { if (live) setNames((n) => ({ ...n, ...Object.fromEntries(r) })); });
    return () => { live = false; };
  }, [leadIds.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  const recordLabel = (r: { type: string; id: string }) =>
    r.type === "lead" ? names[r.id] || "Lead" : r.type.charAt(0).toUpperCase() + r.type.slice(1);
  const counts = Object.fromEntries(REVIEW_KINDS.map((k) => [k, exact.data?.byKind[k] ?? items.filter((i) => i.kind === k).length])) as Record<ReviewKind, number>;
  const total = exact.data?.count ?? items.length;

  const selectedId = route.query.get("id") ?? undefined;
  const filtered = items;

  return (
    <section aria-labelledby="reviews-h">
      <PageHeader id="reviews-h" title="Reviews">
        {canDismiss && (kind === "lead_quality" || kind === "all") && (counts.lead_quality > 0 || items.some((i) => i.title.startsWith("Unlinked call"))) && (
          <Button size="sm" variant="outline" onClick={() => setConfirmDismiss(true)} disabled={dismissing}>Dismiss all unlinked calls</Button>
        )}
        <Button size="sm" variant="outline" onClick={() => { list.reload(); exact.reload(); }} disabled={list.loading}>
          <RefreshCw className={list.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Type" className="flex flex-wrap gap-1.5">
          {([["all", "All", total], ...REVIEW_KINDS.filter((k) => counts[k] > 0 || k === kind).map((k) => [k, KIND_LABELS[k], counts[k]] as const)] as const).map(([k, label, n]) => (
            <button key={k} type="button" aria-pressed={kind === k}
              onClick={() => navigate("/reviews", k === "all" ? {} : { kind: k })}
              className={cn("inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                kind === k ? "border-primary bg-primary text-primary-foreground" : "bg-background text-foreground hover:bg-accent")}>
              {label}
              <span className={cn("rounded-full px-1.5 text-xs tabular-nums", kind === k ? "bg-primary-foreground/20" : "bg-muted text-muted-foreground")}>{n}</span>
            </button>
          ))}
        </div>
        {!isRep && (
          <Button size="sm" variant="outline" onClick={() => setEveryone((v) => !v)} aria-pressed={everyone}>
            {everyone ? "Showing everyone's" : "Showing mine"}
          </Button>
        )}
      </div>
      <div>
        <ErrorBox error={list.error} onRetry={list.reload} />
        <div>
          <div className="grid items-start gap-4 md:grid-cols-[minmax(260px,360px)_minmax(0,1fr)]">
            <div className={cn("min-w-0", selectedId && "hidden md:block")}>
              {list.error ? null : list.loading && !list.data ? <Loading rows={4} /> : filtered.length === 0 ? (
                <Empty>Nothing {kind === "all" ? "" : KIND_LABELS[kind].toLowerCase() + " "}waiting for review{mineOnly && !isRep ? " for you" : ""}. New items appear here from enrichment, calls and CRM updates.</Empty>
              ) : (
                <ul className="flex flex-col gap-2">
                  {filtered.map((i) => {
                    const sel = i.id === selectedId;
                    return (
                      <li key={i.id}>
                        <Card className={cn("flex items-start justify-between gap-2 border-l-4 p-3 transition-colors", sel ? "border-l-primary bg-accent" : "border-l-border hover:border-l-primary/50 hover:bg-accent/40")}>
                          <div className="min-w-0 space-y-1">
                            <Badge tone="neutral" className="whitespace-nowrap">{KIND_LABELS[i.kind]}</Badge>
                            <a className="tap-link block rounded-sm font-semibold hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring break-words"
                              href={href("/reviews", kind === "all" ? { id: i.id } : { kind, id: i.id })} aria-current={sel ? "true" : undefined}>
                              {i.title}
                            </a>
                            <div className="break-words text-sm text-muted-foreground">{recordLabel(i.record)}</div>
                            <div className="whitespace-nowrap text-xs text-muted-foreground">{fmtDate(i.createdAt)}</div>
                          </div>
                          {Array.isArray(i.payload.riskFlags) && i.payload.riskFlags.length > 0 && (
                            <Badge tone="danger" className="shrink-0 whitespace-nowrap"><AlertTriangle className="mr-1 h-3 w-3" aria-hidden="true" />Risky draft</Badge>
                          )}
                        </Card>
                      </li>
                    );
                  })}
                </ul>
              )}
              {!list.error && lastFull && filtered.length > 0 && (
                <Button size="sm" variant="outline" className="mt-2 w-full" onClick={() => void loadMore()} disabled={loadingMore}>
                  {loadingMore ? "Loading..." : "Load more"}
                </Button>
              )}
            </div>
            <div className={cn("min-w-0", !selectedId && "hidden md:block")}>
              {selectedId ? (
                <ReviewDetailView
                  key={selectedId}
                  id={selectedId}
                  onDecided={() => { list.reload(); exact.reload(); }}
                  onClose={() => navigate("/reviews", kind === "all" ? {} : { kind })}
                />
              ) : list.loading && !list.data ? (
                <Loading label="Loading reviews" variant="cards" />
              ) : (
                <Empty>Select an item to review it.</Empty>
              )}
            </div>
          </div>
        </div>
      </div>
      <ConfirmDialog open={confirmDismiss} onOpenChange={setConfirmDismiss} title="Dismiss all unlinked calls?" confirmLabel="Dismiss all"
        description="This clears every pending Unlinked call that has no possible match. Calls with a possible contact stay in the list. The calls are not deleted."
        onConfirm={() => void dismissUnlinked()} />
    </section>
  );
}
