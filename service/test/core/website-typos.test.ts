/** Hand-typed website typos, free-mail websites and www-only sites (Seven Sister case, 1 Dec 2026). */
import { describe, expect, it } from "vitest";
import { normalizeDomain } from "../../src/core/normalize.js";
import { checkSite } from "../../src/research/site-check.js";

describe("website typos", () => {
  it("fixes common typos and keeps real domains", () => {
    expect(normalizeDomain("wwwsevensister.com")).toBe("sevensister.com");
    expect(normalizeDomain("www.sarabond.cpm")).toBe("sarabond.com");
    expect(normalizeDomain("wwe.skyi.com")).toBe("skyi.com");
    expect(normalizeDomain("ww.acme.co.in")).toBe("acme.co.in");
    expect(normalizeDomain("acme,com")).toBe("acme.com");
    expect(normalizeDomain("wwe.com")).toBe("wwe.com");
    expect(normalizeDomain("https://www.acme.com/about")).toBe("acme.com");
  });

  it("tries www before calling a bare domain dead", async () => {
    const f = (async (u: string) => {
      if (String(u).includes("://www.")) return new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } });
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    }) as unknown as typeof fetch;
    const r = await checkSite("sahaj.co.in", new Date("2026-12-01T00:00:00Z"), f);
    expect(r?.status).toBe("live");
    expect(r?.url).toContain("www.sahaj.co.in");
  });
});
