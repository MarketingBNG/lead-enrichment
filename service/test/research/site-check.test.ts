import { describe, expect, it } from "vitest";
import { checkSite, classifyPage, normalizeSiteUrl } from "../../src/research/site-check.js";

const NOW = new Date("2026-11-24T00:00:00Z");
const page = (status: number, html: string, type = "text/html") => (async () => new Response(html, { status, headers: { "content-type": type } })) as unknown as typeof fetch;

describe("site check", () => {
  it("classifies pages", () => {
    expect(classifyPage(200, "<h1>Acme Steel</h1><p>We make steel pipes for 30 years ...</p>")).toBe("live");
    expect(classifyPage(200, "<title>imps.com</title> This domain is for sale! Make an offer")).toBe("parked");
    expect(classifyPage(200, "<h1>Launching Soon</h1>")).toBe("coming_soon");
    expect(classifyPage(404, "")).toBe("dead");
    expect(classifyPage(503, "")).toBe("unknown");
    expect(classifyPage(403, "")).toBe("unknown");
  });
  it("normalizes urls", () => {
    expect(normalizeSiteUrl("acme.com")).toBe("https://acme.com/");
    expect(normalizeSiteUrl("http://acme.com/x")).toBe("http://acme.com/x");
    expect(normalizeSiteUrl("not a site")).toBeUndefined();
    expect(normalizeSiteUrl("")).toBeUndefined();
  });
  it("fetches: live, parked, dead on DNS failure, unknown on timeout", async () => {
    expect((await checkSite("acme.com", NOW, page(200, "<p>Acme makes things</p>")))?.status).toBe("live");
    expect((await checkSite("imps.com", NOW, page(200, "Buy this domain")))?.status).toBe("parked");
    const dns = (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); }) as unknown as typeof fetch;
    expect((await checkSite("gone.example", NOW, dns))?.status).toBe("dead");
    const slow = (async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }) as unknown as typeof fetch;
    expect((await checkSite("slow.example", NOW, slow))?.status).toBe("unknown");
    expect(await checkSite(null, NOW, page(200, ""))).toBeUndefined();
  });
});
