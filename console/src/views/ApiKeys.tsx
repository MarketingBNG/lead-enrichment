import { useEffect, useState } from "react";
import { Copy, KeyRound, Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api, request } from "../api";
import type { ApiKey, ApiLogRow, Role } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, toastError, toastOk, useAsync, type Tone } from "../ui";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const ROLE_LABELS: Record<Role, string> = { salesperson: "Salesperson", manager: "Manager", ops_admin: "Admin" };
const ROLES = Object.keys(ROLE_LABELS) as Role[];
const LOG_PAGE = 50;

function keyState(k: ApiKey): { label: string; tone: Tone } {
  if (k.revokedAt) return { label: "Revoked", tone: "neutral" };
  if (k.expiresAt && Date.parse(k.expiresAt) <= Date.now()) return { label: "Expired", tone: "warn" };
  return { label: "Active", tone: "ok" };
}

/** Admin: keys other apps use to call Sales OS (like an Apollo or Clay key), and the log of every call made with one. */
export function ApiKeysPage() {
  const [tab, setTab] = useState("keys");
  const keys = useAsync(() => api.apiKeys(), []);
  const [createOpen, setCreateOpen] = useState(false);
  const [created, setCreated] = useState<(ApiKey & { key: string }) | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [deleting, setDeleting] = useState<ApiKey | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const revoke = async (k: ApiKey) => {
    setBusy(k.id);
    try { await api.revokeApiKey(k.id); toastOk("Key revoked", `"${k.name}" stops working now.`); keys.reload(); }
    catch (e) { toastError(e, "Could not revoke the key"); }
    finally { setBusy(null); }
  };
  const remove = async (k: ApiKey) => {
    setBusy(k.id);
    try {
      await request("DELETE", `/sapi/admin/api-keys/${encodeURIComponent(k.id)}`);
      toastOk("Key deleted", keyState(k).label === "Active" ? `"${k.name}" stopped working and is gone from the list.` : `"${k.name}" is gone from the list.`);
      keys.reload();
    }
    catch (e) { toastError(e, "Could not delete the key"); keys.reload(); } // e.g. already deleted in another tab: show the list as it is now
    finally { setBusy(null); }
  };

  return (
    <section aria-labelledby="apikeys-h" className="mb-8">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 id="apikeys-h" className="text-lg font-semibold tracking-tight">API keys</h2>
        <Button size="sm" onClick={() => setCreateOpen(true)}><Plus /> New key</Button>
      </div>
      <p className="mb-4 text-sm text-muted-foreground">
        Other apps can call Sales OS with a key, the way you use an Apollo or Clay key. They send it in the <code className="rounded bg-muted px-1 py-0.5 text-xs">x-api-key</code> header and can do what the key's role allows, except admin pages. Every call is logged.
      </p>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="mb-3">
          <TabsTrigger value="keys">Keys</TabsTrigger>
          <TabsTrigger value="log">Call log</TabsTrigger>
        </TabsList>
        <TabsContent value="keys">
          <ErrorBox error={keys.error} onRetry={keys.reload} />
          {keys.error ? null : keys.loading && !keys.data ? <Loading label="Loading API keys" /> : !keys.data?.length ? (
            <Empty action={<Button size="sm" onClick={() => setCreateOpen(true)}><Plus /> New key</Button>}>No API keys yet.</Empty>
          ) : (
            <Card className="overflow-hidden">
              <Table className="max-sm:block max-sm:[&_tbody]:block max-sm:[&_thead]:hidden">
                <TableHeader><TableRow>
                  <TableHead scope="col">Key</TableHead><TableHead scope="col">Access</TableHead>
                  <TableHead scope="col" className="hidden md:table-cell">Last used</TableHead><TableHead scope="col">Status</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {keys.data.map((k) => {
                    const st = keyState(k);
                    return (
                      <TableRow key={k.id} className="[&>td]:align-middle max-sm:flex max-sm:flex-col max-sm:gap-1 max-sm:p-3">
                        <TableCell className="min-w-0 max-sm:p-0">
                          <div className="font-medium break-words">{k.name}</div>
                          <div className="font-mono text-xs text-muted-foreground">{k.prefix}…</div>
                        </TableCell>
                        <TableCell className="min-w-0 max-sm:p-0">
                          <div className="text-sm">
                            {ROLE_LABELS[k.role]}
                            {k.actsAsEmail && <span className="text-muted-foreground"> · as <span className="break-all">{k.actsAsEmail}</span></span>}
                            {k.actsForAny && <span className="text-muted-foreground"> · for any person (x-act-as)</span>}
                          </div>
                          <div className="text-xs text-muted-foreground">{k.canSpend ? "Can spend credits" : "Cannot spend credits"} · {k.ratePerMin} calls/min{k.actsForAny ? " per person" : ""}{k.expiresAt ? ` · expires ${fmtDate(k.expiresAt)}` : ""}</div>
                        </TableCell>
                        <TableCell className="hidden whitespace-nowrap md:table-cell">{k.lastUsedAt ? fmtDate(k.lastUsedAt) : <span className="text-muted-foreground">Never</span>}</TableCell>
                        <TableCell className="max-sm:p-0 max-sm:pt-1">
                          <div className="flex items-center justify-between gap-2 sm:justify-start">
                            <Badge tone={st.tone}>{st.label}</Badge>
                            <div className="flex items-center gap-1">
                              {!k.revokedAt && (
                                <Button size="sm" variant="outline" className="h-7" disabled={busy === k.id} onClick={() => setRevoking(k)} aria-label={`Revoke ${k.name}`}>
                                  {busy === k.id ? <Loader2 className="animate-spin" /> : null} Revoke
                                </Button>
                              )}
                              <Button size="sm" variant="ghost" className="h-7 px-2 text-muted-foreground hover:text-destructive" disabled={busy === k.id}
                                onClick={() => setDeleting(k)} aria-label={`Delete ${k.name}`} title="Delete">
                                {busy === k.id && k.revokedAt ? <Loader2 className="animate-spin" /> : <Trash2 />}
                              </Button>
                            </div>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </Card>
          )}
        </TabsContent>
        <TabsContent value="log">{tab === "log" && <ApiLog keys={keys.data ?? []} />}</TabsContent>
      </Tabs>
      <CreateKeyDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={(k) => { setCreateOpen(false); setCreated(k); keys.reload(); }} />
      <ShowKeyDialog created={created} onClose={() => setCreated(null)} />
      <ConfirmDialog open={revoking !== null} onOpenChange={(o) => { if (!o) setRevoking(null); }} destructive title="Revoke key?" confirmLabel="Revoke"
        description={revoking ? `"${revoking.name}" stops working at once. Apps using it will be refused. This cannot be undone.` : ""}
        onConfirm={() => { if (revoking) void revoke(revoking); }} />
      <ConfirmDialog open={deleting !== null} onOpenChange={(o) => { if (!o) setDeleting(null); }} destructive title="Delete key?" confirmLabel="Delete"
        description={deleting ? (keyState(deleting).label === "Active"
          ? `"${deleting.name}" is still active: it stops working at once and apps using it will be refused. It is removed from the list; its calls stay in the call log. This cannot be undone.`
          : `"${deleting.name}" is removed from the list. Its calls stay in the call log. This cannot be undone.`) : ""}
        onConfirm={() => { if (deleting) void remove(deleting); }} />
    </section>
  );
}

function CreateKeyDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated: (k: ApiKey & { key: string }) => void }) {
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("manager");
  const [actsAs, setActsAs] = useState("");
  const [forAny, setForAny] = useState(false);
  const [canSpend, setCanSpend] = useState(false);
  const [rate, setRate] = useState("60");
  const [expires, setExpires] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>();
  useEffect(() => { if (open) { setName(""); setRole("manager"); setActsAs(""); setForAny(false); setCanSpend(false); setRate("60"); setExpires(""); setErr(undefined); } }, [open]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(undefined);
    try {
      const k = await api.createApiKey({
        name: name.trim(), role, canSpend,
        ...(forAny ? { actsForAny: true } : actsAs.trim() ? { actsAsEmail: actsAs.trim().toLowerCase() } : {}),
        ...(rate.trim() ? { ratePerMin: Number(rate) } : {}),
        ...(expires ? { expiresAt: expires } : {}),
      });
      onCreated(k);
    } catch (e2) { setErr(e2); }
    finally { setBusy(false); }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <form onSubmit={submit} aria-label="New API key">
          <DialogHeader>
            <DialogTitle>New API key</DialogTitle>
            <DialogDescription>For another app that needs to read or work on leads. You'll see the key once.</DialogDescription>
          </DialogHeader>
          <ErrorBox error={err} />
          <div className="my-4 grid gap-4">
            <div>
              <Label htmlFor="k-name">Name</Label>
              <Input id="k-name" required maxLength={60} placeholder="e.g. Zapier, Website form, Reports app" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="k-role">Role</Label>
              <Select value={role} onValueChange={(v) => setRole(v as Role)}>
                <SelectTrigger id="k-role" aria-label="Role"><SelectValue /></SelectTrigger>
                <SelectContent>{ROLES.map((r) => <SelectItem key={r} value={r}>{ROLE_LABELS[r]}</SelectItem>)}</SelectContent>
              </Select>
              <p className="mt-1 text-xs text-muted-foreground">The key can do what a person with this role can do, except admin pages.</p>
            </div>
            <div className="flex items-start gap-2">
              <Checkbox id="k-any" className="mt-0.5" checked={forAny} onCheckedChange={(v) => setForAny(v === true)} />
              <div>
                <Label htmlFor="k-any">Can act for any person</Label>
                <p className="text-xs text-muted-foreground">
                  For an app many people use that signs them in itself, like a dialer. It names the person on each call in the <code className="rounded bg-muted px-1 py-0.5">x-act-as</code> header. The call sees only what that person may see, never more than this role.
                </p>
              </div>
            </div>
            {!forAny && (
              <div>
                <Label htmlFor="k-as">Acts as {role === "salesperson" ? "(required)" : "(optional)"}</Label>
                <Input id="k-as" type="email" required={role === "salesperson"} placeholder="name@company.com" value={actsAs} onChange={(e) => setActsAs(e.target.value)} />
                <p className="mt-1 text-xs text-muted-foreground">The key sees this person's leads and allocation queue.</p>
              </div>
            )}
            <div className="flex items-start gap-2">
              <Checkbox id="k-spend" className="mt-0.5" checked={canSpend} onCheckedChange={(v) => setCanSpend(v === true)} />
              <div>
                <Label htmlFor="k-spend">Can spend credits</Label>
                <p className="text-xs text-muted-foreground">Research, enrich, reveal contacts, AI briefs, approve drafts (may send email) and set the lead owner in Zoho. The usual daily and monthly limits still apply.</p>
              </div>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label htmlFor="k-rate">Calls a minute</Label>
                <Input id="k-rate" type="number" inputMode="numeric" min={1} max={600} value={rate} onChange={(e) => setRate(e.target.value)} />
                {forAny && <p className="mt-1 text-xs text-muted-foreground">For each person the key acts for, not for the whole team.</p>}
              </div>
              <div>
                <Label htmlFor="k-exp">Expires (optional)</Label>
                <Input id="k-exp" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
              </div>
            </div>
          </div>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? <Loader2 className="animate-spin" /> : <KeyRound />} Create key</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ShowKeyDialog({ created, onClose }: { created: (ApiKey & { key: string }) | null; onClose: () => void }) {
  const copy = async () => {
    if (!created) return;
    try { await navigator.clipboard.writeText(created.key); toastOk("Key copied"); } catch (e) { toastError(e, "Could not copy"); }
  };
  return (
    <Dialog open={created !== null} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="break-words px-6 sm:pl-0">Copy the key for "{created?.name}"</DialogTitle>
          <DialogDescription>This is the only time it is shown. Store it in the other app's settings. If it is lost, revoke it and create a new one.</DialogDescription>
        </DialogHeader>
        <div className="my-3 flex min-w-0 items-center gap-2">
          <Input readOnly aria-label="API key" className="min-w-0 font-mono text-xs" value={created?.key ?? ""} onFocus={(e) => e.currentTarget.select()} />
          <Button type="button" size="sm" variant="outline" className="shrink-0" onClick={() => void copy()}><Copy /> Copy</Button>
        </div>
        <p className="text-xs text-muted-foreground">Send it as <code className="rounded bg-muted px-1 py-0.5">x-api-key: {created?.prefix}…</code> on calls to the Sales OS service <code className="rounded bg-muted px-1 py-0.5">/api/…</code>.</p>
        {created?.actsForAny && (
          <p className="text-xs text-muted-foreground">On each call, also send <code className="rounded bg-muted px-1 py-0.5">x-act-as: person@company.com</code> for the person the app signed in. Keep the key on the app's server, never in a phone app.</p>
        )}
        <DialogFooter><Button type="button" onClick={onClose}>Done</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const statusTone = (s: number): Tone => (s >= 500 ? "danger" : s >= 400 ? "warn" : "ok");

function ApiLog({ keys }: { keys: ApiKey[] }) {
  const [keyId, setKeyId] = useState("all");
  const [status, setStatus] = useState<"all" | "ok" | "error">("all");
  const [personInput, setPersonInput] = useState("");
  const [person, setPerson] = useState("");
  const [rows, setRows] = useState<ApiLogRow[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [err, setErr] = useState<unknown>();
  const [tick, setTick] = useState(0);
  const q = { ...(keyId !== "all" ? { keyId } : {}), ...(person ? { actedAs: person } : {}), ...(status !== "all" ? { status } : {}), limit: LOG_PAGE };

  // The person filter applies once typing pauses.
  useEffect(() => {
    const t = setTimeout(() => setPerson(personInput.trim().toLowerCase()), 400);
    return () => clearTimeout(t);
  }, [personInput]);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr(undefined);
    api.apiLog(q).then((r) => { if (alive) { setRows(r.rows); setNext(r.nextCursor); } }, (e) => alive && setErr(e)).finally(() => alive && setLoading(false));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyId, person, status, tick]);

  const loadMore = async () => {
    if (next === null) return;
    setMore(true);
    try { const r = await api.apiLog({ ...q, cursor: next }); setRows((x) => [...x, ...r.rows]); setNext(r.nextCursor); }
    catch (e) { toastError(e, "Could not load more"); }
    finally { setMore(false); }
  };

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Select value={keyId} onValueChange={setKeyId}>
          <SelectTrigger className="h-8 w-full sm:w-56" aria-label="Key"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All keys</SelectItem>
            {keys.map((k) => <SelectItem key={k.id} value={k.id}>{k.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <Input type="search" className="h-8 w-full sm:w-56" placeholder="Person's full email" aria-label="Calls made for this person"
          value={personInput} onChange={(e) => setPersonInput(e.target.value)} />
        <Select value={status} onValueChange={(v) => setStatus(v as typeof status)}>
          <SelectTrigger className="h-8 w-[calc(50%-0.25rem)] sm:w-36" aria-label="Result"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All results</SelectItem>
            <SelectItem value="ok">Succeeded</SelectItem>
            <SelectItem value="error">Failed</SelectItem>
          </SelectContent>
        </Select>
        <Button size="sm" variant="outline" className="h-8" onClick={() => setTick((t) => t + 1)} disabled={loading}>
          <RefreshCw className={loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">Calls are kept for 90 days. Request bodies and query strings are never stored. A call with a key that is not in the list shows as "Unknown key".</p>
      <ErrorBox error={err} onRetry={() => setTick((t) => t + 1)} />
      {err ? null : loading && !rows.length ? <Loading label="Loading the call log" /> : !rows.length ? <Empty>No calls yet.</Empty> : (
        <Card className="overflow-hidden">
          <Table className="max-sm:block max-sm:[&_tbody]:block max-sm:[&_thead]:hidden">
            <TableHeader><TableRow>
              <TableHead scope="col">When</TableHead><TableHead scope="col">Key</TableHead><TableHead scope="col">Call</TableHead>
              <TableHead scope="col">Result</TableHead><TableHead scope="col" className="hidden text-right md:table-cell">Time</TableHead>
            </TableRow></TableHeader>
            <TableBody className={loading ? "opacity-60" : undefined}>
              {rows.map((r) => (
                <TableRow key={r.seq} className="[&>td]:align-middle max-sm:flex max-sm:flex-wrap max-sm:items-center max-sm:gap-x-3 max-sm:gap-y-1 max-sm:p-3">
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground max-sm:p-0">{fmtDate(r.at)}</TableCell>
                  <TableCell className="min-w-0 max-sm:p-0">
                    {r.keyId ? (r.keyName ? <span className="text-sm">{r.keyName}</span>
                      : <span className="text-sm text-muted-foreground">Deleted key{r.keyPrefix ? <span className="font-mono text-xs"> {r.keyPrefix}…</span> : null}</span>)
                      : <span className="text-sm text-destructive">Unknown key{r.keyPrefix ? <span className="font-mono text-xs"> {r.keyPrefix}…</span> : null}</span>}
                    {r.actedAs && <div className="text-xs text-muted-foreground break-all">for {r.actedAs}</div>}
                  </TableCell>
                  <TableCell className="min-w-0 max-sm:w-full max-sm:p-0">
                    <span className="font-mono text-xs break-all"><span className="font-semibold">{r.method}</span> {r.path}</span>
                  </TableCell>
                  <TableCell className="whitespace-nowrap max-sm:p-0">
                    <Badge tone={statusTone(r.status)}>{r.status}{r.errorCode ? ` · ${r.errorCode}` : ""}</Badge>
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap text-right text-xs text-muted-foreground md:table-cell">{r.ms} ms</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      {next !== null && rows.length > 0 && (
        <div className="mt-3 flex justify-center">
          <Button size="sm" variant="outline" onClick={() => void loadMore()} disabled={more}>{more ? <Loader2 className="animate-spin" /> : null} Load more</Button>
        </div>
      )}
    </div>
  );
}
