import { useEffect, useRef, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { api } from "../api";
import { href, navigate, type Route } from "../router";
import { KIND_LABELS, REVIEW_KINDS, type Me, type ReviewKind } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ReviewDetailView } from "../reviews/ReviewDetail";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

export function ReviewsPage({ me, route }: { me: Me; route: Route }) {
  const list = useAsync(() => api.listReviews({ status: "pending", mine: me.role === "salesperson", limit: 500 }), [me.role]);
  const items = list.data ?? [];
  // Exact counts: the list above stops at 500 items, the counts do not.
  const exact = useAsync(() => api.reviewCounts({ mine: me.role === "salesperson" }), [me.role]);
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const canDismiss = me.role !== "salesperson";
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

  const kindParam = route.query.get("kind");
  const kind: ReviewKind = (REVIEW_KINDS as readonly string[]).includes(kindParam ?? "")
    ? (kindParam as ReviewKind)
    : REVIEW_KINDS.find((k) => counts[k] > 0) ?? "outreach_draft";
  const selectedId = route.query.get("id") ?? undefined;
  const filtered = items.filter((i) => i.kind === kind);

  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-kind="${kind}"]`)?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [kind]);

  return (
    <section aria-labelledby="reviews-h">
      <PageHeader id="reviews-h" title="Reviews">
        {canDismiss && kind === "lead_quality" && items.some((i) => i.title.startsWith("Unlinked call")) && (
          <Button size="sm" variant="outline" onClick={() => setConfirmDismiss(true)} disabled={dismissing}>Dismiss all unlinked</Button>
        )}
        <Button size="sm" variant="outline" onClick={() => { list.reload(); exact.reload(); }} disabled={list.loading}>
          <RefreshCw className={list.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>
      <Tabs value={kind} onValueChange={(v) => navigate("/reviews", { kind: v })}>
        <div className="relative">
        <div ref={listRef} className="-mx-4 overflow-x-auto px-4 pb-1 md:mx-0 md:px-0">
          <TabsList aria-label="Review kinds" className="h-auto w-max justify-start">
            {REVIEW_KINDS.map((k) => (
              <TabsTrigger key={k} value={k} data-kind={k}>
                {KIND_LABELS[k]}
                {list.data ? (
                  <span
                    className={cn("min-w-[1.25rem] rounded-full px-1.5 text-center text-xs", counts[k] > 0 ? "bg-primary text-primary-foreground" : "bg-background text-muted-foreground")}
                    aria-label={`${counts[k]} pending`}
                  >{counts[k]}</span>
                ) : <span className="h-4 w-5 animate-pulse rounded-full bg-muted-foreground/20" aria-hidden="true" />}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        {/* Fade on the right edge: more tabs are a swipe away. */}
        <div className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-background to-transparent md:hidden" aria-hidden="true" />
        </div>
        <ErrorBox error={list.error} onRetry={list.reload} />
        <TabsContent value={kind} forceMount>
          <div className="grid items-start gap-4 md:grid-cols-[minmax(260px,360px)_minmax(0,1fr)]">
            <div className={cn("min-w-0", selectedId && "hidden md:block")}>
              {list.error ? null : list.loading && !list.data ? <Loading rows={4} /> : filtered.length === 0 ? (
                <Empty>No {KIND_LABELS[kind].toLowerCase()} waiting for review. New items appear here from enrichment, calls and CRM updates.</Empty>
              ) : (
                <ul className="flex flex-col gap-2">
                  {filtered.map((i) => {
                    const sel = i.id === selectedId;
                    return (
                      <li key={i.id}>
                        <Card className={cn("flex items-start justify-between gap-2 border-l-4 p-3 transition-colors", sel ? "border-l-primary bg-accent" : "border-l-border")}>
                          <div className="min-w-0">
                            <a className="tap-link rounded-sm font-semibold hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring break-words"
                              href={href("/reviews", { kind, id: i.id })} aria-current={sel ? "true" : undefined}>
                              {i.title}
                            </a>
                            <div className="text-xs text-muted-foreground">{recordLabel(i.record)}</div>
                            <div className="whitespace-nowrap text-xs text-muted-foreground">{fmtDate(i.createdAt)}</div>
                          </div>
                          {Array.isArray(i.payload.riskFlags) && i.payload.riskFlags.length > 0 && (
                            <Badge tone="danger" className="shrink-0 whitespace-nowrap"><AlertTriangle className="mr-1 h-3 w-3" aria-hidden="true" />Risk</Badge>
                          )}
                        </Card>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <div className={cn("min-w-0", !selectedId && "hidden md:block")}>
              {selectedId ? (
                <ReviewDetailView
                  key={selectedId}
                  id={selectedId}
                  onDecided={() => { list.reload(); exact.reload(); }}
                  onClose={() => navigate("/reviews", { kind })}
                />
              ) : list.loading && !list.data ? (
                <Loading label="Loading reviews" variant="cards" />
              ) : (
                <Empty>Select an item to review it.</Empty>
              )}
            </div>
          </div>
        </TabsContent>
      </Tabs>
      <ConfirmDialog open={confirmDismiss} onOpenChange={setConfirmDismiss} title="Dismiss all unlinked calls?" confirmLabel="Dismiss all"
        description="This clears every pending Unlinked call that has no possible match. Calls with a possible contact stay in the list. The calls are not deleted."
        onConfirm={() => void dismissUnlinked()} />
    </section>
  );
}
