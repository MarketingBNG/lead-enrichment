import { describe, it, expect } from "vitest";
import { addFreshNews, linkWasRead, locatePage, maybeFreshNews, monthsAgo, nameWords, openPage, plainText, ROUTINE_EVENT, FRESH_NEWS_VERSION, buildFreshNewsPrompt, ownFounding } from "../../src/research/fresh-news.js";
import { safeResponse } from "../../src/research/website.js";
import { makeTestDeps } from "../helpers/deps.js";
import type { LlmPort } from "../../src/ports/index.js";
import type { ResearchData } from "../../src/schemas/research.js";

const NOW = new Date("2026-12-09T10:00:00Z");
const pub = async () => ["93.184.216.34"];
const cfgOn = () => { const c = structuredClone(makeTestDeps().deps.config); c.enrichment.research.freshNews.enabled = true; return c; };
const html = (t: string) => `<html><head><title>x</title></head><body>${t}</body></html>`;
/** A fake web: url -> [status, body]. Anything else: 404. */
const web = (pages: Record<string, [number, string]>): typeof fetch => (async (u: any) => {
  const [status, body] = pages[String(u)] ?? [404, ""];
  return new Response(body, { status, headers: { "content-type": "text/html" } });
}) as unknown as typeof fetch;
const gemini = (events: any[], read: string[]): LlmPort => ({
  structured: async (a: any) => { a.onUsage?.({ inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20, webSearches: 2, requests: 1, model: "gemini-4-hydrogen" }); a.onSources?.(read.map((url) => ({ url, title: "" }))); return { events }; },
}) as unknown as LlmPort;
const baseData = (triggers: any[] = []): ResearchData => ({ company: { found: true, summary: "x" }, poc: { decisionMaker: "yes" }, triggers } as unknown as ResearchData);
const ev = (o: any) => ({ type: "funding", date: "2026-10", detail: "Raised a seed round.", url: "https://news.test/a", ...o });

