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
  it("GoDaddy's for-sale redirect is parked; a host's Account Suspended page is dead (aurozen.com, nyay4u.in, 4 Dec 2026)", () => {
    expect(classifyPage(200, `<!DOCTYPE html><html><head><script>window.onload=function(){window.location.href="/lander"}</script></head></html>`)).toBe("parked");
    expect(classifyPage(200, "<html><head><title>Account Suspended</title></head><body><h1>Suspended</h1>Contact your hosting provider</body></html>")).toBe("dead");
    expect(classifyPage(200, `<iframe src="/cgi-sys/suspendedpage.cgi"></iframe>`)).toBe("dead");
    // A real site that mentions a suspension or a landing page is still live.
    expect(classifyPage(200, "<title>Acme Legal</title><p>Your licence suspended? Our lawyers help. See our landing page /lander-info.</p>")).toBe("live");
  });
  it("normalizes urls", () => {
    expect(normalizeSiteUrl("acme.com")).toBe("https://acme.com/");
    expect(normalizeSiteUrl("http://acme.com/x")).toBe("http://acme.com/x");
    expect(normalizeSiteUrl("not a site")).toBeUndefined();
    expect(normalizeSiteUrl("")).toBeUndefined();
  });
  it("a dead deep link checks the home page; resets and TLS errors are not dead", async () => {
    const byPath = (async (u: string) => new Response(new URL(u).pathname === "/" ? "<html>Welcome to Kaamkaj jobs</html>" : "nope",
      { status: new URL(u).pathname === "/" ? 200 : 404, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    expect((await checkSite("https://kaamkaj.com/home", NOW, byPath))?.status).toBe("live");
    const gone = (async () => new Response("nope", { status: 404, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    expect((await checkSite("https://gone.example/home", NOW, gone))?.status).toBe("dead");
    const reset = (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); }) as unknown as typeof fetch;
    expect((await checkSite("walled.example", NOW, reset))?.status).toBe("unknown");
    const refused = (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }) as unknown as typeof fetch;
    expect((await checkSite("nobody.example", NOW, refused))?.status).toBe("dead");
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
