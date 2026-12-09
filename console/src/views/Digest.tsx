import { useEffect, useState } from "react";
import { Eye, Loader2, Send } from "lucide-react";
import { api } from "../api";
import type { DigestView } from "../types";
import { Badge, ErrorBox, fmtDate, Loading, toastError, toastOk, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Admin: the manager's daily digest (with a weekly part on Mondays), posted to a manager-only chat channel. */
export function DigestPage() {
  const q = useAsync(() => api.digest(), []);
  const [view, setView] = useState<DigestView | null>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [sent, setSent] = useState<{ ok: boolean; status: number; error?: string } | null>(null);
  useEffect(() => { if (q.data) setView(q.data); }, [q.data]);

  const save = async (what: string, body: Parameters<typeof api.saveDigest>[0]) => {
    setBusy(what);
    try { setView(await api.saveDigest(body)); if (what === "url") setUrl(""); toastOk("Saved"); }
    catch (e) { toastError(e, "Could not save"); }
    finally { setBusy(null); }
  };
  const preview = async () => {
    setBusy("preview");
    try { setText((await api.digestPreview()).text); }
    catch (e) { toastError(e, "Could not build the digest"); }
    finally { setBusy(null); }
  };
  const sendNow = async () => {
    setBusy("send"); setSent(null);
    try { const r = await api.sendDigest(); setSent(r); setText(r.text); q.reload(); }
    catch (e) { toastError(e, "Could not send the digest"); }
    finally { setBusy(null); }
  };

  return (
    <section aria-labelledby="digest-h" className="mb-8">
      <h2 id="digest-h" className="mb-1 text-lg font-semibold tracking-tight">Manager digest</h2>
      <p className="mb-4 text-sm text-muted-foreground">
        A short summary posted every morning to a manager-only Cliq channel: yesterday&apos;s new and researched leads, untouched leads per
        owner and AI spend. Mondays add last week. No AI is used. In Cliq: open the channel, then Connectors → Incoming webhook, and copy its address.
      </p>
      <ErrorBox error={q.error} onRetry={q.reload} />
      {q.error ? null : !view ? <Loading label="Loading the digest settings" rows={2} /> : (
        <Card className="grid gap-4 p-4 sm:p-6">
          <div className="min-w-0 md:max-w-2xl">
            <Label htmlFor="dg-url">Cliq channel address (webhook)</Label>
            <div className="mt-1.5 flex gap-2">
              <Input id="dg-url" type="password" autoComplete="off" className="min-w-0" value={url} onChange={(e) => setUrl(e.target.value)}
                placeholder={view.url.set ? `Saved (${view.url.host} …${view.url.hint})` : "https://cliq.zoho.in/company/…/message?zapikey=…"} />
              <Button variant="outline" className="shrink-0" disabled={busy !== null || !url.trim()} onClick={() => void save("url", { url: url.trim() })}>
                {busy === "url" ? <Loader2 className="animate-spin" /> : null} Save
              </Button>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">It holds the channel&apos;s key, so it is kept on the server and never shown again.{view.url.set ? " Paste a new one to replace it." : ""}</p>
          </div>
          <div className="flex items-start gap-2">
            <Checkbox id="dg-on" className="mt-0.5" checked={view.enabled} disabled={busy !== null || (!view.enabled && !view.url.set)}
              onCheckedChange={(v) => void save("enabled", { enabled: v === true })} />
            <div>
              <Label htmlFor="dg-on">Send the digest every day at {view.hourIst}:00 India time</Label>
              <p className="text-xs text-muted-foreground">{view.url.set ? "Sent once a day; a failed send is tried again up to 3 times." : "Save the channel's address first."}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void preview()}>
              {busy === "preview" ? <Loader2 className="animate-spin" /> : <Eye />} Preview
            </Button>
            <Button variant="outline" size="sm" disabled={busy !== null || !view.url.set} onClick={() => void sendNow()}>
              {busy === "send" ? <Loader2 className="animate-spin" /> : <Send />} Send now
            </Button>
            {view.url.set && (
              <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void save("remove", { url: null })}>Remove address</Button>
            )}
          </div>
          {sent && (
            <p role="status" className={sent.ok ? "text-sm text-success" : "text-sm text-destructive"}>
              {sent.ok ? "Posted to the channel." : sent.status ? `Not posted: the channel refused it (code ${sent.status}). Check the address.` : "Not posted: no answer from the channel. Check the address."}
              {sent.error && !sent.ok ? <span className="block break-all font-mono text-xs text-muted-foreground">{sent.error}</span> : null}
            </p>
          )}
          {text !== null && (
            <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-3 font-sans text-sm">{text}</pre>
          )}
          {view.lastSend && (
            <p className="text-xs text-muted-foreground">
              Last send: {fmtDate(view.lastSend.at)}{view.lastSend.manual ? " (Send now)" : ""} ·{" "}
              <Badge tone={view.lastSend.ok ? "ok" : "warn"}>{view.lastSend.ok ? "delivered" : view.lastSend.status ? `failed (code ${view.lastSend.status})` : "no answer"}</Badge>
              {view.lastSend.error && !view.lastSend.ok ? <span className="break-words"> {view.lastSend.error}</span> : null}
            </p>
          )}
        </Card>
      )}
    </section>
  );
}
