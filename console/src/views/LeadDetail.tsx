import { useState } from "react";
import { api } from "../api";
import { href } from "../router";
import type { Me } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, useAsync } from "../ui";
import { EnrichmentBadge, enqueueMessage, leadName, onDemandCapped, PROVIDER_LABEL, UsageWidget, usageTooltip } from "./Leads";

const ZOHO_FIELDS: [string, string][] = [
  ["company", "Company"], ["title", "Title"], ["email", "Email"], ["phone", "Phone"], ["linkedinUrl", "LinkedIn"],
  ["domain", "Domain"], ["industry", "Industry"], ["employeeCount", "Employees"], ["country", "Country"],
  ["rawStatus", "Lead Status"], ["ownerId", "Owner"],
];

function show(v: unknown): string {
  if (v === undefined || v === null || v === "") return "—";
  if (Array.isArray(v)) return v.map(show).join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

export function LeadDetailPage({ id, me }: { id: string; me: Me }) {
  const d = useAsync(() => api.getLead(id), [id]);
  const usage = useAsync(() => api.enrichmentUsage(), []);
  const [busy, setBusy] = useState<"enrich" | "force" | null>(null);
  const [msg, setMsg] = useState<string>();
  const [err, setErr] = useState<unknown>();
  const canForce = me.role === "manager" || me.role === "ops_admin";

  const run = async (force: boolean) => {
    setBusy(force ? "force" : "enrich"); setMsg(undefined); setErr(undefined);
    try { setMsg(enqueueMessage(await api.enrichLead(id, force))); d.reload(); usage.reload(); }
    catch (e) { setErr(e); }
    finally { setBusy(null); }
  };

  const back = <p><a href={href("/leads")}>← Leads</a></p>;
  if (d.loading && !d.data) return <Loading />;
  if (!d.data) return <>{back}<ErrorBox error={d.error} /></>;
  const { lead, profile, history } = d.data;
  const fields = Object.entries(profile.fields);
  const capped = onDemandCapped(usage.data);

  return (
    <section aria-labelledby="lead-h">
      {back}
      <div className="page-head">
        <h1 id="lead-h">{leadName(lead)} <span className="muted">· {lead.company}</span></h1>
        <div className="row">
          <UsageWidget usage={usage.data} />
          <EnrichmentBadge status={history[0]?.status} lastEnrichedAt={profile.lastEnrichedAt} />
          <button
            className="btn btn-primary btn-sm"
            disabled={busy !== null || capped}
            title={capped ? `Daily on-demand cap reached.\n${usageTooltip(usage.data)}` : usageTooltip(usage.data)}
            onClick={() => run(false)}
          >{busy === "enrich" ? "Queuing…" : "Enrich now"}</button>
          {canForce && (
            <button
              className="btn btn-sm"
              disabled={busy !== null}
              title="Ignores the refresh window and excluded statuses. Still one lookup per provider per day, and still counts against the cap."
              onClick={() => run(true)}
            >{busy === "force" ? "Queuing…" : "Force refresh"}</button>
          )}
        </div>
      </div>
      {msg && <div className="alert alert-info" role="status">{msg}</div>}
      <ErrorBox error={err} />
      <div className="grid-2">
        <div className="card">
          <h2 className="h-sm">Zoho record <Badge tone="info">From Zoho — read-only</Badge></h2>
          <table className="table"><tbody>
            {ZOHO_FIELDS.map(([k, label]) => (
              <tr key={k}><th scope="row">{label}</th><td className="wrap">{show(k === "rawStatus" ? (lead.rawStatus ?? lead.legacyStatus ?? lead.status) : lead[k])}</td></tr>
            ))}
            <tr><th scope="row">Created</th><td>{lead.createdAt ? fmtDate(lead.createdAt) : "—"}</td></tr>
          </tbody></table>
        </div>
        <div className="card">
          <h2 className="h-sm">Enriched profile <span className="muted small">(stored in Sales OS, never written to Zoho)</span></h2>
          {fields.length === 0 ? <Empty>Not enriched yet.</Empty> : (
            <table className="table"><tbody>
              {fields.map(([k, f]) => (
                <tr key={k}>
                  <th scope="row">{k}</th>
                  <td className="wrap">{show(f.value)}</td>
                  <td className="small"><Badge>{PROVIDER_LABEL[f.source] ?? f.source}</Badge> {fmtDate(f.at)}</td>
                </tr>
              ))}
            </tbody></table>
          )}
        </div>
      </div>
      <div className="card">
        <h2 className="h-sm">Enrichment history</h2>
        {history.length === 0 ? <Empty>No enrichment requests yet.</Empty> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Requested</th><th>Provider</th><th>Reason</th><th>Status</th><th>Completed</th><th>By</th></tr></thead>
            <tbody>
              {history.map((h) => (
                <tr key={h.id}>
                  <td>{fmtDate(h.requestedAt)}</td>
                  <td>{PROVIDER_LABEL[h.provider] ?? h.provider}</td>
                  <td>{h.reason.replace("_", "-")}</td>
                  <td>
                    <Badge tone={h.status === "done" ? "ok" : h.status === "failed" ? "danger" : h.status === "requested" ? "info" : "neutral"}>
                      {h.status.replace("_", " ")}
                    </Badge>
                    {h.error && <div className="muted small">{h.error}</div>}
                  </td>
                  <td>{h.completedAt ? fmtDate(h.completedAt) : "—"}</td>
                  <td className="small">{h.requestedBy ?? "system"}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>
      <p><a href={href(`/brief/lead/${lead.id}`)}>Open pre-call brief →</a></p>
    </section>
  );
}
