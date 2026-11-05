import { useRef } from "react";
import { api } from "../api";
import { href, navigate, type Route } from "../router";
import { KIND_LABELS, REVIEW_KINDS, type Me, type ReviewKind } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, useAsync } from "../ui";
import { ReviewDetailView } from "../reviews/ReviewDetail";

export function ReviewsPage({ me, route }: { me: Me; route: Route }) {
  const list = useAsync(() => api.listReviews({ status: "pending", mine: me.role === "salesperson", limit: 500 }), [me.role]);
  const items = list.data ?? [];
  const counts = Object.fromEntries(REVIEW_KINDS.map((k) => [k, items.filter((i) => i.kind === k).length])) as Record<ReviewKind, number>;

  const kindParam = route.query.get("kind");
  const kind: ReviewKind = (REVIEW_KINDS as readonly string[]).includes(kindParam ?? "")
    ? (kindParam as ReviewKind)
    : REVIEW_KINDS.find((k) => counts[k] > 0) ?? "outreach_draft";
  const selectedId = route.query.get("id") ?? undefined;
  const filtered = items.filter((i) => i.kind === kind);

  const tabRefs = useRef<Array<HTMLAnchorElement | null>>([]);
  const onTabKey = (e: React.KeyboardEvent, idx: number) => {
    let next = -1;
    if (e.key === "ArrowRight") next = (idx + 1) % REVIEW_KINDS.length;
    else if (e.key === "ArrowLeft") next = (idx - 1 + REVIEW_KINDS.length) % REVIEW_KINDS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = REVIEW_KINDS.length - 1;
    if (next >= 0) {
      e.preventDefault();
      navigate("/reviews", { kind: REVIEW_KINDS[next] });
      tabRefs.current[next]?.focus();
    }
  };

  return (
    <section aria-labelledby="reviews-h">
      <div className="page-head">
        <h1 id="reviews-h">Reviews</h1>
        <button className="btn btn-sm" onClick={list.reload}>Refresh</button>
      </div>
      <div className="tabs" role="tablist" aria-label="Review kinds">
        {REVIEW_KINDS.map((k, idx) => (
          <a
            key={k}
            ref={(el) => { tabRefs.current[idx] = el; }}
            role="tab"
            id={`tab-${k}`}
            aria-selected={k === kind}
            aria-controls="review-panel"
            tabIndex={k === kind ? 0 : -1}
            href={href("/reviews", { kind: k })}
            className="tab"
            onKeyDown={(e) => onTabKey(e, idx)}
          >
            {KIND_LABELS[k]} <span className="count" aria-label={`${counts[k]} pending`}>{counts[k]}</span>
          </a>
        ))}
      </div>
      <ErrorBox error={list.error} />
      <div id="review-panel" role="tabpanel" aria-labelledby={`tab-${kind}`} className="split">
        <div className="split-list">
          {list.loading && !list.data ? <Loading /> : filtered.length === 0 ? (
            <Empty>Nothing pending in {KIND_LABELS[kind].toLowerCase()}.</Empty>
          ) : (
            <ul className="list">
              {filtered.map((i) => (
                <li key={i.id} className={`list-item${i.id === selectedId ? " is-selected" : ""}`}>
                  <div className="list-main">
                    <a className="list-title" href={href("/reviews", { kind, id: i.id })} aria-current={i.id === selectedId ? "true" : undefined}>
                      {i.title}
                    </a>
                    <div className="muted small">{i.record.type} {i.record.id} · {fmtDate(i.createdAt)}</div>
                  </div>
                  {Array.isArray(i.payload.riskFlags) && i.payload.riskFlags.length > 0 && <Badge tone="danger">Risk</Badge>}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="split-detail">
          {selectedId ? (
            <ReviewDetailView
              key={selectedId}
              id={selectedId}
              onDecided={list.reload}
              onClose={() => navigate("/reviews", { kind })}
            />
          ) : (
            <Empty>Select an item to review it.</Empty>
          )}
        </div>
      </div>
    </section>
  );
}
