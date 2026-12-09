/**
 * A live company site with almost no text (a scanned brochure, a JavaScript app) is not "no business".
 * Dec 2026: emeraldelectric.in was ten brochure JPGs; the director's card with his email and phone was one of them, and research said
 * "could not identify a business".
 */
import { describe, expect, it, vi } from "vitest";

// Every test host resolves to a public address (no real DNS in tests).
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));

const { contentImages, readCompanySiteWithContacts } = await import("../../src/research/website.js");
const { buildResearchPrompt } = await import("../../src/adapters/llm/prompts.js");
const { researchPromptFor } = await import("../../src/research/handler.js");
const { setupEnrichment } = await import("../enrichment/helpers.js");
const { createAnthropicLlm } = await import("../../src/adapters/llm/anthropic.js");
const { z } = await import("zod");

const pub = async () => ["93.184.216.34"];
const page = (html: string, url: string, status = 200) =>
  ({ ok: status < 400, status, url, headers: new Headers({ "content-type": "text/html" }), text: async () => html }) as unknown as Response;
const site = (pages: Record<string, string>) => (async (u: string | URL) => {
  const k = String(u).replace(/\/$/, "");
  return pages[k] !== undefined ? page(pages[k]!, k) : page("", k, 404);
}) as typeof fetch;

const BROCHURE = `<html><head><title>Emerald Electric</title></head><body>
  <nav>Home About Us Our Services Contact Us</nav>
  <img src="images/logo.png"><img src="images/Company Profile_page-0001.jpg"><img src="images/Company Profile_page-0002.jpg">
  <img src="https://cdn.example.net/icons/whatsapp.png"><img src="images/Company Profile_page-0003.jpg"></body></html>`;
const SPA = `<html><head><title></title><script src="/app.js"></script></head><body><div id="root"></div></body></html>`;
const REAL = `<title>Acme Power</title><p>${"Acme Power makes industrial transformers in Pune for utilities and factories. ".repeat(8)}</p>`;

describe("site reader: live but unreadable", () => {
  it("a site made of pictures: live, unreadable because of images, with its main images (no logos or icons), spaces encoded", async () => {
    const out = await readCompanySiteWithContacts(site({ "https://brochure.in": BROCHURE }), "brochure.in", 12_000, pub);
    expect(out.site).toEqual({
      live: true, readable: false, why: "images", url: "https://brochure.in",
      images: ["https://brochure.in/images/Company%20Profile_page-0001.jpg", "https://brochure.in/images/Company%20Profile_page-0002.jpg", "https://brochure.in/images/Company%20Profile_page-0003.jpg"],
    });
  });
  it("a JavaScript-only site: live, unreadable because it needs JavaScript; a normal site is readable; a dead one is not live", async () => {
    expect((await readCompanySiteWithContacts(site({ "https://spa.in": SPA }), "spa.in", 12_000, pub)).site).toMatchObject({ live: true, readable: false, why: "script", images: [] });
    const ok = await readCompanySiteWithContacts(site({ "https://acmepower.in": REAL }), "acmepower.in", 12_000, pub);
    expect(ok.site).toMatchObject({ live: true, readable: true });
    expect(ok.pages).toHaveLength(1);
    const down = (async () => { throw new Error("ENOTFOUND"); }) as typeof fetch;
    expect((await readCompanySiteWithContacts(down, "gone.in", 12_000, pub)).site).toEqual({ live: false, readable: false, images: [] });
  });
  it("content images: jpg/png/webp only, at most 4, data-src too", () => {
    const html = `<img data-src="/a.webp"><img src="/b.gif"><img src="/c.jpg?v=2"><img src="/d.png"><img src="/e.jpeg"><img src="/f.jpg">`;
    expect(contentImages(html, new URL("https://x.in/"))).toEqual(["https://x.in/a.webp", "https://x.in/c.jpg?v=2", "https://x.in/d.png", "https://x.in/e.jpeg"]);
  });
  it("a lazy-loaded image (placeholder in src, file in data-src) is found; a bad %-escape in a file name never throws", () => {
    const lazy = `<img src="data:image/gif;base64,R0lGOD" data-src="/team/card.jpg"><img src="/uploads/50%off.jpg"><img src="/x%E0%A4.png">`;
    expect(contentImages(lazy, new URL("https://x.in/"))).toEqual(["https://x.in/team/card.jpg", "https://x.in/uploads/50%off.jpg", "https://x.in/x%E0%A4.png"]);
  });
  it("a readable site with a bad %-escape in an image still reads normally", async () => {
    const html = REAL + `<img src="/uploads/50%off.jpg">`;
    const out = await readCompanySiteWithContacts(site({ "https://acmepower.in": html }), "acmepower.in", 12_000, pub);
    expect(out.site).toMatchObject({ live: true, readable: true });
  });
});

