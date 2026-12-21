"use client";
/**
 * Connect my Gmail (per-user consent; read email headers only). Google's redirect goes to /mailbox/callback (a server route), which
 * hands the code to the service and sends the browser here with only ?result=<outcome>. Off unless MAILBOX_PROVIDER=gmail_oauth.
 */
import { useEffect, useRef, useState } from "react";
import { request } from "../api";
import { ErrorBox, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

interface Status { enabled: boolean; connected?: boolean; connectedAt?: string | null; scope?: string | null; coverage?: { state: string; coveredFrom?: string; coveredTo?: string; problem?: string } | null }
const GOOGLE = "https://accounts.google.com/";
const RESULT: Record<string, string> = {
  connected: "Connected. Sales OS can now read email headers (not the content) of your mailbox.",
  denied: "You did not allow access. Nothing was connected.",
  bad_state: "That connection link was invalid, expired or not yours. Start again.",
  scope: "Google granted a different permission than the one asked (read email headers only). Nothing was saved.",
  no_refresh_token: "Google did not return a long-lived grant. Nothing was saved; try again.",
  wrong_account: "The Google account you chose is not your own company mailbox. Nothing was saved.",
  unconfirmed: "Google did not confirm which account was connected, so nothing was saved. Try again in a minute.",
  not_allowed: "Only a salesperson's own company mailbox can be connected.",
  not_enabled: "Mailbox connection is not switched on for Sales OS.",
  no_email: "Your Sales OS account has no email address.",
  failed: "The connection did not complete. Nothing was connected; try again.",
};

export function MailboxPage() {
  const s = useAsync(() => request<Status>("GET", "/sapi/mailbox/connection"), []);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const handled = useRef(false);

  // The OAuth callback is handled server side (/mailbox/callback); this page only gets a plain outcome word, then tidies the address.
  useEffect(() => {
    if (handled.current || typeof window === "undefined") return;
    const r = new URLSearchParams(window.location.search).get("result");
    if (!r) return;
    handled.current = true;
    window.history.replaceState(null, "", "/mailbox");
    setResult(RESULT[r] ?? RESULT.failed!);
    if (r === "connected") s.reload();
  }, [s]);

  const connect = async () => {
    setBusy(true);
    try {
      const r = await request<{ url: string }>("POST", "/sapi/mailbox/connect");
      if (!r.url.startsWith(GOOGLE)) throw new Error("Unexpected consent address");
      window.location.assign(r.url);
    } catch (e) { toastError(e, "Could not start the connection"); setBusy(false); }
  };
  const disconnect = async () => {
    setBusy(true);
    try { const r = await request<{ note: string }>("DELETE", "/sapi/mailbox/connection"); setResult(r.note); toastOk("Mailbox disconnected"); s.reload(); }
    catch (e) { toastError(e, "Could not disconnect"); }
    finally { setBusy(false); }
  };

  return (
    <section aria-labelledby="mb-h">
      <PageHeader id="mb-h" title="My mailbox" />
      {s.loading && <Loading />}
      {s.error ? <ErrorBox error={s.error} onRetry={s.reload} /> : null}
      {s.data && !s.data.enabled && <Card><CardContent className="pt-6 text-sm text-muted-foreground">Mailbox connection is not switched on for Sales OS.</CardContent></Card>}
      {s.data?.enabled && (
        <Card>
          <CardHeader>
            <CardTitle>Gmail</CardTitle>
            <CardDescription>
              Lets the lead tracker see when you emailed a lead and when they replied. Sales OS reads only who an email was from and to, and
              when (no subject, no content), and never sends, changes or deletes mail. You can disconnect here, or remove "Sales OS" in your
              Google account's third-party access, at any time.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            {result && <p role="status" className="font-medium">{result}</p>}
            {s.data.connected
              ? <>
                  <p>Connected since {s.data.connectedAt ? new Date(s.data.connectedAt).toLocaleString() : "—"}.
                    {s.data.coverage?.coveredFrom ? ` Email read from ${new Date(s.data.coverage.coveredFrom).toLocaleDateString()} to ${new Date(s.data.coverage.coveredTo!).toLocaleString()}.` : " Not read yet."}</p>
                  <p className="text-xs text-muted-foreground">Disconnecting also revokes Sales OS at Google. Google's revoke removes everything you
                    granted to the Sales OS Google project (not only mailbox access); it does not affect anyone else.</p>
                  <Button variant="outline" disabled={busy} onClick={disconnect}>Disconnect</Button>
                </>
              : <>
                  {s.data.coverage?.problem && <p className="text-amber-700 dark:text-amber-400">{s.data.coverage.problem}</p>}
                  <Button disabled={busy} onClick={connect}>Connect my Gmail</Button>
                </>}
          </CardContent>
        </Card>
      )}
    </section>
  );
}
