/**
 * Opens the lead's own website (home page, plus an About and a Contact page when linked) and returns plain text
 * for the research prompt. Small company sites often do not appear in web search, so research would wrongly say
 * "company not found". Free: plain HTTP GETs, no AI search. Public hostnames only; junk/placeholder domains skipped.
 */
import { isIP } from "node:net";
import { isPlatformDomain } from "../core/gate.js";

const JUNK_SITE = /^(na|nil|none|no|nowebsite|notyet|test|abc|xyz|example|anc|alp|domain|website|mail|gmail|yahoo|hotmail|outlook|rediffmail|nse|bse|google|youtube)\.[a-z.]+$/i;
const MAX_BYTES = 400_000;
const PAGE_CHARS = 2500;
const TOTAL_CHARS = 6000;

export interface SitePages { url: string; title: string; text: string }

export function siteWorthOpening(domain: string | undefined): domain is string {
  if (!domain || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(domain) || isIP(domain)) return false;
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(domain) || isPlatformDomain(domain) || JUNK_SITE.test(domain)) return false;
  return true;
}

export function htmlToText(html: string): { title: string; text: string } {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  const metaDesc = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i.exec(html)?.[1] ?? "";
  const body = html
    .replace(/<(script|style|noscript|svg|iframe|nav|header)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|section|footer|header)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n))).replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
  return { title, text: [metaDesc, body].filter(Boolean).join("\n") };
}

/** About/Contact/Team links on the same site, at most two. */
export function subpageLinks(html: string, base: URL): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = `${m[1]} ${m[2]!.replace(/<[^>]+>/g, " ")}`.toLowerCase();
    if (!/about|contact|team|who-we-are|leadership|founder/.test(label)) continue;
    try {
      const u = new URL(m[1]!, base);
      if (u.hostname.replace(/^www\./, "") !== base.hostname.replace(/^www\./, "") || !/^https?:$/.test(u.protocol)) continue;
      const s = u.toString();
      if (!out.includes(s) && s !== base.toString()) out.push(s);
    } catch { /* bad href */ }
    if (out.length >= 2) break;
  }
  return out;
}

async function getPage(f: typeof fetch, url: string, timeoutMs: number): Promise<{ url: string; html: string } | null> {
  try {
    const res = await f(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "Mozilla/5.0 (compatible; LeadResearch/1.0)", accept: "text/html" } });
    if (!res.ok || !/html/i.test(res.headers.get("content-type") ?? "html")) return null;
    const finalHost = new URL(res.url || url).hostname;
    if (isIP(finalHost) || /^localhost$/i.test(finalHost)) return null;
    const html = (await res.text()).slice(0, MAX_BYTES);
    return { url: res.url || url, html };
  } catch { return null; }
}

export async function readCompanySite(f: typeof fetch | undefined, domain: string | undefined, timeoutMs = 12_000): Promise<SitePages[]> {
  if (!f || !siteWorthOpening(domain)) return [];
  const home = (await getPage(f, `https://${domain}`, timeoutMs)) ?? (await getPage(f, `http://${domain}`, timeoutMs));
  if (!home) return [];
  const first = htmlToText(home.html);
  if (first.text.length < 40) return [];
  const pages: SitePages[] = [{ url: home.url, title: first.title, text: first.text.slice(0, PAGE_CHARS) }];
  const subs = await Promise.all(subpageLinks(home.html, new URL(home.url)).map((u) => getPage(f, u, timeoutMs)));
  for (const s of subs) {
    if (!s) continue;
    const t = htmlToText(s.html);
    pages.push({ url: s.url, title: t.title, text: t.text.slice(0, PAGE_CHARS) });
  }
  let left = TOTAL_CHARS;
  return pages.map((p) => { const text = p.text.slice(0, Math.max(0, left)); left -= text.length; return { ...p, text }; }).filter((p) => p.text);
}
