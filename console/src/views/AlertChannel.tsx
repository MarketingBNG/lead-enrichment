import { useEffect, useState } from "react";
import { Loader2, Send } from "lucide-react";
import { api } from "../api";
import type { AlertChannelView } from "../types";
import { Badge, ErrorBox, fmtDate, Loading, toastError, toastOk, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Admin: where alerts (follow-ups due, allocation, stale records, budget warnings, failed events) are sent besides the bell. */
export function AlertChannelPage() {
  const q = useAsync(() => api.alertChannel(), []);
  const [view, setView] = useState<AlertChannelView | null>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [test, setTest] = useState<{ ok: boolean; status: number; error?: string } | null>(null);
  useEffect(() => { if (q.data) setView(q.data); }, [q.data]);

  const save = async (what: string, body: Parameters<typeof api.saveAlertChannel>[0]) => {
    setBusy(what);
    try { setView(await api.saveAlertChannel(body)); if (what === "url") setUrl(""); toastOk("Saved"); }
    catch (e) { toastError(e, "Could not save"); }
    finally { setBusy(null); }
  };
  const sendTest = async () => {
    setBusy("test"); setTest(null);
    try { setTest(await api.testAlertChannel()); q.reload(); }
    catch (e) { toastError(e, "Could not send the test alert"); }
    finally { setBusy(null); }
  };

  return (
    <section aria-labelledby="alerts-h" className="mb-8">
      <h2 id="alerts-h" className="mb-1 text-lg font-semibold tracking-tight">Alert channel</h2>
      <p className="mb-4 text-sm text-muted-foreground">
        Every alert shows in the bell. Add a Cliq channel to also post them there. A channel message reaches everyone in the channel, not one
        person. In Cliq: open the channel, then Connectors → Incoming webhook, and copy its address.
      </p>
      <ErrorBox error={q.error} onRetry={q.reload} />
      {q.error ? null : !view ? <Loading label="Loading the alert channel" rows={2} /> : (
        <Card className="grid gap-4 p-4 sm:p-6">
          <p className="flex flex-wrap items-center gap-2 text-sm" role="status">
            <Badge tone={view.sending ? "ok" : "warn"}>{view.sending ? "Posting to Cliq" : "Not posting to Cliq"}</Badge>
            <span>
              {view.sending
                ? `Alerts are posted to ${view.sending.host ?? "the channel"}${view.sending.source === "server" ? " (set on the server)" : ""}.`
                : "Alerts only show in the bell at the top of the page."}
            </span>
          </p>
          <div className="min-w-0 md:max-w-2xl">
            <Label htmlFor="al-url">Cliq channel address (webhook)</Label>
            <div className="mt-1.5 flex gap-2">
              <Input id="al-url" type="password" autoComplete="off" className="min-w-0" value={url} onChange={(e) => setUrl(e.target.value)}
                placeholder={view.url.set ? `Saved (${view.url.host} …${view.url.hint})` : "https://cliq.zoho.in/company/…/message?zapikey=…"} />
              <Button variant="outline" className="shrink-0" disabled={busy !== null || !url.trim()} onClick={() => void save("url", { url: url.trim() })}>
                {busy === "url" ? <Loader2 className="animate-spin" /> : null} Save
              </Button>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">It holds the channel&apos;s key, so it is kept on the server and never shown again.{view.url.set ? " Paste a new one to replace it." : ""}</p>
          </div>
          <div className="flex items-start gap-2">
            <Checkbox id="al-on" className="mt-0.5" checked={view.enabled} disabled={busy !== null || (!view.enabled && !view.url.set)}
              onCheckedChange={(v) => void save("enabled", { enabled: v === true })} />
            <div>
              <Label htmlFor="al-on">Post alerts to this channel</Label>
              <p className="text-xs text-muted-foreground">{view.url.set ? "A failed post never holds up the work that sent the alert." : "Save the channel's address first."}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" disabled={busy !== null || !view.sending} onClick={() => void sendTest()}>
              {busy === "test" ? <Loader2 className="animate-spin" /> : <Send />} Send test alert
            </Button>
            {view.url.set && (
              <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void save("remove", { url: null })}>Remove address</Button>
            )}
          </div>
          {test && (
            <p role="status" className={test.ok ? "text-sm text-success" : "text-sm text-destructive"}>
              {test.ok ? "The channel took the test alert." : test.status ? `The channel refused the test (code ${test.status}). Check the address.` : "No answer from the channel. Check the address."}
              {test.error && !test.ok ? <span className="block break-all font-mono text-xs text-muted-foreground">{test.error}</span> : null}
            </p>
          )}
          {view.lastSend && (
            <p className="text-xs text-muted-foreground">
              Last post: {fmtDate(view.lastSend.at)}{view.lastSend.test ? " (test)" : ""} ·{" "}
              <Badge tone={view.lastSend.ok ? "ok" : "warn"}>{view.lastSend.ok ? "delivered" : view.lastSend.status || "no answer"}</Badge>
              {view.lastSend.error && !view.lastSend.ok ? <span className="break-words"> {view.lastSend.error}</span> : null}
            </p>
          )}
        </Card>
      )}
    </section>
  );
}
