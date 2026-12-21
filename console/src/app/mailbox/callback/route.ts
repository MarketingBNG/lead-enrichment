/**
 * Google's OAuth redirect target for "Connect my Gmail" (set GMAIL_OAUTH_REDIRECT_URI to https://<console host>/mailbox/callback).
 * The code and state never reach page JavaScript, browser history or a Referer: they are handed to the service server to server
 * (through the same signed /sapi proxy, in-process), and the browser gets a 303 to a plain /mailbox?result=<outcome>.
 * Responses carry Cache-Control: no-store and Referrer-Policy: no-referrer.
 */
import { NextResponse } from "next/server";
import { GET as proxy } from "../../sapi/[...path]/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Outcomes the page knows how to explain; anything else is "failed". */
const KNOWN = new Set(["connected", "denied", "bad_state", "scope", "no_refresh_token", "wrong_account", "unconfirmed", "not_allowed", "not_enabled", "no_email"]);

function done(req: Request, result: string): Response {
  const res = NextResponse.redirect(new URL(`/mailbox?result=${KNOWN.has(result) ? result : "failed"}`, req.url), 303);
  res.headers.set("Cache-Control", "no-store");
  res.headers.set("Referrer-Policy", "no-referrer");
  return res;
}

export async function GET(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  if (q.get("error")) return done(req, q.get("error") === "access_denied" ? "denied" : "failed");
  const code = q.get("code"), state = q.get("state");
  if (!code || !state) return done(req, "bad_state");
  const inner = new Request(new URL("/sapi/mailbox/oauth/callback", req.url), {
    method: "POST",
    headers: { "content-type": "application/json", ...(req.headers.get("cookie") ? { cookie: req.headers.get("cookie")! } : {}) },
    body: JSON.stringify({ code, state }),
  });
  const r = await proxy(inner, { params: Promise.resolve({ path: ["mailbox", "oauth", "callback"] }) }).catch(() => null);
  if (!r) return done(req, "failed");
  if (r.ok) return done(req, "connected");
  const body = await r.json().catch(() => ({})) as { error?: string };
  return done(req, body.error ?? "failed");
}
