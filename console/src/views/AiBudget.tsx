/**
 * Monthly spend limit per AI API key.
 *   AiBudgetBanner: shown where people start research; when every key is at its limit it offers "Request more".
 *   AiBudgetAdmin:  Admin page card; admins set each key's limit and approve or reject requests.
 */
import { useState } from "react";
import { Check, Loader2, X } from "lucide-react";
import { api } from "../api";
import type { AiBudgetRequest, AiBudgetState } from "../types";
import { Badge, ErrorBox, fmtDate, Loading, toastError, toastOk, useAsync } from "../ui";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const usd = (n: number) => `$${n.toFixed(2)}`;
const KEY_NAME: Record<string, string> = { "anthropic-1": "AI key 1", "anthropic-2": "AI key 2" };
const keyName = (label: string) => KEY_NAME[label] ?? label;

/** Warning + "Request more" when every AI key has reached its monthly limit. Renders nothing otherwise. */
export function AiBudgetBanner({ reached }: { reached: boolean | undefined }) {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("20");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const s = useAsync<AiBudgetState | null>(() => (reached ? api.aiBudget() : Promise.resolve(null)), [reached]);
  if (!reached) return null;
  const pending = s.data?.requests.find((r) => r.status === "pending");
  const send = async () => {
    const n = Number(amount);
    if (!Number.isFinite(n) || n < 1 || n > 1000) { toastError(new Error("Enter an amount between $1 and $1,000")); return; }
    setBusy(true);
    try { await api.requestAiBudget({ amountUsd: n, ...(note.trim() ? { note: note.trim() } : {}) }); toastOk("Request sent", "An admin has been notified."); setOpen(false); setNote(""); s.reload(); }
    catch (e) { toastError(e, "Could not send the request"); } finally { setBusy(false); }
  };
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm" role="status">
      <span className="min-w-0 flex-1">
        <span className="font-medium">AI spend limit reached.</span>{" "}
        Research is paused until an admin approves more{s.data ? ` (${s.data.keys.map((k) => `${keyName(k.label)}: ${usd(k.spentUsd)} of ${usd(k.limitUsd)}`).join(", ")})` : ""}.
      </span>
      {pending
        ? <Badge tone="info">Requested {usd(pending.amountUsd)} · waiting for an admin</Badge>
        : <Button size="sm" onClick={() => setOpen(true)}>Request more</Button>}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Request more AI spend</DialogTitle>
            <DialogDescription>An admin is notified and approves or rejects it. Research starts again as soon as it is approved.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="aib-amount">Amount (USD)</Label>
              <Input id="aib-amount" type="number" inputMode="decimal" min={1} max={1000} value={amount} onChange={(e) => setAmount(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="aib-note">Why (optional)</Label>
              <Input id="aib-note" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. research the 74 held senior leads" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
            <Button onClick={() => void send()} disabled={busy}>{busy && <Loader2 className="animate-spin" />} Send request</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function RequestRow({ r, onDone }: { r: AiBudgetRequest; onDone: () => void }) {
  const [amount, setAmount] = useState(String(r.amountUsd));
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const decide = async (decision: "approve" | "reject") => {
    const n = Number(amount);
    if (decision === "approve" && (!Number.isFinite(n) || n <= 0 || n > 1000)) { toastError(new Error("Enter an amount between $1 and $1,000")); return; }
    setBusy(decision);
    try {
      const out = await api.decideAiBudget(r.id, decision === "approve" ? { decision, amountUsd: n } : { decision });
      toastOk(decision === "approve" ? `Approved: limit is now ${usd(out.newLimitUsd ?? 0)}` : "Request rejected");
      onDone();
    } catch (e) { toastError(e, "Could not save the decision"); } finally { setBusy(null); }
  };
  return (
    <TableRow>
      <TableCell data-label="Who">{r.byName ?? r.by}<div className="text-xs text-muted-foreground">{fmtDate(r.at)}</div></TableCell>
      <TableCell data-label="Key">{keyName(r.label)}</TableCell>
      <TableCell data-label="Why" className="text-xs text-muted-foreground">{r.note ?? "No reason given"}</TableCell>
      <TableCell data-label="Amount">
        {r.status === "pending"
          ? <Input className="h-8 w-24" type="number" inputMode="decimal" min={1} max={1000} value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={`Amount to approve for ${r.byName ?? r.by}`} />
          : usd(r.amountUsd)}
      </TableCell>
      <TableCell data-label="Decision">
        {r.status === "pending" ? (
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void decide("approve")} disabled={busy !== null}>{busy === "approve" ? <Loader2 className="animate-spin" /> : <Check />} Approve</Button>
            <Button size="sm" variant="outline" onClick={() => void decide("reject")} disabled={busy !== null}>{busy === "reject" ? <Loader2 className="animate-spin" /> : <X />} Reject</Button>
          </div>
        ) : <Badge tone={r.status === "approved" ? "ok" : "neutral"}>{r.status === "approved" ? "Approved" : "Rejected"}</Badge>}
      </TableCell>
    </TableRow>
  );
}

function LimitCell({ label, limitUsd, onSaved }: { label: string; limitUsd: number; onSaved: () => void }) {
  const [val, setVal] = useState(String(limitUsd));
  const [busy, setBusy] = useState(false);
  const changed = Number(val) !== limitUsd;
  const save = async () => {
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0 || n > 10000) { toastError(new Error("Enter a limit between $0 and $10,000")); return; }
    setBusy(true);
    try { await api.setAiLimit(label, n); toastOk(`${keyName(label)} limit set to ${usd(n)} a month`); onSaved(); }
    catch (e) { toastError(e, "Could not save the limit"); } finally { setBusy(false); }
  };
  return (
    <div className="flex items-center gap-2">
      <span className="text-muted-foreground">$</span>
      <Input className="h-8 w-24" type="number" inputMode="decimal" min={0} max={10000} value={val} onChange={(e) => setVal(e.target.value)} aria-label={`Monthly limit for ${keyName(label)}`} />
      <Button size="sm" variant="outline" onClick={() => void save()} disabled={!changed || busy}>{busy && <Loader2 className="animate-spin" />} Save</Button>
    </div>
  );
}

/** Admin page: each AI key's spend this month, its limit, and requests for more. */
export function AiBudgetAdmin() {
  const s = useAsync<AiBudgetState>(() => api.aiBudget(), []);
  const pending = s.data?.requests.filter((r) => r.status === "pending") ?? [];
  const decided = s.data?.requests.filter((r) => r.status !== "pending").slice(0, 8) ?? [];
  return (
    <Card className="mb-8">
      <CardHeader>
        <CardTitle>AI spend limit per API key</CardTitle>
        <CardDescription>
          Each AI key stops at its monthly limit (estimated from usage, {s.data?.month ?? "this month"}). When every key is at its limit, research pauses and people can ask for more here.
          Apollo, Clay and the rest of the app are not affected.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <ErrorBox error={s.error} onRetry={s.reload} />
        {s.loading && !s.data ? <Loading rows={2} /> : s.data && (
          <>
            {s.data.keys.length === 0 ? <p className="text-sm text-muted-foreground">No AI API key is configured.</p> : (
              <Table>
                <TableHeader><TableRow><TableHead>Key</TableHead><TableHead>Spent this month</TableHead><TableHead>Monthly limit</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
                <TableBody>
                  {s.data.keys.map((k) => (
                    <TableRow key={k.label}>
                      <TableCell data-label="Key" className="font-medium">{keyName(k.label)}</TableCell>
                      <TableCell data-label="Spent this month">{usd(k.spentUsd)}</TableCell>
                      <TableCell data-label="Monthly limit"><LimitCell key={`${k.label}:${k.limitUsd}`} label={k.label} limitUsd={k.limitUsd} onSaved={s.reload} /></TableCell>
                      <TableCell data-label="Status">{k.blocked ? <Badge tone="danger">At its limit</Badge> : <Badge tone="ok">{usd(Math.max(k.limitUsd - k.spentUsd, 0))} left</Badge>}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            <div>
              <h3 className="mb-2 text-sm font-medium">Requests for more {pending.length > 0 && <Badge tone="warn" className="ml-1">{pending.length} waiting</Badge>}</h3>
              {pending.length + decided.length === 0 ? <p className="text-sm text-muted-foreground">No requests yet.</p> : (
                <Table>
                  <TableHeader><TableRow><TableHead>Who</TableHead><TableHead>Key</TableHead><TableHead>Why</TableHead><TableHead>Amount</TableHead><TableHead>Decision</TableHead></TableRow></TableHeader>
                  <TableBody>{[...pending, ...decided].map((r) => <RequestRow key={r.id} r={r} onDone={s.reload} />)}</TableBody>
                </Table>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
