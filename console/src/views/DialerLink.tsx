import { useEffect, useState } from "react";
import { Loader2, Send } from "lucide-react";
import { api } from "../api";
import type { DialerLinkView } from "../types";
import { Badge, ErrorBox, fmtDate, Loading, toastError, toastOk, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DialerHealthCard } from "./DialerHealth";

/** Admin: instant updates to the dialer (UIC Dialer) when a lead is given to a rep, moved to another rep, or closed. */
export function DialerLinkPage() {
  const q = useAsync(() => api.dialerLink(), []);
  const [view, setView] = useState<DialerLinkView | null>(null);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [test, setTest] = useState<{ status: number; ok: boolean; body: string } | null>(null);
  // The address box is filled from the server once; a reload (after a test) must not wipe an unsaved edit.
  const [filled, setFilled] = useState(false);
  useEffect(() => { if (q.data) { setView(q.data); if (!filled) { setUrl(q.data.url ?? ""); setFilled(true); } } }, [q.data, filled]);

  const save = async (what: string, body: Parameters<typeof api.saveDialerLink>[0]) => {
    setBusy(what);
    try { const v = await api.saveDialerLink(body); setView(v); setUrl(v.url ?? ""); if (what === "token") setToken(""); toastOk("Saved"); }
    catch (e) { toastError(e, "Could not save"); }
    finally { setBusy(null); }
  };
  const sendTest = async () => {
    setBusy("test"); setTest(null);
    try { setTest(await api.testDialerLink()); q.reload(); }
    catch (e) { toastError(e, "Could not send the test event"); }
    finally { setBusy(null); }
  };

  return (
    <>
    <section aria-labelledby="dialerlink-h" className="mb-8">
      <h2 id="dialerlink-h" className="mb-1 text-lg font-semibold tracking-tight">Dialer link</h2>
      <p className="mb-4 text-sm text-muted-foreground">
        Tells the dialer the moment a lead is given to a rep, moved to another rep, or closed, so it reaches the rep within seconds.
        Copy the address and token from the dialer: Settings → Sales OS → Instant updates.
      </p>
      <ErrorBox error={q.error} onRetry={q.reload} />
      {q.error ? null : !view ? <Loading label="Loading the dialer link" rows={2} /> : (
        <Card className="grid gap-4 p-4 sm:p-6">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="min-w-0">
              <Label htmlFor="dl-url">Dialer update address (URL)</Label>
              <div className="mt-1.5 flex gap-2">
                <Input id="dl-url" type="url" className="min-w-0" placeholder="https://calls.example.com/v1/sales-os/events" value={url} onChange={(e) => setUrl(e.target.value)} />
                <Button variant="outline" className="shrink-0" disabled={busy !== null || url.trim() === (view.url ?? "")} onClick={() => void save("url", { url: url.trim() || null })}>
                  {busy === "url" ? <Loader2 className="animate-spin" /> : null} Save
                </Button>
              </div>
            </div>
            <div className="min-w-0">
              <Label htmlFor="dl-token">Token</Label>
              <div className="mt-1.5 flex gap-2">
                <Input id="dl-token" type="password" autoComplete="off" className="min-w-0" value={token} onChange={(e) => setToken(e.target.value)}
                  placeholder={view.token.set ? `Saved (…${view.token.hint})` : "Paste the dialer's token"} />
                <Button variant="outline" className="shrink-0" disabled={busy !== null || !token.trim()} onClick={() => void save("token", { token: token.trim() })}>
                  {busy === "token" ? <Loader2 className="animate-spin" /> : null} Save
                </Button>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">Kept on the Sales OS server and never shown again.{view.token.set ? " Paste a new one to replace it." : ""}</p>
            </div>
          </div>
          <div className="flex items-start gap-2">
            <Checkbox id="dl-on" className="mt-0.5" checked={view.enabled} disabled={busy !== null || (!view.enabled && (!view.url || !view.token.set))}
              onCheckedChange={(v) => void save("enabled", { enabled: v === true })} />
            <div>
              <Label htmlFor="dl-on">Send instant updates to the dialer</Label>
              <p className="text-xs text-muted-foreground">{!view.url || !view.token.set ? "Save the address and token first." : "A failed send is tried again later; it never holds up allocation."}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" disabled={busy !== null || !view.url || !view.token.set} onClick={() => void sendTest()}>
              {busy === "test" ? <Loader2 className="animate-spin" /> : <Send />} Send test event
            </Button>
            {view.token.set && (
              <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void save("remove", { token: null })}>Remove token</Button>
            )}
          </div>
          {test && (
            <p role="status" className={test.ok ? "text-sm text-success" : "text-sm text-destructive"}>
              {test.ok ? `The dialer took the test event (${test.status}).` : test.status ? `The dialer refused the test (code ${test.status}). Check the address and token.` : "No answer from the dialer. Check the address and that the dialer is running."}
              {test.body ? <span className="block break-all font-mono text-xs text-muted-foreground">{test.body}</span> : null}
            </p>
          )}
          {view.lastSend && (
            <p className="text-xs text-muted-foreground">
              Last send: {fmtDate(view.lastSend.at)} · {view.lastSend.event}{view.lastSend.leadId ? ` · lead ${view.lastSend.leadId}` : ""} ·{" "}
              <Badge tone={view.lastSend.ok ? "ok" : "warn"}>{view.lastSend.ok ? "accepted" : view.lastSend.status ? `refused (code ${view.lastSend.status})` : "no answer"}</Badge>
              {view.lastSend.error && !view.lastSend.ok ? <span className="break-all"> {view.lastSend.error}</span> : null}
            </p>
          )}
        </Card>
      )}
    </section>
    {view && <DialerHealthCard reloadKey={`${view.enabled}|${view.url}|${view.token.set}|${view.lastSend?.at ?? ""}`} />}
    </>
  );
}
