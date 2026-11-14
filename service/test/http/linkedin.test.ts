import { describe, expect, it } from "vitest";
import { normalizeLinkedin } from "../../src/http/routes/leads.js";

describe("normalizeLinkedin", () => {
  it("accepts profile links in any form", () => {
    expect(normalizeLinkedin("https://in.linkedin.com/in/tejash-marfatia-298270380")).toBe("https://www.linkedin.com/in/tejash-marfatia-298270380");
    expect(normalizeLinkedin("linkedin.com/in/jane-doe/?trk=x")).toBe("https://www.linkedin.com/in/jane-doe");
  });
  it("rejects company pages and other sites", () => {
    expect(normalizeLinkedin("https://www.linkedin.com/company/acme")).toBeNull();
    expect(normalizeLinkedin("https://evil-linkedin.com/in/x")).toBeNull();
    expect(normalizeLinkedin("not a url at all")).toBeNull();
  });
});
