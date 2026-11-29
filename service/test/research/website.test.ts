import { describe, expect, it } from "vitest";
import { assertPublicUrl, htmlToText, isPrivateIp, readCompanySite, siteWorthOpening, subpageLinks } from "../../src/research/website.js";

const pub = async () => ["93.184.216.34"];
const page = (html: string, url: string, status = 200) =>
  ({ ok: status < 400, status, url, headers: new Headers({ "content-type": "text/html" }), text: async () => html }) as unknown as Response;

describe("company website reader", () => {
  it("skips junk, platform and private hosts", () => {
    for (const d of ["na.com", "nil.com", "google.com", "youtube.com", "localhost", "10.0.0.1", "wa.me", undefined]) expect(siteWorthOpening(d)).toBe(false);
    expect(siteWorthOpening("mygolftours.com")).toBe(true);
  });
  it("blocks private, loopback, link-local and metadata addresses (SSRF)", async () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) expect(isPrivateIp(ip)).toBe(true);
    expect(isPrivateIp("93.184.216.34")).toBe(false);
    await expect(assertPublicUrl("https://evil.example.com", async () => ["10.0.0.7"])).rejects.toThrow(/private/);
    await expect(assertPublicUrl("http://service/x")).rejects.toThrow(/internal/);
    await expect(assertPublicUrl("http://169.254.169.254/latest")).rejects.toThrow(/private/);
    await expect(assertPublicUrl("https://ok.example.com:5432", pub)).rejects.toThrow(/port/);
    await expect(assertPublicUrl("https://ok.example.com", pub)).resolves.toBeInstanceOf(URL);
  });
  it("does not fetch a domain that resolves to a private IP, and re-checks every redirect hop", async () => {
    let calls = 0;
    const f = (async () => { calls++; return page("<p>secret internal page with enough text to be read as a site</p>", "x"); }) as typeof fetch;
    expect(await readCompanySite(f, "x.attacker.com", 12_000, async () => ["127.0.0.1"])).toEqual([]);
    expect(calls).toBe(0);
    const hosts: string[] = [];
    const redir = (async (u: string | URL) => {
      hosts.push(String(u));
      if (String(u).includes("shop.example.com")) return ({ ok: false, status: 302, url: String(u), headers: new Headers({ location: "http://169.254.169.254/latest/meta-data" }), text: async () => "" }) as unknown as Response;
      return page("<p>metadata secret that must never be read into a prompt, long enough</p>", String(u));
    }) as typeof fetch;
    const lk = async (h: string) => (h.startsWith("169.") ? ["169.254.169.254"] : ["93.184.216.34"]);
    expect(await readCompanySite(redir, "shop.example.com", 12_000, lk)).toEqual([]);
    expect(hosts.some((h) => h.includes("169.254"))).toBe(false);
  });
  it("turns HTML into text and finds about/contact links on the same site only", () => {
    const html = `<title>My Golf Tours</title><script>x()</script><p>Golf tours &amp; travel</p>
      <a href="/about-us">About</a><a href="https://other.com/about">About</a><a href="/contact">Contact us</a><a href="/blog">Blog</a>`;
    expect(htmlToText(html)).toMatchObject({ title: "My Golf Tours", text: expect.stringContaining("Golf tours & travel") });
    expect(subpageLinks(html, new URL("https://mygolftours.com/"))).toEqual(["https://mygolftours.com/about-us", "https://mygolftours.com/contact"]);
  });
  it("reads home + about pages; returns nothing when the site does not load", async () => {
    const pages: Record<string, string> = {
      "https://mygolftours.com": `<title>My Golf Tours</title><p>India's best golf tour operator since 2002, a division of Maa Air Ticket Centre.</p><a href="/about">About</a>`,
      "https://mygolftours.com/about": `<p>Founded by Arun Iyer.</p>`,
    };
    const f = (async (u: string | URL) => {
      const k = String(u).replace(/\/$/, "");
      return pages[k] ? page(pages[k]!, k) : page("", k, 404);
    }) as typeof fetch;
    const out = await readCompanySite(f, "mygolftours.com", 12_000, pub);
    expect(out.map((p) => p.url)).toEqual(["https://mygolftours.com", "https://mygolftours.com/about"]);
    expect(out[1]!.text).toContain("Arun Iyer");
    const down = (async () => { throw new Error("ENOTFOUND"); }) as typeof fetch;
    expect(await readCompanySite(down, "deadsite.in")).toEqual([]);
    expect(await readCompanySite(undefined, "mygolftours.com")).toEqual([]);
  });
});

import { normalizeApolloPerson } from "../../src/enrichment/normalize.js";
describe("Apollo emails", () => {
  it("keeps personal and work email, drops locked placeholders", () => {
    expect(normalizeApolloPerson({ email: "dhiraj@linkzie.in", personal_emails: ["dhiraj.s@gmail.com"] })).toMatchObject({ email: "dhiraj@linkzie.in", personalEmail: "dhiraj.s@gmail.com" });
    expect(normalizeApolloPerson({ email: "email_not_unlocked@domain.com" }).email).toBeUndefined();
  });
});

describe("SSRF hardening (bugs 3, 13, 14)", () => {
  it("treats only 192.0.0.0/24 and 192.0.2.0/24 as reserved; WordPress.com 192.0.78.x is public", () => {
    expect(isPrivateIp("192.0.78.1")).toBe(false);
    expect(isPrivateIp("192.0.0.1")).toBe(true);
    expect(isPrivateIp("192.0.2.1")).toBe(true);
  });
  it("blocks IPv4 hidden in hex IPv6 forms, through assertPublicUrl", async () => {
    for (const u of ["http://[::ffff:169.254.169.254]/", "http://[::ffff:127.0.0.1]/", "http://[::127.0.0.1]/", "http://[64:ff9b::7f00:1]/", "http://[2002:a9fe:a9fe::1]/"]) {
      await expect(assertPublicUrl(u)).rejects.toThrow(/private/);
    }
    expect(isPrivateIp("::ffff:a9fe:a9fe")).toBe(true);
    expect(isPrivateIp("::ffff:5db8:d822")).toBe(false); // 93.184.216.34
    expect(isPrivateIp("2606:4700::1111")).toBe(false);
  });
  it("blocks a redirect hop to a hex-mapped metadata address", async () => {
    const hosts: string[] = [];
    const f = (async (u: string | URL) => {
      hosts.push(String(u));
      return ({ ok: false, status: 302, url: String(u), headers: new Headers({ location: "http://[::ffff:a9fe:a9fe]/latest/meta-data/" }), text: async () => "" }) as unknown as Response;
    }) as typeof fetch;
    expect(await readCompanySite(f, "shop.example.com", 12_000, pub)).toEqual([]);
    expect(hosts.some((h) => h.includes("a9fe"))).toBe(false);
  });
  it("pinned fetch refuses a host whose lookup answers private at connect time (rebinding)", async () => {
    const { pinnedFetch } = await import("../../src/research/website.js");
    await expect(pinnedFetch(async () => ["127.0.0.1"])("http://rebind.example.com/")).rejects.toThrow(/private/);
  });
});