describe("fresh news: what is kept", () => {
  const run = (events: any[], read: string[], pages: Record<string, [number, string]>, data = baseData()) =>
    addFreshNews(gemini(events, read), web(pages), cfgOn(), data, { company: "Acme Robotics Pvt Ltd", domain: "acme.io", lookup: pub }, NOW);

  it("keeps an event whose page names the company, with the page's final address", async () => {
    const { data, result } = await run([ev({})], ["https://news.test/a"], { "https://news.test/a": [200, html("Acme Robotics raised a seed round")] });
    expect(data.triggers).toEqual([{ type: "funding", detail: "Raised a seed round.", date: "2026-10", sourceUrl: "https://news.test/a" }]);
    expect(result).toMatchObject({ added: 1, dropped: [], version: FRESH_NEWS_VERSION, usage: { webSearches: 2 } });
    expect(data.freshNews).toBe(result);
  });

  it("follows a redirect (the Google link) and stores where it ends", async () => {
    const f: typeof fetch = (async (u: any) => String(u) === "https://g.test/r/1"
      ? new Response(null, { status: 302, headers: { location: "https://real.test/story" } })
      : new Response(html("Acme Robotics news"), { status: 200, headers: { "content-type": "text/html" } })) as never;
    const out = await addFreshNews(gemini([ev({ url: "https://g.test/r/1" })], ["https://g.test/r/1"]), f, cfgOn(), baseData(), { company: "Acme Robotics", lookup: pub }, NOW);
    expect(out.data.triggers![0]!.sourceUrl).toBe("https://real.test/story");
  });

  it("drops: old, future, undated, routine, a link Gemini did not read, a page naming another company, duplicates", async () => {
    const pages: Record<string, [number, string]> = {
      "https://news.test/a": [200, html("Acme Robotics")], "https://news.test/other": [200, html("Zenith Foods raised money")],
      "https://news.test/b": [200, html("Acme Robotics hires")],
    };
    const { data, result } = await run([
      ev({ date: "2025-11" }),                                   // 13 months ago
      ev({ date: "2027-01" }),                                   // future
      ev({ date: "recently" }),                                  // no month
      ev({ detail: "Held its annual general meeting." }),        // routine
      ev({ url: "https://made.up/page" }),                       // an invented link: no such page
      ev({ url: "https://news.test/other" }),                    // opens, names someone else
      ev({ type: "finance_hiring", url: "https://news.test/b", detail: "Hiring a finance manager." }),
      ev({ type: "finance_hiring", url: "https://news.test/b", detail: "Hiring a finance manager (again)." }), // duplicate
    ], ["https://news.test/a", "https://news.test/other", "https://news.test/b"], pages);
    expect(data.triggers!.map((t) => t.type)).toEqual(["finance_hiring"]);
    expect(result.dropped.map((d) => d.why)).toEqual([
      "older than 12 months", "date in the future", "no month", "routine filing or housekeeping",
      "page not found", "the page does not name the company", "already listed",
    ]);
  });

  it("drops an event typed other (news that is not about money, hiring or structure)", async () => {
    const { data, result } = await run([ev({ type: "other" })], ["https://news.test/a"], { "https://news.test/a": [200, html("Acme Robotics")] });
    expect(data.triggers).toEqual([]);
    expect(result.dropped[0]!.why).toBe("not a finance-related reason");
  });

  it("keeps an event whose page cannot be opened (the fact check judges it next)", async () => {
    const { data } = await run([ev({})], ["https://news.test/a"], { "https://news.test/a": [403, "blocked"] });
    expect(data.triggers).toHaveLength(1);
  });

  it("does not repeat a reason we already have (same type and month)", async () => {
    const have = baseData([{ type: "funding", detail: "Seed round", date: "2026-10", sourceUrl: "https://x.test" }]);
    const { data, result } = await run([ev({})], ["https://news.test/a"], { "https://news.test/a": [200, html("Acme Robotics")] }, have);
    expect(data.triggers).toHaveLength(1);
    expect(result.added).toBe(0);
  });

  const okPages: Record<string, [number, string]> = { "https://news.test/a": [200, html("Acme Robotics")] };
  it("keeps our own triggers first; only ones dated over 12 months ago give up their place when full", async () => {
    const old = Array.from({ length: 5 }, (_, i) => ({ type: "other", detail: `old ${i}`, date: `2023-0${i + 1}`, sourceUrl: null }));
    const { data, result } = await run([ev({})], ["https://news.test/a"], okPages, baseData(old));
    expect(data.triggers).toHaveLength(5);
    expect(data.triggers!.map((t) => t.detail)).toEqual(["old 1", "old 2", "old 3", "old 4", "Raised a seed round."]); // the oldest made room
    expect(result).toMatchObject({ added: 1, replacedOld: 1 });
  });
  it("never pushes out a recent or an undated trigger of ours", async () => {
    const mine = [
      ...Array.from({ length: 4 }, (_, i) => ({ type: "us_hiring", detail: `fresh ${i}`, date: `2026-0${i + 1}`, sourceUrl: null })),
      { type: "other", detail: "undated", date: null, sourceUrl: null },
    ];
    const { data, result } = await run([ev({})], ["https://news.test/a"], okPages, baseData(mine));
    expect(data.triggers).toEqual(mine);
    expect(result.added).toBe(0);
  });
  it("a month that is not a real month is dropped", async () => {
    const { data, result } = await run([ev({ date: "2026-13" }), ev({ date: "2026-00" })], ["https://news.test/a"], okPages);
    expect(data.triggers).toEqual([]);
    expect(result.dropped.map((d) => d.why)).toEqual(["no month", "no month"]);
  });
  it("a missed or late filing is a compliance reason, a filing made on time is not", async () => {
    const missed = await run([ev({ type: "compliance_gap", detail: "Has not filed AOC-4 annual accounts since FY22; ROC penalty notice." })], ["https://news.test/a"], okPages);
    expect(missed.data.triggers).toHaveLength(1);
    const onTime = await run([ev({ type: "compliance_gap", detail: "Filed AOC-4 on time." })], ["https://news.test/a"], okPages);
    expect(onTime.data.triggers).toEqual([]);
  });
  it("a slightly off answer (long text, an unknown type, a 9th event) does not lose the good events", async () => {
    const many = [ev({ type: "made_up_type" }), ...Array.from({ length: 9 }, (_, i) => ev({ type: i === 0 ? "funding" : "us_hiring", date: `2026-0${(i % 9) + 1}`, detail: "x".repeat(500) }))];
    const { data, result } = await run(many, ["https://news.test/a"], okPages);
    expect(data.triggers!.length).toBeGreaterThan(0);
    expect(data.triggers!.every((t) => t.detail.length <= 200)).toBe(true);
    expect(result.dropped[0]!.why).toBe("not a known type of reason");
  });
});

