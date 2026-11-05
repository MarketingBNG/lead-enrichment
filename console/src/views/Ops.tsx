import { useState } from "react";
import { api } from "../api";
import { Badge, Empty, ErrorBox, fmtDate, Loading, pct, useAsync } from "../ui";

export function OpsPage() {
  const s = useAsync(() => api.opsSummary(), []);
  const dl = useAsync(() => api.deadLetters(), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string>();
  const [err, setErr] = useState<unknown>();

  const replay = async (id: string) => {
    setBusy(id); setErr(undefined); setMsg(undefined);
    try { await api.replay(id); setMsg(`Dead letter ${id} was replayed.`); dl.reload(); s.reload(); }
    catch (e) { setErr(e); }
    finally { setBusy(null); }
  };

  return (
    <section aria-labelledby="ops-h">
      <div className="page-head">
        <h1 id="ops-h">Ops</h1>
        <button className="btn btn-sm" onClick={() => { s.reload(); dl.reload(); }}>Refresh</button>
      </div>
      <ErrorBox error={s.error} />
      {s.data && (
        <div className="stats">
          <div className="stat"><span className="stat-v">{s.data.backlog}</span><span className="stat-l">Backlog</span></div>
          <div className="stat"><span className="stat-v">{s.data.deadLetterCount}</span><span className="stat-l">Dead letters</span></div>
          <div className="stat"><span className="stat-v">{pct(s.data.errorRate)}</span><span className="stat-l">Error rate</span></div>
          <div className="stat"><span className="stat-v">{pct(s.data.duplicateRate)}</span><span className="stat-l">Duplicate rate</span></div>
        </div>
      )}
      {s.data && (
        <section className="card" aria-labelledby="ebs-h">
          <h2 id="ebs-h" className="h-sm">Events by status</h2>
          <table className="table">
            <caption className="sr-only">Events by status</caption>
            <tbody>
              {Object.entries(s.data.eventsByStatus).map(([k, v]) => (
                <tr key={k}><th scope="row">{k.replace(/_/g, " ")}</th><td className="num">{v}</td></tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="card" aria-labelledby="dl-h">
        <h2 id="dl-h" className="h-sm">Dead letters</h2>
        {msg && <div className="alert alert-ok" role="status">{msg}</div>}
        <ErrorBox error={err ?? dl.error} />
        {dl.loading && !dl.data ? <Loading /> : (dl.data ?? []).length === 0 ? <Empty>No dead letters.</Empty> : (
          <div className="table-wrap">
            <table className="table">
              <caption className="sr-only">Dead-lettered events</caption>
              <thead>
                <tr><th scope="col">Event</th><th scope="col">Object</th><th scope="col">Reason</th><th scope="col">Created</th><th scope="col"><span className="sr-only">Actions</span></th></tr>
              </thead>
              <tbody>
                {dl.data!.map((d) => (
                  <tr key={d.id}>
                    <td><code>{d.event.event_type}</code><div className="muted small">{d.event.idempotency_key}</div></td>
                    <td>{d.event.object_type} {d.event.object_id}</td>
                    <td className="wrap">{d.reason}</td>
                    <td><time dateTime={d.createdAt}>{fmtDate(d.createdAt)}</time></td>
                    <td>
                      {d.replayedAt ? <Badge tone="ok">Replayed {fmtDate(d.replayedAt)}</Badge> : (
                        <button className="btn btn-sm" disabled={busy !== null} onClick={() => replay(d.id)} aria-label={`Replay ${d.event.event_type} ${d.event.object_id}`}>
                          {busy === d.id ? "Replaying…" : "Replay"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </section>
  );
}
