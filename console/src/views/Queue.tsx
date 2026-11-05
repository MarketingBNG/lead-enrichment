import { api } from "../api";
import { href } from "../router";
import type { QueueItem } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, useAsync } from "../ui";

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
      <div className="page-head">
        <h1 id="queue-h">My Queue</h1>
        <div className="row">
          {overdue > 0 && <Badge tone="danger">{overdue} overdue</Badge>}
          <button className="btn btn-sm" onClick={q.reload}>Refresh</button>
        </div>
      </div>
      <ErrorBox error={q.error} />
      {q.loading && !q.data ? <Loading /> : items.length === 0 ? (
        <Empty>No open next actions. Nice work.</Empty>
      ) : (
        <ul className="list">
          {items.map((i) => (
            <li key={i.id} className={`list-item${i.overdue ? " is-overdue" : ""}`}>
              <div className="list-main">
                <a href={targetHref(i)} className="list-title">{i.subject}</a>
                <div className="muted small">
                  {i.recordTitle} · {i.linked.type} · {i.type}
                  {i.rationale && <> · {i.rationale}</>}
                </div>
              </div>
              <div className="list-side">
                {i.overdue && <Badge tone="danger">Overdue</Badge>}
                {i.source === "system" && <Badge tone="info">System</Badge>}
                <time dateTime={i.dueAt} className="small">Due {fmtDate(i.dueAt)}</time>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