describe("fresh news: finding the page behind an event", () => {
  const G = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/";
  const src = [{ url: G + "AAA", title: "naukri.com" }, { url: G + "BBB", title: "tracxn.com" }];
  // Google's redirect leads to the real page; the model's own copy of the token is garbled (not on the web).
  const open = (fx: typeof fetch) => (u: string) => openPage(fx, u, 12_000, pub);
  const web2 = (final: [number, string]): typeof fetch => (async (u: any) => {
    const url = String(u);
    if (url === G + "AAA") return new Response(null, { status: 302, headers: { location: "https://www.naukri.com/job/cfo-acme" } });
    if (url === "https://www.naukri.com/job/cfo-acme") return new Response(final[1], { status: final[0], headers: { "content-type": "text/html" } });
    return new Response("not found", { status: 403 });
  }) as unknown as typeof fetch;

  it("a garbled Google link is replaced by Gemini's own page from the website it named", async () => {
    const r = await locatePage({ url: G + "GARBLED", site: "naukri.com" }, src, open(web2([200, html("CFO wanted at Acme Robotics")])), ["acme"]);
    expect(r).toEqual({ ok: true, url: "https://www.naukri.com/job/cfo-acme" });
  });
  it("a page that opens and names another business is not used", async () => {
    const r = await locatePage({ url: G + "GARBLED", site: "naukri.com" }, src, open(web2([200, html("CFO wanted at Zenith Foods")])), ["acme"]);
    expect(r).toEqual({ ok: false, why: "the page does not name the company" });
  });
  it("a blocked page keeps the event at the address it leads to", async () => {
    const r = await locatePage({ url: G + "AAA", site: "naukri.com" }, src, open(web2([403, "blocked"])), ["acme"]);
    expect(r).toEqual({ ok: true, url: "https://www.naukri.com/job/cfo-acme" });
  });
  it("a page that does not exist (404) is dropped: an invented link on a site Gemini did read", async () => {
    const r = await locatePage({ url: "https://www.naukri.com/invented/path", site: "naukri.com" }, [{ url: G + "ZZZ", title: "naukri.com" }], open((async () => new Response("nope", { status: 404 })) as unknown as typeof fetch), ["acme"]);
    expect(r.ok).toBe(false);
  });
  it("a redirect to an internal address is never reported or stored", async () => {
    const f: typeof fetch = (async (u: any) => String(u) === "https://www.naukri.com/job/x"
      ? new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8000/admin" } }) : new Response("x", { status: 200 })) as never;
    const page = await openPage(f, "https://www.naukri.com/job/x", 12_000, pub);
    expect(page).toEqual({ finalUrl: "https://www.naukri.com/job/x", status: null, text: null });
    const r = await locatePage({ url: "https://www.naukri.com/job/x", site: "naukri.com" }, [{ url: G + "AAA", title: "naukri.com" }], open(f), ["acme"]);
    expect(r.ok).toBe(false);
  });
  it("a login wall is not stored as the source", async () => {
    const f: typeof fetch = (async (u: any) => String(u) === G + "AAA"
      ? new Response(null, { status: 302, headers: { location: "https://www.linkedin.com/authwall?trk=x" } }) : new Response("sign in", { status: 403 })) as never;
    const r = await locatePage({ url: G + "AAA", site: "linkedin.com" }, [{ url: G + "AAA", title: "linkedin.com" }], open(f), ["acme"]);
    expect(r.ok).toBe(false);
  });
  it("no matching website, or a site Gemini never read, is dropped", async () => {
    expect(await locatePage({ url: G + "GARBLED", site: "indeed.com" }, src, open(web2([200, ""])), ["acme"])).toEqual({ ok: false, why: "page could not be verified" });
    expect(await locatePage({ url: G + "GARBLED" }, src, open(web2([200, ""])), ["acme"])).toEqual({ ok: false, why: "page could not be verified" });
    expect(await locatePage({ url: "https://made.up/x", site: "made.up" }, src, open(web2([200, ""])), ["acme"])).toEqual({ ok: false, why: "page could not be verified" });
  });
});

describe("fresh news: switches and failures", () => {
  const deps = (g?: LlmPort, f?: typeof fetch) => ({ ...makeTestDeps().deps, ...(g ? { gemini: g } : {}), webFetch: f ?? web({}), clock: { now: () => NOW } } as never);
  it("does nothing when off, without Gemini, or with the fact check off", async () => {
    const d = baseData();
    const g = gemini([ev({})], ["https://news.test/a"]);
    const off = cfgOn(); off.enrichment.research.freshNews.enabled = false;
    expect((await maybeFreshNews(deps(g), off, d, { company: "Acme" })).data).toBe(d);
    expect((await maybeFreshNews(deps(), cfgOn(), d, { company: "Acme" })).data).toBe(d);                       // no Gemini key
    const noFc = cfgOn(); noFc.enrichment.research.factCheck.enabled = false;
    expect((await maybeFreshNews(deps(g), noFc, d, { company: "Acme" })).data).toBe(d);
  });
  it("a failing Gemini call leaves the research as it was (and stores no marker, so it is tried again)", async () => {
    const d = baseData();
    const boom = { structured: async () => { throw new Error("429"); } } as unknown as LlmPort;
    const out = await maybeFreshNews(deps(boom), cfgOn(), d, { company: "Acme" });
    expect(out.data).toBe(d);
    expect(out.data.freshNews).toBeUndefined();
  });
  it("is not repeated once done for this version", async () => {
    const d = { ...baseData(), freshNews: { checkedAt: "x", version: FRESH_NEWS_VERSION, added: 0, dropped: [] } } as ResearchData;
    let calls = 0;
    const g = { structured: async () => { calls++; return { events: [] }; } } as unknown as LlmPort;
    expect((await maybeFreshNews(deps(g), cfgOn(), d, { company: "Acme" })).data).toBe(d);
    expect(calls).toBe(0);
  });
});

describe("fresh news: helpers", () => {
  it("monthsAgo", () => { expect(monthsAgo("2026-12-09", 12)).toBe("2025-12"); expect(monthsAgo("2026-03-31", 12)).toBe("2025-03"); expect(monthsAgo("2026-01-05", 2)).toBe("2025-11"); });
  it("nameWords drops generic words and adds the domain stem", () => {
    expect(nameWords("Spider techno soft Pvt Ltd")).toEqual(["spider", "techno"]);
    expect(nameWords("Acme Robotics Private Limited", "www.acme.io")).toEqual(["acme", "robotics", "acme"].filter((x, i, a) => a.indexOf(x) === i));
  });
  it("a link counts as read when it is in Gemini's list, or on a website the search returned a page from", () => {
    const src = [{ url: "https://vertexai.test/redirect/1", title: "naukri.com" }, { url: "https://vertexai.test/redirect/2", title: "icra.in" }, { url: "https://vertexai.test/redirect/3", title: "Some article title" }];
    expect(linkWasRead("https://vertexai.test/redirect/1", src)).toBe(true);
    expect(linkWasRead("https://www.naukri.com/job-listings-cfo-123", src)).toBe(true);
    expect(linkWasRead("https://jobs.icra.in/x", src)).toBe(true);
    expect(linkWasRead("https://notnaukri.com/x", src)).toBe(false);   // a different site that merely ends the same way
    expect(linkWasRead("https://made.up/page", src)).toBe(false);
    expect(linkWasRead("not a url", src)).toBe(false);
  });
  it("plainText strips scripts and tags, and stays fast on a hostile page", () => {
    expect(plainText("<html><script>var a='<b>';</script><body>Hello <b>Acme</b></body><style>x{}</style></html>")).toBe("Hello Acme");
    const t0 = Date.now();
    plainText("<nav ".repeat(60_000) + "Acme");
    plainText("<script ".repeat(60_000));
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
  it("safeResponse never throws on an odd status code", async () => {
    expect((await safeResponse(Buffer.from("x"), 999, new Headers())).status).toBe(502);
    expect(safeResponse(Buffer.from("x"), undefined, new Headers()).status).toBe(502);
    expect(safeResponse(Buffer.from("x"), 204, new Headers()).body).toBeNull();
    expect(safeResponse(Buffer.from("x"), 403, new Headers()).status).toBe(403);
  });
  it("routine filings are recognised", () => {
    for (const t of ["Held its AGM on 30 Sep", "filed Form MGT-7A", "GSTR-1 returns filed", "Updated Terms & Conditions", "renewed its LEI"]) expect(ROUTINE_EVENT.test(t)).toBe(true);
    for (const t of ["Raised a $3M seed round", "Hiring a CFO", "Opened a New York office"]) expect(ROUTINE_EVENT.test(t)).toBe(false);
  });
  it("the company's own founding is not an expansion; a new entity abroad still is (live cases, 11 Dec 2026)", async () => {
    const founding = [
      "SAVEOAIR PRIVATE LIMITED was incorporated on Mar 20, 2026 in India as a Private Limited Company under CIN U79110DL2026PTC464804.",
      "SOFTENAI GLOBAL PRIVATE LIMITED was incorporated on Jan 05, 2026 and is registered with the Registrar of Companies, Kolkata, West Bengal, India.",
      "ELIXIRBOTAI INNOVATIONS PRIVATE LIMITED (CIN: U62011TS2026PTC211770) was incorporated on 20 Feb 2026 and registered at the Registrar of Companies, Hyderabad, with authorized share capital of Rs. 15000",
    ];
    const abroad = ["Acme Robotics incorporated a US subsidiary, Acme Robotics Inc., in Delaware.", "Acme Robotics opened a US office in Austin."];
    const pages: Record<string, [number, string]> = {};
    const events = [...founding, ...abroad].map((detail, i) => { pages[`https://news.test/${i}`] = [200, html("Acme Robotics " + detail)]; return ev({ type: i === 3 || i === 4 ? "us_expansion" : "india_expansion", date: "2026-0" + (i + 2), detail, url: `https://news.test/${i}` }); });
    const out = await addFreshNews(gemini(events, Object.keys(pages)), web(pages), cfgOn(), baseData(), { company: "Acme Robotics", lookup: pub }, NOW);
    expect(out.data.triggers!.map((t) => t.detail)).toEqual(abroad);
    expect(out.result.dropped.map((d) => d.why)).toEqual(founding.map(() => "the company's own founding, not an expansion"));
    // A stored trigger that is only the company's own founding is cleared; our other triggers stay.
    const stored = baseData([{ type: "india_expansion", date: "2026-02", detail: founding[2] }, { type: "funding", date: "2026-05", detail: "Raised a seed round." }]);
    (stored.company as { hqCountry?: string }).hqCountry = "India";
    const clean = await addFreshNews(gemini([], []), web({}), cfgOn(), stored, { company: "Acme Robotics", lookup: pub }, NOW);
    expect(clean.data.triggers!.map((t) => t.type)).toEqual(["funding"]);
    expect(clean.result.dropped[0]!.why).toBe("the company's own founding, not an expansion");
    // A founding can still be some other reason (e.g. funding at incorporation): only expansion types are dropped for it.
    const fund = await addFreshNews(gemini([ev({ detail: "Raised seed funding soon after it was incorporated.", url: "https://news.test/f" })], ["https://news.test/f"]), web({ "https://news.test/f": [200, html("Acme Robotics seed")] }), cfgOn(), baseData(), { company: "Acme Robotics", lookup: pub }, NOW);
    expect(fund.result.added).toBe(1);
    expect(buildFreshNewsPrompt("Acme", undefined, "2026-12-11", 5).system).toMatch(/own incorporation or founding/);
  });
  it("ownFounding: founding wording vs a new entity abroad, by the company's home country", () => {
    const own: Array<[string, string, string | undefined]> = [
      ["india_expansion", "Acme Private Limited was incorporated on 20 Feb 2026 at the Registrar of Companies, Hyderabad.", "IN"],
      ["india_expansion", "Acme Pvt Ltd registered under the Companies Act in March 2026.", undefined],
      ["us_expansion", "Acme Inc. was incorporated on Mar 20, 2026.", undefined],
      ["us_expansion", "Acme Inc. was incorporated in Delaware on Mar 20, 2026.", "US"],
      ["us_expansion", "Acme Pvt Ltd was established in Jan 2026.", "IN"],
      ["india_expansion", "Registered on 5 Jan 2026 with ROC Kolkata; Unit 402, Branch Road.", undefined],
      ["india_expansion", "Acme is a wholly owned subsidiary of Beta; incorporated in 2026.", undefined],
      ["india_expansion", "Acme is a subsidiary company of Beta, incorporated in 2026.", undefined],
      ["india_expansion", "DIGITALX INDIA PRIVATE LIMITED was incorporated on 3 Mar 2026.", undefined],
      ["india_expansion", "Incorporated a new Pvt Ltd in Hyderabad in 2026.", "IN"],
    ];
    for (const [type, detail, home] of own) expect(ownFounding({ type, detail }, home), detail).toBe(true);
    const real: Array<[string, string, string | undefined]> = [
      ["us_expansion", "Incorporated its US entity in 2026.", "IN"],
      ["us_expansion", "Incorporated Acme US Corp in Texas.", undefined],
      ["us_expansion", "Incorporated a US subsidiary in Delaware.", "US"],
      ["us_expansion", "Completed its US incorporation in Wyoming.", undefined],
      ["us_expansion", "The U.S. office was established in May 2026.", undefined],
      ["us_expansion", "Registered a US LLC in March 2026.", undefined],
      ["us_expansion", "Incorporated a US company to serve American clients.", "IN"],
      ["us_expansion", "Was incorporated in the United States in 2026 to enter the US market.", "IN"],
      ["india_expansion", "Acme Corp incorporated Acme India Private Limited in Pune.", "US"],
      ["india_expansion", "Set up an India subsidiary in 2026.", undefined],
      ["us_expansion", "Opened a New York office.", "IN"],
      ["funding", "Raised seed funding after it was incorporated.", "IN"],
      // Only expansion types are judged here: a "newly incorporated" note filed as other is left to the fact check.
      ["other", "Newly incorporated in 2026 (CIN U62011TS2026PTC211770).", undefined],
    ];
    for (const [type, detail, home] of real) expect(ownFounding({ type, detail }, home), detail).toBe(false);
  });
  it("openPage refuses an internal address without fetching", async () => {
    let hit = false;
    const f = (async () => { hit = true; return new Response("x"); }) as unknown as typeof fetch;
    const r = await openPage(f, "http://127.0.0.1:8000/secret");
    expect(r.text).toBeNull();
    expect(hit).toBe(false);
  });
});
