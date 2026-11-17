import { describe, expect, it } from "vitest";
import { htmlToText, readCompanySite, siteWorthOpening, subpageLinks } from "../../src/research/website.js";

const page = (html: string, url: string, status = 200) =>
  ({ ok: status < 400, status, url, headers: new Headers({ "content-type": "text/html" }), text: async () => html }) as unknown as Response;

describe("company website reader", () => {
  it("skips junk, platform and private hosts", () => {
    for (const d of ["na.com", "nil.com", "google.com", "youtube.com", "localhost", "10.0.0.1", "wa.me", undefined]) expect(siteWorthOpening(d)).toBe(false);
    expect(siteWorthOpening("mygolftours.com")).toBe(true);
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
    const out = await readCompanySite(f, "mygolftours.com");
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
