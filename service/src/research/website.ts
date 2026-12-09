/**
 * Opens the lead's own website (home page, plus an About and a Contact page when linked) and returns plain text
 * for the research prompt. Small company sites often do not appear in web search, so research would wrongly say
 * "company not found". Free: plain HTTP GETs, no AI search. Public hostnames only; junk/placeholder domains skipped.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import http from "node:http";
import https from "node:https";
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

/** "&#NNN;" from a lead's site; an out-of-range number ("&#99999999;") is dropped instead of throwing. */
const codePoint = (n: string): string => { const c = Number(n); return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : ""; };
export function htmlToText(html: string): { title: string; text: string } {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").replace(/&#(\d+);/g, (_, n: string) => codePoint(n)).replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  const metaDesc = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i.exec(html)?.[1] ?? "";
  const body = html
    .replace(/<(script|style|noscript|svg|iframe|nav|header)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|section|footer|header)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n: string) => codePoint(n)).replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">")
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

export type HostLookup = (host: string) => Promise<string[]>;
const defaultLookup: HostLookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);
const MAX_REDIRECTS = 3;

/** Parses any IPv6 text (compressed, or with a dotted IPv4 tail) into 8 16-bit groups; null if malformed. */
function ipv6Groups(v: string): number[] | null {
  let s = v;
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (tail) {
    const o = tail.slice(1).map(Number);
    if (o.some((n) => n > 255)) return null;
    s = s.slice(0, tail.index) + ((o[0]! << 8) | o[1]!).toString(16) + ":" + ((o[2]! << 8) | o[3]!).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const g = [...head, ...Array<string>(fill).fill("0"), ...rest].map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN));
  return g.length === 8 && g.every((n) => !Number.isNaN(n)) ? g : null;
}

function isPrivateV4(a: number, b: number, c: number): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    || (a === 192 && b === 0 && (c === 0 || c === 2)) // 192.0.0.0/24 IETF + 192.0.2.0/24 TEST-NET-1 only; 192.0.64.0/18 is public (WordPress.com)
    || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

/** True for loopback, private, link-local (incl. cloud metadata 169.254.x), CGNAT, multicast, unspecified and IPv6 unique-local/link-local addresses, including IPv4 hidden inside IPv6 (mapped, compatible, NAT64, 6to4). */
export function isPrivateIp(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]!;
  if (isIP(v) === 4) { const [a, b, c] = v.split(".").map(Number) as [number, number, number]; return isPrivateV4(a, b, c); }
  if (isIP(v) === 6) {
    const g = ipv6Groups(v);
    if (!g) return true;
    const v4 = (hi: number, lo: number): boolean => isPrivateV4(hi >> 8, hi & 255, lo >> 8);
    if (g.slice(0, 5).every((x) => x === 0)) {
      if (g[5] === 0xffff) return v4(g[6]!, g[7]!); // ::ffff:a.b.c.d (dotted or hex) is judged as its IPv4
      if (g[5] === 0) return true; // ::/96: unspecified, loopback, IPv4-compatible
    }
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4(g[6]!, g[7]!); // NAT64
    if (g[0] === 0x2002) return v4(g[1]!, g[2]!); // 6to4 embeds the IPv4 in groups 1-2
    if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
    return (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xff00) === 0xff00;
  }
  return true; // not an IP at all: treat as unsafe
}

/** Throws unless the URL is plain http(s) on port 80/443 to a dotted public hostname whose every DNS answer is a public address. */
export async function assertPublicUrl(raw: string, lookup: HostLookup = defaultLookup): Promise<URL> {
  const u = new URL(raw);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("blocked: protocol");
  if (u.port && u.port !== "80" && u.port !== "443") throw new Error("blocked: port");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) { if (isPrivateIp(host)) throw new Error("blocked: private address"); return u; }
  if (!host.includes(".") || /(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/i.test(host)) throw new Error("blocked: internal hostname");
  const addrs = await lookup(host);
  if (addrs.length === 0 || addrs.some(isPrivateIp)) throw new Error("blocked: resolves to a private address");
  return u;
}

/** A Response for any status a server sends: new Response() throws on codes outside 200-599 (LinkedIn answers 999 to bots), so those become 502. */
export function safeResponse(body: Buffer, statusCode: number | undefined, headers: Headers): Response {
  const status = statusCode !== undefined && statusCode >= 200 && statusCode <= 599 ? statusCode : 502;
  return new Response(status === 204 || status === 205 || status === 304 ? null : new Uint8Array(body), { status, headers });
}

