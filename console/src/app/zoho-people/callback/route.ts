/**
 * Zoho's OAuth redirect target for "Connect Zoho People" (ZOHO_PEOPLE_REDIRECT_URI = https://<console host>/zoho-people/callback).
 * The code and state are handed to the service server to server and never reach page JavaScript; the browser gets a 303 to
 * /allocation?people=<outcome>.
 */
import { GET as proxy } from "../../sapi/[...path]/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const KNOWN = new Set(["connected", "denied", "bad_state", "scope", "no_refresh_token", "unreadable", "wrong_region", "forbidden", "not_enabled"]);
// A relative address: behind the proxy req.url holds an internal host.
const done = (result: string): Response => new Response(null, { status: 303, headers: { Location: `/allocation?people=${KNOWN.has(result) ? result : "failed"}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });

export async function GET(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  if (q.get("error")) return done(q.get("error") === "access_denied" ? "denied" : "failed");
  const code = q.get("code"), state = q.get("state");
  if (!code || !state) return done("bad_state");
  const inner = new Request(new URL("/sapi/allocation/attendance/oauth/callback", req.url), {
    method: "POST",
    headers: { "content-type": "application/json", ...(req.headers.get("cookie") ? { cookie: req.headers.get("cookie")! } : {}) },
    body: JSON.stringify({ code, state, accountsServer: q.get("accounts-server") ?? undefined }),
  });
  const r = await proxy(inner, { params: Promise.resolve({ path: ["allocation", "attendance", "oauth", "callback"] }) }).catch(() => null);
  if (!r) return done("failed");
  if (r.ok) return done("connected");
  const body = await r.json().catch(() => ({})) as { error?: string };
  return done(body.error ?? "failed");
}