describe("research prompt for an unreadable site", () => {
  const lead = (t: ReturnType<typeof setupEnrichment>, email: string) => {
    t.crm.addLead({ id: "E1", firstName: "Anjan", lastName: "Dixit", email, phone: "+91 86986 77779", country: "India", legacyStatus: "Follow-up" } as never);
    return t.deps.crm.getLead("E1");
  };

  it("pictures only: the images are read and given to research as a page of the site; the card's email and phone count as the lead's on its own site", async () => {
    const t = setupEnrichment({});
    (t.deps as { webFetch?: typeof fetch }).webFetch = site({ "https://emeraldelectric.in": BROCHURE.replace(/brochure/g, "emeraldelectric") });
    t.llm.setResponder("site_image_text", () => ({ readable: true, text: "Emerald Electric. Electrical contractors. Anjan Dixit, Consultant. director@emeraldelectric.in +91 8698677779" }));
    const built = await researchPromptFor(t.deps, (await lead(t, "director@emeraldelectric.in"))!);
    const call = t.llm.callsFor("site_image_text")[0]!;
    expect(call.images).toHaveLength(3);
    expect(built.p.prompt).toContain("Text read from the images on the site");
    expect(built.p.prompt).toContain("Anjan Dixit, Consultant");
    expect(built.p.prompt).not.toContain("company_website_note");
    expect(built.contactOnSite).toMatchObject({ email: true, phone: true });
    // Building the prompt again (batch submit, fill-in, re-research) reuses the text: no second paid call, same prompt.
    const again = await researchPromptFor(t.deps, (await t.deps.crm.getLead("E1"))!);
    expect(t.llm.callsFor("site_image_text")).toHaveLength(1);
    expect(again.p.prompt).toBe(built.p.prompt);
  });

  it("a photo with no real text (or a caption) is not taken as the company's site: research gets the unreadable note", async () => {
    const t = setupEnrichment({});
    (t.deps as { webFetch?: typeof fetch }).webFetch = site({ "https://photos-co.in": BROCHURE });
    t.llm.setResponder("site_image_text", () => ({ readable: false, text: "A photo of a factory building" }));
    const built = await researchPromptFor(t.deps, (await lead(t, "md@photos-co.in"))!);
    expect(built.p.prompt).not.toContain("Text read from the images on the site");
    expect(built.p.prompt).toContain("it is mostly pictures");
  });

  it("images that cannot be read, or a JavaScript site: research is told the site is live but unreadable", async () => {
    const t = setupEnrichment({});
    (t.deps as { webFetch?: typeof fetch }).webFetch = site({ "https://spa-co.in": SPA });
    const built = await researchPromptFor(t.deps, (await lead(t, "owner@spa-co.in"))!);
    expect(built.p.prompt).toContain("company_website_note");
    expect(built.p.prompt).toContain("probably built with JavaScript");
    expect(built.p.system).toContain("never conclude the company does not exist");
    expect(t.llm.callsFor("site_image_text")).toHaveLength(0);

    const t2 = setupEnrichment({});
    (t2.deps as { webFetch?: typeof fetch }).webFetch = site({ "https://brochure-co.in": BROCHURE });
    t2.llm.failNext("site_image_text", new Error("image too large"));
    const built2 = await researchPromptFor(t2.deps, (await lead(t2, "md@brochure-co.in"))!);
    expect(built2.p.prompt).toContain("it is mostly pictures");
    // The group failed, so the first image alone was tried once.
    expect(t2.llm.callsFor("site_image_text").map((c) => c.images?.length)).toEqual([3, 1]);
  });

  it("a readable site gets no note and no image call", () => {
    const p = buildResearchPrompt({ company: { name: "Acme" }, poc: { name: "A B" }, industryOptions: ["Other"], maxSearches: 3, today: "2026-12-09", website: [{ url: "https://acme.in", title: "Acme", text: "Acme makes things" }] });
    expect(p.prompt).not.toContain("company_website_note");
  });
});

describe("Anthropic adapter", () => {
  it("sends images as image blocks before the text", async () => {
    let sent: unknown;
    const llm = createAnthropicLlm({
      apiKey: "k", model: "claude-haiku-5-5", log: { info() {}, warn() {}, error() {} } as never,
      clientFactory: () => ({ messages: { create: async (p: { messages: unknown }) => { sent = p.messages; return { stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "tool_use", id: "t", name: "submit_output", input: { text: "x" } }] } as never; } } }),
    });
    await llm.structured({ task: "site_image_text", system: "s", prompt: "read", schema: z.object({ text: z.string() }), images: ["https://x.in/a.jpg"] });
    expect(sent).toEqual([{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://x.in/a.jpg" } }, { type: "text", text: "read" }] }]);
  });
});