/**
 * fetch that connects to the address it validated: the socket's DNS lookup runs here, rejects private answers and hands the
 * chosen IP to the connection, so a second (rebinding) DNS answer can never reach the socket. Redirects are not followed (the caller does).
 */
export function pinnedFetch(lookup: HostLookup = defaultLookup): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const u = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const mod = u.protocol === "https:" ? https : http;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((val, k) => { headers[k] = val; });
    const req = mod.request(u, {
      method: "GET", headers, signal: init?.signal ?? undefined,
      lookup: ((host: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => {
        lookup(host).then((addrs) => {
          if (addrs.length === 0 || addrs.some(isPrivateIp)) return cb(new Error("blocked: resolves to a private address"));
          const address = addrs[0]!;
          if (opts?.all) cb(null, [{ address, family: isIP(address) }]); else cb(null, address, isIP(address));
        }, (e: unknown) => cb(e));
      }) as never,
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => { size += c.length; if (size <= MAX_BYTES) chunks.push(c); else res.destroy(); });
      const done = (): void => {
        // Runs in a socket event, not a promise: a throw here would be an uncaught exception that restarts the server.
        try {
          const h = new Headers();
          for (const [k, val] of Object.entries(res.headers)) if (val !== undefined) h.set(k, Array.isArray(val) ? val.join(", ") : val);
          resolve(safeResponse(Buffer.concat(chunks), res.statusCode, h));
        } catch (e) { reject(e); }
      };
      res.on("end", done); res.on("close", done); res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  })) as typeof fetch;
}

async function getPage(f0: typeof fetch, url: string, timeoutMs: number, lookup: HostLookup): Promise<{ url: string; html: string } | null> {
  // The production fetch is the global one: swap in the pinned one so the checked IP is the connected IP. Injected fetches (tests) are used as given.
  const f = f0 === globalThis.fetch ? pinnedFetch(lookup) : f0;
  try {
    let cur = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await assertPublicUrl(cur, lookup); // checked before every request, including each redirect hop
      const res = await f(cur, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "Mozilla/5.0 (compatible; LeadResearch/1.0)", accept: "text/html" } });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) return null;
        cur = new URL(loc, cur).toString();
        continue;
      }
      if (!res.ok || !/html/i.test(res.headers.get("content-type") ?? "html")) return null;
      const html = (await res.text()).slice(0, MAX_BYTES);
      return { url: cur, html };
    }
    return null;
  } catch { return null; }
}

export async function readCompanySite(f: typeof fetch | undefined, domain: string | undefined, timeoutMs = 12_000, lookup: HostLookup = defaultLookup): Promise<SitePages[]> {
  return (await readCompanySiteWithContacts(f, domain, timeoutMs, lookup)).pages;
}

/** Phone numbers (last 10 digits) and email addresses shown anywhere on the site's pages (full pages, tel:/mailto: links too). */
export interface SiteContacts { phones: string[]; emails: string[] }

/**
 * Whether the lead's site answered, and whether we could read it. A live site with almost no text is not "no business":
 * it is built from pictures (a scanned brochure) or drawn by JavaScript, which a plain page download cannot read.
 */
export interface SiteStatus {
  live: boolean;
  readable: boolean;
  /** Why a live site could not be read: its content is images, or it needs JavaScript. */
  why?: "images" | "script";
  /** The main content images (absolute URLs, logos and icons left out), for reading by the AI. */
  images: string[];
  url?: string;
}
/** Less readable text than this across the pages read: the site counts as unreadable. */
export const READABLE_CHARS = 200;
const MAX_IMAGES = 4;
const NOT_CONTENT_IMAGE = /(logo|icon|favicon|sprite|loader|spinner|avatar|flag|arrow|whatsapp|facebook|instagram|twitter|linkedin|youtube|pixel|blank|placeholder)/i;

