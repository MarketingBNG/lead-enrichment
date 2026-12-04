/**
 * Free check that a lead's website is a real, live company site (no AI call):
 *   dead        = the domain does not resolve, nothing listens there, the home page answers 404/410, or the host shows "Account Suspended"
 *   parked      = a "domain for sale" / parking page (the company does not own or use it)
 *   coming_soon = a "launching soon" / under-construction placeholder (a brand-new business)
 *   live        = anything else
 *   unknown     = the check could not decide (timeout, bot wall, 403)
 */
import { assertPublicUrl, pinnedFetch } from "./website.js";
export type SiteStatus = "live" | "dead" | "parked" | "coming_soon" | "unknown";
export interface SiteCheck { status: SiteStatus; url: string; httpStatus?: number; checkedAt: string; note?: string }

// GoDaddy's for-sale pages are a near-empty page whose only content is a redirect to "/lander".
const PARKED = /domain (name )?(is |may be )?for sale|buy this domain|this domain (is|may be) for sale|make an offer|parked (free|domain)|domain parking|sedoparking|parkingcrew|bodis\.com|afternic|dan\.com\/buy|hugedomains|godaddy\.com\/domainsearch|is available for purchase|location\.href\s*=\s*["']\/lander["']/i;
/** The host shows its "Account Suspended" page (cPanel and the like): the company's site is not running. */
const SUSPENDED = /<title>\s*account suspended\s*<\/title>|cgi-sys\/suspendedpage|this account has been suspended/i;
const COMING_SOON = /coming soon|launching soon|under construction|site is under maintenance|opening soon|website is coming|stay tuned/i;

export function normalizeSiteUrl(website: string | null | undefined): string | undefined {
  const w = (website ?? "").trim();
  if (!w || /\s/.test(w)) return undefined;
  const url = /^https?:\/\//i.test(w) ? w : `https://${w}`;
  try { const u = new URL(url); return u.hostname.includes(".") ? u.toString() : undefined; } catch { return undefined; }
}

/** Classify a fetched page (exported for tests). */
export function classifyPage(httpStatus: number, html: string): SiteStatus {
  if (httpStatus === 404 || httpStatus === 410) return "dead";
  // 5xx is often a bot wall or a busy server on a real site: inconclusive, not dead.
  if (httpStatus === 401 || httpStatus === 403 || httpStatus === 429 || httpStatus >= 500) return "unknown";
  const text = html.slice(0, 200_000);
  if (PARKED.test(text)) return "parked";
  if (SUSPENDED.test(text)) return "dead";
  // A placeholder: the phrase is there and the page has almost no other content.
  const visible = text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (COMING_SOON.test(visible) && visible.length < 1500) return "coming_soon";
  return "live";
}

export async function checkSite(website: string | null | undefined, now: Date, fetchFn: typeof fetch = fetch, timeoutMs = 10_000): Promise<SiteCheck | undefined> {
  const url = normalizeSiteUrl(website);
  if (!url) return undefined;
  let first = await checkOne(url, now, fetchFn, timeoutMs);
  // A deep link ("/home", "/about-us.html") that 404s says nothing about the company's site: check the home page instead.
  const u = new URL(url);
  if (first.status === "dead" && first.httpStatus !== undefined && (u.pathname.length > 1 || u.search)) {
    const root = await checkOne(`${u.protocol}//${u.host}/`, now, fetchFn, timeoutMs);
    if (root.status !== "dead") return root;
    first = root;
  }
  // Many sites answer only on www (the bare domain has no DNS record): try www before calling a bare domain dead.
  const host = new URL(url).hostname;
  if (first.status === "dead" && !host.startsWith("www.") && host.split(".").length >= 2) {
    const www = await checkOne(url.replace(`//${host}`, `//www.${host}`), now, fetchFn, timeoutMs);
    if (www.status !== "dead") return www;
  }
  return first;
}

async function checkOne(url: string, now: Date, fetchFn: typeof fetch, timeoutMs: number): Promise<SiteCheck> {
  const at = now.toISOString();
  const init = { signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "Mozilla/5.0 (compatible; SalesOS site check)", accept: "text/html" } };
  // The real fetch never reaches a private / internal address (lead-typed or AI-returned URLs): each hop is checked and the
  // connection is pinned to the checked IP. Injected fetches (tests) keep the plain behaviour.
  const guarded = fetchFn === globalThis.fetch;
  const pinned = guarded ? pinnedFetch() : fetchFn;
  const get = async (u: string): Promise<Response> => {
    if (!guarded) return fetchFn(u, { ...init, redirect: "follow" });
    let cur = u;
    for (let hop = 0; ; hop++) {
      await assertPublicUrl(cur);
      const res = await pinned(cur, { ...init, redirect: "manual" });
      const loc = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!loc || hop >= 5) return res;
      cur = new URL(loc, cur).toString();
    }
  };
  try {
    let res: Response;
    try { res = await get(url); } catch (e) {
      // https failed (bad certificate, no TLS): try plain http once before calling it dead.
      if (url.startsWith("https://")) res = await get(url.replace(/^https:/, "http:")); else throw e;
    }
    const html = (res.headers.get("content-type") ?? "").includes("html") || !res.headers.get("content-type") ? await res.text().catch(() => "") : "";
    return { status: classifyPage(res.status, html), url, httpStatus: res.status, checkedAt: at };
  } catch (err) {
    const msg = err instanceof Error ? `${err.name}: ${(err as { cause?: { code?: string } }).cause?.code ?? err.message}` : String(err);
    // Only "no such domain" and "nothing listening" mean nobody runs a site there. Timeouts, resets and TLS errors are what
    // bot walls and fussy servers produce on real sites: inconclusive.
    const gone = /ENOTFOUND|ECONNREFUSED/i.test(msg);
    return { status: gone ? "dead" : "unknown", url, checkedAt: at, note: msg.slice(0, 160) };
  }
}
