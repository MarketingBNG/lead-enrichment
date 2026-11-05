import { api } from "../api";
import { STAGE_LABELS, type OpportunityStage } from "../types";
import { Bar, Empty, ErrorBox, Loading, pct, useAsync } from "../ui";

const FUNNEL_ORDER = ["enriched", "qualified", "contacted", "engaged", "discovery", "won", "lost"];

function cell(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function RowsTable({ rows, caption }: { rows: Array<Record<string, unknown>>; caption: string }) {
  if (!rows.length) return <Empty>None.</Empty>;
  const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r)))).slice(0, 6);
  return (
    <div className="table-wrap">
      <table className="table">
        <caption className="sr-only">{caption}</caption>
        <thead><tr>{cols.map((c) => <th key={c} scope="col">{c}</th>)}</tr></thead>
        <tbody>
          {rows.map((r, i) => <tr key={i}>{cols.map((c) => <td key={c}>{cell(r[c])}</td>)}</tr>)}
        </tbody>
      </table>
    </div>
  );
}

export function ManagerPage() {
  const o = useAsync(() => api.managerOverview(), []);
  const d = o.data;
  return (
    <section aria-labelledby="mgr-h">
      <div className="page-head">
        <h1 id="mgr-h">Manager overview</h1>
        <button className="btn btn-sm" onClick={o.reload}>Refresh</button>
      </div>
      <ErrorBox error={o.error} />
      {o.loading && !d ? <Loading /> : d && (
        <div className="grid-2">
          <section className="card" aria-labelledby="cov-h">
            <h2 id="cov-h" className="h-sm">Next-action coverage</h2>
            <p className="muted small">Share of active records with an open next action (target 100%).</p>
            <table className="table">
              <caption className="sr-only">Next-action coverage</caption>
              <tbody>
                {(["leads", "opportunities"] as const).map((k) => (
                  <tr key={k}>
                    <th scope="row">{k === "leads" ? "Leads" : "Opportunities"}</th>
                    <td className="num">{pct(d.nextActionCoverage[k])}</td>
                    <td className="bar-cell"><Bar value={d.nextActionCoverage[k]} max={1} label={`${pct(d.nextActionCoverage[k])} coverage`} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="card" aria-labelledby="fun-h">
            <h2 id="fun-h" className="h-sm">Funnel</h2>
            {(() => {
              const keys = [...FUNNEL_ORDER.filter((k) => k in d.funnel), ...Object.keys(d.funnel).filter((k) => !FUNNEL_ORDER.includes(k))];
              const max = Math.max(1, ...keys.map((k) => d.funnel[k] ?? 0));
              return (
                <table className="table">
                  <caption className="sr-only">Funnel counts</caption>
                  <tbody>
                    {keys.map((k) => (
                      <tr key={k}>
                        <th scope="row">{k}</th>
                        <td className="num">{d.funnel[k]}</td>
                        <td className="bar-cell"><Bar value={d.funnel[k] ?? 0} max={max} label={`${k}: ${d.funnel[k]}`} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              );
            })()}
          </section>

          <section className="card span-2" aria-labelledby="age-h">
            <h2 id="age-h" className="h-sm">Stage aging</h2>
            {d.stageAging.length === 0 ? <Empty>No open deals.</Empty> : (() => {
              const max = Math.max(1, ...d.stageAging.map((s) => s.avgDays));
              return (
                <div className="table-wrap">
                  <table className="table">
                    <caption className="sr-only">Average days in stage</caption>
                    <thead><tr><th scope="col">Stage</th><th scope="col" className="num">Deals</th><th scope="col" className="num">Avg days</th><th scope="col"><span className="sr-only">Chart</span></th></tr></thead>
                    <tbody>
                      {d.stageAging.map((s) => (
                        <tr key={s.stage}>
                          <th scope="row">{STAGE_LABELS[s.stage as OpportunityStage] ?? s.stage}</th>
                          <td className="num">{s.count}</td>
                          <td className="num">{s.avgDays.toFixed(1)}</td>
                          <td className="bar-cell"><Bar value={s.avgDays} max={max} label={`${s.avgDays.toFixed(1)} days`} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            })()}
          </section>

          <section className="card" aria-labelledby="stale-h">
            <h2 id="stale-h" className="h-sm">Stale ({d.stale.length})</h2>
            <RowsTable rows={d.stale} caption="Stale records" />
          </section>
          <section className="card" aria-labelledby="od-h">
            <h2 id="od-h" className="h-sm">Overdue ({d.overdue.length})</h2>
            <RowsTable rows={d.overdue} caption="Overdue next actions" />
          </section>
        </div>
      )}
    </section>
  );
}