/** Content images on a page (jpg, png, webp), in page order, without logos, icons and social buttons. */
export function contentImages(html: string, base: URL, max = MAX_IMAGES): string[] {
  const out: string[] = [];
  for (const tag of html.matchAll(/<img\b[^>]*>/gi)) {
    // Lazy-loaded images keep the real file in data-src (or data-lazy-src) and a placeholder in src.
    const attr = (name: string) => new RegExp(`\\s${name}\\s*=\\s*["']([^"']+)["']`, "i").exec(tag[0])?.[1]?.trim();
    const raw = [attr("data-src"), attr("data-lazy-src"), attr("src")].find((v) => v && !/^data:/i.test(v));
    if (!raw) continue;
    let u: URL;
    try { u = new URL(raw, base); } catch { continue; }
    if (u.protocol !== "https:" && u.protocol !== "http:") continue;
    let path = u.pathname;
    try { path = decodeURIComponent(path); } catch { /* a bad %-escape: test the raw path */ }
    if (!/\.(jpe?g|png|webp)$/i.test(u.pathname) || NOT_CONTENT_IMAGE.test(path)) continue;
    const s = u.toString();
    if (!out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

export function contactsIn(html: string): SiteContacts {
  const phones = new Set<string>(), emails = new Set<string>();
  // Numbers written with spaces, dashes, dots or brackets ("+91-78764 52608", "(415) 555-0100"), and tel: links.
  for (const m of html.matchAll(/(?:tel:)?\+?[\d][\d\s().-]{8,18}\d/g)) {
    const d = m[0].replace(/\D/g, "");
    if (d.length >= 10 && d.length <= 13) phones.add(d.slice(-10));
  }
  for (const m of html.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi)) emails.add(m[0].toLowerCase());
  return { phones: [...phones], emails: [...emails] };
}

/** The pages for research, plus the phones and emails on them (read from the full pages, not the shortened text). */
export async function readCompanySiteWithContacts(f: typeof fetch | undefined, domain: string | undefined, timeoutMs = 12_000,
  lookup: HostLookup = defaultLookup): Promise<{ pages: SitePages[]; contacts: SiteContacts; site: SiteStatus }> {
  const down: SiteStatus = { live: false, readable: false, images: [] };
  const none = { pages: [], contacts: { phones: [], emails: [] }, site: down };
  if (!f || !siteWorthOpening(domain)) return none;
  const home = (await getPage(f, `https://${domain}`, timeoutMs, lookup)) ?? (await getPage(f, `http://${domain}`, timeoutMs, lookup));
  if (!home) return none;
  const first = htmlToText(home.html);
  const homeImages = contentImages(home.html, new URL(home.url));
  // Almost no text on the home page: nothing to read as text, but the site is live (pictures, or drawn by JavaScript).
  if (first.text.length < 40) {
    return { pages: [], contacts: { phones: [], emails: [] }, site: { live: true, readable: false, why: homeImages.length ? "images" : "script", images: homeImages, url: home.url } };
  }
  const pages: SitePages[] = [{ url: home.url, title: first.title, text: first.text.slice(0, PAGE_CHARS) }];
  const phones = new Set<string>(), emails = new Set<string>();
  const collect = (html: string) => { const c = contactsIn(html); c.phones.forEach((p) => phones.add(p)); c.emails.forEach((e) => emails.add(e)); };
  collect(home.html);
  const subs = await Promise.all(subpageLinks(home.html, new URL(home.url)).map((u) => getPage(f, u, timeoutMs, lookup)));
  const images = [...homeImages];
  for (const s of subs) {
    if (!s) continue;
    const t = htmlToText(s.html);
    collect(s.html);
    pages.push({ url: s.url, title: t.title, text: t.text.slice(0, PAGE_CHARS) });
    for (const u of contentImages(s.html, new URL(s.url))) if (images.length < MAX_IMAGES && !images.includes(u)) images.push(u);
  }
  let left = TOTAL_CHARS;
  const kept = pages.map((p) => { const text = p.text.slice(0, Math.max(0, left)); left -= text.length; return { ...p, text }; }).filter((p) => p.text);
  const readable = kept.reduce((n, p) => n + p.text.length, 0) >= READABLE_CHARS;
  return {
    pages: kept,
    contacts: { phones: [...phones], emails: [...emails] },
    site: readable ? { live: true, readable: true, images: [], url: home.url } : { live: true, readable: false, why: images.length ? "images" : "script", images, url: home.url },
  };
}

/** The lead's own phone/mobile (last 10 digits) or email is shown on their own website: they are that business's contact. */
export function leadContactOnSite(lead: { phone?: string | null; mobile?: string | null; email?: string | null }, c: SiteContacts): { phone: boolean; email: boolean } {
  const mine = [lead.phone, lead.mobile].map((p) => (p ?? "").replace(/\D/g, "")).filter((d) => d.length >= 10).map((d) => d.slice(-10));
  const email = (lead.email ?? "").trim().toLowerCase();
  return { phone: mine.some((p) => c.phones.includes(p)), email: !!email && c.emails.includes(email) };
}
