import { useState } from "react";
import { ArrowLeft, ArrowRight, Loader2, Lock, RotateCw, Sparkles } from "lucide-react";
import { api } from "../api";
import { href } from "../router";
import type { Me } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, PageHeader, toastError, useAsync } from "../ui";
import { EnrichmentBadge, enqueueMessage, leadName, onDemandCapped, PROVIDER_LABEL, toastEnqueue, UsageWidget, usageTooltip, WithTip } from "./Leads";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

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

const rowHead = "w-[38%] text-left align-top text-sm font-medium normal-case tracking-normal text-muted-foreground";

export function LeadDetailPage({ id, me }: { id: string; me: Me }) {
  const d = useAsync(() => api.getLead(id), [id]);
  const usage = useAsync(() => api.enrichmentUsage(), []);
  const [busy, setBusy] = useState<"enrich" | "force" | null>(null);
  const [msg, setMsg] = useState<string>();
  const [err, setErr] = useState<unknown>();
  const canForce = me.role === "manager" || me.role === "ops_admin";

  const run = async (force: boolean) => {
    setBusy(force ? "force" : "enrich"); setMsg(undefined); setErr(undefined);
    try { const r = await api.enrichLead(id, force); setMsg(enqueueMessage(r)); toastEnqueue(r); d.reload(); usage.reload(); }
    catch (e) { setErr(e); toastError(e, "Enrichment failed"); }
    finally { setBusy(null); }
  };

  const back = (
    <Button variant="link" asChild className="mb-2 h-auto px-0">
      <a href={href("/leads")}><ArrowLeft /> Leads</a>
    </Button>
  );
  if (d.loading && !d.data) return <Loading rows={8} />;
  if (!d.data) return <>{back}<ErrorBox error={d.error} /></>;
  const { lead, profile, history } = d.data;
  const fields = Object.entries(profile.fields);
  const capped = onDemandCapped(usage.data);

  return (
    <section aria-labelledby="lead-h">
      <PageHeader id="lead-h" before={back} title={<>{leadName(lead)} <span className="font-normal text-muted-foreground">· {lead.company}</span></>}>
        <UsageWidget usage={usage.data} />
        <EnrichmentBadge status={history[0]?.status} lastEnrichedAt={profile.lastEnrichedAt} />
        <WithTip tip={capped ? `Daily on-demand cap reached.\n${usageTooltip(usage.data)}` : usageTooltip(usage.data)}>
          <Button size="sm" disabled={busy !== null || capped} onClick={() => run(false)}>
            {busy === "enrich" ? <Loader2 className="animate-spin" /> : <Sparkles />}{busy === "enrich" ? "Queuing…" : "Enrich now"}
          </Button>
        </WithTip>
        {canForce && (
          <WithTip tip="Ignores the refresh window and excluded statuses. Still one lookup per provider per day, and still counts against the cap.">
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => run(true)}>
              {busy === "force" ? <Loader2 className="animate-spin" /> : <RotateCw />}{busy === "force" ? "Queuing…" : "Force refresh"}
            </Button>
          </WithTip>
        )}
      </PageHeader>
      {msg && <Alert variant="info" role="status" className="mb-4"><AlertDescription>{msg}</AlertDescription></Alert>}
      <ErrorBox error={err} />
      <div className="mb-4 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2">Zoho record <Badge tone="info"><Lock className="mr-1 h-3 w-3" aria-hidden="true" />From Zoho — read-only</Badge></CardTitle>
          </CardHeader>
          <CardContent>
            <Table><TableBody>
              {ZOHO_FIELDS.map(([k, label]) => (
                <TableRow key={k}>
                  <TableHead scope="row" className={rowHead}>{label}</TableHead>
                  <TableCell className="[overflow-wrap:anywhere]">{show(k === "rawStatus" ? (lead.rawStatus ?? lead.legacyStatus ?? lead.status) : lead[k])}</TableCell>
                </TableRow>
              ))}
              <TableRow><TableHead scope="row" className={rowHead}>Created</TableHead><TableCell>{lead.createdAt ? fmtDate(lead.createdAt) : "—"}</TableCell></TableRow>
            </TableBody></Table>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Enriched profile</CardTitle>
            <CardDescription>Stored in Sales OS, never written to Zoho.</CardDescription>
          </CardHeader>
          <CardContent>
            {fields.length === 0 ? <Empty>Not enriched yet.</Empty> : (
              <Table><TableBody>
                {fields.map(([k, f]) => (
                  <TableRow key={k}>
                    <TableHead scope="row" className={rowHead}>{k}</TableHead>
                    <TableCell className="[overflow-wrap:anywhere]">
                      {show(f.value)}
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <Badge tone="neutral">{PROVIDER_LABEL[f.source] ?? f.source}</Badge> {fmtDate(f.at)}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody></Table>
            )}
          </CardContent>
        </Card>
      </div>
      <Card className="mb-4">
        <CardHeader><CardTitle>Enrichment history</CardTitle></CardHeader>
        <CardContent>
          {history.length === 0 ? <Empty>No enrichment requests yet.</Empty> : (
            <Table>
              <TableHeader>
                <TableRow><TableHead>Requested</TableHead><TableHead>Provider</TableHead><TableHead>Reason</TableHead><TableHead>Status</TableHead><TableHead>Completed</TableHead><TableHead>By</TableHead></TableRow>
              </TableHeader>
              <TableBody>
                {history.map((h) => (
                  <TableRow key={h.id}>
                    <TableCell className="whitespace-nowrap">{fmtDate(h.requestedAt)}</TableCell>
                    <TableCell>{PROVIDER_LABEL[h.provider] ?? h.provider}</TableCell>
                    <TableCell>{h.reason.replace("_", "-")}</TableCell>
                    <TableCell>
                      <Badge tone={h.status === "done" ? "ok" : h.status === "failed" ? "danger" : h.status === "requested" ? "info" : "neutral"}>
                        {h.status.replace("_", " ")}
                      </Badge>
                      {h.error && <div className="text-xs text-muted-foreground">{h.error}</div>}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{h.completedAt ? fmtDate(h.completedAt) : "—"}</TableCell>
                    <TableCell className="text-xs">{h.requestedBy ?? "system"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      <Button variant="link" asChild className="px-0"><a href={href(`/brief/lead/${lead.id}`)}>Open pre-call brief <ArrowRight /></a></Button>
    </section>
  );
}
