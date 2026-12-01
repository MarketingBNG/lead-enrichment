/**
 * Proxy to the Sales OS service: /sapi/<path> -> SERVICE_URL/api/<path> (and, outside production,
 * /sapi/auth/* -> /auth/* for dev-login/logout). Adds x-user-email, x-user-name, x-auth-ts and
 * x-auth-sig = HMAC-SHA256(SERVICE_SHARED_SECRET, `${email}.${name}.${ts}`) hex for the signed-in Google user.
 * In development without a session, the dev session cookie is forwarded as-is.
 */
import { createHmac } from "node:crypto";
import { auth } from "@/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SERVICE_URL = (process.env.SERVICE_URL ?? "http://localhost:8080").replace(/\/+$/, "");
const DROP_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"]);

type Ctx = { params: Promise<{ path: string[] }> };

async function proxy(req: Request, ctx: Ctx): Promise<Response> {
  const { path } = await ctx.params;
  if (path.some((s) => s === "." || s === "..")) return Response.json({ error: "not_found" }, { status: 404 });
  const segs = path.map(encodeURIComponent);
  const isAuth = segs[0] === "auth";
  const isProd = process.env.NODE_ENV === "production";
  if (isAuth && isProd) return Response.json({ error: "not_found" }, { status: 404 });

  const target = new URL(`${SERVICE_URL}${isAuth ? "" : "/api"}/${segs.join("/")}`);
  target.search = new URL(req.url).search;

  const headers = new Headers();
  for (const h of ["accept", "content-type"]) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }

  const session = await auth();
  // Development only: AUTH_DISABLED=true signs every request as a fixed user, no Google sign-in needed.
  const authDisabled = !isProd && process.env.AUTH_DISABLED === "true";
  const email = session?.user?.email ?? (authDisabled ? (process.env.AUTH_DISABLED_EMAIL ?? "marketing@usaindiacfo.com") : undefined);
  if (email && !isAuth) {
    const secret = process.env.SERVICE_SHARED_SECRET;
    if (!secret) return Response.json({ error: "SERVICE_SHARED_SECRET is not configured" }, { status: 500 });
    const ts = String(Date.now());
    // Header values must be ByteString-safe: strip non-ASCII/control chars from the display name.
    const name = (session?.user?.name ?? "").replace(/[^ -~]/g, "").trim();
    headers.set("x-user-email", email);
    headers.set("x-user-name", name);
    headers.set("x-auth-ts", ts);
    headers.set("x-auth-sig", createHmac("sha256", secret).update(`${email}.${name}.${ts}`).digest("hex"));
  } else if (!isProd) {
    const cookie = req.headers.get("cookie");
    if (cookie) headers.set("cookie", cookie);
  } else {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? await req.arrayBuffer() : undefined,
      redirect: "manual",
      cache: "no-store",
    });
  } catch {
    return Response.json({ error: "service_unavailable" }, { status: 502 });
  }

  const out = new Headers();
  upstream.headers.forEach((v, k) => { if (!DROP_RESPONSE.has(k)) out.set(k, v); });
  // Development only: dev-login/logout set or clear the service session cookie.
  if (!isProd) for (const c of upstream.headers.getSetCookie()) out.append("set-cookie", c);
  const empty = upstream.status === 204 || upstream.status === 304 || req.method === "HEAD";
  return new Response(empty ? null : upstream.body, { status: upstream.status, headers: out });
}

export { proxy as GET, proxy as POST, proxy as PUT, proxy as PATCH, proxy as DELETE };
